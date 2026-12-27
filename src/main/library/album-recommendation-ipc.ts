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
  readonly detachedInspector?: (event: unknown) => DetachedInspectorScope | undefined;
}

interface DetachedInspectorScope {
  readonly photoId: string | null;
  readonly sender: object;
}

function inspectorAllows(inspector: DetachedInspectorScope | undefined, ids: readonly string[]): boolean {
  return inspector === undefined || (ids.length === 1 && ids[0] === inspector.photoId);
}

export function registerAlbumRecommendationHandlers(
  options: RecommendationOptions,
  registrar: IpcHandlerRegistrar = electron.ipcMain,
): void {
  const inspectorUndo = new WeakMap<object, string>();
  function current(libraryId: string, expected?: AlbumRecommendationScope): AlbumRecommendationScope | null {
    if (options.activeLibraryId() !== libraryId) return null;
    const epoch = options.authorizationEpoch();
    if (expected !== undefined && (expected.epoch !== epoch || expected.libraryId !== libraryId)) return null;
    options.requireContentAccess();
    return { libraryId, epoch };
  }
  registrar.handle(channels.albumRecommendations.name, (event, request: unknown) =>
    wrapHandler(channels.albumRecommendations, ({ libraryId, scope: expected, photoIds }) => {
      const scope = inspectorAllows(options.detachedInspector?.(event), photoIds) ? current(libraryId, expected) : null;
      return {
        scope,
        results: scope === null ? [] : options.getLibrary().albumRecommendations.list(photoIds, photoIds.length === 1),
      };
    })(request),
  );
  registrar.handle(channels.albumRecommendationAdd.name, (event, request: unknown) =>
    wrapHandler(channels.albumRecommendationAdd, ({ scope, albumId, name, photoIds, mode }) => {
      const ids = [...new Set(photoIds)];
      const inspector = options.detachedInspector?.(event);
      if (
        !inspectorAllows(inspector, ids) ||
        (inspector !== undefined && mode !== 'inspector') ||
        (mode === 'inspector' && ids.length !== 1) ||
        current(scope.libraryId, scope) === null
      ) {
        return { added: 0, skipped: ids.length, undoId: null };
      }
      const library = options.getLibrary();
      // Rerank under current metadata, visibility and custody. No await separates
      // these reads and the mutation, so lock or switch cannot intervene.
      const accepted = library.albumRecommendations
        .list(ids, mode === 'inspector')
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
      const undoId = result.added === 0 ? null : options.getHistory().status().undo.recordId;
      if (undoId !== null) {
        library.albumRecommendations.recordAcceptance(undoId);
        if (inspector !== undefined) inspectorUndo.set(inspector.sender, undoId);
      }
      return { added: result.added, skipped: ids.length - result.added, undoId };
    })(request),
  );
  registrar.handle(channels.albumRecommendationDismiss.name, (event, request: unknown) =>
    wrapHandler(channels.albumRecommendationDismiss, ({ scope, photoId, albumId, dismissed }) => ({
      changed:
        inspectorAllows(options.detachedInspector?.(event), [photoId]) &&
        current(scope.libraryId, scope) !== null &&
        options.getLibrary().albumRecommendations.setDismissed(photoId, albumId, dismissed),
    }))(request),
  );
  registrar.handle(channels.albumRecommendationUndo.name, (event, request: unknown) =>
    wrapHandler(channels.albumRecommendationUndo, async ({ scope, recordId }) => {
      const inspector = options.detachedInspector?.(event);
      if ((inspector !== undefined && inspectorUndo.get(inspector.sender) !== recordId) || current(scope.libraryId, scope) === null) {
        return { applied: false };
      }
      const history = options.getHistory();
      const top = history.status().undo;
      if (top.recordId !== recordId || top.commandId !== 'album.membership.add') return { applied: false };
      const result = await history.undo(ulid(), recordId);
      if (result.applied && inspector !== undefined) inspectorUndo.delete(inspector.sender);
      return { applied: result.applied };
    })(request),
  );
}
