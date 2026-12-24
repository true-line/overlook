import { events } from '../shared/ipc/channels.js';
import { createEmitter } from '../shared/ipc/registry.js';

export function createApplicationEventBus(send: (name: string, payload: unknown) => void) {
  const emitLibraryChanged = createEmitter(events.libraryChanged, send);
  const libraryChangedListeners = new Set<() => void>();
  const notifyLibraryChanged = (): void => {
    for (const listener of libraryChangedListeners) {
      try {
        listener();
      } catch {
        // A local projection listener must not break the canonical renderer event.
      }
    }
  };
  return {
    exportProgress: createEmitter(events.exportProgress, send),
    photoKitProgress: createEmitter(events.photoKitProgress, send),
    libraryChanged: (payload: Parameters<typeof emitLibraryChanged>[0]): void => {
      emitLibraryChanged(payload);
      notifyLibraryChanged();
    },
    notifyLibraryChanged,
    onLibraryChanged: (listener: () => void): (() => void) => {
      libraryChangedListeners.add(listener);
      return () => libraryChangedListeners.delete(listener);
    },
    boardsReload: createEmitter(events.boardsReload, send),
  };
}
