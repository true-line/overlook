import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';

export function migrateSharedUnprotectCustody(db: BetterSqlite3.Database): void {
  db.exec(`ALTER TABLE protected_photo_migration_items ADD COLUMN shared_original_key_id INTEGER;
    ALTER TABLE protected_photo_migration_items ADD COLUMN target_write_key_id INTEGER;`);
}
