import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';

import { queryGet } from '../db/sql.js';

export class HistoryLibraryRepository {
  constructor(private readonly db: BetterSqlite3.Database) {}

  albumMembership(albumId: string, photoIds: readonly string[]): ReadonlyMap<string, boolean> | undefined {
    if (queryGet(this.db, 'SELECT 1 AS one FROM collections WHERE id = ?', albumId) === undefined) return undefined;
    return new Map(
      photoIds.map((photoId) => [
        photoId,
        queryGet<{ one: number }>(
          this.db,
          'SELECT 1 AS one FROM collection_photos WHERE album_id = ? AND photo_id = ?',
          albumId,
          photoId,
        ) !== undefined,
      ]),
    );
  }

  trashState(photoIds: readonly string[]): ReadonlyMap<string, 'live' | 'trashed' | 'missing'> {
    return new Map(
      photoIds.map((photoId) => {
        const row = queryGet<{ deleted_at: string | null }>(
          this.db,
          'SELECT deleted_at FROM ordinary_visible_photos WHERE id = ?',
          photoId,
        );
        return [photoId, row === undefined ? 'missing' : row.deleted_at === null ? 'live' : 'trashed'] as const;
      }),
    );
  }
}
