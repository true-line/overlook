import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';

import { BlobStore } from '../blobs/blob-store.js';
import { KeyringRepository } from '../db/keyring-repository.js';
import { PhotosRepository } from '../db/photos-repository.js';

/** One production storage resolver for ordinary and independently keyed originals. */
export function openLibraryBlobStore(db: BetterSqlite3.Database, dataDir: string): { store: BlobStore; ready: Promise<void> } {
  const keys = new KeyringRepository(db);
  const photos = new PhotosRepository(db);
  const store = new BlobStore({
    dataDir,
    keyIdForReference: (reference) => keys.byRef(reference.keyRef, reference.version)?.id,
    scopedRefForPhoto: (photoId) => photos.scopedOriginalRef(photoId),
  });
  return { store, ready: store.init() };
}
