import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';
import type { BlobStore } from '../blobs/blob-store.js';
import type { ScopedOriginalStore } from '../blobs/scoped-original-store.js';
import { queryAll, queryGet } from '../db/sql.js';

/** Do not strand an original key after metadata moves to a different writer.
 * Offload records remote custody before unlinking, so an extra local file at
 * that point is not a retained probe. Staged ciphertext survives offload. */
export function scopedRemovalNeedsLocalCopy(
  db: BetterSqlite3.Database,
  blobs: Pick<BlobStore, 'hasOriginal'>,
  staged: Pick<ScopedOriginalStore, 'has'> | undefined,
  keyId: number,
): boolean {
  if (queryGet(db, 'SELECT 1 FROM scoped_metadata WHERE key_id = ? LIMIT 1', keyId) !== undefined) return false;
  let found = false,
    after = '';
  for (;;) {
    const rows = queryAll<{ id: string; ref: string; status: string }>(
      db,
      `SELECT p.id, s.blob_ref AS ref, l.status FROM main.photos p JOIN scoped_metadata s ON s.kind = 'item' AND s.object_id = p.id
       JOIN sync_ledger l ON l.photo_id = p.id WHERE p.key_id = @keyId AND p.id > @after ORDER BY p.id LIMIT 16`,
      { keyId, after },
    );
    for (const row of rows) {
      found = true;
      if (staged?.has(row.ref) || (row.status !== 'offloaded' && blobs.hasOriginal(row.ref, row.id))) return false;
      after = row.id;
    }
    if (rows.length < 16) return found;
  }
}
