import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';
import { z } from 'zod';

import type { AlbumRecommendationResult } from '../../shared/ipc/album-recommendation-channels.js';
import { effectivePhotoTags, normalizeImportedPhotoTags, photoTagKey } from '../../shared/library/photo-metadata.js';
import { rankAlbumRecommendations } from '../library/album-recommendation-rank.js';
import { PHOTO_KEY_PRESENT_SQL } from './retained-photo-keys.js';
import { queryAll, queryGet, runNamedChanges } from './sql.js';

const NEIGHBOR_LIMIT = 96;
const MEMBERSHIP_LIMIT = 192;
const MAX_SIGNAL_TAGS = 8;
const MAX_ALBUM_SIZE = 240;
const SESSION_ACCEPTANCE_LIMIT = 1_000;
const SESSION_SUPPRESSION_LIMIT = 4_000;
const genericTags = new Set(['photo', 'photos', 'image', 'images', 'favorite', 'favorites', 'misc', 'untagged', 'other']);
const tagList = z.array(z.string()).catch([]);

const eligible = [
  'p.deleted_at IS NULL',
  'p.in_all_photos = 1',
  'NOT EXISTS (SELECT 1 FROM protected_photo_migration_items m WHERE m.photo_id = p.id)',
  "k.kind = 'library'",
  'k.material_present = 1',
  "NOT EXISTS (SELECT 1 FROM scoped_metadata s WHERE s.kind = 'item' AND s.object_id = p.id)",
  'NOT EXISTS (SELECT 1 FROM scoped_item_spaces s WHERE s.photo_id = p.id)',
  '(' + PHOTO_KEY_PRESENT_SQL + ') = 1',
].join(' AND ');

const target = "a.kind = 'album' AND a.show_in_all_photos = 1";
const photoColumns =
  'p.id, p.content_hash AS original, p.user_tags AS user, p.imported_keywords AS imported, p.suppressed_keywords AS suppressed';

interface Neighbor {
  readonly id: string;
  readonly original: string;
}

interface TaggedPhoto extends Neighbor {
  readonly user: string;
  readonly imported: string;
  readonly suppressed: string;
}

interface Subject extends TaggedPhoto {
  readonly fileName: string;
  readonly place: string | null;
  readonly day: string | null;
}

interface Album {
  readonly id: string;
  readonly name: string;
  readonly parentId: string | null;
}

interface Signals {
  readonly explicitTags: string[];
  readonly memberTags: Map<string, number>;
  capture: { place: string; count: number } | null;
}

function tags(photo: TaggedPhoto): string[] {
  const parse = (value: string): string[] => normalizeImportedPhotoTags(tagList.parse(JSON.parse(value)));
  return effectivePhotoTags(parse(photo.imported), parse(photo.user), parse(photo.suppressed));
}

function cached<Value>(entries: Map<string, Value>, key: string, read: () => Value): Value {
  const existing = entries.get(key);
  if (existing !== undefined) return existing;
  const value = read();
  entries.set(key, value);
  return value;
}

export class AlbumRecommendationRepository {
  private readonly acceptedCommands = new Set<string>();
  private readonly suppressedPairs = new Set<string>();

  constructor(private readonly db: BetterSqlite3.Database) {}

  recordAcceptance(recordId: string): void {
    this.acceptedCommands.add(recordId);
    const oldest = this.acceptedCommands.values().next().value;
    if (this.acceptedCommands.size > SESSION_ACCEPTANCE_LIMIT && oldest !== undefined) this.acceptedCommands.delete(oldest);
  }

  suppressUndoneAcceptance(recordId: string, albumId: string, photoIds: readonly string[]): void {
    if (!this.acceptedCommands.has(recordId)) return;
    for (const photoId of photoIds) {
      this.suppressedPairs.add(JSON.stringify([photoId, albumId]));
      const oldest = this.suppressedPairs.values().next().value;
      if (this.suppressedPairs.size > SESSION_SUPPRESSION_LIMIT && oldest !== undefined) this.suppressedPairs.delete(oldest);
    }
  }

