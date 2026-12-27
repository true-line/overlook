import electron from 'electron';

import { channels } from '../../shared/ipc/channels.js';
import { wrapHandler, type IpcHandlerRegistrar } from '../../shared/ipc/registry.js';
import type { AlbumRecommendationScope } from '../../shared/ipc/album-recommendation-channels.js';
import { mutateWithActivity, type ActivityFacade } from '../activity/activity-publication.js';
import { albumMembershipCommand } from '../history/command-drafts.js';
import type { HistoryService } from '../history/history-service.js';
import { ulid } from '../import/ulid.js';
import type { LibraryService } from './library-service.js';

interface RecommendationOptions {
  readonly activeLibraryId: () => string;
  readonly authorizationEpoch: () => number;
  readonly requireContentAccess: () => void;
  readonly getLibrary: () => LibraryService;
  readonly getActivity: () => ActivityFacade;
  readonly getHistory: () => HistoryService;
}

export function registerAlbumRecommendationHandlers(
  options: RecommendationOptions,
  registrar: IpcHandlerRegistrar = electron.ipcMain,
): void {
  function current(libraryId: string, expected?: AlbumRecommendationScope): AlbumRecommendationScope | null {
    if (options.activeLibraryId() !== libraryId) return null;
    const epoch = options.authorizationEpoch();
    if (expected !== undefined && (expected.epoch !== epoch || expected.libraryId !== libraryId)) return null;
    options.requireContentAccess();
    return { libraryId, epoch };
  }
  registrar.handle(channels.albumRecommendations.name, (_event, request: unknown) =>
    wrapHandler(channels.albumRecommendations, ({ libraryId, scope: expected, photoIds }) => {
      const scope = current(libraryId, expected);
      return {
        scope,
        results: scope === null ? [] : options.getLibrary().albumRecommendations.list(photoIds, photoIds.length === 1),
      };
    })(request),
  );
  registrar.handle(channels.albumRecommendationAdd.name, (_event, request: unknown) =>
    wrapHandler(channels.albumRecommendationAdd, ({ scope, albumId, name, photoIds }) => {
      const ids = [...new Set(photoIds)];
      if (current(scope.libraryId, scope) === null) return { added: 0, skipped: ids.length, undoId: null };
      const library = options.getLibrary();
      // Rerank under current metadata, visibility and custody. No await separates
      // these reads and the mutation, so lock or switch cannot intervene.
      const accepted = library.albumRecommendations
        .list(ids, true)
        .filter(({ matches }) => matches.some((match) => match.albumId === albumId && match.name === name))
        .map(({ photoId }) => photoId);
      if (accepted.length === 0) return { added: 0, skipped: ids.length, undoId: null };
      const result = mutateWithActivity(
        options.getActivity,
        () => library.addToAlbum(albumId, accepted),
        ({ added, changedPhotoIds }) =>
          added === 0
            ? undefined
            : {
                eventType: 'album.membership-added',
                outcome: 'succeeded',
                entityIds: [albumId, ...changedPhotoIds],
                payload: { count: added },
              },
        ({ changedPhotoIds }) => albumMembershipCommand(albumId, changedPhotoIds, 'add'),
      );
      return {
        added: result.added,
        skipped: ids.length - result.added,
        undoId: result.added === 0 ? null : options.getHistory().status().undo.recordId,
      };
    })(request),
  );
  registrar.handle(channels.albumRecommendationDismiss.name, (_event, request: unknown) =>
    wrapHandler(channels.albumRecommendationDismiss, ({ scope, photoId, albumId, dismissed }) => ({
      changed:
        current(scope.libraryId, scope) !== null && options.getLibrary().albumRecommendations.setDismissed(photoId, albumId, dismissed),
    }))(request),
  );
  registrar.handle(channels.albumRecommendationUndo.name, (_event, request: unknown) =>
    wrapHandler(channels.albumRecommendationUndo, async ({ scope, recordId }) => {
      if (current(scope.libraryId, scope) === null) return { applied: false };
      const result = await options.getHistory().undo(ulid(), recordId);
      return { applied: result.applied };
    })(request),
  );
}
