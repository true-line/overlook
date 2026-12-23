import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

import {
  AppLockCredentialStore,
  hasAppLockDiskEvidence,
  sameCredentialAnchor,
  type AnchorPolicy,
  type CredentialAnchorStore,
} from '../crypto/app-lock-credentials.js';
import type { SafeStorageLike } from '../crypto/keystore.js';
import { LibraryCredentialAnchorStore } from '../crypto/library-credential-anchor.js';
import { openRecoveryKey } from '../crypto/recovery.js';
import { readRecoveryKeyFile, writeRecoveryKeyFile } from '../crypto/recovery-key-facade.js';
import { assertStrongPassword } from '../crypto/password-kdf.js';
import { syncDirectoryEntry, syncFileData } from '../filesystem/durability.js';
import { readStoredLibraryId, writeLibraryId } from './library-id.js';
import type { CloneAlbumCredentials } from '../../shared/library/clone.js';

export interface CloneAppLockCredentials {
  readonly sourcePassword: string;
  readonly destinationPassword: string;
  readonly recoveryPassword: string;
  readonly recoveryPath: string;
}

export interface CloneCredentials {
  readonly albums: readonly CloneAlbumCredentials[];
  readonly appLock?: CloneAppLockCredentials | undefined;
}

export class CloneEnrollmentError extends Error {
  override readonly name = 'CloneEnrollmentError';
}

export type CloneAnchorStore = (directory: string) => CredentialAnchorStore;

export const defaultCloneAnchorStore: CloneAnchorStore = (dataDir) => new LibraryCredentialAnchorStore({ dataDir });

export function validateCloneCredentials(credentials: CloneCredentials, policy: AnchorPolicy | undefined): void {
  const { appLock } = credentials;
  if ((policy === undefined) !== (appLock === undefined)) throw new CloneEnrollmentError('The source protection level changed.');
  const secrets = new Set(credentials.albums.flatMap(({ sourcePassword, destinationPassword }) => [sourcePassword, destinationPassword]));
  for (const album of credentials.albums) assertStrongPassword(album.destinationPassword);
  if (appLock === undefined) return;
  assertStrongPassword(appLock.destinationPassword);
  assertStrongPassword(appLock.recoveryPassword);
  secrets.add(appLock.sourcePassword);
  if (
    appLock.destinationPassword === appLock.recoveryPassword ||
    secrets.has(appLock.destinationPassword) ||
    secrets.has(appLock.recoveryPassword) ||
    credentials.albums.some(({ destinationPassword }) => destinationPassword === appLock.sourcePassword)
  ) {
    throw new CloneEnrollmentError('The destination app lock and recovery key require distinct new passwords.');
  }
}

function contained(dir: string, root: string): boolean {
  const relative = path.relative(root, dir);
  return relative === '' || (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..');
}

export async function validateCloneRecoveryPath(value: string, source: string, destination: string): Promise<string> {
  const parent = await realpath(path.dirname(value));
  const output = path.join(parent, path.basename(value));
  if (contained(output, await realpath(source)) || contained(output, destination)) {
    throw new CloneEnrollmentError('Choose a recovery file outside both library packages.');
  }
  try {
    await lstat(output);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return output;
    throw error;
  }
  throw new CloneEnrollmentError('Choose a new recovery filename.');
}

export async function enrollCloneLock(options: {
  directory: string;
  libraryId: string;
  sourceDir: string;
  master: Buffer;
  policy: AnchorPolicy;
  credentials: CloneAppLockCredentials;
  safeStorage: SafeStorageLike;
  anchorStore: CloneAnchorStore;
  beforeAnchorWrite: () => Promise<void>;
}): Promise<void> {
  const { directory, libraryId, sourceDir, policy, master, credentials, safeStorage } = options;
  if (hasAppLockDiskEvidence(directory) || readStoredLibraryId(directory) !== null)
    throw new CloneEnrollmentError('Destination identity was already assigned.');
  const recoveryPath = await validateCloneRecoveryPath(credentials.recoveryPath, sourceDir, directory);
  await writeRecoveryKeyFile(recoveryPath, master, credentials.recoveryPassword, true);
  const recovered = openRecoveryKey(await readRecoveryKeyFile(recoveryPath), credentials.recoveryPassword);
  try {
    if (!recovered.equals(master)) throw new CloneEnrollmentError('The destination recovery key could not be verified.');
  } finally {
    recovered.fill(0);
  }
  writeLibraryId(directory, libraryId);
  await syncFileData(path.join(directory, 'library-id'));
  await syncDirectoryEntry(directory);
  const anchorStore = options.anchorStore(directory);
  const lock = new AppLockCredentialStore({ dataDir: directory, safeStorage, anchorStore });
  await lock.configure({ libraryId, password: credentials.destinationPassword, masterKey: master }, policy, options.beforeAnchorWrite);
  const anchor = lock.recordAnchor();
  if (anchor === null || !sameCredentialAnchor(anchorStore.read(), anchor) || lock.anchorPolicy() !== policy) {
    throw new CloneEnrollmentError('The destination credential anchor could not be verified.');
  }
  await syncFileData(path.join(directory, 'master.key'));
  await syncFileData(path.join(directory, 'app-lock.configured'));
  await syncDirectoryEntry(directory);
}
