import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';

import {
  type CloudLibraryList,
  type CloudLibraryProgress,
  type CloudLibrarySyncRequest,
  type CloudLibrarySyncResponse,
} from '../../shared/library/cloud-library.js';
import { ensureLibraryDocumentPath } from '../../shared/library/library-document.js';
import { libraryIdSchema } from '../../shared/library/registry.js';
import type { StorageProvider } from '../backup/provider.js';
import { createRestoreRunner } from '../backup/restore-runtime.js';
import { RestoreError, toRestoreError } from '../backup/restore-types.js';
import { readRecoveryKeyFile } from '../crypto/recovery-key-facade.js';
import { openRecoveryKey } from '../crypto/recovery.js';
import type { SafeStorageLike } from '../crypto/keystore.js';
import { readStoredLibraryId } from './library-id.js';
import type { LibraryRegistry } from './library-registry.js';
import type { SwitchOutcome } from './switch-runtime.js';

interface CloudLibraryRuntimeOptions {
  readonly root: string;
  readonly workerUrl: URL;
  readonly registry: () => Pick<LibraryRegistry, 'get' | 'register'>;
  readonly connectedProvider: () => Promise<StorageProvider | null>;
  readonly authorizationEpoch: () => number;
  readonly admit: () => void;
  readonly busy: () => boolean;
  readonly workChanged: (delta: 1 | -1) => void;
  readonly safeStorage: () => SafeStorageLike;
  readonly open: (id: string) => SwitchOutcome | Promise<SwitchOutcome>;
  readonly progress: (progress: CloudLibraryProgress) => void;
}

interface SyncJob {
  readonly id: string;
  readonly epoch: number;
  readonly controller: AbortController;
}

export class CloudLibraryRuntime {
  private job: SyncJob | null = null;

  constructor(private readonly options: CloudLibraryRuntimeOptions) {}

  async list(): Promise<CloudLibraryList> {
    this.options.admit();
    const epoch = this.options.authorizationEpoch();
    try {
      const provider = await this.options.connectedProvider();
      if (provider === null) return { libraries: [], unavailable: false };
      const ids = await provider.listLibraries(AbortSignal.timeout(15_000));
      this.admitEpoch(epoch);
      const registry = this.options.registry();
      const libraries = [...new Set(ids)]
        .filter((id) => libraryIdSchema.safeParse(id).success && registry.get(id) === undefined)
        .sort()
        .map((id) => ({ id, providerId: provider.id, providerLabel: provider.label }));
      return { libraries, unavailable: false };
    } catch {
      return { libraries: [], unavailable: true };
    }
  }

  cancel(id: string): void {
    if (this.job?.id === id) this.job.controller.abort();
  }

  cancelActive(): void {
    this.job?.controller.abort();
  }

  async sync(request: CloudLibrarySyncRequest): Promise<CloudLibrarySyncResponse> {
    this.options.admit();
    if (this.job !== null || this.options.busy()) return { failure: 'busy' };
    const job = { id: request.id, epoch: this.options.authorizationEpoch(), controller: new AbortController() };
    this.job = job;
    this.options.workChanged(1);
    try {
      await this.install(request, job);
    } catch (error) {
      return { failure: job.controller.signal.aborted ? 'cancelled' : toRestoreError(error).reason };
    } finally {
      this.job = null;
      this.options.workChanged(-1);
    }
    try {
      this.admitEpoch(job.epoch);
      return { failure: (await this.options.open(request.id)).ok ? null : 'open-failed' };
    } catch {
      // The complete local copy is already registered and can be opened from the picker.
      return { failure: 'open-failed' };
    }
  }

  private admitEpoch(epoch: number): void {
    this.options.admit();
    if (epoch !== this.options.authorizationEpoch()) throw new RestoreError('cancelled', 'Library authorization changed.');
  }

  private requireSyncAllowed(job: SyncJob): void {
    job.controller.signal.throwIfAborted();
    this.admitEpoch(job.epoch);
    if (this.options.registry().get(job.id) !== undefined) {
      throw new RestoreError('io', 'A local copy was already registered.');
    }
  }

  private async install(request: CloudLibrarySyncRequest, job: SyncJob): Promise<void> {
    this.requireSyncAllowed(job);
    const provider = await this.options.connectedProvider();
    if (provider?.id !== request.providerId) throw new RestoreError('auth', 'The selected provider is disconnected.');
    const signal = job.controller.signal;
    const ids = await provider.listLibraries(AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
    if (!ids.includes(job.id)) throw new RestoreError('auth', 'The selected library is unavailable in the connected account.');
    this.requireSyncAllowed(job);

    const masterKey = await this.loadKey(request);
    let workspace: string | undefined;
    let registered = false;
    try {
      await mkdir(this.options.root, { recursive: true });
      workspace = await mkdtemp(path.join(this.options.root, 'cloud-'));
      const name = `Library ${job.id}`;
      const targetDir = ensureLibraryDocumentPath(path.join(workspace, name));
      this.requireSyncAllowed(job);
      const runner = createRestoreRunner(this.options.workerUrl, {
        provider: provider.forLibrary(job.id),
        targetDir,
        safeStorage: this.options.safeStorage(),
        beforeActivate: () => {
          this.requireSyncAllowed(job);
          return Promise.resolve();
        },
        events: { progress: ({ stage, done, total }) => this.options.progress({ id: job.id, stage, done, total }) },
      });
      const result = await runner.run({ masterKey, allowReplace: false, syncLibraryId: job.id, signal });
      this.requireSyncAllowed(job);
      if (result.missing.length > 0 || readStoredLibraryId(targetDir) !== job.id) {
        throw new RestoreError('corrupt', 'The synced library is incomplete or its identity is invalid.');
      }
      this.options.registry().register({ id: job.id, name, path: targetDir, createdAt: new Date().toISOString(), lastOpenedAt: null });
      registered = true;
    } finally {
      masterKey.fill(0);
      if (!registered && workspace !== undefined) {
        await rm(workspace, { recursive: true, force: true, maxRetries: 3 }).catch(() => {
          console.error('[overlook] failed to clean up unregistered cloud library');
        });
      }
    }
  }

  private async loadKey(request: CloudLibrarySyncRequest): Promise<Buffer> {
    try {
      return openRecoveryKey(await readRecoveryKeyFile(request.keyPath), request.password);
    } catch {
      throw new RestoreError('wrong-key', 'The recovery key could not be opened.');
    }
  }
}
