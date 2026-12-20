import electron from 'electron';
import { channels } from '../../shared/ipc/channels.js';
import { wrapHandler, type IpcHandlerRegistrar } from '../../shared/ipc/registry.js';
import type { HeldKeyRuntime } from './held-key-runtime.js';

export function registerHeldKeyHandlers(
  runtime: HeldKeyRuntime,
  admit: () => void,
  registrar: IpcHandlerRegistrar = electron.ipcMain,
): void {
  registrar.handle(channels.heldKeyMigrationPreflight.name, (_event, request: unknown) =>
    wrapHandler(channels.heldKeyMigrationPreflight, ({ id }) => {
      admit();
      return runtime.preflight(id);
    })(request),
  );
  registrar.handle(channels.heldKeyMigrationStart.name, (_event, request: unknown) =>
    wrapHandler(channels.heldKeyMigrationStart, ({ token }) => {
      admit();
      return runtime.start(token);
    })(request),
  );
  registrar.handle(channels.heldKeyMigrationStatus.name, (_event, request: unknown) =>
    wrapHandler(channels.heldKeyMigrationStatus, () => {
      admit();
      return runtime.snapshot();
    })(request),
  );
  registrar.handle(channels.heldKeyMigrationCancel.name, (_event, request: unknown) =>
    wrapHandler(channels.heldKeyMigrationCancel, () => {
      admit();
      return runtime.cancel();
    })(request),
  );
}
