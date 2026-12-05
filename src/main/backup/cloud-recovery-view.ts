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
    list: (prefix, signal) => {
      signal?.throwIfAborted();
      return Promise.resolve([
        ...[...records]
          .filter(([path]) => prefix === '.' || path.startsWith(`${prefix}/`))
          .map(([path, record]) => ({ path, bytes: record.length })),
        ...(prefix === '.'
          ? Object.entries(bundle.objects).map(([path, record]) => ({ path, bytes: record.bytes }))
          : objects.list(prefix)),
      ]);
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
