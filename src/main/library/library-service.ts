import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';

import { photoKeySelection } from '../db/photo-key-selection.js';
import { PhotosRepository } from '../db/photos-repository.js';
import { deleteFolder, moveCollection, setAlbumTags, setCollectionVisibility, type FolderDeletion } from '../db/album-tree-repository.js';
import { facetValues, type FacetValue } from '../db/smart-album-queries.js';
import { createSmartAlbum, duplicateSmartAlbum, setSmartAlbumPredicate } from '../db/smart-album-repository.js';
import { PhotoMetadataRepository, type PhotoMetadataMutationResult, type PhotoMetadataPlan } from '../db/photo-metadata-repository.js';
import { HistoryLibraryRepository } from '../history/history-library-repository.js';
import { deleteBoard, getBoard, listBoards, saveBoard } from '../db/board-repository.js';
import type {
  AlbumListing,
  LibraryMembershipChange,
  LibraryQuery,
  LibraryStats,
  PageRequest,
  PageResult,
  PhotoRecord,
  SelectionRangeRequest,
  SelectionRangeResult,
  SourceCounts,
} from '../../shared/library/types.js';
import type { Board } from '../../shared/moodboard/board.js';
import type { GalleryPolicy } from '../../shared/library/gallery-policy.js';
import type { EnumeratedFacet, SmartPredicate } from '../../shared/library/smart-album.js';
import type { PhotoMetadataUpdate, PhotoTagManagement } from '../../shared/library/photo-metadata.js';
import { SemanticSearch, type SemanticEmbeddingFacade } from './semantic-search.js';
import type { ScopedLibraryService, ScopedDocumentChange } from './scoped-library-service.js';
import { z } from 'zod';

// The renderer's typed window into the library (#71) — the contract M04
// builds against. Owns pendingCount (design §backup dirtiness) and emits
// targeted change events instead of refetch-the-world signals.

export interface LibraryEvents {
  libraryChanged(photoIds: readonly string[], membership: LibraryMembershipChange, albumIds?: readonly string[]): void;
  originalClassificationChanged?(photoIds: readonly string[]): void;
  photosRestored?(contentHashes: readonly string[]): void;
  pendingCountChanged(count: number): void;
}

export class LibraryService {
  private readonly repo: PhotosRepository;
  private readonly historyRepo: HistoryLibraryRepository;
  private readonly metadataRepo: PhotoMetadataRepository;
  private readonly semanticSearch: SemanticSearch;

  private readonly db: BetterSqlite3.Database;

  constructor(
    db: BetterSqlite3.Database,
    private readonly events: LibraryEvents,
    private readonly scoped?: ScopedLibraryService,
  ) {
    this.db = db;
    this.repo = new PhotosRepository(db);
    this.historyRepo = new HistoryLibraryRepository(db);
    this.metadataRepo = new PhotoMetadataRepository(db);
    this.semanticSearch = new SemanticSearch(db);
  }

  // Moodboard persistence (#515 / #694). Boards are album-class organizational
  // metadata; edits never touch photo rows, so these do not fire libraryChanged.
  listBoards(): Board[] {
    return listBoards(this.db);
  }

  getBoard(boardId: string): Board | null {
    return getBoard(this.db, boardId);
  }

  saveBoard(board: Board): void {
    saveBoard(this.db, board, () => new Date().toISOString());
  }

  deleteBoard(boardId: string): void {
    deleteBoard(this.db, boardId);
  }

  page(request: PageRequest): PageResult {
    return this.repo.page(request);
  }

  searchPage(request: PageRequest, getEmbeddings: () => SemanticEmbeddingFacade): Promise<PageResult> {
    return this.semanticSearch.page(request, getEmbeddings);
  }

  searchSelectAllIds(request: LibraryQuery, getEmbeddings: () => SemanticEmbeddingFacade): Promise<readonly string[]> {
    return this.semanticSearch.ids(request, getEmbeddings);
  }

  async searchSelectionRange(request: SelectionRangeRequest, getEmbeddings: () => SemanticEmbeddingFacade): Promise<SelectionRangeResult> {
    return { photoIds: await this.semanticSearch.selectionRange(request, getEmbeddings) };
  }

  selectAllIds(request: LibraryQuery): readonly string[] {
    return this.repo.selectAllIds(request);
  }

  selectionRange(request: SelectionRangeRequest): SelectionRangeResult {
    return { photoIds: this.repo.selectionRange(request) };
  }

  photoKeySelection(photoIds: readonly string[]): ReturnType<typeof photoKeySelection> {
    return photoKeySelection(this.db, photoIds);
  }

