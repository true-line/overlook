import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';
import { queryAll } from './sql.js';
import { PHOTO_KEY_PRESENT_SQL } from './retained-photo-keys.js';

/** Locked scoped rows still own opaque files, but cannot prove readable custody. */
export function photoConsistencyRows(db: BetterSqlite3.Database) {
  return queryAll<{ id: string; content_hash: string; derivative_key: string; status: string | null; locked: number }>(
    db,
    `SELECT p.id, p.content_hash, p.derivative_key, l.status,
      (EXISTS (SELECT 1 FROM scoped_metadata s WHERE s.kind = 'item' AND s.object_id = p.id)
       AND ((${PHOTO_KEY_PRESENT_SQL}) IS NOT 1)) AS locked
       FROM main.ordinary_visible_photos p LEFT JOIN sync_ledger l ON l.photo_id = p.id LEFT JOIN keys k ON k.id = p.key_id`,
  ).map((row) => ({
    id: row.id,
    contentHash: row.content_hash,
    derivativeKey: row.derivative_key,
    syncState: row.status ?? 'local',
    ...(row.locked === 1 ? { locked: true } : {}),
  }));
}
