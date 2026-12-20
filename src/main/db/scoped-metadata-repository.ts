import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';

import { queryAll, queryGet, run, runNamed } from './sql.js';

export type ScopedMetadataKind = 'item' | 'space';

export interface ScopedMetadataRow {
  readonly kind: ScopedMetadataKind;
  readonly objectId: string;
  readonly keyId: number;
  readonly blobRef: string | null;
  readonly sealed: Buffer;
}

export interface ScopedBackupRow extends ScopedMetadataRow {
  readonly spaceId: string | null;
  readonly ciphertextSha256: string | null;
  readonly ciphertextBytes: number | null;
}

/** Durable photo rows may retain only key-independent placeholders. */
function unredactedPhoto(alias: string, blobRef: string): string {
  return `(${alias}.file_name <> '[locked]' OR ${alias}.file_kind <> 'other' OR ${alias}.width <> 0 OR ${alias}.height <> 0
    OR ${alias}.content_hash <> ${blobRef} OR ${alias}.derivative_key <> ${blobRef}
    OR ${alias}.camera IS NOT NULL OR ${alias}.lens IS NOT NULL OR ${alias}.iso IS NOT NULL
    OR ${alias}.aperture IS NOT NULL OR ${alias}.shutter IS NOT NULL OR ${alias}.focal_length IS NOT NULL
    OR ${alias}.taken_at IS NOT NULL OR ${alias}.gps_lat IS NOT NULL OR ${alias}.gps_lon IS NOT NULL
    OR ${alias}.place IS NOT NULL OR ${alias}.import_source <> 'scoped' OR ${alias}.favorite <> 0
    OR ${alias}.is_original <> 0 OR ${alias}.user_title IS NOT NULL OR ${alias}.user_description IS NOT NULL
    OR ${alias}.imported_keywords <> '[]' OR ${alias}.user_tags <> '[]' OR ${alias}.suppressed_keywords <> '[]'
    OR ${alias}.metadata_tags_search <> '' OR ${alias}.media_info IS NOT NULL
    OR ${alias}.variant_source_id IS NOT NULL OR ${alias}.asset_owner_id IS NOT NULL OR ${alias}.edit_head IS NOT NULL)`;
}

const RELATED_TABLES = [
  'album_photos',
  'photo_sidecars',
  'edit_revisions',
  'photo_provenance',
  'photo_fingerprints',
  'photo_embeddings',
  'photo_embedding_deferrals',
] as const;

function relatedDataGuards(): string {
  return RELATED_TABLES.map(
    (table) => `
    CREATE TRIGGER scoped_${table}_insert BEFORE INSERT ON ${table}
      WHEN EXISTS (SELECT 1 FROM scoped_metadata s WHERE s.kind = 'item' AND s.object_id = NEW.photo_id)
      BEGIN SELECT RAISE(ABORT, 'scoped item requires sealed associated metadata'); END;
    CREATE TRIGGER scoped_${table}_update BEFORE UPDATE OF photo_id ON ${table}
      WHEN EXISTS (SELECT 1 FROM scoped_metadata s WHERE s.kind = 'item' AND s.object_id = NEW.photo_id)
      BEGIN SELECT RAISE(ABORT, 'scoped item requires sealed associated metadata'); END;`,
  ).join('\n');
}