  get(photoId: string): PhotoRecord | undefined {
    return this.repo.get(photoId);
  }

  async updateMetadata(request: PhotoMetadataUpdate): Promise<PhotoMetadataMutationResult & { readonly pendingCount: number }> {
    return this.applyMetadataPlan(this.metadataRepo.planUpdate(request));
  }

  metadataSummary(photoIds: readonly string[]): ReturnType<PhotoMetadataRepository['summary']> {
    return this.metadataRepo.summary(photoIds);
  }

  async manageTag(
    request: PhotoTagManagement,
  ): Promise<PhotoMetadataMutationResult & { readonly pendingCount: number; readonly merged: boolean }> {
    return this.applyMetadataPlan(this.metadataRepo.planManage(request));
  }

  private async applyMetadataPlan<Result extends PhotoMetadataMutationResult>(
    plan: PhotoMetadataPlan<Result>,
  ): Promise<Result & { readonly pendingCount: number }> {
    const scopedChanges: ScopedDocumentChange[] = plan.changes
      .filter((change) => change.scoped)
      .map((change) => ({
        id: change.id,
        update: (document) => {
          const current = z.record(z.string(), z.json()).parse(document);
          if ((current['metadataVersion'] ?? 1) !== change.metadataVersion) throw new Error('photo metadata changed before publication');
          return {
            ...current,
            title: change.title,
            description: change.description,
            importedKeywords: [...change.importedKeywords],
            userTags: [...change.userTags],
            suppressedKeywords: [...change.suppressedKeywords],
          };
        },
      }));
    const publishOrdinary = (): Result & { readonly pendingCount: number } => {
      this.metadataRepo.applyPrepared(plan.changes.filter((change) => !change.scoped));
      return { ...plan.result, pendingCount: this.repo.pendingCount() };
    };
    const completed = (result: Result & { readonly pendingCount: number }): void => {
      if (result.photoIds.length > 0) {
        this.events.libraryChanged(result.photoIds, 'none');
        this.events.pendingCountChanged(result.pendingCount);
      }
    };
    if (scopedChanges.length > 0) {
      if (this.scoped === undefined) throw new Error('scoped metadata publication is unavailable');
      return await this.scoped.updateItems(scopedChanges, publishOrdinary, { notify: false, completed });
    }
    const result = publishOrdinary();
    completed(result);
    return result;
  }

  tagSuggestions(query: string, limit: number): ReturnType<PhotoMetadataRepository['suggestions']> {
    return this.metadataRepo.suggestions(query, limit);
  }

  repairDimensions(photoId: string, width: number, height: number): { repaired: boolean; pendingCount: number } {
    const repaired = this.repo.repairDimensions(photoId, width, height);
    const pendingCount = this.repo.pendingCount();
    if (repaired) {
      this.events.libraryChanged([photoId], 'none');
      this.events.pendingCountChanged(pendingCount);
    }
    return { repaired, pendingCount };
  }

  toggleFavorite(photoId: string): { favorite: boolean; pendingCount: number } {
    const favorite = this.repo.toggleFavorite(photoId);
    const pendingCount = this.repo.pendingCount();
    this.events.libraryChanged([photoId], 'favorite');
    this.events.pendingCountChanged(pendingCount);
    return { favorite, pendingCount };
  }

  toggleFavorites(photoIds: readonly string[]): {
    updated: number;
    missing: number;
    pendingCount: number;
    changes: readonly { readonly id: string; readonly favorite: boolean }[];
  } {
    const result = this.repo.toggleFavorites(photoIds);
    const pendingCount = this.repo.pendingCount();
    const changedIds = result.changed.map(({ id }) => id);
    if (changedIds.length > 0) {
      this.events.libraryChanged(changedIds, 'favorite');
      this.events.pendingCountChanged(pendingCount);
    }
    return { updated: result.changed.length, missing: result.missing.length, pendingCount, changes: result.changed };
  }

  setFavorite(photoId: string, favorite: boolean): { favorite: boolean; pendingCount: number } {
    const updated = this.historyRepo.setFavorite(photoId, favorite);
    const pendingCount = this.repo.pendingCount();
    this.events.libraryChanged([photoId], 'favorite');
    this.events.pendingCountChanged(pendingCount);
    return { favorite: updated, pendingCount };
  }

  setFavorites(changes: readonly { readonly photoId: string; readonly favorite: boolean }[]): void {
    const changedIds = this.historyRepo.setFavorites(changes);
    if (changedIds.length === 0) return;
    this.events.libraryChanged(changedIds, 'favorite');
    this.events.pendingCountChanged(this.repo.pendingCount());
  }

