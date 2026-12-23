import type { CloneFailure, CloneRequirements, CloneStatus } from '../../shared/library/clone.js';
import { CustodyResolutionError } from '../backup/custody-handle.js';
import { WindowsFileOperationError } from '../filesystem/windows-file-operations.js';
import { CloneCatalogError } from './clone-catalog.js';
import { CloneTransferError, type CloneEngine, type CloneSource } from './clone-engine.js';
import type { CloneJournal, CloneJournalStore } from './clone-journal.js';
import { CloneOriginalError } from './clone-originals.js';
import { CloneEnrollmentError, type CloneCredentials } from './clone-enrollment.js';
import { CloneProtectedError } from './clone-protected.js';

export type CloneOwnerGrant = () => boolean;

export class CloneSourceCustodyError extends Error {
  override readonly name = 'CloneSourceCustodyError';
}

interface CloneRuntimeOptions {
  readonly engine: CloneEngine;
  readonly journals: CloneJournalStore;
  readonly authorize: () => void;
  readonly cleanupCatalogReads: () => Promise<void>;
  readonly requirement: (id: string) => Promise<Omit<Extract<CloneRequirements, { ok: true }>, 'ok'>>;
  readonly authorizeSource: (id: string, password: string) => Promise<CloneOwnerGrant | undefined>;
  readonly withSource: <T>(id: string, use: (source: CloneSource) => Promise<T>, grant?: CloneOwnerGrant) => Promise<T>;
  readonly setBusy: (busy: boolean) => void;
}

function failure(reason: CloneFailure): { readonly ok: false; readonly reason: CloneFailure } {
  return { ok: false, reason };
}

function refusal(error: unknown, signal?: AbortSignal): ReturnType<typeof failure> {
  if (signal?.aborted === true) return failure('cancelled');
  if (error instanceof CloneTransferError) return failure(error.reason);
  if (error instanceof Error && (error as NodeJS.ErrnoException).code === 'EFBIG') return failure('destination-file-too-large');
  if (error instanceof WindowsFileOperationError) return failure('destination-filesystem');
  if (error instanceof Error && (error as NodeJS.ErrnoException).code === 'SQLITE_FULL') return failure('insufficient-space');
  if (error instanceof CloneEnrollmentError) return failure('destination-custody');
  if (
    error instanceof CloneCatalogError ||
    error instanceof CloneSourceCustodyError ||
    error instanceof CloneOriginalError ||
    error instanceof CloneProtectedError ||
    error instanceof CustodyResolutionError
  ) {
    return failure('source-custody');
  }
  return failure('failed');
}

export class CloneRuntime {
  private active: { id: string; controller: AbortController; settled: Promise<unknown> } | undefined;
  private progress: CloneStatus['progress'] = null;

  constructor(private readonly options: CloneRuntimeOptions) {}

  async status(): Promise<CloneStatus> {
    this.options.authorize();
    const { entries, unreadable } = await this.options.journals.list();
    return {
      enabled: true,
      progress: this.progress,
      pending: entries.map(({ id, sourceId, name, state }) => ({ id, sourceId, name, state, running: sourceId === this.active?.id })),
      unreadable,
    };
  }

  async recoverCommitted(): Promise<void> {
    await this.options.cleanupCatalogReads();
    const { entries } = await this.options.journals.list();
    for (const entry of entries) {
      try {
        await this.options.engine.finishCommitted(entry);
      } catch {
        // A missing volume or mismatched package remains available for explicit recovery.
      }
    }
  }

  async probe(id: string, root: string) {
    if (this.active !== undefined) return failure('busy');
    try {
      this.options.authorize();
      const space = await this.options.withSource(id, (source) => this.options.engine.probe(source, root));
      return { ok: true as const, ...space };
    } catch (error) {
      return refusal(error);
    }
  }

  async requirements(id: string): Promise<CloneRequirements> {
    try {
      this.options.authorize();
      return { ok: true, ...(await this.options.requirement(id)) };
    } catch (error) {
      return refusal(error);
    }
  }

  async start(id: string, root: string, name: string, credentials: CloneCredentials = { albums: [] }) {
    const grant = await this.authenticate(id, credentials);
    if (grant !== undefined && 'ok' in grant) return grant;
    return this.run(id, async (signal) => {
      const { entries } = await this.options.journals.list();
      if (entries.some((entry) => entry.sourceId === id)) return failure('conflict');
      const entry = await this.options.withSource(
        id,
        (source) => this.options.engine.start(source, root, name, signal, this.track(id), credentials),
        grant,
      );
      return { ok: true as const, id: entry.id };
    });
  }

  async resume(id: string, credentials: CloneCredentials = { albums: [] }) {
    try {
      this.options.authorize();
      const journal = await this.options.journals.load(id);
      if (journal === null) return failure('conflict');
      const grant = await this.authenticate(journal.sourceId, credentials);
      if (grant !== undefined && 'ok' in grant) return grant;
      return await this.run(journal.sourceId, async (signal) => {
        try {
          const entry = await this.options.withSource(
            journal.sourceId,
            (source) => this.options.engine.resume(journal, source, signal, this.track(journal.sourceId), credentials),
            grant,
          );
          return { ok: true as const, id: entry.id };
        } catch (error) {
          if (signal.aborted) await this.discardCancelled(journal);
          throw error;
        }
      });
    } catch (error) {
      return refusal(error);
    }
  }

  async discard(id: string) {
    try {
      this.options.authorize();
      const journal = await this.options.journals.load(id);
      if (journal === null) return { ok: true as const };
      return await this.run(journal.sourceId, async () => {
        await this.options.engine.discard(journal);
        return { ok: true as const };
      });
    } catch (error) {
      return refusal(error);
    }
  }

  private async authenticate(id: string, credentials: CloneCredentials): Promise<CloneOwnerGrant | ReturnType<typeof failure> | undefined> {
    if (this.active !== undefined) return failure('busy');
    try {
      this.options.authorize();
      if (credentials.appLock === undefined) return undefined;
      // Authorization can legitimately lock the app on a failed attempt.
      // Do it before installing a clone operation that teardown would await.
      return (await this.options.authorizeSource(id, credentials.appLock.sourcePassword)) ?? failure('source-authorization');
    } catch (error) {
      return refusal(error);
    }
  }

  private async discardCancelled(journal: CloneJournal): Promise<void> {
    const current = await this.options.journals.load(journal.id);
    if (current !== null) await this.options.engine.discard(current);
  }

  private track(sourceId: string): (copied: number, total: number) => void {
    return (copied, total) => {
      this.progress = { sourceId, copied, total };
    };
  }

  cancel(id: string): boolean {
    this.options.authorize();
    if (this.active?.id !== id) return false;
    this.active.controller.abort();
    return true;
  }

  async cancelAndDrain(): Promise<void> {
    const operation = this.active;
    operation?.controller.abort();
    await operation?.settled;
  }

  private async run<T>(id: string, work: (signal: AbortSignal) => Promise<T>): Promise<T | ReturnType<typeof failure>> {
    if (this.active !== undefined) return failure('busy');
    try {
      this.options.authorize();
    } catch (error) {
      return refusal(error);
    }
    const controller = new AbortController();
    const settled = Promise.resolve()
      .then(() => work(controller.signal))
      .catch((error: unknown) => refusal(error, controller.signal));
    this.active = { id, controller, settled };
    this.options.setBusy(true);
    try {
      return await settled;
    } finally {
      this.active = undefined;
      this.progress = null;
      this.options.setBusy(false);
    }
  }
}
