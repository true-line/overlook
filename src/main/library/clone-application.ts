import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';

import { BlobStore } from '../blobs/blob-store.js';
import type { StorageProvider } from '../backup/provider.js';
import { hasAppLockDiskEvidence, type AnchorPolicy } from '../crypto/app-lock-credentials.js';
import { KeyStore, type SafeStorageLike } from '../crypto/keystore.js';
import { openLibraryDatabase, openLibraryDatabaseReadOnly, type OpenLibraryOptions } from '../db/database.js';
import { MIGRATIONS } from '../db/migrations.js';
import { queryGet } from '../db/sql.js';
import { syncDirectoryEntry, syncFileData } from '../filesystem/durability.js';
import { CloneEngine, type CloneSource } from './clone-engine.js';
import { CloneJournalStore, isClonePending } from './clone-journal.js';
import { CloneRuntime, CloneSourceCustodyError, type CloneOwnerGrant } from './clone-runtime.js';
import { defaultCloneAnchorStore, type CloneAnchorStore } from './clone-enrollment.js';
import { ProtectedAlbumRepository } from '../db/protected-album-repository.js';
import { assertCloneCatalog } from './clone-catalog.js';
import { acquireLibraryLock } from './library-lock.js';
import type { LibraryParts } from './library-parts.js';
import type { LibraryRegistryRuntime } from './library-registry-runtime.js';

interface CloneApplicationOptions {
  readonly fixture: boolean;
  readonly registryRuntime: LibraryRegistryRuntime;
  readonly safeStorage: SafeStorageLike;
  readonly current: () => { id: string; parts: LibraryParts | undefined; ordinary: boolean; lockPolicy?: AnchorPolicy | undefined };
  readonly authorize: () => void;
  readonly authorizeSource: (id: string, password: string) => Promise<CloneOwnerGrant | undefined>;
  readonly anchorStore?: CloneAnchorStore;
  readonly provider: (id: string) => StorageProvider | undefined;
  readonly setBusy: (busy: boolean) => void;
  readonly checkpoint?: ConstructorParameters<typeof CloneEngine>[0]['checkpoint'];
}

export function cloneFixtureEnabled(harnessEnv: (name: string) => string | undefined): boolean {
  return (
    harnessEnv('OVERLOOK_E2E') === '1' &&
    harnessEnv('OVERLOOK_E2E_CLONE') === '1' &&
    harnessEnv('OVERLOOK_APP_LOCK_TEST_ANCHOR') === '1' &&
    Boolean(harnessEnv('OVERLOOK_USER_DATA'))
  );
}