  list(photoIds: readonly string[], includeSecond: boolean): AlbumRecommendationResult[] {
    // These maps live only for this bounded request. A later request always sees
    // current metadata, custody and memberships.
    const tagEvidence = new Map<string, { readonly exact: readonly TaggedPhoto[]; readonly complete: boolean }>();
    const captureNeighbors = new Map<string, readonly Neighbor[]>();
    const explicitAlbums = new Map<string, readonly string[]>();
    return [...new Set(photoIds)].flatMap((id) => {
      const photo = this.subject(id);
      if (photo === undefined) return [];
      const albumSignals = new Map<string, Signals>();
      const signal = (albumId: string): Signals =>
        cached<Signals>(albumSignals, albumId, () => ({ explicitTags: [], memberTags: new Map(), capture: null }));
      const photoTags = tags(photo)
        .filter((tag) => /\p{L}|\p{N}/u.test(tag) && !genericTags.has(photoTagKey(tag)))
        .slice(0, MAX_SIGNAL_TAGS);
      for (const tag of photoTags) {
        const key = photoTagKey(tag);
        const { exact, complete } = cached(tagEvidence, key, () => {
          const nearby = this.tagNeighbors(tag);
          return {
            exact: nearby.filter((neighbor) => tags(neighbor).some((value) => photoTagKey(value) === key)),
            complete: nearby.length <= NEIGHBOR_LIMIT,
          };
        });
        if (exact.length > NEIGHBOR_LIMIT) continue;
        for (const albumId of cached(explicitAlbums, key, () => this.explicitAlbums(key))) signal(albumId).explicitTags.push(tag);
        // A full FTS page can contain phrases like "Orchid show". It cannot
        // establish exact-tag frequency or fairly sample member evidence.
        if (!complete) continue;
        for (const { albumId, count } of this.memberSupport(photo, exact)) signal(albumId).memberTags.set(tag, count);
      }
      if (photo.place !== null && photo.place.trim() !== '' && photo.day !== null) {
        const { day, place } = photo;
        const nearby = cached(captureNeighbors, JSON.stringify([place, day]), () => this.captureNeighbors(day, place));
        if (nearby.length <= NEIGHBOR_LIMIT) {
          for (const { albumId, count } of this.memberSupport(photo, nearby)) signal(albumId).capture = { place, count };
        }
      }
      const candidates = [...albumSignals.keys()].filter((albumId) => !this.suppressedPairs.has(JSON.stringify([photo.id, albumId])));
      const albums = new Map(this.targets(photo.id, candidates).map((album) => [album.id, album]));
      const ranked = rankAlbumRecommendations(
        [...albums.keys()].flatMap((albumId) => {
          const evidence = albumSignals.get(albumId);
          return evidence === undefined ? [] : [{ id: albumId, size: this.albumSize(albumId), ...evidence }];
        }),
      );
      const matches = ranked.slice(0, includeSecond ? 2 : 1).flatMap(({ id: albumId, reason }) => {
        const album = albums.get(albumId);
        return album === undefined ? [] : [{ albumId, name: album.name, path: this.folderPath(album.parentId), reason }];
      });
      return [{ photoId: photo.id, fileName: photo.fileName, matches }];
    });
  }

  setDismissed(photoId: string, albumId: string, dismissed: boolean): boolean {
    if (this.subject(photoId) === undefined) return false;
    if (dismissed && this.targets(photoId, [albumId]).length === 0) return false;
    const statement = dismissed
      ? 'INSERT OR IGNORE INTO album_recommendation_dismissals(photo_id, album_id) VALUES (@photoId, @albumId)'
      : 'DELETE FROM album_recommendation_dismissals WHERE photo_id = @photoId AND album_id = @albumId';
    return runNamedChanges(this.db, statement, { photoId, albumId }) === 1;
  }

  private subject(id: string): Subject | undefined {
    return queryGet<Subject>(
      this.db,
      'SELECT ' +
        photoColumns +
        ', p.file_name AS fileName, p.place, substr(p.taken_at, 1, 10) AS day' +
        ' FROM main.ordinary_visible_photos p JOIN keys k ON k.id = p.key_id WHERE p.id = ? AND ' +
        eligible,
      id,
    );
  }

