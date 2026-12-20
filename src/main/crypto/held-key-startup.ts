import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { KeyStore, type SafeStorageLike } from './keystore.js';
import { HeldKeyJournalStore } from './held-key-journal.js';
import { HeldKeyEnvelopeMigration } from './held-key-envelope-migration.js';
import { heldKeyAdmission } from './held-key-admission.js';
import { openLibraryDatabase } from '../db/database.js';
import { HeldKeyMigrationRepository } from '../db/held-key-migration-repository.js';
import { BlobStore } from '../blobs/blob-store.js';

interface HeldKeyRecoveryOptions {
  readonly dataDir: string;
  readonly libraryId: string;
  readonly safeStorage: SafeStorageLike;
  readonly master?: Buffer;
}

/** Fence every recovery failure, including directory/key-store IO before a
 * private database exists. Only successful reconciliation releases content. */
export async function recoverHeldKeyMigrations(options: HeldKeyRecoveryOptions): Promise<void> {
  heldKeyAdmission.recovery(options.dataDir, true);
  await reconcile(options);
  heldKeyAdmission.recovery(options.dataDir, false);
}

async function reconcile(options: HeldKeyRecoveryOptions): Promise<void> {
  if (!existsSync(join(options.dataDir, 'key-migrations'))) return;
  const journals = new HeldKeyJournalStore(options.dataDir, options.libraryId);
  let pending = false;
  for await (const _id of journals.ids()) {
    pending = true;
    break;
  }
  if (!pending) return;
  const config = { dataDir: options.dataDir, safeStorage: options.safeStorage, recordMasterBackup: false };
  const store = options.master === undefined ? KeyStore.open(config) : KeyStore.openWithMaster(config, options.master);
  let db: ReturnType<typeof openLibraryDatabase> | undefined;
  try {
    const dbKey = store.resolver()(1);
    if (dbKey === undefined) throw new Error('held-key recovery lacks database custody');
    db = openLibraryDatabase({ path: join(options.dataDir, 'library.db'), dbKey });
    const catalog = new HeldKeyMigrationRepository(db);
    const blobs = new BlobStore({ dataDir: options.dataDir });
    for await (const id of journals.ids()) {
      if (!existsSync(join(journals.directory(id), 'journal.ovlk'))) {
        // Before the first durable record, only a private empty/copying
        // directory can exist. An old-custody pin without a record is unknown.
        if (existsSync(join(journals.directory(id), 'before'))) throw new Error('held-key journal is missing for retained custody');
        await journals.remove(id);
        continue;
      }
      const record = await journals.read(id, store.resolver());
      await new HeldKeyEnvelopeMigration({
        libraryId: options.libraryId,
        journal: journals,
        catalog,
        location: (object) => blobs.migrationPath(object),
        resolver: () => store.resolver(),
        target: () => {
          const key = store.migrationKey(record.target.id);
          if (key === undefined) throw new Error('held-key target unavailable');
          return key;
        },
        admit: () => undefined,
      }).recover(record);
    }
  } finally {
    try {
      db?.close();
    } finally {
      store.close();
    }
  }
}
