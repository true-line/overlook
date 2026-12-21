import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { BlobStore } from '../blobs/blob-store.js';
import type { StorageProvider } from '../backup/provider.js';
import { hasAppLockDiskEvidence } from '../crypto/app-lock-credentials.js';
import { KeyStore, type SafeStorageLike } from '../crypto/keystore.js';
import { openLibraryDatabaseReadOnly } from '../db/database.js';
import { syncDirectoryEntry, syncFileData } from '../filesystem/durability.js';
import { CloneEngine, type CloneSource } from './clone-engine.js';
import { CloneJournalStore, isClonePending } from './clone-journal.js';
import { CloneRuntime, CloneSourceCustodyError } from './clone-runtime.js';
import { acquireLibraryLock } from './library-lock.js';
import type { LibraryParts } from './library-parts.js';
import type { LibraryRegistryRuntime } from './library-registry-runtime.js';

interface CloneApplicationOptions {
  readonly fixture: boolean;
  readonly fixtureAnchorPath: string;
  readonly registryRuntime: LibraryRegistryRuntime;
  readonly safeStorage: SafeStorageLike;
  readonly current: () => { id: string; parts: LibraryParts | undefined; ordinary: boolean };
  readonly authorize: () => void;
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

/** This wiring is admitted only in a separate unpackaged fixture profile.
 * Locked and protected custody need their own approved activation path before
 * the end-user command can be enabled. */
export function createFixtureCloneApplication(options: CloneApplicationOptions): CloneRuntime {
  const registryPath = options.registryRuntime.registryPath();
  const journals = new CloneJournalStore(path.join(path.dirname(registryPath), 'clone-journals'));
  const engine = new CloneEngine({
    get registry() {
      return options.registryRuntime.getRegistry();
    },
    journals,
    safeStorage: options.safeStorage,
    ...(options.fixture && options.checkpoint !== undefined ? { checkpoint: options.checkpoint } : {}),
    syncRegistry: async () => {
      await syncFileData(registryPath);
      await syncDirectoryEntry(path.dirname(registryPath));
    },
  });

  async function withSource<T>(id: string, use: (source: CloneSource) => Promise<T>): Promise<T> {
    const entry = options.registryRuntime.getRegistry().get(id);
    if (entry === undefined || isClonePending(entry.path) || hasAppLockDiskEvidence(entry.path)) {
      throw new CloneSourceCustodyError('Source custody cannot be transferred.');
    }
    const { path: dataDir } = entry;
    const current = options.current();
    const provider = (providerId: string) => (providerId === 'mock' ? options.provider(providerId) : undefined);
    if (current.id === id) {
      if (!current.ordinary || current.parts === undefined)
        throw new CloneSourceCustodyError('Source is not an authorized ordinary library.');
      const { db, blobStore, blobStoreReady, keyStore } = current.parts;
      await blobStoreReady;
      return use({ dataDir, db, blobs: blobStore, resolveKey: keyStore.resolver(), provider });
    }
    // The fixture's anchor is shared by the fixture profile. Even an orphan
    // or unreadable anchor counts as custody evidence for inactive sources.
    if (existsSync(options.fixtureAnchorPath)) throw new CloneSourceCustodyError('Source custody requires app-lock authorization.');
    const release = acquireLibraryLock(dataDir, `clone:${randomUUID()}`);
    try {
      if (hasAppLockDiskEvidence(dataDir) || existsSync(options.fixtureAnchorPath))
        throw new CloneSourceCustodyError('Source custody changed.');
      const keys = KeyStore.open({ dataDir, safeStorage: options.safeStorage, readonly: true, recordMasterBackup: false });
      try {
        const resolveKey = keys.resolver();
        const dbKey = resolveKey(1);
        if (dbKey === undefined) throw new CloneSourceCustodyError('Source catalog key is missing.');
        const db = openLibraryDatabaseReadOnly({ path: path.join(dataDir, 'library.db'), dbKey });
        try {
          return await use({ dataDir, db, blobs: new BlobStore({ dataDir }), resolveKey, provider });
        } finally {
          db.close();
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
    withSource,
    setBusy: options.setBusy,
    enabled: options.fixture,
  });
}