  private tagNeighbors(tag: string): TaggedPhoto[] {
    const phrase = 'metadata_tags_search : "' + tag.replaceAll('"', '""') + '"';
    return queryAll<TaggedPhoto>(
      this.db,
      'SELECT ' +
        photoColumns +
        ' FROM photos_fts CROSS JOIN main.photos p ON p.rowid = photos_fts.rowid' +
        ' JOIN keys k ON k.id = p.key_id WHERE photos_fts MATCH @phrase AND ' +
        eligible +
        ' LIMIT @limit',
      { phrase, limit: NEIGHBOR_LIMIT + 1 },
    );
  }

  private captureNeighbors(day: string, place: string): Neighbor[] {
    return queryAll<Neighbor>(
      this.db,
      'SELECT p.id, p.content_hash AS original FROM main.ordinary_visible_photos p JOIN keys k ON k.id = p.key_id' +
        ' WHERE p.place = @place COLLATE NOCASE AND p.taken_at >= @day AND p.taken_at < @end AND ' +
        eligible +
        ' LIMIT @limit',
      { day, end: day + '~', place, limit: NEIGHBOR_LIMIT + 1 },
    );
  }

  private explicitAlbums(key: string): string[] {
    const rows = queryAll<{ id: string }>(
      this.db,
      'SELECT DISTINCT a.id FROM collection_tags t JOIN collection_tag_links l ON l.tag_id = t.id' +
        ' JOIN collections a ON a.id = l.album_id WHERE t.recommendation_key = @key AND ' +
        target +
        ' LIMIT @limit',
      { key, limit: NEIGHBOR_LIMIT + 1 },
    );
    return rows.length > NEIGHBOR_LIMIT ? [] : rows.map(({ id }) => id);
  }

  private memberSupport(photo: Subject, neighbors: readonly Neighbor[]): readonly { albumId: string; count: number }[] {
    const ids = neighbors.filter(({ original }) => original !== photo.original).map(({ id }) => id);
    if (ids.length < 2) return [];
    const rows = queryAll<{ albumId: string; original: string }>(
      this.db,
      'SELECT m.album_id AS albumId, p.content_hash AS original FROM json_each(@ids) j' +
        ' CROSS JOIN collection_photos m ON m.photo_id = j.value' +
        ' JOIN photos p ON p.id = m.photo_id JOIN collections a ON a.id = m.album_id' +
        ' WHERE ' +
        target +
        ' LIMIT @limit',
      { ids: JSON.stringify(ids), limit: MEMBERSHIP_LIMIT + 1 },
    );
    if (rows.length > MEMBERSHIP_LIMIT) return [];
    const byAlbum = new Map<string, Set<string>>();
    for (const row of rows) cached(byAlbum, row.albumId, () => new Set<string>()).add(row.original);
    return [...byAlbum].flatMap(([albumId, originals]) => (originals.size < 2 ? [] : [{ albumId, count: originals.size }]));
  }

  private targets(photoId: string, albumIds: readonly string[]): Album[] {
    if (albumIds.length === 0) return [];
    return queryAll<Album>(
      this.db,
      'SELECT a.id, a.name, a.parent_id AS parentId FROM json_each(@albumIds) j CROSS JOIN collections a ON a.id = j.value' +
        ' WHERE ' +
        target +
        ' AND NOT EXISTS (SELECT 1 FROM collection_photos m WHERE m.album_id = a.id AND m.photo_id = @photoId)' +
        ' AND NOT EXISTS (SELECT 1 FROM album_recommendation_dismissals d WHERE d.album_id = a.id AND d.photo_id = @photoId)',
      { albumIds: JSON.stringify(albumIds), photoId },
    );
  }

  private albumSize(albumId: string): number {
    return (
      queryGet<{ count: number }>(
        this.db,
        'SELECT count(*) AS count FROM (SELECT m.photo_id FROM collection_photos m' +
          ' CROSS JOIN photos p ON p.id = m.photo_id JOIN keys k ON k.id = p.key_id WHERE m.album_id = ? AND ' +
          eligible +
          ' LIMIT ?)',
        albumId,
        MAX_ALBUM_SIZE,
      )?.count ?? 0
    );
  }

  private folderPath(parentId: string | null): string[] {
    const path: string[] = [];
    let id = parentId;
    while (id !== null) {
      const folder = queryGet<Album>(this.db, 'SELECT id, name, parent_id AS parentId FROM collections WHERE id = ?', id);
      if (folder === undefined || path.length >= 16) break;
      path.unshift(folder.name);
      id = folder.parentId;
    }
    return path;
  }
}
