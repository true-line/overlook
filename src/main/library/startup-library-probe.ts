import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';

import { AppLockCredentialStore, type CredentialAnchorStore } from '../crypto/app-lock-credentials.js';
import { LibraryCredentialAnchorStore } from '../crypto/library-credential-anchor.js';
import { KeyStore, probeMasterUnwrap, type SafeStorageLike } from '../crypto/keystore.js';
import { verifyLibraryDatabaseReadOnly } from '../db/database.js';
import { acquireLibraryLock } from './library-lock.js';
import { isClonePending } from './clone-journal.js';

/** No selection is persisted until existing custody opens the catalog, or the
 * normal app-lock/key-custody boundary can present its legitimate recovery UI. */
export function verifyStartupLibrary(
  directory: string,
  safeStorage: SafeStorageLike,
  options: { anchorStore?: CredentialAnchorStore } = {},
): void {
  if (isClonePending(directory)) throw new Error('This clone has not finished registration.');
  const release = acquireLibraryLock(directory, `startup-probe:${randomUUID()}`);
  let keyStore: KeyStore | undefined;
  try {
    const credentials = new AppLockCredentialStore({
      dataDir: directory,
      safeStorage,
      anchorStore: options.anchorStore ?? new LibraryCredentialAnchorStore({ dataDir: directory }),
    });
    if (credentials.status().state !== 'unconfigured') return;
    const masterPath = path.join(directory, 'master.key');
    const keysPath = path.join(directory, 'keys.json');
    if (!existsSync(keysPath)) throw new Error('Existing library custody is missing.');
    // Restores without a device-wrapped master must still reach the existing
    // recovery-key import screen. This probe must not mint replacement custody.
    if (!existsSync(masterPath) || probeMasterUnwrap(safeStorage, directory) !== 'ok') return;
    keyStore = KeyStore.open({ dataDir: directory, safeStorage, readonly: true });
    const databaseKey = keyStore.resolver()(1);
    if (databaseKey === undefined) throw new Error('Existing library database key is missing.');
    verifyLibraryDatabaseReadOnly({ path: path.join(directory, 'library.db'), dbKey: databaseKey });
  } finally {
    keyStore?.close();
    release();
  }
}
