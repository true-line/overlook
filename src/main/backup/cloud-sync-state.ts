import { randomBytes } from 'node:crypto';
import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';
import { z } from 'zod';

import { cloudConflictSchema, cloudValueSchema, cloudChoiceSchema } from '../../shared/backup/cloud-sync-merge.js';
import { libraryIdSchema } from '../../shared/library/registry.js';
import { queryAll, queryGet, run } from '../db/sql.js';
import { cloudPublicationIntentSchema } from './cloud-publication.js';
import { cloudBundleSchema, cloudVersionRefSchema, cloudWriterIdSchema } from './cloud-sync-format.js';

export const cloudReviewSchema = z.strictObject({
  id: z.string().regex(/^[a-f0-9]{32}$/u),
  session: z.string().min(1),
  epoch: z.number().int().nonnegative(),
  localDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  remoteVersion: z.string().min(1),
  cloud: cloudValueSchema,
  mergeBase: cloudValueSchema.optional(),
  conflicts: z.array(cloudConflictSchema),
});
export const cloudSyncStateSchema = z.strictObject({
  schema: z.literal(1),
  libraryId: libraryIdSchema,
  accountId: z.string().min(1),
  writerId: cloudWriterIdSchema.default(() => randomBytes(16).toString('hex')),
  observed: cloudVersionRefSchema.nullable().default(null),
  publicationPlan: z.strictObject({ contents: cloudValueSchema, objects: cloudBundleSchema.shape.objects }).nullable().default(null),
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
    CREATE TABLE cloud_sync_staging (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT NOT NULL,
      path TEXT NOT NULL,
      logical TEXT NOT NULL,
      binding TEXT CHECK (binding IS NULL OR json_valid(binding)),
      settled INTEGER NOT NULL DEFAULT 0 CHECK (settled IN (0, 1)),
      retiring INTEGER NOT NULL DEFAULT 0 CHECK (retiring IN (0, 1)),
      UNIQUE(account_id, path)
    );
    CREATE INDEX cloud_sync_staging_account ON cloud_sync_staging(account_id, sequence);
    CREATE TABLE cloud_sync_collection (
      account_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      after_key TEXT,
      PRIMARY KEY(account_id, fingerprint)
    ) WITHOUT ROWID;
    CREATE TABLE cloud_sync_rejections (
      account_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      evidence TEXT NOT NULL CHECK (json_valid(evidence)),
      PRIMARY KEY(account_id, fingerprint)
    ) WITHOUT ROWID;
    CREATE TABLE cloud_sync_reviews (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      review TEXT NOT NULL CHECK (json_valid(review)),
      resolved INTEGER NOT NULL DEFAULT 0 CHECK (resolved IN (0, 1)),
      decision TEXT CHECK (decision IS NULL OR json_valid(decision))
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
  beginStage(logical: string, path: string): void;
  verifyStage(logical: string, binding: CloudSyncState['objects'][string]): void;
  staging(): Readonly<Record<string, { logical: string; binding: CloudSyncState['objects'][string] }>>;
  clearStaging(paths: readonly string[]): void;
  stageRows(): readonly { logical: string; path: string; settled: boolean; retiring: boolean }[];
  markStageSettled(logical: string, path: string): void;
  retireStage(logical: string, path: string): void;
  rejectIntent(): void;
  recordDecision(id: string, choices: Readonly<Record<string, z.output<typeof cloudChoiceSchema>>>): void;
} {
  const load = (): CloudSyncState => {
    const row = queryGet<{ state: string }>(db, 'SELECT state FROM cloud_sync_state WHERE account_id = ?', accountId);
    if (row === undefined) {
      const state = cloudSyncStateSchema.parse({ schema: 1, libraryId, accountId, base: null, intent: null, objects: {}, review: null });
      run(db, 'INSERT INTO cloud_sync_state (account_id, state) VALUES (?, ?)', accountId, JSON.stringify(state));
      return state;
    }
    const stored: unknown = JSON.parse(row.state);
    const state = cloudSyncStateSchema.parse(stored);
    if (state.libraryId !== libraryId || state.accountId !== accountId) throw new Error('Cloud sync state binding mismatch.');
    if (JSON.stringify(stored) !== JSON.stringify(state))
      run(db, 'UPDATE cloud_sync_state SET state = ? WHERE account_id = ?', JSON.stringify(state), accountId);
    return state;
  };
  return {
    load,
    recordDecision: (id, choices) => {
      const parsed = z.record(z.string(), cloudChoiceSchema).parse(choices);
      run(db, 'UPDATE cloud_sync_reviews SET decision = ? WHERE id = ? AND account_id = ?', JSON.stringify(parsed), id, accountId);
    },
    beginStage: (logical, path) => {
      // Validate both paths through the same authenticated-map schema.
      cloudBundleSchema.shape.objects.parse({ [logical]: { path, sha256: '0'.repeat(64), bytes: 0 } });
      run(db, 'INSERT INTO cloud_sync_staging (account_id, logical, path) VALUES (?, ?, ?)', accountId, logical, path);
    },
    verifyStage: (logical, binding) => {
      cloudBundleSchema.shape.objects.parse({ [logical]: binding });
      const row = queryGet<{ logical: string }>(
        db,
        'SELECT logical FROM cloud_sync_staging WHERE account_id = ? AND path = ? AND retiring = 0',
        accountId,
        binding.path,
      );
      if (row?.logical !== logical) throw new Error('Cloud staging was not journaled before mutation.');
      run(
        db,
        'UPDATE cloud_sync_staging SET binding = ?, settled = 1 WHERE account_id = ? AND path = ? AND retiring = 0',
        JSON.stringify(binding),
        accountId,
        binding.path,
      );
    },
    staging: () => {
      const entries = queryAll<{ logical: string; path: string; binding: string }>(
        db,
        'SELECT logical, path, binding FROM cloud_sync_staging WHERE account_id = @accountId AND binding IS NOT NULL AND retiring = 0 ORDER BY sequence',
        { accountId },
      );
      return Object.fromEntries(
        entries.map((row) => {
          const parsed: unknown = JSON.parse(row.binding);
          const binding = cloudBundleSchema.shape.objects.parse({ [row.logical]: parsed })[row.logical];
          if (binding === undefined || binding.path !== row.path) throw new Error('Invalid verified cloud staging.');
          return [row.path, { logical: row.logical, binding }];
        }),
      );
    },
    stageRows: () =>
      queryAll<{ logical: string; path: string; settled: number; retiring: number }>(
        db,
        'SELECT logical, path, settled, retiring FROM cloud_sync_staging WHERE account_id = @accountId ORDER BY sequence',
        { accountId },
      ).map((row) => ({ ...row, settled: row.settled === 1, retiring: row.retiring === 1 })),
    markStageSettled: (logical, path) =>
      run(db, 'UPDATE cloud_sync_staging SET settled = 1 WHERE account_id = ? AND logical = ? AND path = ?', accountId, logical, path),
    retireStage: (logical, path) => {
      const row = queryGet<{ settled: number }>(
        db,
        'SELECT settled FROM cloud_sync_staging WHERE account_id = ? AND logical = ? AND path = ?',
        accountId,
        logical,
        path,
      );
      if (row?.settled !== 1) throw new Error('Unknown cloud upload must remain reserved.');
      run(db, 'UPDATE cloud_sync_staging SET retiring = 1 WHERE account_id = ? AND logical = ? AND path = ?', accountId, logical, path);
    },
    clearStaging: (paths) =>
      run(
        db,
        'DELETE FROM cloud_sync_staging WHERE account_id = ? AND path IN (SELECT value FROM json_each(?))',
        accountId,
        JSON.stringify(paths),
      ),
    rejectIntent: () =>
      db.transaction(() => {
        const state = load();
        if (state.intent === null) return;
        run(
          db,
          'INSERT OR IGNORE INTO cloud_sync_rejections (account_id, fingerprint, evidence) VALUES (?, ?, ?)',
          accountId,
          state.intent.fingerprint,
          JSON.stringify({ intent: state.intent, plan: state.publicationPlan }),
        );
        run(
          db,
          'UPDATE cloud_sync_state SET state = ? WHERE account_id = ?',
          JSON.stringify({ ...state, intent: null, publicationPlan: null }),
          accountId,
        );
      })(),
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
