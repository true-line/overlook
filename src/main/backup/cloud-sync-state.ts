import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';
import { z } from 'zod';

import { cloudConflictSchema, cloudValueSchema } from '../../shared/backup/cloud-sync-merge.js';
import { libraryIdSchema } from '../../shared/library/registry.js';
import { queryGet, run } from '../db/sql.js';
import { cloudPublicationIntentSchema } from './cloud-publication.js';
import { cloudBundleSchema } from './cloud-sync-format.js';

export const cloudReviewSchema = z.strictObject({
  id: z.string().regex(/^[a-f0-9]{32}$/u),
  session: z.string().min(1),
  epoch: z.number().int().nonnegative(),
  localDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  remoteVersion: z.string().min(1),
  cloud: cloudValueSchema,
  conflicts: z.array(cloudConflictSchema),
});
export const cloudSyncStateSchema = z.strictObject({
  schema: z.literal(1),
  libraryId: libraryIdSchema,
  accountId: z.string().min(1),
  base: z.strictObject({ version: z.string().min(1), contents: cloudValueSchema }).nullable(),
  intent: cloudPublicationIntentSchema.nullable(),
  objects: cloudBundleSchema.shape.objects,
  review: cloudReviewSchema.nullable(),
});
export type CloudSyncState = z.output<typeof cloudSyncStateSchema>;
export type CloudReview = z.output<typeof cloudReviewSchema>;

export function migrateCloudSyncState(db: BetterSqlite3.Database): void {
  db.exec(`
    CREATE TABLE cloud_sync_state (
      account_id TEXT PRIMARY KEY,
      state TEXT NOT NULL CHECK (json_valid(state))
    ) WITHOUT ROWID;
    CREATE TABLE cloud_sync_reviews (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      review TEXT NOT NULL CHECK (json_valid(review)),
      resolved INTEGER NOT NULL DEFAULT 0 CHECK (resolved IN (0, 1))
    ) WITHOUT ROWID;
  `);
}

/** Both tables live inside the library's SQLCipher database. Review versions
 * remain recoverable when a decision is stale or a later publication loses. */
export function createCloudSyncStateStore(
  db: BetterSqlite3.Database,
  libraryId: string,
  accountId: string,
): {
  load(): CloudSyncState;
  update(change: (current: CloudSyncState) => CloudSyncState): void;
  transaction<T>(work: () => T): T;
} {
  const load = (): CloudSyncState => {
    const row = queryGet<{ state: string }>(db, 'SELECT state FROM cloud_sync_state WHERE account_id = ?', accountId);
    if (row === undefined)
      return cloudSyncStateSchema.parse({ schema: 1, libraryId, accountId, base: null, intent: null, objects: {}, review: null });
    const state = cloudSyncStateSchema.parse(JSON.parse(row.state));
    if (state.libraryId !== libraryId || state.accountId !== accountId) throw new Error('Cloud sync state binding mismatch.');
    return state;
  };
  return {
    load,
    transaction: <T>(work: () => T): T => db.transaction(work)(),
    update: (change) =>
      db.transaction(() => {
        const before = load();
        const next = cloudSyncStateSchema.parse(change(before));
        if (next.libraryId !== libraryId || next.accountId !== accountId) throw new Error('Cannot replace cloud sync state identity.');
        if (next.review !== null)
          run(
            db,
            `INSERT INTO cloud_sync_reviews (id, account_id, review) VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET review = excluded.review`,
            next.review.id,
            accountId,
            JSON.stringify(next.review),
          );
        if (before.review !== null && next.review === null)
          run(db, 'UPDATE cloud_sync_reviews SET resolved = 1 WHERE id = ? AND account_id = ?', before.review.id, accountId);
        run(
          db,
          `INSERT INTO cloud_sync_state (account_id, state) VALUES (?, ?)
        ON CONFLICT(account_id) DO UPDATE SET state = excluded.state`,
          accountId,
          JSON.stringify(next),
        );
      })(),
  };
}