async function optionalCatalogFile(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

async function copyInactiveCatalog(catalog: string, target: string): Promise<void> {
  if (!(await lstat(catalog)).isFile()) throw new CloneSourceCustodyError('The source catalog is not a regular file.');
  const rollback = await optionalCatalogFile(`${catalog}-journal`);
  if (rollback !== undefined && (!rollback.isFile() || rollback.size > 0)) {
    throw new CloneSourceCustodyError('Open the source normally to recover its pending rollback journal.');
  }
  const wal = `${catalog}-wal`;
  const walFile = await optionalCatalogFile(wal);
  if (walFile !== undefined && !walFile.isFile()) throw new CloneSourceCustodyError('The source WAL is not a regular file.');
  await copyFile(catalog, target, constants.COPYFILE_FICLONE);
  if (walFile !== undefined && walFile.size > 0) await copyFile(wal, `${target}-wal`, constants.COPYFILE_FICLONE);
}

function openInactiveCloneCatalog(options: OpenLibraryOptions) {
  const readOnly = openLibraryDatabaseReadOnly(options);
  try {
    const version = queryGet<{ version: number | null }>(readOnly, 'SELECT max(version) AS version FROM schema_migrations')?.version;
    const current = MIGRATIONS.at(-1)?.version ?? 0;
    if (version == null || version < 1 || version > current) {
      throw new CloneSourceCustodyError('The source catalog version cannot be cloned.');
    }
    if (version === current) return readOnly;
  } catch (error) {
    readOnly.close();
    throw error;
  }
  readOnly.close();
  // Only an authenticated catalog with a migration history can be upgraded.
  // This path refers to the encrypted scratch copy, including its private WAL.
  return openLibraryDatabase(options);
}

export function createCloneApplication(options: CloneApplicationOptions): CloneRuntime {
  const registryPath = options.registryRuntime.registryPath();
  const journals = new CloneJournalStore(path.join(path.dirname(registryPath), 'clone-journals'));
  const catalogReads = path.join(path.dirname(registryPath), 'clone-catalog-reads');
  const anchorStore = options.anchorStore ?? defaultCloneAnchorStore;
  const engine = new CloneEngine({
    get registry() {
      return options.registryRuntime.getRegistry();
    },
    journals,
    safeStorage: options.safeStorage,
    anchorStore,
    ...(options.fixture && options.checkpoint !== undefined ? { checkpoint: options.checkpoint } : {}),
    syncRegistry: async () => {
      await syncFileData(registryPath);
      await syncDirectoryEntry(path.dirname(registryPath));
    },
  });

  async function withSource<T>(id: string, use: (source: CloneSource) => Promise<T>, grant?: CloneOwnerGrant): Promise<T> {
    const entry = options.registryRuntime.getRegistry().get(id);
    if (entry === undefined || isClonePending(entry.path)) {
      throw new CloneSourceCustodyError('Source custody cannot be transferred.');
    }
    const { path: dataDir } = entry;
    const current = options.current();
    if (current.id === id) {
      if ((!current.ordinary && current.lockPolicy === undefined) || current.parts === undefined)
        throw new CloneSourceCustodyError('Source is not open through its authorized library session.');
      const { db, blobStore, blobStoreReady, keyStore } = current.parts;
      await blobStoreReady;
      return use({
        dataDir,
        db,
        blobs: blobStore,
        resolveKey: keyStore.resolver(),
        provider: options.provider,
        lockPolicy: current.lockPolicy,
        ownerAuthorized: grant,
      });
    }
    const release = acquireLibraryLock(dataDir, `clone:${randomUUID()}`);
    try {
      const anchor = anchorStore(dataDir);
      if (hasAppLockDiskEvidence(dataDir) || (anchor.isAvailable() && anchor.read() !== null)) {
        throw new CloneSourceCustodyError('Source custody changed.');
      }
      const keys = KeyStore.open({ dataDir, safeStorage: options.safeStorage, readonly: true, recordMasterBackup: false });
      try {
        const resolveKey = keys.resolver();
        const dbKey = resolveKey(1);
        if (dbKey === undefined) throw new CloneSourceCustodyError('Source catalog key is missing.');
        // Even a read-only SQLite open can create or update WAL/shared-memory
        // files. With the source lock held, open a private encrypted snapshot
        // of the main database and WAL so SQLite touches only scratch files.
        const catalogPath = path.join(dataDir, 'library.db');
        await mkdir(catalogReads, { recursive: true, mode: 0o700 });
        const scratch = await mkdtemp(path.join(catalogReads, 'read-'));
        try {
          const snapshot = path.join(scratch, 'library.db');
          await copyInactiveCatalog(catalogPath, snapshot);
          const db = openInactiveCloneCatalog({ path: snapshot, dbKey });
          try {
            return await use({ dataDir, catalogPath, db, blobs: new BlobStore({ dataDir }), resolveKey, provider: options.provider });
          } finally {
            db.close();
          }
        } finally {
          await rm(scratch, { recursive: true, force: true });
        }
      } finally {
        keys.close();
      }
    } finally {
      release();
    }
  }

  return new CloneRuntime({
    engine,
    journals,
    authorize: options.authorize,
    cleanupCatalogReads: async () => {
      try {
        await rm(catalogReads, { recursive: true, force: true });
      } catch {
        console.error('[overlook] Could not clean interrupted clone catalog reads.');
      }
    },
    authorizeSource: options.authorizeSource,
    requirement: async (id) => {
      const entry = options.registryRuntime.getRegistry().get(id);
      const current = options.current();
      if (entry === undefined) throw new CloneSourceCustodyError('Source is unavailable.');
      if (current.id !== id && hasAppLockDiskEvidence(entry.path)) {
        return { appLock: 'open-and-unlock', albums: [] };
      }
      return withSource(id, (source) => {
        assertCloneCatalog(source.db, true);
        const albums = new ProtectedAlbumRepository(source.db, id).listOpaque().map(({ albumId }) => albumId);
        return Promise.resolve({ appLock: source.lockPolicy === undefined ? ('ordinary' as const) : ('authorize' as const), albums });
      });
    },
    withSource,
    setBusy: options.setBusy,
  });
}