  favoriteState(photoId: string): boolean | undefined {
    return this.historyRepo.favoriteState(photoId);
  }

  counts(recentSince: string): SourceCounts {
    return this.repo.counts(recentSince);
  }

  galleryPolicy(): GalleryPolicy {
    return this.repo.galleryPolicy();
  }

  /** Persists the All Photos inclusion rules (#512) and announces a
   * library-wide membership change so every open gallery and the sidebar
   * counts re-evaluate without a restart. */
  setGalleryPolicy(policy: GalleryPolicy): GalleryPolicy {
    const stored = this.repo.setGalleryPolicy(policy);
    this.events.libraryChanged([], 'library');
    return stored;
  }

  stats(): LibraryStats {
    return this.repo.stats();
  }

  /** Collection visibility (#494, ADR-0030 §2): the policy is library data;
   * the photos that changed sides are announced so All Photos and the
   * sidebar counts re-evaluate, and the album's own view is untouched. */
  setAlbumVisibility(albumId: string, showInAllPhotos: boolean | 'inherit'): AlbumListing {
    const changed = setCollectionVisibility(this.db, albumId, showInAllPhotos);
    this.events.libraryChanged(changed, 'library');
    return this.albumListing(albumId);
  }

  private albumListing(albumId: string): AlbumListing {
    const album = this.repo.albums().find((listing) => listing.id === albumId);
    if (album === undefined) throw new Error(`album ${albumId} does not exist`);
    return album;
  }

  /** Folder placement (#505, ADR-0030 §1): cycles and the depth bound are
   * rejected inside the write; photos that changed sides through inherited
   * visibility are announced like a policy change. */
  moveAlbum(albumId: string, parentId: string | null, position?: number): AlbumListing {
    const changed = moveCollection(this.db, albumId, parentId, position);
    this.events.libraryChanged(changed, changed.length === 0 ? 'none' : 'library');
    return this.albumListing(albumId);
  }

  setAlbumTags(albumId: string, tags: readonly string[], newId: () => string): AlbumListing {
    setAlbumTags(this.db, albumId, tags, newId);
    this.events.libraryChanged([], 'none');
    return this.albumListing(albumId);
  }

  albums(): AlbumListing[] {
    return this.repo.albums();
  }

  albumOrder(): readonly string[] {
    return this.repo.albumOrder();
  }

  reorderAlbum(albumId: string, position: number): ReturnType<PhotosRepository['reorderAlbum']> {
    const result = this.repo.reorderAlbum(albumId, position);
    if (result.changed) this.events.libraryChanged([], 'none');
    return result;
  }

  setAlbumOrder(order: readonly string[]): { changed: boolean; before: readonly string[]; after: readonly string[] } {
    const result = this.repo.setAlbumOrder(order);
    if (result.changed) this.events.libraryChanged([], 'none');
    return result;
  }

  // Albums CRUD (#117): every mutation pushes targeted change events —
  // membership/rename/delete dirty the affected photos (manifest-relevant
  // per ADR-0007), so pendingCount rides along.
  createAlbum(
    id: string,
    name: string,
    placement?: {
      readonly kind?: 'album' | 'folder' | 'smart';
      readonly parentId?: string | null;
      readonly predicate?: SmartPredicate | undefined;
    },
  ): AlbumListing {
    if (placement?.kind === 'smart') {
      if (placement.predicate === undefined) throw new Error('a Smart Album needs a predicate');
      createSmartAlbum(this.db, { id, name, parentId: placement.parentId ?? null, predicate: placement.predicate });
      this.events.libraryChanged([], 'none');
      return this.albumListing(id);
    }
    const album = this.repo.createAlbum(id, name, { kind: placement?.kind ?? 'album', parentId: placement?.parentId ?? null });
    this.events.libraryChanged([], 'none');
    return album;
  }

  /** Smart Albums (#514, ADR-0030 §3): the saved query is library data;
   * editing it never touches photos, so only the listing re-evaluates. */
  setSmartAlbumPredicate(albumId: string, predicate: SmartPredicate): AlbumListing {
    setSmartAlbumPredicate(this.db, albumId, predicate);
    this.events.libraryChanged([], 'none');
    return this.albumListing(albumId);
  }

  duplicateSmartAlbum(albumId: string, newId: string, tagId: () => string): AlbumListing {
    const original = this.albumListing(albumId);
    duplicateSmartAlbum(this.db, albumId, newId, `${original.name} copy`, tagId);
    this.events.libraryChanged([], 'none');
    return this.albumListing(newId);
  }

  facetValues(facet: EnumeratedFacet): FacetValue[] {
    return facetValues(this.db, facet);
  }

