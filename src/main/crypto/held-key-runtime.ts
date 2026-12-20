import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { KeyStore, type SafeStorageLike } from './keystore.js';
import { heldKeyAdmission } from './held-key-admission.js';
import { recoverHeldKeyMigrations } from './held-key-startup.js';
import { runHeldKeyJob } from './held-key-job.js';
import type { KeyringService } from './keyring-service.js';
import type { LibraryParts } from '../library/library-parts.js';
import { openLibraryDatabase } from '../db/database.js';
import { HeldKeyMigrationRepository } from '../db/held-key-migration-repository.js';
import { KeyringRepository } from '../db/keyring-repository.js';
import { BlobStore } from '../blobs/blob-store.js';
import type { HeldKeyIdentity } from './held-key-journal.js';
import type { HeldKeyMigrationState, HeldKeyMigrationPreflight } from '../../shared/keyring/migration.js';

interface Plan {
  readonly libraryId: string;
  readonly epoch: number;
  readonly source: HeldKeyIdentity;
  readonly target: HeldKeyIdentity;
  readonly usage: string;
  readonly expires: number;
}

export interface HeldKeyRuntimeOptions {
  readonly parts: () => Pick<LibraryParts, 'db' | 'keyStore'>;
  readonly keyring: () => KeyringService;
  readonly dataDir: () => string;
  readonly libraryId: () => string;
  readonly epoch: () => number;
  readonly unlocked: () => boolean;
  readonly safeStorage: () => SafeStorageLike;
  readonly busy: () => boolean;
  readonly providerId: () => string | null;
  readonly quiesce: () => Promise<void>;
  readonly reopen: (master: Buffer) => void;
  readonly workChanged: (delta: 1 | -1) => void;
  readonly changed: () => void;
  readonly progress: (state: HeldKeyMigrationState) => void;
  readonly audit: (line: string) => void;
}

const IDLE: HeldKeyMigrationState = {
  revision: 0,
  status: 'idle',
  sourceId: null,
  targetId: null,
  scanned: 0,
  migrated: 0,
  failed: 0,
  reason: null,
};

/** Main-issued plans are single use and bind library, epoch, both immutable
 * identities and usage. The worker owns an exclusive reopened DB/KeyStore. */
export class HeldKeyRuntime {
  private readonly plans = new Map<string, Plan>();
  private state: HeldKeyMigrationState = { ...IDLE };
  private controller: AbortController | undefined;
  private pending: Promise<void> | undefined;
  private stateLibraryId: string | undefined;
  constructor(private readonly options: HeldKeyRuntimeOptions) {}

  snapshot(): HeldKeyMigrationState {
    return { ...(this.stateLibraryId !== undefined && this.stateLibraryId !== this.options.libraryId() ? IDLE : this.state) };
  }
  private publish(state: HeldKeyMigrationState): void {
    this.state = { ...state, revision: this.state.revision + 1 };
    if (this.options.unlocked() && this.stateLibraryId === this.options.libraryId()) {
      try {
        this.options.progress(this.snapshot());
      } catch {
        console.error('[overlook] key migration progress delivery failed');
      }
    }
  }

  preflight(id: number): HeldKeyMigrationPreflight {
    const refused = (reason: HeldKeyMigrationState['reason']): HeldKeyMigrationPreflight => ({
      allowed: false,
      reason,
      token: null,
      sourceId: id,
      targetId: null,
      photos: 0,
      sidecars: 0,
    });
    if (this.pending !== undefined || this.options.busy()) return refused('busy');
    if (!this.options.unlocked()) return refused('unavailable');
    const parts = this.options.parts();
    const source = parts.keyStore.listKeys().find((key) => key.id === id);
    const entry = this.options
      .keyring()
      .list()
      .find((key) => key.id === id);
    if (entry !== undefined && entry.kind !== 'library') return refused('unsupported-domain');
    if (source?.status !== 'held' || entry?.present !== true || id === 1) return refused('unavailable');
    const target = parts.keyStore.currentKey();
    if (target.reference === undefined || target.id === id) return refused('unavailable');
    const repo = new HeldKeyMigrationRepository(parts.db);
    try {
      repo.assertOrdinary(id);
    } catch {
      return refused('unsupported-domain');
    }
    if (repo.offloadedOriginals(id) > 0) return refused('originals-not-local');
    if (repo.remoteOwners(id) > 0 && this.options.providerId() !== 'pcloud') return refused('provider-versioning');
    const token = randomUUID();
    const now = Date.now();
    for (const [old, plan] of this.plans) if (plan.expires < now) this.plans.delete(old);
    const oldest = this.plans.keys().next().value;
    if (this.plans.size >= 8 && oldest !== undefined) this.plans.delete(oldest);
    this.plans.set(token, {
      libraryId: this.options.libraryId(),
      epoch: this.options.epoch(),
      source: { id, keyRef: entry.keyRef, version: entry.version },
      target: { id: target.id, ...target.reference },
      usage: JSON.stringify(entry.usage),
      expires: now + 5 * 60_000,
    });
    return {
      allowed: true,
      reason: null,
      token,
      sourceId: id,
      targetId: target.id,
      photos: entry.usage.photos,
      sidecars: entry.usage.sidecars,
    };
  }

