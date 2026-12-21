import { mkdtemp, realpath, rm } from 'node:fs/promises';
import path from 'node:path';

import type Database from 'better-sqlite3-multiple-ciphers';

import { BlobStore } from '../blobs/blob-store.js';
import type { StorageProvider } from '../backup/provider.js';
import { hasAppLockDiskEvidence } from '../crypto/app-lock-credentials.js';
import { KeyStore, type SafeStorageLike } from '../crypto/keystore.js';
import { openLibraryDatabase, verifyLibraryDatabaseReadOnly } from '../db/database.js';
import type { SidecarRecord } from '../db/sidecar-repository.js';
import { ulid } from '../import/ulid.js';
import { sidecarOwnerOf } from '../../shared/library/sidecar-files.js';
import { CloneCatalogError, assertOrdinaryCloneCatalog, stageCloneCatalog } from './clone-catalog.js';
import { CloneOriginalError, stageCloneOriginals, type CloneOriginalStage, type CloneOriginalSource } from './clone-originals.js';
import { readStoredLibraryId } from './library-id.js';

export interface OrdinaryCloneStagingOptions {
  readonly source: {
    readonly dataDir: string;
    readonly db: Database.Database;
    readonly blobs: CloneOriginalSource['blobs'] & Pick<BlobStore, 'getSidecarStream'>;
    readonly resolveKey: CloneOriginalSource['resolveKey'];
    readonly provider: (providerId: string) => StorageProvider | undefined;
  };
  readonly destinationParent: string;
  readonly safeStorage: SafeStorageLike;
  readonly signal?: AbortSignal;
}

async function stageCloneSidecars(
  sidecars: readonly SidecarRecord[],
  source: OrdinaryCloneStagingOptions['source'],
  clone: CloneOriginalStage & { blobs: BlobStore },
  signal?: AbortSignal,
): Promise<void> {
  const completed = new Map<string, number>();
  for (const sidecar of sidecars) {
    signal?.throwIfAborted();
    const owner = sidecarOwnerOf(sidecar);
    const identity = JSON.stringify([owner, sidecar.contentHash]);
    const bytes = completed.get(identity);
    if (bytes !== undefined) {
      if (bytes !== sidecar.bytes) throw new CloneOriginalError('Shared companion has an inconsistent size.');
      continue;
    }
    const stream = source.blobs.getSidecarStream(owner, sidecar.contentHash, source.resolveKey, signal);
    const stored = await clone.blobs.putSidecar(stream, clone.writeKey, owner);
    if (
      stored.contentHash !== sidecar.contentHash ||
      stored.bytes !== sidecar.bytes ||
      stored.keyId !== clone.writeKey.id ||
      !(await clone.blobs.verifySidecar(owner, sidecar.contentHash, clone.resolveKey))
    ) {
      throw new CloneOriginalError('An original companion could not be verified in the clone.');
    }
    completed.set(identity, sidecar.bytes);
  }
}

/** A main-process staging primitive for ordinary custody only. The caller
 * supplies the already-authorized source. This deliberately does not write an
 * identity file, create an OS master backup, or register the staged catalog. */
export async function stageOrdinaryLibraryClone(
  options: OrdinaryCloneStagingOptions,
): Promise<{ readonly libraryId: string; readonly stagingDir: string; readonly catalogPath: string }> {
  const { source, signal } = options;
  signal?.throwIfAborted();
  const sourceDir = await realpath(source.dataDir);
  const parent = await realpath(options.destinationParent);
  if ((await realpath(source.db.name)) !== (await realpath(path.join(sourceDir, 'library.db')))) {
    throw new CloneCatalogError('The authorized source catalog does not match the source library.');
  }
  const fromSource = path.relative(sourceDir, parent);
  if (fromSource === '' || (!path.isAbsolute(fromSource) && fromSource.split(path.sep)[0] !== '..')) {
    throw new CloneCatalogError('The clone destination must be outside the source library.');
  }
  const sourceId = readStoredLibraryId(sourceDir);
  if (sourceId === null || hasAppLockDiskEvidence(sourceDir)) {
    throw new CloneCatalogError('This staging path requires an ordinary, unlocked source with a verified library identity.');
  }
  assertOrdinaryCloneCatalog(source.db);

  const libraryId = ulid();
  const stagingDir = await mkdtemp(path.join(parent, '.overlook-clone-'));
  // The Add Existing and document-open flows look for library.db. Keep
  // staging inert even if the process stops before this function can clean up.
  const catalogPath = path.join(stagingDir, 'clone-catalog.db');
  try {
    const keys = KeyStore.open({ dataDir: stagingDir, safeStorage: options.safeStorage, recordMasterBackup: false });
    try {
      const writeKey = keys.currentKey();
      const key = keys.exportWrappedKeys().find((item) => item.id === writeKey.id);
      if (key === undefined) throw new CloneCatalogError('Fresh clone key custody is incomplete.');
      const catalog = { path: catalogPath, dbKey: writeKey.key };
      const db = openLibraryDatabase(catalog);
      try {
        const { originals, sidecars } = stageCloneCatalog(source.db, db, key);
        const blobs = new BlobStore({ dataDir: stagingDir });
        await blobs.init();
        const clone = { blobs, writeKey, resolveKey: keys.resolver() };
        await stageCloneOriginals(originals, { ...source, libraryId: sourceId }, clone, signal);
        await stageCloneSidecars(sidecars, source, clone, signal);
        signal?.throwIfAborted();
        db.pragma('wal_checkpoint(TRUNCATE)');
      } finally {
        db.close();
      }
      verifyLibraryDatabaseReadOnly(catalog);
    } finally {
      keys.close();
    }
    return { libraryId, stagingDir, catalogPath };
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true });
    throw error;
  }
}
