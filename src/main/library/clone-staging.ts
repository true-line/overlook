import { lstatSync, readFileSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type Database from 'better-sqlite3-multiple-ciphers';

import { BlobStore } from '../blobs/blob-store.js';
import type { StorageProvider } from '../backup/provider.js';
import { hasAppLockDiskEvidence } from '../crypto/app-lock-credentials.js';
import { KeyStore, type SafeStorageLike } from '../crypto/keystore.js';
import { openLibraryDatabase, openLibraryDatabaseReadOnly, verifyLibraryDatabaseReadOnly } from '../db/database.js';
import { SidecarRepository, type SidecarRecord } from '../db/sidecar-repository.js';
import { recoverLibrarySettings, type LibrarySettings } from '../../shared/settings/settings.js';
import { ulid } from '../import/ulid.js';
import { sidecarOwnerOf } from '../../shared/library/sidecar-files.js';
import { CloneCatalogError, assertOrdinaryCloneCatalog, cloneOriginals, stageCloneCatalog } from './clone-catalog.js';
import { CloneOriginalError, stageCloneOriginals, type CloneOriginalStage, type CloneOriginalSource } from './clone-originals.js';
import { readStoredLibraryId } from './library-id.js';

export const CLONE_STAGED_CATALOG = 'clone-catalog.db';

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
  readonly signal?: AbortSignal | undefined;
  readonly progress?: ((copied: number, total: number) => void) | undefined;
  /** Exclusively reserved and journal-owned by the clone engine. */
  readonly reservation?: { readonly libraryId: string; readonly directory: string };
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
export async function assertOrdinaryCloneSource(source: OrdinaryCloneStagingOptions['source'], destinationParent: string): Promise<string> {
  const sourceDir = await realpath(source.dataDir);
  const parent = await realpath(destinationParent);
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
  return sourceId;
}

function readCloneSettings(sourceDir: string): LibrarySettings | undefined {
  const settingsPath = path.join(sourceDir, 'settings.json');
  let raw: string;
  try {
    if (!lstatSync(settingsPath).isFile()) throw new CloneCatalogError('The source settings are not a regular file.');
    raw = readFileSync(settingsPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  return recoverLibrarySettings(JSON.parse(raw) as unknown);
}

export async function stageOrdinaryLibraryClone(
  options: OrdinaryCloneStagingOptions,
): Promise<{ readonly libraryId: string; readonly stagingDir: string; readonly catalogPath: string }> {
  const { source, signal, reservation } = options;
  signal?.throwIfAborted();
  const parent = await realpath(options.destinationParent);
  const sourceId = await assertOrdinaryCloneSource(source, parent);

  const libraryId = reservation?.libraryId ?? ulid();
  const stagingDir = reservation?.directory ?? (await mkdtemp(path.join(parent, '.overlook-clone-')));
  // The Add Existing and document-open flows look for library.db. Keep
  // staging inert even if the process stops before this function can clean up.
  const catalogPath = path.join(stagingDir, CLONE_STAGED_CATALOG);
  try {
    const settings = readCloneSettings(source.dataDir);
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
        await stageCloneOriginals(originals, { ...source, libraryId: sourceId }, clone, signal, options.progress);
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
    if (settings !== undefined) {
      await writeFile(path.join(stagingDir, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    }
    signal?.throwIfAborted();
    return { libraryId, stagingDir, catalogPath };
  } catch (error) {
    if (reservation === undefined) await rm(stagingDir, { recursive: true, force: true });
    throw error;
  }
}

/** Revalidate a journal-owned package before registration, including after a restart. */
export async function verifyClonePackage(
  directory: string,
  catalogName: string,
  safeStorage: SafeStorageLike,
  signal?: AbortSignal,
): Promise<number> {
  if (hasAppLockDiskEvidence(directory)) throw new CloneCatalogError('Staged clone custody changed.');
  const keys = KeyStore.open({ dataDir: directory, safeStorage, readonly: true, recordMasterBackup: false });
  try {
    const resolveKey = keys.resolver();
    const dbKey = resolveKey(1);
    if (dbKey === undefined) throw new CloneCatalogError('The staged catalog key is missing.');
    const db = openLibraryDatabaseReadOnly({ path: path.join(directory, catalogName), dbKey });
    try {
      assertOrdinaryCloneCatalog(db);
      const blobs = new BlobStore({ dataDir: directory });
      const originals = cloneOriginals(db);
      const verified = new Set<string>();
      for (const original of originals) {
        signal?.throwIfAborted();
        if (verified.has(original.contentHash)) continue;
        if (!(await blobs.verifyOriginal(original.contentHash, resolveKey, original.ownerId, signal))) {
          throw new CloneOriginalError('A staged original failed verification.');
        }
        verified.add(original.contentHash);
      }
      for (const sidecar of new SidecarRepository(db).allRows()) {
        signal?.throwIfAborted();
        if (!(await blobs.verifySidecar(sidecarOwnerOf(sidecar), sidecar.contentHash, resolveKey))) {
          throw new CloneOriginalError('A staged companion failed verification.');
        }
      }
      return originals.length;
    } finally {
      db.close();
    }
  } finally {
    keys.close();
  }
}
