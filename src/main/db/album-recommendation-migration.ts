import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';

import { normalizedTagKey } from '../../shared/library/photo-metadata.js';
import { queryAll, run } from './sql.js';

export function migrateAlbumRecommendations(db: BetterSqlite3.Database): void {
  db.exec(`
    ALTER TABLE collection_tags ADD COLUMN recommendation_key TEXT NOT NULL DEFAULT '';
    CREATE INDEX idx_album_recommendation_tag_key ON collection_tags(recommendation_key, id);
    CREATE INDEX idx_album_recommendation_capture ON photos(place COLLATE NOCASE, taken_at)
      WHERE taken_at IS NOT NULL AND deleted_at IS NULL;
    CREATE INDEX idx_collection_tag_links_tag ON collection_tag_links(tag_id, album_id);
    CREATE TABLE album_recommendation_dismissals (
      photo_id TEXT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
      album_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
      PRIMARY KEY (photo_id, album_id)
    ) WITHOUT ROWID;
    CREATE INDEX idx_album_recommendation_dismissals_album ON album_recommendation_dismissals(album_id);
    CREATE TRIGGER album_recommendation_forget_on_protection
      AFTER INSERT ON protected_photo_migration_items
      BEGIN
        DELETE FROM album_recommendation_dismissals WHERE photo_id = NEW.photo_id;
      END;
  `);
  for (const tag of queryAll<{ id: string; name: string }>(db, 'SELECT id, name FROM collection_tags')) {
    run(db, 'UPDATE collection_tags SET recommendation_key = ? WHERE id = ?', normalizedTagKey(tag.name), tag.id);
  }
}
