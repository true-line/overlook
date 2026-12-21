import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';

// SQLite retargets foreign keys and triggers on ALTER TABLE RENAME, including
// the collection parent link, interop album links, and scoped metadata guards.
export function migrateCollectionTableNames(db: BetterSqlite3.Database): void {
  db.exec(`
    ALTER TABLE albums RENAME TO collections;
    ALTER TABLE album_photos RENAME TO collection_photos;
    ALTER TABLE album_tags RENAME TO collection_tags;
    ALTER TABLE album_tag_links RENAME TO collection_tag_links;

    DROP INDEX idx_albums_parent;
    CREATE INDEX idx_collections_parent ON collections (parent_id, position);
    DROP INDEX idx_album_photos_photo;
    CREATE INDEX idx_collection_photos_photo ON collection_photos (photo_id, album_id);
    DROP INDEX idx_photos_hidden_by_albums;
    CREATE INDEX idx_photos_hidden_by_collections ON photos (id) WHERE in_all_photos = 0;

    -- Keep this view's name for the scoped projection installed on open.
    DROP VIEW main.ordinary_visible_photos;
    CREATE VIEW main.ordinary_visible_photos AS
      SELECT p.* FROM photos p
      WHERE NOT EXISTS (
        SELECT 1 FROM protected_photo_migration_items item WHERE item.photo_id = p.id
      );
  `);
}