/** Only ciphertext and key-independent identity are durable. */
export function migrateScopedMetadata(db: BetterSqlite3.Database): void {
  db.exec(`
    CREATE TABLE scoped_metadata (
      kind TEXT NOT NULL CHECK (kind IN ('item', 'space')),
      object_id TEXT NOT NULL,
      key_id INTEGER NOT NULL REFERENCES keys(id),
      blob_ref TEXT CHECK ((kind = 'space' AND blob_ref IS NULL) OR
        (kind = 'item' AND blob_ref IS NOT NULL AND length(blob_ref) = 64 AND blob_ref NOT GLOB '*[^0-9a-f]*')),
      ciphertext_sha256 TEXT CHECK (ciphertext_sha256 IS NULL OR (length(ciphertext_sha256) = 64 AND ciphertext_sha256 NOT GLOB '*[^0-9a-f]*')),
      ciphertext_bytes INTEGER CHECK (ciphertext_bytes IS NULL OR ciphertext_bytes >= 0),
      sealed BLOB NOT NULL CHECK (length(sealed) >= 56 AND substr(sealed, 1, 4) = x'4f564c4b'),
      CHECK ((ciphertext_sha256 IS NULL) = (ciphertext_bytes IS NULL)),
      CHECK (kind = 'item' OR ciphertext_sha256 IS NULL),
      PRIMARY KEY (kind, object_id)
    ) WITHOUT ROWID;
    CREATE INDEX scoped_metadata_by_key ON scoped_metadata(key_id, kind, object_id);
    CREATE UNIQUE INDEX scoped_metadata_blob_ref ON scoped_metadata(blob_ref) WHERE blob_ref IS NOT NULL;
    CREATE TABLE scoped_item_spaces (
      photo_id TEXT PRIMARY KEY REFERENCES photos(id) ON DELETE CASCADE,
      space_kind TEXT NOT NULL DEFAULT 'space' CHECK (space_kind = 'space'),
      space_id TEXT NOT NULL,
      FOREIGN KEY (space_kind, space_id) REFERENCES scoped_metadata(kind, object_id) ON DELETE RESTRICT
    ) WITHOUT ROWID;
    CREATE INDEX scoped_item_spaces_by_space ON scoped_item_spaces(space_id, photo_id);
    CREATE TRIGGER scoped_metadata_key_insert BEFORE INSERT ON scoped_metadata
      WHEN NOT EXISTS (SELECT 1 FROM keys WHERE id = NEW.key_id AND kind = NEW.kind)
      BEGIN SELECT RAISE(ABORT, 'scoped metadata key kind mismatch'); END;
    CREATE TRIGGER scoped_metadata_key_update BEFORE UPDATE OF key_id, kind ON scoped_metadata
      WHEN NOT EXISTS (SELECT 1 FROM keys WHERE id = NEW.key_id AND kind = NEW.kind)
      BEGIN SELECT RAISE(ABORT, 'scoped metadata key kind mismatch'); END;
    CREATE TRIGGER scoped_item_redaction_insert BEFORE INSERT ON scoped_metadata
      WHEN NEW.kind = 'item' AND EXISTS (SELECT 1 FROM photos p WHERE p.id = NEW.object_id AND ${unredactedPhoto('p', 'NEW.blob_ref')})
      BEGIN SELECT RAISE(ABORT, 'scoped photo row contains metadata'); END;
    CREATE TRIGGER scoped_item_related_insert BEFORE INSERT ON scoped_metadata
      WHEN NEW.kind = 'item' AND (${RELATED_TABLES.map((table) => `EXISTS (SELECT 1 FROM ${table} WHERE photo_id = NEW.object_id)`).join(' OR ')}
        OR EXISTS (SELECT 1 FROM boards b, json_each(b.placements) placement WHERE json_extract(placement.value, '$.photoId') = NEW.object_id))
      BEGIN SELECT RAISE(ABORT, 'scoped item has unsealed associated metadata'); END;
    CREATE TRIGGER scoped_item_related_update BEFORE UPDATE OF kind, object_id ON scoped_metadata
      WHEN NEW.kind = 'item' AND (${RELATED_TABLES.map((table) => `EXISTS (SELECT 1 FROM ${table} WHERE photo_id = NEW.object_id)`).join(' OR ')}
        OR EXISTS (SELECT 1 FROM boards b, json_each(b.placements) placement WHERE json_extract(placement.value, '$.photoId') = NEW.object_id))
      BEGIN SELECT RAISE(ABORT, 'scoped item has unsealed associated metadata'); END;
    CREATE TRIGGER scoped_item_redaction_update BEFORE UPDATE OF kind, object_id ON scoped_metadata
      WHEN NEW.kind = 'item' AND EXISTS (SELECT 1 FROM photos p WHERE p.id = NEW.object_id AND ${unredactedPhoto('p', 'NEW.blob_ref')})
      BEGIN SELECT RAISE(ABORT, 'scoped photo row contains metadata'); END;
    CREATE TRIGGER scoped_photo_redaction_insert BEFORE INSERT ON photos
      WHEN EXISTS (SELECT 1 FROM scoped_metadata s WHERE s.kind = 'item' AND s.object_id = NEW.id AND ${unredactedPhoto('NEW', 's.blob_ref')})
      BEGIN SELECT RAISE(ABORT, 'scoped photo row contains metadata'); END;
    CREATE TRIGGER scoped_photo_redaction_update BEFORE UPDATE ON photos
      WHEN EXISTS (SELECT 1 FROM scoped_metadata s WHERE s.kind = 'item' AND s.object_id = NEW.id AND ${unredactedPhoto('NEW', 's.blob_ref')})
      BEGIN SELECT RAISE(ABORT, 'scoped photo row contains metadata'); END;
    CREATE TRIGGER scoped_photo_metadata_delete AFTER DELETE ON photos
      BEGIN DELETE FROM scoped_metadata WHERE kind = 'item' AND object_id = OLD.id; END;
    CREATE TRIGGER scoped_board_insert BEFORE INSERT ON boards
      WHEN EXISTS (SELECT 1 FROM json_each(NEW.placements) placement JOIN scoped_metadata s
        ON s.kind = 'item' AND s.object_id = json_extract(placement.value, '$.photoId'))
      BEGIN SELECT RAISE(ABORT, 'scoped item requires sealed associated metadata'); END;
    CREATE TRIGGER scoped_board_update BEFORE UPDATE OF placements ON boards
      WHEN EXISTS (SELECT 1 FROM json_each(NEW.placements) placement JOIN scoped_metadata s
        ON s.kind = 'item' AND s.object_id = json_extract(placement.value, '$.photoId'))
      BEGIN SELECT RAISE(ABORT, 'scoped item requires sealed associated metadata'); END;
    ${relatedDataGuards()}
  `);
}

