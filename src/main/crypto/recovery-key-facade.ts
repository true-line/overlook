import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { syncDirectoryEntry, syncFileData } from '../filesystem/durability.js';

import type { KeyStore, SafeStorageLike } from './keystore.js';
import {
  RECOVERY_FILE_LENGTH,
  fingerprintOf,
  installRecoveredMaster,
  openRecoveryKey,
  RecoveryError,
  sealRecoveryKey,
} from './recovery.js';

export async function readRecoveryKeyFile(importPath: string): Promise<Buffer> {
  const stats = await stat(importPath);
  if (!stats.isFile() || stats.size !== RECOVERY_FILE_LENGTH) throw new RecoveryError('invalid');
  return readFile(importPath);
}

/** Shares ADR-0008 export. A clone insists on exclusive publication so an
 * interrupted or repeated operation cannot replace an existing recovery key. */
export async function writeRecoveryKeyFile(destination: string, master: Buffer, password: string, exclusive = false): Promise<void> {
  const parent = dirname(destination);
  const sealed = sealRecoveryKey(master, password);
  if (exclusive) {
    await writeFile(destination, sealed, { flag: 'wx', mode: 0o600 });
    await syncFileData(destination);
    await syncDirectoryEntry(parent);
    return;
  }
  const temporary = join(parent, `.overlook-recovery-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, sealed, { flag: 'wx', mode: 0o600 });
    await syncFileData(temporary);
    await rename(temporary, destination);
    await syncDirectoryEntry(parent);
  } finally {
    await rm(temporary, { force: true });
  }
}

export interface RecoveryKeyFacadeOptions {
  readonly keyStore: () => KeyStore;
  readonly safeStorage: () => SafeStorageLike;
  readonly dataDir: () => string;
  readonly pickExportDestination: () => Promise<string | null>;
  readonly pickImportSource: () => Promise<string | null>;
  readonly allowImport: () => boolean;
  readonly onExported?: (() => void) | undefined;
  /** Fires after a recovery key is installed over the current master. */
  readonly onImported?: (() => void) | undefined;
}

export function createRecoveryKeyFacade(options: RecoveryKeyFacadeOptions) {
  return {
    fingerprint: () => fingerprintOf(options.keyStore().masterKeyBytes()),
    exportKey: async (password: string) => {
      const destination = await options.pickExportDestination();
      if (destination === null) return null;
      const master = options.keyStore().masterKeyBytes();
      try {
        await writeRecoveryKeyFile(destination, master, password);
      } finally {
        master.fill(0);
      }
      options.onExported?.();
      return destination;
    },
    pickFile: options.pickImportSource,
    importKey: async (importPath: string, password: string) => {
      if (!options.allowImport()) {
        throw new Error('recovery-key import is unavailable while app lock is configured');
      }
      let data: Buffer;
      try {
        data = await readRecoveryKeyFile(importPath);
      } catch {
        return { installed: false, fingerprint: null, reason: 'invalid' as const };
      }
      try {
        const master = openRecoveryKey(data, password);
        const result = installRecoveredMaster(options.dataDir(), options.safeStorage(), master);
        if (result === 'mismatch' || result === 'no-library') {
          return { installed: false, fingerprint: null, reason: result };
        }
        options.onImported?.();
        return { installed: true, fingerprint: fingerprintOf(master), reason: null };
      } catch (error) {
        const reason = error instanceof RecoveryError ? error.reason : ('invalid' as const);
        return { installed: false, fingerprint: null, reason };
      }
    },
  };
}
