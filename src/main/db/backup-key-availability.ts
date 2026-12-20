import { BACKUP_UPLOAD_OWNER_SQL } from './backup-replacement-debt.js';
import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';

import { queryAll } from './sql.js';

/** Queries using this predicate bind the owning photos row as p. Original
 * and companion custody jointly determine whether backup may touch a photo.
 * Scoped metadata also requires an authenticated process-local projection. */
export const PHOTO_HAS_ABSENT_KEY_SQL = `EXISTS (SELECT 1 FROM keys k WHERE k.id = p.key_id AND k.material_present = 0)
  OR EXISTS (SELECT 1 FROM retained_photo_keys r JOIN keys k ON k.id = r.key_id
    WHERE r.photo_id = p.id AND k.material_present = 0)
  OR EXISTS (SELECT 1 FROM photo_sidecars s JOIN keys k ON k.id = s.key_id
    WHERE s.photo_id = p.id AND k.material_present = 0)
  OR EXISTS (SELECT 1 FROM scoped_metadata s JOIN keys sk ON sk.id = s.key_id
    LEFT JOIN temp.scoped_metadata_cache c ON c.kind = s.kind AND c.object_id = s.object_id
    WHERE s.kind = 'item' AND s.object_id = p.id AND (sk.material_present = 0 OR c.object_id IS NULL))
  OR EXISTS (SELECT 1 FROM scoped_item_spaces link JOIN scoped_metadata s ON s.kind = 'space' AND s.object_id = link.space_id
    JOIN keys k ON k.id = s.key_id LEFT JOIN temp.scoped_metadata_cache c ON c.kind = s.kind AND c.object_id = s.object_id
    WHERE link.photo_id = p.id AND (k.material_present = 0 OR c.object_id IS NULL))`;

export function unavailableKeyIdsForPhoto(db: BetterSqlite3.Database, photoId: string): readonly number[] {
  return queryAll<{ id: number }>(
    db,
    `SELECT k.id FROM photos p JOIN keys k ON k.id = p.key_id
    WHERE p.id = @id AND k.material_present = 0
    UNION SELECT k.id FROM retained_photo_keys r JOIN keys k ON k.id = r.key_id
    WHERE r.photo_id = @id AND k.material_present = 0
    UNION SELECT k.id FROM photo_sidecars s JOIN keys k ON k.id = s.key_id
    WHERE s.photo_id = @id AND k.material_present = 0
    UNION SELECT k.id FROM scoped_metadata s JOIN keys k ON k.id = s.key_id
    LEFT JOIN temp.scoped_metadata_cache c ON c.kind = s.kind AND c.object_id = s.object_id
    WHERE s.kind = 'item' AND s.object_id = @id AND (k.material_present = 0 OR c.object_id IS NULL)
    UNION SELECT k.id FROM scoped_item_spaces link JOIN scoped_metadata s ON s.kind = 'space' AND s.object_id = link.space_id
    JOIN keys k ON k.id = s.key_id LEFT JOIN temp.scoped_metadata_cache c ON c.kind = s.kind AND c.object_id = s.object_id
    WHERE link.photo_id = @id AND (k.material_present = 0 OR c.object_id IS NULL) ORDER BY id`,
    { id: photoId },
  ).map((row) => row.id);
}

/** Bulk audit membership: compact IDs let race/reconciliation skips deduplicate
 * without per-photo queries or materializing full photo records. */
export function lockedDirtySnapshot(db: BetterSqlite3.Database): { photoIds: readonly string[]; keyIds: readonly number[] } {
  const row = queryAll<{ photoIds: string; keyIds: string | null }>(
    db,
    `WITH dirty AS (
    SELECT p.id, p.key_id FROM ordinary_visible_photos p JOIN sync_ledger l ON l.photo_id = p.id
    WHERE l.dirty = 1 AND l.coverage = 'included' AND ${BACKUP_UPLOAD_OWNER_SQL}
  ), locked AS (
    SELECT d.id AS photoId, k.id AS keyId FROM dirty d JOIN keys k ON k.id = d.key_id WHERE k.material_present = 0
    UNION
    SELECT d.id AS photoId, k.id AS keyId FROM dirty d JOIN retained_photo_keys r ON r.photo_id = d.id
      JOIN keys k ON k.id = r.key_id WHERE k.material_present = 0
    UNION
    SELECT d.id AS photoId, k.id AS keyId FROM dirty d JOIN photo_sidecars s ON s.photo_id = d.id
      JOIN keys k ON k.id = s.key_id WHERE k.material_present = 0
    UNION
    SELECT d.id AS photoId, k.id AS keyId FROM dirty d JOIN scoped_metadata s ON s.kind = 'item' AND s.object_id = d.id
      JOIN keys k ON k.id = s.key_id
      LEFT JOIN temp.scoped_metadata_cache c ON c.kind = s.kind AND c.object_id = s.object_id
      WHERE k.material_present = 0 OR c.object_id IS NULL
    UNION
    SELECT d.id AS photoId, k.id AS keyId FROM dirty d JOIN scoped_item_spaces link ON link.photo_id = d.id
      JOIN scoped_metadata s ON s.kind = 'space' AND s.object_id = link.space_id
      JOIN keys k ON k.id = s.key_id LEFT JOIN temp.scoped_metadata_cache c ON c.kind = s.kind AND c.object_id = s.object_id
      WHERE k.material_present = 0 OR c.object_id IS NULL
  ) SELECT json_group_array(DISTINCT photoId) AS photoIds, group_concat(DISTINCT keyId) AS keyIds FROM locked`,
  )[0];
  return { photoIds: JSON.parse(row?.photoIds ?? '[]') as string[], keyIds: row?.keyIds?.split(',').map(Number) ?? [] };
}