  start(token: string): HeldKeyMigrationState {
    const plan = this.plans.get(token);
    this.plans.delete(token);
    if (
      plan === undefined ||
      plan.expires < Date.now() ||
      !this.options.unlocked() ||
      plan.libraryId !== this.options.libraryId() ||
      plan.epoch !== this.options.epoch()
    )
      throw new Error('held-key migration plan is stale');
    heldKeyAdmission.idle();
    const current = this.preflight(plan.source.id);
    if (!current.allowed || current.targetId !== plan.target.id) throw new Error('held-key migration plan changed');
    // The recheck's newly issued token is not another authority to replay.
    if (current.token !== null) this.plans.delete(current.token);
    const parts = this.options.parts();
    const entry = this.options
      .keyring()
      .list()
      .find((key) => key.id === plan.source.id);
    const target = parts.keyStore.currentKey();
    if (
      entry?.keyRef !== plan.source.keyRef ||
      entry.version !== plan.source.version ||
      target.reference?.keyRef !== plan.target.keyRef ||
      target.reference.version !== plan.target.version ||
      JSON.stringify(entry.usage) !== plan.usage
    )
      throw new Error('held-key migration bindings changed');
    const master = parts.keyStore.masterKeyBytes();
    const dataDir = this.options.dataDir();
    const controller = new AbortController();
    this.controller = controller;
    this.plans.clear();
    this.stateLibraryId = plan.libraryId;
    this.publish({ ...IDLE, status: 'running', sourceId: plan.source.id, targetId: plan.target.id });
    // Begin before the async body can quiesce, so new IPC cannot reopen the
    // ordinary services. The microtask also makes the drain promise available.
    const pending = Promise.resolve().then(() => this.run(plan, master, dataDir, controller));
    this.pending = pending;
    heldKeyAdmission.begin(controller, pending);
    return this.snapshot();
  }

  cancel(): HeldKeyMigrationState {
    if (this.controller !== undefined) {
      this.controller.abort();
      this.publish({ ...this.state, status: 'cancelling' });
    }
    this.plans.clear();
    return this.snapshot();
  }

  async drain(): Promise<void> {
    await this.pending;
  }

  private async run(plan: Plan, master: Buffer, dataDir: string, controller: AbortController): Promise<void> {
    let store: KeyStore | undefined;
    let db: ReturnType<typeof openLibraryDatabase> | undefined;
    let quiesced = false;
    let finished = this.state;
    const admit = (): void => {
      controller.signal.throwIfAborted();
      if (!this.options.unlocked() || plan.libraryId !== this.options.libraryId() || plan.epoch !== this.options.epoch())
        throw new Error('held-key migration authorization changed');
    };
    this.options.workChanged(1);
    try {
      await this.options.quiesce();
      quiesced = true;
      admit();
      store = KeyStore.openWithMaster({ dataDir, safeStorage: this.options.safeStorage(), recordMasterBackup: false }, master);
      const owned = store;
      const target = owned.currentKey();
      if (
        target.id !== plan.target.id ||
        target.reference?.keyRef !== plan.target.keyRef ||
        target.reference.version !== plan.target.version
      )
        throw new Error('held-key target changed during quiescence');
      const source = owned.listKeys().find((key) => key.id === plan.source.id);
      if (source?.status !== 'held' || source.keyRef !== plan.source.keyRef || source.version !== plan.source.version)
        throw new Error('held-key source changed during quiescence');
      const dbKey = owned.resolver()(1);
      if (dbKey === undefined) throw new Error('database custody unavailable');
      db = openLibraryDatabase({ path: join(dataDir, 'library.db'), dbKey });
      const registry = new KeyringRepository(db);
      const blobs = new BlobStore({ dataDir, keyIdForReference: (ref) => registry.byRef(ref.keyRef, ref.version)?.id });
      await blobs.init();
      const result = await runHeldKeyJob({
        dataDir,
        libraryId: plan.libraryId,
        store: owned,
        db,
        blobs,
        source: plan.source,
        signal: controller.signal,
        admit,
        progress: (scanned, migrated, failed) => this.publish({ ...this.state, scanned, migrated, failed }),
      });
      finished = {
        ...this.state,
        ...result,
        status: result.failed === 0 ? 'complete' : 'partial',
        reason: result.failed === 0 ? null : 'io',
      };
    } catch {
      finished = {
        ...this.state,
        status: controller.signal.aborted ? 'cancelled' : 'failed',
        reason: controller.signal.aborted ? null : 'io',
      };
    } finally {
      if (!quiesced) {
        heldKeyAdmission.recovery(dataDir, true);
        finished = { ...finished, reason: 'recovery-required' };
      }
      for (const close of [() => db?.close(), () => store?.close()]) {
        try {
          close();
        } catch {
          heldKeyAdmission.recovery(dataDir, true);
          finished = { ...finished, status: 'failed', reason: 'recovery-required' };
        }
      }
      try {
        if (quiesced && finished.reason !== 'recovery-required')
          await recoverHeldKeyMigrations({ dataDir, libraryId: plan.libraryId, safeStorage: this.options.safeStorage(), master });
      } catch {
        finished = { ...this.state, status: 'failed', reason: 'recovery-required' };
      }
      heldKeyAdmission.end(controller);
      try {
        if (
          quiesced &&
          this.options.unlocked() &&
          plan.libraryId === this.options.libraryId() &&
          plan.epoch === this.options.epoch() &&
          finished.reason !== 'recovery-required'
        ) {
          this.options.reopen(master);
          this.options.changed();
        }
      } catch {
        finished = { ...this.state, status: 'failed', reason: 'recovery-required' };
        heldKeyAdmission.recovery(dataDir, true);
      } finally {
        master.fill(0);
        this.options.workChanged(-1);
        this.controller = undefined;
        this.pending = undefined;
        this.publish(finished);
        this.options.audit(
          `KEYRING-MIGRATE source=${plan.source.keyRef}/${String(plan.source.version)} target=${plan.target.keyRef}/${String(plan.target.version)} status=${this.state.status} scanned=${String(this.state.scanned)} migrated=${String(this.state.migrated)} failed=${String(this.state.failed)}`,
        );
      }
    }
  }
}
