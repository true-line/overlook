import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';

/** Recovery can replace an original without replacing its derivative envelopes.
 * Keep their prior custody conservatively until the owning photo is purged. */
export function migrateRetainedPhotoKeys(db: BetterSqlite3.Database): void {
  db.exec(`CREATE TABLE retained_photo_keys (
    photo_id TEXT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
    key_id INTEGER NOT NULL REFERENCES keys(id),
    PRIMARY KEY (photo_id, key_id)
  );
  CREATE INDEX idx_retained_photo_keys_key ON retained_photo_keys(key_id, photo_id);`);
}

/** Photo queries bind p to the photo and k to its original's key. */
export const PHOTO_KEY_PRESENT_SQL = `CASE WHEN EXISTS (
  SELECT 1 FROM retained_photo_keys r JOIN keys rk ON rk.id = r.key_id
  WHERE r.photo_id = p.id AND rk.material_present = 0
) OR EXISTS (
  SELECT 1 FROM scoped_metadata s JOIN keys sk ON sk.id = s.key_id
  LEFT JOIN temp.scoped_metadata_cache c ON c.kind = s.kind AND c.object_id = s.object_id
  WHERE s.kind = 'item' AND s.object_id = p.id AND
    (sk.material_present = 0 OR c.object_id IS NULL OR COALESCE(k.material_present, 0) = 0)
) OR EXISTS (
  SELECT 1 FROM scoped_item_spaces link JOIN scoped_metadata s ON s.kind = 'space' AND s.object_id = link.space_id
  JOIN keys sk ON sk.id = s.key_id
  LEFT JOIN temp.scoped_metadata_cache c ON c.kind = s.kind AND c.object_id = s.object_id
  WHERE link.photo_id = p.id AND (sk.material_present = 0 OR c.object_id IS NULL)
) THEN 0 ELSE k.material_present END`;

/** Name one absent required key; importing it lets the next read expose any
 * remaining missing key without confusing it with the current write key. */
export const PHOTO_MISSING_KEY_SQL = `CASE WHEN k.material_present = 0 THEN p.key_id ELSE (
  SELECT MIN(key_id) FROM (
    SELECT r.key_id FROM retained_photo_keys r JOIN keys rk ON rk.id = r.key_id
    WHERE r.photo_id = p.id AND rk.material_present = 0
    UNION ALL SELECT s.key_id FROM scoped_metadata s JOIN keys sk ON sk.id = s.key_id
    WHERE s.kind = 'item' AND s.object_id = p.id AND sk.material_present = 0
    UNION ALL SELECT s.key_id FROM scoped_item_spaces link
    JOIN scoped_metadata s ON s.kind = 'space' AND s.object_id = link.space_id
    JOIN keys sk ON sk.id = s.key_id WHERE link.photo_id = p.id AND sk.material_present = 0
  )
) END`;