/** The projection is process-local and never survives database closure. */
export function initializeScopedMetadataCache(db: BetterSqlite3.Database): void {
  db.exec(`CREATE TEMP TABLE scoped_metadata_cache (
    kind TEXT NOT NULL,
    object_id TEXT NOT NULL,
    projection TEXT NOT NULL CHECK (json_valid(projection)),
    PRIMARY KEY (kind, object_id)
  ) WITHOUT ROWID;
  CREATE VIRTUAL TABLE temp.scoped_photos_fts USING fts5(file_name, place, camera, user_title, user_description, metadata_tags_search);
  CREATE TEMP TRIGGER scoped_cache_fts_insert AFTER INSERT ON scoped_metadata_cache WHEN NEW.kind = 'item' BEGIN
    INSERT INTO scoped_photos_fts(rowid, file_name, place, camera, user_title, user_description, metadata_tags_search)
    SELECT p.rowid, json_extract(NEW.projection, '$.fileName'), json_extract(NEW.projection, '$.place'),
      json_extract(NEW.projection, '$.camera'), json_extract(NEW.projection, '$.title'),
      json_extract(NEW.projection, '$.description'), json_extract(NEW.projection, '$.metadataTagsSearch')
    FROM main.photos p WHERE p.id = NEW.object_id;
  END;
  CREATE TEMP TRIGGER scoped_cache_fts_delete AFTER DELETE ON scoped_metadata_cache WHEN OLD.kind = 'item' BEGIN
    DELETE FROM scoped_photos_fts WHERE rowid IN (SELECT rowid FROM main.photos WHERE id = OLD.object_id);
  END;
  CREATE TEMP TRIGGER scoped_cache_fts_update AFTER UPDATE ON scoped_metadata_cache WHEN NEW.kind = 'item' BEGIN
    DELETE FROM scoped_photos_fts WHERE rowid IN (SELECT rowid FROM main.photos WHERE id = NEW.object_id);
    INSERT INTO scoped_photos_fts(rowid, file_name, place, camera, user_title, user_description, metadata_tags_search)
    SELECT p.rowid, json_extract(NEW.projection, '$.fileName'), json_extract(NEW.projection, '$.place'),
      json_extract(NEW.projection, '$.camera'), json_extract(NEW.projection, '$.title'),
      json_extract(NEW.projection, '$.description'), json_extract(NEW.projection, '$.metadataTagsSearch')
    FROM main.photos p WHERE p.id = NEW.object_id;
  END;`);
  if (queryGet<{ found: number }>(db, `SELECT 1 AS found FROM scoped_metadata WHERE kind = 'item' LIMIT 1`) !== undefined) {
    installScopedPhotoView(db);
  }
}

