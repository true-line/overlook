import { app, dialog, safeStorage } from 'electron';

import { pickSafeStorage } from '../crypto/safe-storage-runtime.js';
import type { PortableKeySealer } from './portable/keyring.js';

export function portableKeySealer(): PortableKeySealer {
  if (!app.isPackaged && process.env['OVERLOOK_E2E'] === '1' && process.env['OVERLOOK_INSECURE_KEYSTORE'] === '1') {
    const fixture = pickSafeStorage();
    const epoch = process.env['OVERLOOK_E2E_PORTABLE_KEYSTORE_EPOCH'];
    const prefix = epoch === undefined ? '' : `${epoch}\0`;
    return {
      available: () => Promise.resolve(fixture.isEncryptionAvailable()),
      encrypt: (identity) => Promise.resolve(fixture.encryptString(prefix + identity)),
      decrypt(sealed) {
        const value = fixture.decryptString(sealed);
        if (!value.startsWith(prefix)) return Promise.reject(new Error('The synthetic portable key store was reset'));
        return Promise.resolve({ result: value.slice(prefix.length), shouldReEncrypt: false });
      },
    };
  }
  return {
    async available() {
      if (!(await safeStorage.isAsyncEncryptionAvailable())) return false;
      return process.platform !== 'linux' || !['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend());
    },
    encrypt: (identity) => safeStorage.encryptStringAsync(identity),
    decrypt: (sealed) => safeStorage.decryptStringAsync(sealed),
  };
}

export function portablePickers(harness: (name: string) => string | undefined) {
  async function openFile(variable: string, name: string): Promise<string | null> {
    const fixture = harness(variable);
    if (fixture !== undefined && fixture !== '') return fixture;
    const result = await dialog.showOpenDialog({ properties: ['openFile'], filters: [{ name, extensions: ['age'] }] });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  }

  return {
    pickKeyFile: () => openFile('OVERLOOK_PORTABLE_KEY_INPUT', 'Portable export key'),
    pickPackage: () => openFile('OVERLOOK_PORTABLE_PACKAGE_INPUT', 'Encrypted photo package'),
    async confirmForget(): Promise<boolean> {
      const result = await dialog.showMessageBox({
        type: 'warning',
        buttons: ['Cancel', 'Forget key'],
        defaultId: 0,
        cancelId: 0,
        message: 'Forget this portable export key?',
        detail: 'You will need the saved key file and its password to open packages that use this key.',
      });
      return result.response === 1;
    },
    async pickExtraction(): Promise<string | null> {
      const fixture = harness('OVERLOOK_PORTABLE_EXTRACT_DESTINATION');
      if (fixture !== undefined && fixture !== '') return fixture;
      const result = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] });
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
    async saveKeyFile(): Promise<string | null> {
      const fixture = harness('OVERLOOK_PORTABLE_KEY_OUTPUT');
      if (fixture !== undefined && fixture !== '') return fixture;
      const result = await dialog.showSaveDialog({
        defaultPath: 'Overlook export.key.age',
        filters: [{ name: 'Portable export key', extensions: ['age'] }],
      });
      if (result.canceled || result.filePath === undefined) return null;
      return result.filePath.endsWith('.key.age') ? result.filePath : result.filePath + '.key.age';
    },
  };
}
