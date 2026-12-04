import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';

/** A redacted Move row stays in history but leaves both expiry indexes. */
export function migrateCommandPathExpiryIndexes(db: BetterSqlite3.Database): void {
  const pending = `sensitive_expires_at IS NOT NULL
    AND json_extract(inverse_json, '$.kind') = 'move-compensation'
    AND json_extract(inverse_json, '$.sourcePath') != ''`;
  db.exec(`
    CREATE INDEX idx_command_move_path_expiry ON command_records (sensitive_expires_at) WHERE ${pending};
    CREATE INDEX idx_command_move_path_age ON command_records (created_at) WHERE ${pending};
  `);
}
