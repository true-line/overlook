import { rename, writeFile } from 'node:fs/promises';

import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';

import { probeKeyAgainstStore, readKeyFile } from './keyring-probe.js';
import { KeyringService } from './keyring-service.js';
import { ScopedMetadataService } from './scoped-metadata-service.js';
import type { KeyStore } from './keystore.js';
import { pickKeyFileDestination, pickRecoveryKeyPath } from './recovery-key-picker.js';
import type { BlobStore } from '../blobs/blob-store.js';
import { KeyringRepository } from '../db/keyring-repository.js';
import { PhotosRepository } from '../db/photos-repository.js';
import { ScopedMetadataRepository } from '../db/scoped-metadata-repository.js';

export interface KeyringFactoryOptions {
  readonly db: BetterSqlite3.Database;
  readonly libraryId: string;
  readonly keyStore: KeyStore;
  readonly blobStore: BlobStore;
  readonly harnessEnv: (name: string) => string | undefined;
  readonly schedulePreviewRepair: (contentHashes: readonly string[]) => void;
  readonly pendingCountChanged: (count: number) => void;
  /** Drops one photo's decrypted derivatives when its custody changes. */
  readonly invalidate: (photoId: string) => void;
  /** Tells the renderer which rows to refetch as locked or unlocked. */
  readonly libraryChanged: (event: { photoIds: string[]; membership: 'library' }) => void;
}

/** Composition-root wiring for the keyring (#517): registry, custody, the
 * blob-store probe and the file pickers over the open library's parts. The
 * registry is reconciled before the service is handed out, so the current
 * key's row exists ahead of the first import (#90) and absent keys read as
 * locked from the first query. */
export function createKeyringService(options: KeyringFactoryOptions): KeyringService {
  const repo = new KeyringRepository(options.db);
  options.keyStore.reserveKeyIdsThrough(repo.list().reduce((max, row) => Math.max(max, row.id), 0));
  const photos = new PhotosRepository(options.db);
  const scopedRepository = new ScopedMetadataRepository(options.db);
  const scoped = new ScopedMetadataService(options.libraryId, options.keyStore, repo, scopedRepository, options.db, photos);
  const custodyChanged = (photoIds: readonly string[]): void => {
    for (const id of photoIds) options.invalidate(id);
    options.libraryChanged({ photoIds: [...photoIds], membership: 'library' });
    options.pendingCountChanged(photos.pendingCount());
    const hashes = new Set<string>();
    for (const id of photoIds) {
      const photo = photos.get(id);
      if (photo !== undefined && !photo.locked) hashes.add(photo.contentHash);
    }
    if (hashes.size > 0) options.schedulePreviewRepair([...hashes]);
  };
  const service = new KeyringService({
    keyStore: () => options.keyStore,
    repo: () => repo,
    now: () => new Date().toISOString(),
    readKeyFile,
    writeFile: async (path, data) => {
      const temporary = `${path}.tmp`;
      await writeFile(temporary, data);
      await rename(temporary, path);
    },
    pickExportDestination: (name) => pickKeyFileDestination(options.harnessEnv('OVERLOOK_KEY_EXPORT_DESTINATION'), name),
    pickImportSource: () => pickRecoveryKeyPath(options.harnessEnv('OVERLOOK_KEY_IMPORT_SOURCE')),
    probe: async (keyId, key) => (await scoped.probe(keyId, key)) || probeKeyAgainstStore(options.db, options.blobStore, keyId, key),
    keyAvailabilityChanged: (keyId, present) => {
      scopedRepository.dropKey(keyId);
      if (present && scopedRepository.byKey(keyId).length > 0) {
        void scoped
          .refreshKey(keyId)
          .then(() => {
            const ids = repo.photoIds(keyId);
            if (ids.length > 0) custodyChanged(ids);
          })
          .catch(() => console.error('[overlook] scoped metadata refresh failed'));
      }
    },
    custodyChanged,
    audit: (line) => console.info(`[overlook] ${line}`),
  });
  service.reconcile();
  void scoped
    .refreshAll()
    .then((photoIds) => {
      if (photoIds.length > 0) custodyChanged(photoIds);
    })
    .catch(() => console.error('[overlook] scoped metadata refresh failed'));
  return service;
}

/** The IPC accessor: opening the library builds the service, so ensure it first. */
export function requireKeyringService(ensureLibrary: () => unknown, current: () => KeyringService | undefined): KeyringService {
  ensureLibrary();
  const service = current();
  if (service === undefined) throw new Error('the keyring is unavailable before the library opens');
  return service;
}
