import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';
import { run } from '../db/sql.js';
import { createManifestDebtStore } from './manifest-debt.js';
import { cloudDigest } from './cloud-sync-format.js';

/** Only after immutable acknowledgement: a late legacy mutation cannot alter
 * the new authority. Preserve its evidence before clearing the old journal. */
export function archiveLegacyCloudMutation(db: BetterSqlite3.Database, providerId: string, accountId: string, libraryId: string): void {
  const journal = createManifestDebtStore(db).publicationJournal;
  const pending = journal?.load();
  if (pending == null) return;
  if (pending.providerId !== providerId || pending.accountId !== accountId || pending.libraryId !== libraryId)
    throw new Error('Reconcile the previous publication with its original provider account.');
  const evidence = JSON.stringify({ legacyMutation: pending });
  run(
    db,
    'INSERT OR IGNORE INTO cloud_sync_rejections (account_id, fingerprint, evidence) VALUES (?, ?, ?)',
    accountId,
    cloudDigest(Buffer.from(evidence)),
    evidence,
  );
  journal?.save(null);
}
