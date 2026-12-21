import { ipcMain } from 'electron';

import { cloneChannels as channels } from '../../shared/ipc/clone-channels.js';
import { wrapHandler as validateHandler } from '../../shared/ipc/registry.js';
import type { CloneRuntime } from './clone-runtime.js';
import { RelocationDestinationAuthority, RelocationDestinationGrantError } from './relocation-destination-authority.js';

export function registerCloneIpc(runtime: CloneRuntime, pickDirectory: () => Promise<string | null>): void {
  const authority = new RelocationDestinationAuthority();
  const senders = new WeakSet<Electron.WebContents>();

  async function useDestination<T>(
    event: Electron.IpcMainInvokeEvent,
    target: { root: string; authorization: string },
    use: (root: string) => Promise<T>,
  ) {
    try {
      const lease = await authority.acquire(event.sender.id, target.authorization, target.root);
      try {
        return await use(lease.destination);
      } finally {
        lease.release();
      }
    } catch (error) {
      if (!(error instanceof RelocationDestinationGrantError)) throw error;
      return { ok: false as const, reason: 'destination-changed' as const };
    }
  }

  ipcMain.handle(channels.libraryCloneStatus.name, (_event, request: unknown) =>
    validateHandler(channels.libraryCloneStatus, () => runtime.status())(request),
  );
  ipcMain.handle(channels.libraryClonePick.name, (event, request: unknown) =>
    validateHandler(channels.libraryClonePick, async () => {
      if (!(await runtime.status()).enabled) return null;
      const root = await pickDirectory();
      if (root === null) return null;
      if (!senders.has(event.sender)) {
        senders.add(event.sender);
        event.sender.once('destroyed', () => authority.revokeSender(event.sender.id));
      }
      return authority.issue(event.sender.id, root);
    })(request),
  );
  ipcMain.handle(channels.libraryCloneProbe.name, (event, request: unknown) =>
    validateHandler(channels.libraryCloneProbe, (target) => useDestination(event, target, (root) => runtime.probe(target.id, root)))(
      request,
    ),
  );
  ipcMain.handle(channels.libraryCloneStart.name, (event, request: unknown) =>
    validateHandler(channels.libraryCloneStart, (target) =>
      useDestination(event, target, (root) => runtime.start(target.id, root, target.name)),
    )(request),
  );
  ipcMain.handle(channels.libraryCloneCancel.name, (_event, request: unknown) =>
    validateHandler(channels.libraryCloneCancel, ({ id }) => ({ cancelled: runtime.cancel(id) }))(request),
  );
  ipcMain.handle(channels.libraryCloneResume.name, (_event, request: unknown) =>
    validateHandler(channels.libraryCloneResume, ({ id }) => runtime.resume(id))(request),
  );
  ipcMain.handle(channels.libraryCloneDiscard.name, (_event, request: unknown) =>
    validateHandler(channels.libraryCloneDiscard, ({ id }) => runtime.discard(id))(request),
  );
}
