import type { CloneFailure, CloneStatus } from '../../shared/library/clone.js';
import { CustodyResolutionError } from '../backup/custody-handle.js';
import { CloneCatalogError } from './clone-catalog.js';
import { CloneTransferError, type CloneEngine, type CloneSource } from './clone-engine.js';
import type { CloneJournal, CloneJournalStore } from './clone-journal.js';
import { CloneOriginalError } from './clone-originals.js';

export class CloneSourceCustodyError extends Error {
  override readonly name = 'CloneSourceCustodyError';
}

interface CloneRuntimeOptions {
  readonly engine: CloneEngine;
  readonly journals: CloneJournalStore;
  readonly authorize: () => void;
  readonly withSource: <T>(id: string, use: (source: CloneSource) => Promise<T>) => Promise<T>;
  readonly setBusy: (busy: boolean) => void;
  readonly enabled: boolean;
}

function failure(reason: CloneFailure): { readonly ok: false; readonly reason: CloneFailure } {
  return { ok: false, reason };
}

function refusal(error: unknown, signal?: AbortSignal): ReturnType<typeof failure> {
  if (signal?.aborted === true) return failure('cancelled');
  if (error instanceof CloneTransferError) return failure(error.reason);
  if (
    error instanceof CloneCatalogError ||
    error instanceof CloneSourceCustodyError ||
    error instanceof CloneOriginalError ||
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
    if (!this.options.enabled) return { enabled: false, pending: [], unreadable: 0, progress: null };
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
    if (!this.options.enabled) return;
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
    if (!this.options.enabled) return failure('disabled');
    if (this.active !== undefined) return failure('busy');
    try {
      this.options.authorize();
      const space = await this.options.withSource(id, (source) => this.options.engine.probe(source, root));
      return { ok: true as const, ...space };
    } catch (error) {
      return refusal(error);
    }
  }

  start(id: string, root: string, name: string) {
    return this.run(id, async (signal) => {
      const { entries } = await this.options.journals.list();
      if (entries.some((entry) => entry.sourceId === id)) return failure('conflict');
      const entry = await this.options.withSource(id, (source) => this.options.engine.start(source, root, name, signal, this.track(id)));
      return { ok: true as const, id: entry.id };
    });
  }

  async resume(id: string) {
    if (!this.options.enabled) return failure('disabled');
    try {
      this.options.authorize();
      const journal = await this.options.journals.load(id);
      if (journal === null) return failure('conflict');
      return await this.run(journal.sourceId, async (signal) => {
        try {
          const entry = await this.options.withSource(journal.sourceId, (source) =>
            this.options.engine.resume(journal, source, signal, this.track(journal.sourceId)),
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
    if (!this.options.enabled) return failure('disabled');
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

  private async discardCancelled(journal: CloneJournal): Promise<void> {
    if ((await this.options.journals.load(journal.id)) !== null) await this.options.engine.discard(journal);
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
    if (!this.options.enabled) return failure('disabled');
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
