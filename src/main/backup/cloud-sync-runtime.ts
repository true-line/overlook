import { addAbortSignal, type Readable } from 'node:stream';
import { createActiveProvider } from './active-provider.js';
import type { BackupEngineDeps } from './backup-engine.js';
import { CloudHeadConflict } from './cloud-publication.js';
import { StaleCloudReview } from './cloud-reconciler.js';
import type { CloudObjectStore } from './cloud-object-store.js';
import type { CloudSyncCoordinator } from './cloud-sync-coordinator.js';
import { ProviderError, raceWithAbort, type StorageProvider } from './provider.js';

export interface CloudRuntimeContext {
  readonly accountId: string;
  readonly objects: CloudObjectStore;
  readonly ensureWritable?: (signal: AbortSignal) => Promise<void>;
  readonly coordinator: Pick<CloudSyncCoordinator, 'beforeRun' | 'publish'>;
  readonly versioned: () => boolean;
  readonly remove: (logical: string, signal: AbortSignal) => Promise<void>;
  readonly collect?: (signal: AbortSignal) => Promise<void>;
}

/** Library-scoped IO and lifecycle owner. Its facade reads the device's pinned
 * bindings; observing a newer remote head never silently changes local AAD or
 * decryption handles. Foreign library discovery stays on the raw adapter. */