  renameAlbum(albumId: string, name: string): void {
    const members = this.repo.renameAlbum(albumId, name);
    this.events.libraryChanged(members, 'none');
    this.events.pendingCountChanged(this.repo.pendingCount());
  }

  /** Albums delete directly; a folder runs the ADR-0023 Tier M ceremony
   * (#505) and announces every collection it removed. */
  deleteAlbum(albumId: string, folder?: FolderDeletion): void {
    const isFolder = this.repo.albums().find((listing) => listing.id === albumId)?.kind === 'folder';
    if (isFolder) {
      const result = deleteFolder(this.db, albumId, folder ?? { mode: 'move', destinationId: null });
      this.events.libraryChanged(result.members, 'album', result.removedIds);
    } else {
      const members = this.repo.deleteAlbum(albumId);
      this.events.libraryChanged(members, 'album', [albumId]);
    }
    this.events.pendingCountChanged(this.repo.pendingCount());
  }

  addToAlbum(albumId: string, photoIds: readonly string[]): { added: number; changedPhotoIds: readonly string[] } {
    const added = this.repo.addToAlbum(albumId, photoIds);
    this.events.libraryChanged(added, 'album', [albumId]);
    this.events.pendingCountChanged(this.repo.pendingCount());
    return { added: added.length, changedPhotoIds: added };
  }

  removeFromAlbum(albumId: string, photoIds: readonly string[]): { removed: number; changedPhotoIds: readonly string[] } {
    const removed = this.repo.removeFromAlbum(albumId, photoIds);
    this.events.libraryChanged(removed, 'album', [albumId]);
    this.events.pendingCountChanged(this.repo.pendingCount());
    return { removed: removed.length, changedPhotoIds: removed };
  }

  albumMembership(albumId: string, photoIds: readonly string[]): ReadonlyMap<string, boolean> | undefined {
    return this.historyRepo.albumMembership(albumId, photoIds);
  }

  moveBetweenAlbums(sourceAlbumId: string, targetAlbumId: string, photoIds: readonly string[]): { moved: number; alreadyInTarget: number } {
    const result = this.repo.moveBetweenAlbums(sourceAlbumId, targetAlbumId, photoIds);
    this.events.libraryChanged(result.moved, 'album', [sourceAlbumId, targetAlbumId]);
    this.events.pendingCountChanged(this.repo.pendingCount());
    return { moved: result.moved.length, alreadyInTarget: result.alreadyInTarget };
  }

  // Soft delete + restore (#120): targeted pushes; pendingCount changes in
  // both directions (deleted rows leave it, restores re-dirty).
  deletePhotos(photoIds: readonly string[]): {
    deleted: number;
    protected: number;
    missing: number;
    changedPhotoIds: readonly string[];
  } {
    const result = this.repo.softDelete(photoIds);
    this.events.libraryChanged(result.deleted, 'library');
    this.events.pendingCountChanged(this.repo.pendingCount());
    return {
      deleted: result.deleted.length,
      protected: result.protected.length,
      missing: result.missing.length,
      changedPhotoIds: result.deleted,
    };
  }

  setOriginal(
    photoIds: readonly string[],
    isOriginal: boolean,
  ): { changed: number; unchanged: number; missing: number; pendingCount: number; changedPhotoIds: readonly string[] } {
    const result = this.repo.setOriginal(photoIds, isOriginal);
    const pendingCount = this.repo.pendingCount();
    if (result.changed.length > 0) {
      this.events.libraryChanged(result.changed, 'none');
      this.events.originalClassificationChanged?.(result.changed);
      this.events.pendingCountChanged(pendingCount);
    }
    return {
      changed: result.changed.length,
      unchanged: result.unchanged.length,
      missing: result.missing.length,
      pendingCount,
      changedPhotoIds: result.changed,
    };
  }

  restorePhotos(photoIds: readonly string[]): { restored: number; changedPhotoIds: readonly string[] } {
    const restored = this.repo.restore(photoIds);
    if (restored.length > 0) {
      const hashes = restored.flatMap((id) => {
        const photo = this.repo.get(id);
        return photo === undefined ? [] : [photo.contentHash];
      });
      this.events.photosRestored?.([...new Set(hashes)]);
    }
    this.events.libraryChanged(restored, 'library');
    this.events.pendingCountChanged(this.repo.pendingCount());
    return { restored: restored.length, changedPhotoIds: restored };
  }

  trashState(photoIds: readonly string[]): ReadonlyMap<string, 'live' | 'trashed' | 'missing'> {
    return this.historyRepo.trashState(photoIds);
  }

  pendingCount(): number {
    return this.repo.pendingCount();
  }
}
