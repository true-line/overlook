import { Readable } from 'node:stream';

import { libraryIdSchema } from '../../shared/library/registry.js';
import { createActiveProvider } from './active-provider.js';
import { CloudObjectStore } from './cloud-object-store.js';
import { CloudPublication, type CloudHead } from './cloud-publication.js';
import { cloudDigest, type CloudBundle } from './cloud-sync-format.js';
import { ProviderError, type StorageProvider } from './provider.js';

/** Pin recovery to one committed bundle and its matching wrapped-key set.
 * Another device may publish while restore is reading; this view stays stable. */
export function cloudBundleProvider(provider: StorageProvider, head: CloudHead, bundle: CloudBundle): StorageProvider {
  const forward = createActiveProvider({ registry: { get: () => provider }, activeId: () => provider.id, defaultId: () => provider.id });
  const objects = new CloudObjectStore({
    provider,
    objects: bundle.objects,
    save: () => {
      throw new Error('Recovery cannot mutate cloud bindings.');
    },
    signal: () => AbortSignal.abort(),
  });
  const manifestPath = `manifest/gen-${String(head.generation)}.ovlk`;
  const records = new Map([
    ['recovery/bootstrap.ovrb', Buffer.from(bundle.bootstrap, 'base64')],
    [manifestPath, Buffer.from(bundle.manifest, 'base64')],
  ]);
  const refuse = (): Promise<never> =>
    Promise.reject(new ProviderError('A selected recovery version is immutable.', 'corrupt', 'object', true));
  const view: StorageProvider = {
    ...forward,
    libraryId: head.libraryId,
    copyIfAbsent: undefined,
    forLibrary: (id) => (id === head.libraryId ? view : provider.forLibrary(id)),
    put: refuse,
    delete: refuse,
    getStream: (path, signal) => {
      signal?.throwIfAborted();
      const record = records.get(path);
      return record === undefined ? objects.getStream(path, signal) : Promise.resolve(Readable.from([record]));
    },
    probe: (path, signal) => {
      signal?.throwIfAborted();
      const record = records.get(path);
      return record === undefined ? objects.probe(path, signal) : Promise.resolve({ bytes: record.length });
    },
    verify: (path) => {
      const record = records.get(path);
      return record === undefined ? objects.verify(path) : Promise.resolve({ sha256: cloudDigest(record), bytes: record.length });
    },
    list: async (prefix, signal) => {
      signal?.throwIfAborted();
      return [
        ...[...records]
          .filter(([path]) => prefix === '.' || path.startsWith(`${prefix}/`))
          .map(([path, record]) => ({ path, bytes: record.length })),
        ...(await objects.list(prefix, signal)),
      ];
    },
  };
  return view;
}

export async function cloudRecoveryView(provider: StorageProvider, masterKey: Buffer, signal?: AbortSignal): Promise<StorageProvider> {
  const library = libraryIdSchema.safeParse(provider.libraryId);
  if (!library.success) return provider;
  const identity = await provider.accountIdentity(signal);
  const publication = new CloudPublication({
    provider,
    libraryId: library.data,
    accountId: identity.accountId,
    masterKey: () => Buffer.from(masterKey),
    loadIntent: () => null,
    saveIntent: () => {
      throw new Error('Recovery cannot publish.');
    },
  });
  const head = await publication.head(signal);
  return head === null ? provider : cloudBundleProvider(provider, head, await publication.bundle(head, signal));
}

/** Every candidate carries its own bootstrap and object map. A damaged
 * newest payload does not erase the authenticated previous receipt. Auth,
 * network and cancellation errors never authorize a stale fallback. */
export async function cloudRecoveryVersions(
  provider: StorageProvider,
  masterKey: Buffer,
  signal?: AbortSignal,
): Promise<{
  readonly newestGeneration: number;
  readonly versions: readonly { readonly head: CloudHead; readonly bundle: CloudBundle; readonly provider: StorageProvider }[];
} | null> {
  const library = libraryIdSchema.safeParse(provider.libraryId);
  if (!library.success) return null;
  const identity = await provider.accountIdentity(signal);
  const publication = new CloudPublication({
    provider,
    libraryId: library.data,
    accountId: identity.accountId,
    masterKey: () => Buffer.from(masterKey),
    loadIntent: () => null,
    saveIntent: () => {
      throw new Error('Recovery cannot publish.');
    },
  });
  const head = await publication.head(signal);
  if (head === null) return null;
  const pending = new Map<number, string>([[head.generation, head.fingerprint]]);
  if (head.parent !== null) pending.set(head.generation - 1, head.parent);
  const seen = new Set<number>();
  const versions: Array<{ head: CloudHead; bundle: CloudBundle; provider: StorageProvider }> = [];
  while (pending.size > 0) {
    signal?.throwIfAborted();
    let generation = -1;
    for (const candidate of pending.keys()) generation = Math.max(generation, candidate);
    const fingerprint = pending.get(generation);
    pending.delete(generation);
    if (fingerprint === undefined || seen.has(generation)) continue;
    seen.add(generation);
    try {
      const receipt = generation === head.generation ? head : await publication.version({ generation, fingerprint }, signal);
      const bundle = await publication.bundle(receipt, signal);
      // Only the newest readable bundle defines retained device frontiers.
      // Recursively following every historical frontier would retain history
      // forever and probe deliberately collected payloads.
      if (versions.length === 0)
        for (const ref of Object.values(bundle.devices)) {
          const known = pending.get(ref.generation);
          if (ref.generation >= receipt.generation || (known !== undefined && known !== ref.fingerprint))
            throw new ProviderError('Cloud recovery frontiers are invalid.', 'corrupt');
          if (!seen.has(ref.generation)) pending.set(ref.generation, ref.fingerprint);
        }
      versions.push({ head: receipt, bundle, provider: cloudBundleProvider(provider, receipt, bundle) });
    } catch (error) {
      if (!(error instanceof ProviderError) || !['corrupt', 'not-found'].includes(error.kind)) throw error;
    }
  }
  if (versions.length === 0) throw new ProviderError('No retained cloud recovery bundle could be read.', 'corrupt');
  return { newestGeneration: head.generation, versions };
}