export class CloudSyncRuntime {
  private readonly lifecycle = new AbortController();
  private readonly pending = new Set<Promise<unknown>>();
  private currentSignal: AbortSignal = this.lifecycle.signal;
  private mutations: Promise<void> = Promise.resolve();
  private mutate<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    const operation = this.mutations.then(() => {
      signal.throwIfAborted();
      this.admit();
      return work();
    });
    this.mutations = operation.then(
      () => undefined,
      () => undefined,
    );
    return raceWithAbort(operation, signal);
  }
  private raw: StorageProvider | undefined;
  private context: CloudRuntimeContext | undefined;
  private initializing: Promise<CloudRuntimeContext> | undefined;
  constructor(
    private readonly options: {
      readonly libraryId: string;
      readonly admit: () => void;
      readonly accountId: () => string | null;
      readonly createContext: (
        provider: StorageProvider,
        signal: AbortSignal,
        uploadSignal: () => AbortSignal,
        admit: () => void,
      ) => Promise<CloudRuntimeContext>;
    },
  ) {}

  private admit(): void {
    this.lifecycle.signal.throwIfAborted();
    this.options.admit();
  }
  private async getContext(signal: AbortSignal): Promise<CloudRuntimeContext> {
    this.admit();
    signal.throwIfAborted();
    const raw = this.raw;
    if (raw === undefined) throw new Error('Cloud sync provider was not registered.');
    const selected = this.options.accountId();
    if (this.context !== undefined && this.context.accountId === selected) return this.context;
    if (selected === null) throw new ProviderError('Cloud account identity is unavailable.', 'auth', 'provider', true);
    this.context = undefined;
    this.initializing ??= this.options.createContext(
      raw,
      signal,
      () => this.currentSignal,
      () => {
        this.admit();
        if (this.options.accountId() !== selected) throw new ProviderError('Cloud provider account changed.', 'auth', 'provider', true);
      },
    );
    const pending = this.initializing;
    try {
      const context = await pending;
      this.admit();
      signal.throwIfAborted();
      if (this.options.accountId() !== context.accountId)
        throw new ProviderError('Cloud provider account changed.', 'auth', 'provider', true);
      this.context = context;
      return context;
    } finally {
      if (this.initializing === pending) this.initializing = undefined;
    }
  }
  private track<T>(work: (signal: AbortSignal) => Promise<T>, caller?: AbortSignal): Promise<T> {
    const signal = caller === undefined ? this.lifecycle.signal : AbortSignal.any([caller, this.lifecycle.signal]);
    const operation = Promise.resolve().then(() => {
      this.admit();
      signal.throwIfAborted();
      return work(signal);
    });
    this.pending.add(operation);
    const remove = (): void => {
      this.pending.delete(operation);
    };
    void operation.then(remove, remove);
    return operation;
  }
  wrap(provider: StorageProvider): StorageProvider {
    if (provider.libraryId !== this.options.libraryId) throw new Error('Cloud sync provider has the wrong library scope.');
    this.raw = provider;
    const forward = createActiveProvider({ registry: { get: () => provider }, activeId: () => provider.id, defaultId: () => provider.id });
    const data = (path: string): boolean => /^(?:blobs|sidecars|protected)\//u.test(path);
    const facade: StorageProvider = {
      ...forward,
      copyIfAbsent: undefined,
      forLibrary: (id) => (id === this.options.libraryId ? facade : provider.forLibrary(id)),
      put: (logical: string, source: Readable, caller?: AbortSignal) => {
        const ignore = (): void => undefined;
        source.on('error', ignore);
        source.once('close', () => source.removeListener('error', ignore));
        return this.track((signal) => {
          addAbortSignal(signal, source);
          return this.mutate(signal, async () => {
            if (!data(logical))
              throw new ProviderError('Cloud library publication requires its versioned main-process path.', 'corrupt', 'object', true);
            this.currentSignal = signal;
            const context = await this.getContext(signal);
            await context.ensureWritable?.(signal);
            return context.objects.put(logical, source);
          });
        }, caller).finally(() => source.destroy());
      },
      getStream: (logical, signal) =>
        this.track(async (scope) => {
          if (!data(logical)) return addAbortSignal(scope, await provider.getStream(logical, scope));
          const context = await this.getContext(scope);
          const stream =
            context.objects.lookup(logical) === undefined && !context.versioned()
              ? await provider.getStream(logical, scope)
              : await context.objects.getStream(logical, scope);
          return addAbortSignal(scope, stream);
        }, signal),
      probe: (logical, signal) =>
        this.track(async (scope) => {
          if (!data(logical)) return provider.probe(logical, scope);
          const context = await this.getContext(scope);
          return context.objects.lookup(logical) === undefined && !context.versioned()
            ? provider.probe(logical, scope)
            : context.objects.probe(logical, scope);
        }, signal),
      list: (prefix, signal) =>
        this.track(async (scope) => {
          if (!data(`${prefix}/`)) return provider.list(prefix, scope);
          const context = await this.getContext(scope);
          return !context.versioned() && !context.objects.hasBindings()
            ? provider.list(prefix, scope)
            : context.objects.list(prefix, scope);
        }, signal),
      verify: (logical, caller) =>
        this.track(async (scope) => {
          if (!data(logical)) return raceWithAbort(provider.verify(logical, scope), scope);
          const context = await this.getContext(scope);
          return context.objects.lookup(logical) === undefined && !context.versioned()
            ? raceWithAbort(provider.verify(logical, scope), scope)
            : raceWithAbort(context.objects.verify(logical, scope), scope);
        }, caller),
      delete: (logical) =>
        this.track((scope) =>
          this.mutate(scope, async () => {
            if (!data(logical))
              throw new ProviderError('Cloud version fencing records cannot be removed by an object cleanup.', 'corrupt', 'object', true);
            await (await this.getContext(scope)).remove(logical, scope);
          }),
        ),
    };
    return facade;
  }
  hooks(activeProviderId: () => string): NonNullable<BackupEngineDeps['cloudSync']> {
    return {
      active: () => this.raw !== undefined && activeProviderId() === this.raw.id,
      beforeRun: (interactive, signal) =>
        this.track(
          (scope) =>
            this.mutate(scope, async () => {
              this.currentSignal = scope;
              try {
                return await (await this.getContext(scope)).coordinator.beforeRun(interactive, scope);
              } catch (error) {
                if (error instanceof CloudHeadConflict || error instanceof StaleCloudReview) return 'conflict';
                throw error;
              }
            }),
          signal,
        ),
      publish: (manifest, signal) =>
        this.track(
          (scope) =>
            this.mutate(scope, async () => {
              this.currentSignal = scope;
              await (await this.getContext(scope)).coordinator.publish(manifest, scope);
            }),
          signal,
        ),
      collect: (signal) =>
        this.track(
          (scope) =>
            this.mutate(scope, async () => {
              await (await this.getContext(scope)).collect?.(scope);
            }),
          signal,
        ),
    };
  }
  async close(): Promise<void> {
    this.lifecycle.abort();
    await Promise.allSettled([...this.pending, this.mutations]);
    this.context = undefined;
  }
}
