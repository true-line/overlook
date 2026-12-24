import { ipcMain } from 'electron';

import { channels } from '../../shared/ipc/channels.js';
import { wrapHandler } from '../../shared/ipc/registry.js';
import type { PortablePackageService } from './portable/service.js';
import { PortableCredentialError, RememberedKeyUnusableError } from './portable/credential-problem.js';
import { PortableSpaceError } from './portable/staging.js';

function credentialFailure(error: PortableCredentialError) {
  return {
    problem: error.problem,
    ...(error instanceof RememberedKeyUnusableError ? { keyId: error.keyId } : {}),
  };
}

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
      try {
        return await getService().remember(password, label);
      } catch (error) {
        if (error instanceof PortableCredentialError) return { remembered: false, ...credentialFailure(error) };
        throw error;
      }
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
        if (error instanceof PortableCredentialError) return { verified: false, path: null, ...credentialFailure(error) };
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