const PHOTO_PROJECTION: Readonly<Record<string, string>> = {
  file_name: 'fileName',
  file_kind: 'fileKind',
  width: 'width',
  height: 'height',
  content_hash: 'contentHash',
  derivative_key: 'derivativeKey',
  variant_source_id: 'variantSourceId',
  asset_owner_id: 'assetOwnerId',
  camera: 'camera',
  lens: 'lens',
  iso: 'iso',
  aperture: 'aperture',
  shutter: 'shutter',
  focal_length: 'focalLength',
  taken_at: 'takenAt',
  gps_lat: 'gpsLat',
  gps_lon: 'gpsLon',
  place: 'place',
  import_source: 'importSource',
  favorite: 'favorite',
  is_original: 'isOriginal',
  user_title: 'title',
  user_description: 'description',
  imported_keywords: 'importedKeywords',
  user_tags: 'userTags',
  suppressed_keywords: 'suppressedKeywords',
  metadata_tags_search: 'metadataTagsSearch',
  metadata_version: 'metadataVersion',
  media_info: 'mediaInfo',
};

/** The ordinary path stays unchanged until a scoped item exists. */
function installScopedPhotoView(db: BetterSqlite3.Database): void {
  const columns = queryAll<{ name: string }>(db, 'PRAGMA main.table_info(photos)');
  const projection = columns
    .map(({ name }) => {
      const column = `p."${name.replace(/"/gu, '""')}"`;
      const path = PHOTO_PROJECTION[name];
      return `${path === undefined ? column : `COALESCE(json_extract(c.projection, '$.${path}'), ${column})`} AS "${name.replace(/"/gu, '""')}"`;
    })
    .join(', ');
  db.exec(`CREATE TEMP VIEW IF NOT EXISTS ordinary_visible_photos AS
    SELECT ${projection} FROM main.ordinary_visible_photos p
    LEFT JOIN main.scoped_metadata s ON s.kind = 'item' AND s.object_id = p.id
    LEFT JOIN main.keys sk ON sk.id = s.key_id
    LEFT JOIN main.keys original_key ON original_key.id = p.key_id
    LEFT JOIN main.scoped_item_spaces link ON link.photo_id = p.id
    LEFT JOIN main.scoped_metadata space ON space.kind = 'space' AND space.object_id = link.space_id
    LEFT JOIN main.keys space_key ON space_key.id = space.key_id
    LEFT JOIN temp.scoped_metadata_cache space_cache ON space_cache.kind = 'space' AND space_cache.object_id = link.space_id
    LEFT JOIN temp.scoped_metadata_cache c ON c.kind = 'item' AND c.object_id = p.id AND sk.material_present = 1
      AND original_key.material_present = 1
      AND NOT EXISTS (SELECT 1 FROM main.retained_photo_keys retained JOIN main.keys held ON held.id = retained.key_id
        WHERE retained.photo_id = p.id AND held.material_present = 0)
      AND (link.photo_id IS NULL OR (space_key.material_present = 1 AND space_cache.object_id IS NOT NULL))`);
  db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS scoped_photo_fts_insert AFTER INSERT ON main.photos BEGIN
    INSERT INTO scoped_photos_fts(rowid, file_name, place, camera, user_title, user_description, metadata_tags_search)
    SELECT NEW.rowid, json_extract(c.projection, '$.fileName'), json_extract(c.projection, '$.place'),
      json_extract(c.projection, '$.camera'), json_extract(c.projection, '$.title'),
      json_extract(c.projection, '$.description'), json_extract(c.projection, '$.metadataTagsSearch')
    FROM scoped_metadata_cache c WHERE c.kind = 'item' AND c.object_id = NEW.id;
  END;
  CREATE TEMP TRIGGER IF NOT EXISTS scoped_photo_fts_delete AFTER DELETE ON main.photos BEGIN
    DELETE FROM scoped_photos_fts WHERE rowid = OLD.rowid;
    DELETE FROM scoped_metadata_cache WHERE kind = 'item' AND object_id = OLD.id;
  END;`);
}

export class ScopedMetadataRepository {
  constructor(private readonly db: BetterSqlite3.Database) {}

  put(row: ScopedMetadataRow): void {
    this.save(row);
  }

  /** Called only after main authenticated the previous document and sealed its replacement. */
  replaceAuthenticated(row: ScopedMetadataRow, expected: ScopedMetadataRow): void {
    this.save(row, expected);
  }

  private save(row: ScopedMetadataRow, expected?: ScopedMetadataRow): void {
    this.db.transaction(() => {
      const previous = this.get(row.kind, row.objectId);
      if (
        expected !== undefined &&
        (previous === undefined ||
          previous.keyId !== expected.keyId ||
          expected.kind !== row.kind ||
          expected.objectId !== row.objectId ||
          !previous.sealed.equals(expected.sealed))
      ) {
        throw new Error('scoped metadata changed before publication');
      }
      if (previous !== undefined && previous.blobRef !== row.blobRef) throw new Error('scoped blob reference is immutable');
      if (previous !== undefined && previous.keyId !== row.keyId && expected === undefined)
        throw new Error('changing scoped metadata custody requires rotation');
      run(this.db, 'DELETE FROM temp.scoped_metadata_cache WHERE kind = ? AND object_id = ?', row.kind, row.objectId);
      runNamed(
        this.db,
        `INSERT INTO scoped_metadata(kind, object_id, key_id, blob_ref, sealed) VALUES (@kind, @objectId, @keyId, @blobRef, @sealed)
         ON CONFLICT(kind, object_id) DO UPDATE SET key_id = excluded.key_id, sealed = excluded.sealed`,
        { ...row },
      );
    })();
    if (row.kind === 'item') installScopedPhotoView(this.db);
  }

  get(kind: ScopedMetadataKind, objectId: string): ScopedMetadataRow | undefined {
    return queryGet<ScopedMetadataRow>(
      this.db,
      'SELECT kind, object_id AS objectId, key_id AS keyId, blob_ref AS blobRef, sealed FROM scoped_metadata WHERE kind = ? AND object_id = ?',
      kind,
      objectId,
    );
  }

  ownerForRef(blobRef: string): string | undefined {
    return queryGet<{ objectId: string }>(
      this.db,
      "SELECT object_id AS objectId FROM scoped_metadata WHERE kind = 'item' AND blob_ref = ?",
      blobRef,
    )?.objectId;
  }

  byKeyPage(keyId: number, kind: ScopedMetadataKind, after: string, limit: number): readonly ScopedMetadataRow[] {
    return queryAll<ScopedMetadataRow>(
      this.db,
      `SELECT kind, object_id AS objectId, key_id AS keyId, blob_ref AS blobRef, sealed FROM scoped_metadata
       WHERE key_id = @keyId AND kind = @kind AND object_id > @after ORDER BY object_id LIMIT @limit`,
      { keyId, kind, after, limit },
    );
  }

  affectedByKey(keyId: number, kind: ScopedMetadataKind, after: string, limit: number): readonly ScopedMetadataRow[] {
    return queryAll<ScopedMetadataRow>(
      this.db,
      `SELECT s.kind, s.object_id AS objectId, s.key_id AS keyId, s.blob_ref AS blobRef, s.sealed FROM scoped_metadata s
       WHERE s.kind = @kind AND s.object_id > @after AND
       (s.key_id = @keyId OR (s.kind = 'item' AND (
         EXISTS (SELECT 1 FROM photos p WHERE p.id = s.object_id AND p.key_id = @keyId) OR
         EXISTS (SELECT 1 FROM retained_photo_keys r WHERE r.photo_id = s.object_id AND r.key_id = @keyId) OR
         EXISTS (SELECT 1 FROM scoped_item_spaces link JOIN scoped_metadata space
           ON space.kind = 'space' AND space.object_id = link.space_id WHERE link.photo_id = s.object_id AND space.key_id = @keyId))))
       ORDER BY s.object_id LIMIT @limit`,
      { keyId, kind, after, limit },
    );
  }

  presentPage(kind: ScopedMetadataKind, after: string, limit: number): readonly ScopedMetadataRow[] {
    return queryAll<ScopedMetadataRow>(
      this.db,
      `SELECT s.kind, s.object_id AS objectId, s.key_id AS keyId, s.blob_ref AS blobRef, s.sealed
       FROM scoped_metadata s JOIN keys k ON k.id = s.key_id WHERE k.material_present = 1
         AND s.kind = @kind AND s.object_id > @after ORDER BY s.object_id LIMIT @limit`,
      { kind, after, limit },
    );
  }

  backupRows(): readonly ScopedBackupRow[] {
    return queryAll<ScopedBackupRow>(
      this.db,
      `SELECT s.kind, s.object_id AS objectId, s.key_id AS keyId, s.blob_ref AS blobRef, s.sealed,
        link.space_id AS spaceId, s.ciphertext_sha256 AS ciphertextSha256, s.ciphertext_bytes AS ciphertextBytes
       FROM scoped_metadata s LEFT JOIN scoped_item_spaces link ON s.kind = 'item' AND link.photo_id = s.object_id
       ORDER BY s.kind, s.object_id`,
    );
  }

  recordVerifiedBlob(objectId: string, blobRef: string, sha256: string, bytes: number): void {
    if (this.get('item', objectId)?.blobRef !== blobRef) throw new Error('scoped original changed during upload');
    run(
      this.db,
      `UPDATE scoped_metadata SET ciphertext_sha256 = ?, ciphertext_bytes = ?
      WHERE kind = 'item' AND object_id = ?`,
      sha256,
      bytes,
      objectId,
    );
  }

  /** A stale decrypt cannot repopulate a removed key or a replaced document. */
  project(row: ScopedMetadataRow, projection: string): void {
    runNamed(
      this.db,
      `INSERT INTO temp.scoped_metadata_cache (kind, object_id, projection)
       SELECT s.kind, s.object_id, @projection FROM scoped_metadata s JOIN keys k ON k.id = s.key_id
       WHERE s.kind = @kind AND s.object_id = @objectId AND s.key_id = @keyId
         AND s.sealed = @sealed AND k.material_present = 1
         AND (s.kind <> 'item' OR NOT EXISTS (SELECT 1 FROM photos p WHERE p.id = s.object_id) OR
           EXISTS (SELECT 1 FROM photos p JOIN keys original_key ON original_key.id = p.key_id
             WHERE p.id = s.object_id AND original_key.material_present = 1
             AND NOT EXISTS (SELECT 1 FROM retained_photo_keys r JOIN keys held ON held.id = r.key_id
               WHERE r.photo_id = p.id AND held.material_present = 0)))
         AND (s.kind <> 'item' OR NOT EXISTS (SELECT 1 FROM scoped_item_spaces link WHERE link.photo_id = s.object_id)
           OR EXISTS (SELECT 1 FROM scoped_item_spaces link JOIN scoped_metadata space
             ON space.kind = 'space' AND space.object_id = link.space_id JOIN keys sk ON sk.id = space.key_id
             JOIN temp.scoped_metadata_cache sc ON sc.kind = 'space' AND sc.object_id = space.object_id
             WHERE link.photo_id = s.object_id AND sk.material_present = 1))
       ON CONFLICT(kind, object_id) DO UPDATE SET projection = excluded.projection`,
      { ...row, projection },
    );
  }

  projection(kind: ScopedMetadataKind, objectId: string): string | undefined {
    return queryGet<{ projection: string }>(
      this.db,
      'SELECT projection FROM temp.scoped_metadata_cache WHERE kind = ? AND object_id = ?',
      kind,
      objectId,
    )?.projection;
  }

  dropKey(keyId: number): void {
    run(
      this.db,
      `DELETE FROM temp.scoped_metadata_cache WHERE (kind, object_id) IN
      (SELECT kind, object_id FROM scoped_metadata WHERE key_id = ?
       UNION SELECT 'item', link.photo_id FROM scoped_item_spaces link JOIN scoped_metadata space
         ON space.kind = 'space' AND space.object_id = link.space_id WHERE space.key_id = ?
       UNION SELECT 'item', p.id FROM photos p WHERE p.key_id = ?
       UNION SELECT 'item', r.photo_id FROM retained_photo_keys r WHERE r.key_id = ?)`,
      keyId,
      keyId,
      keyId,
      keyId,
    );
  }

  assignSpace(photoId: string, spaceId: string): void {
    this.db.transaction(() => {
      run(this.db, "DELETE FROM temp.scoped_metadata_cache WHERE kind = 'item' AND object_id = ?", photoId);
      run(
        this.db,
        `INSERT INTO scoped_item_spaces(photo_id, space_id) VALUES (?, ?)
         ON CONFLICT(photo_id) DO UPDATE SET space_id = excluded.space_id`,
        photoId,
        spaceId,
      );
    })();
  }
}
