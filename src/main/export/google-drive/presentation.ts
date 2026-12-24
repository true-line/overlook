import { app, safeStorage, shell } from 'electron';
import path from 'node:path';

import { googleDriveExportConfig } from '../../build-config.js';
import { pickSafeStorage } from '../../crypto/safe-storage-runtime.js';
import { DriveExportAuthority } from './authority.js';
import type { DriveExportOptions } from './exporter.js';

function fixtureTransport(raw: string | undefined): { fetch: typeof fetch; openExternal: (url: string) => Promise<void> } | undefined {
  const endpoint = raw === undefined ? null : URL.parse(raw);
  if (endpoint === null || endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.href !== `${endpoint.origin}/`)
    return;
  return {
    fetch: (input, init) => {
      const upstream = new URL(input instanceof Request ? input.url : input);
      return fetch(new URL(upstream.pathname + upstream.search, endpoint), { ...init, redirect: 'manual' });
    },
    async openExternal(url) {
      const callback = await fetch(new URL(`/oauth-picker?request=${encodeURIComponent(url)}`, endpoint));
      if (!callback.ok) throw new Error('Synthetic Drive picker could not return to Overlook.');
    },
  };
}

export function createDriveExportOptions(
  harness: (name: string) => string | undefined,
  library: string,
  allowed: () => boolean,
  recordVerified: DriveExportOptions['recordVerified'],
): DriveExportOptions | undefined {
  const config = googleDriveExportConfig(harness);
  if (config === null) return;
  const profile = app.getPath('userData');
  const fixture =
    app.isPackaged || harness('OVERLOOK_E2E') !== '1' ? undefined : fixtureTransport(harness('OVERLOOK_DRIVE_EXPORT_TEST_ORIGIN'));
  const storage =
    fixture !== undefined
      ? pickSafeStorage()
      : {
          isEncryptionAvailable: () =>
            safeStorage.isEncryptionAvailable() &&
            (process.platform !== 'linux' || !['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend())),
          encryptString: (plain: string) => safeStorage.encryptString(plain),
          decryptString: (sealed: Buffer) => safeStorage.decryptString(sealed),
        };
  return {
    profile,
    allowed,
    library,
    storage,
    recordVerified,
    authority: new DriveExportAuthority({
      clientId: config.id,
      clientSecret: config.secret,
      directory: path.join(profile, 'drive-export-authorization'),
      safeStorage: storage,
      ...(fixture ?? { fetch, openExternal: (url: string) => shell.openExternal(url) }),
    }),
  };
}
