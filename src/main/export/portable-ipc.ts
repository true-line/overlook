import { ipcMain } from 'electron';

import { channels } from '../../shared/ipc/channels.js';
import { wrapHandler } from '../../shared/ipc/registry.js';
import type { PortablePackageService } from './portable/service.js';
import { PortableSpaceError } from './portable/staging.js';

export function registerPortableHandlers(getService: () => PortablePackageService, admit: () => void): void {
  ipcMain.handle(channels.portableKeys.name, (_event, request: unknown) =>
    wrapHandler(channels.portableKeys, async () => {
      admit();
      return getService().list();
    })(request),
  );
  ipcMain.handle(channels.portableRemember.name, (_event, request: unknown) =>
    wrapHandler(channels.portableRemember, async ({ password, label }) => {
      admit();
      return getService().remember(password, label);
    })(request),
  );
  ipcMain.handle(channels.portableForget.name, (_event, request: unknown) =>
    wrapHandler(channels.portableForget, async ({ id }) => {
      admit();
      return getService().forget(id);
    })(request),
  );
  ipcMain.handle(channels.portableOpen.name, (_event, request: unknown) =>
    wrapHandler(channels.portableOpen, async ({ credential, extract }) => {
      admit();
      try {
        return await getService().open(credential, extract);
      } catch (error) {
        if (error instanceof PortableSpaceError) return { verified: false, path: null, problem: 'insufficient-space' as const };
        throw error;
      }
    })(request),
  );
  ipcMain.handle(channels.portableCancel.name, (_event, request: unknown) =>
    wrapHandler(channels.portableCancel, () => {
      admit();
      getService().cancel();
      return {};
    })(request),
  );
}
