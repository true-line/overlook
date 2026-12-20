import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';

/** Device-local consent survives sync and restart, never enters a manifest. */
export function migrateKeyCustodyRemovals(db: BetterSqlite3.Database): void {
  db.exec(`CREATE TABLE key_custody_removals (
    key_id INTEGER PRIMARY KEY REFERENCES keys(id) ON DELETE CASCADE
  );`);
}
