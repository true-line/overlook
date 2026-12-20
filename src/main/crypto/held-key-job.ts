import { stat, statfs } from 'node:fs/promises';
import type { BlobStore } from '../blobs/blob-store.js';
import type { StoredEnvelope } from '../blobs/stored-envelope.js';
import { HeldKeyMigrationRepository } from '../db/held-key-migration-repository.js';
import { KeyringRepository } from '../db/keyring-repository.js';
import { HeldKeyEnvelopeMigration, readStoredEnvelopeKeyId } from './held-key-envelope-migration.js';
import { HeldKeyJournalStore, type HeldKeyIdentity } from './held-key-journal.js';
import type { KeyStore } from './keystore.js';
import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';

/** Runs only with the ordinary services drained and the library mutation fence
 * held. A page is bounded; completion is never inferred from row key ids. */
export async function runHeldKeyJob(options: {
  readonly dataDir: string;
  readonly libraryId: string;
  readonly db: BetterSqlite3.Database;
  readonly store: KeyStore;
  readonly blobs: BlobStore;
  readonly source: HeldKeyIdentity;
  readonly signal: AbortSignal;
  readonly admit: () => void;
  readonly progress: (scanned: number, migrated: number, failed: number) => void;
}): Promise<{ scanned: number; migrated: number; failed: number }> {
  const catalog = new HeldKeyMigrationRepository(options.db);
  catalog.assertOrdinary(options.source.id);
  if (catalog.offloadedOriginals(options.source.id) > 0) throw new Error('restore offloaded originals before migrating their key');
  const journal = new HeldKeyJournalStore(options.dataDir, options.libraryId);
  const migrate = new HeldKeyEnvelopeMigration({
    libraryId: options.libraryId,
    journal,
    catalog,
    location: (object) => options.blobs.migrationPath(object),
    resolver: () => options.store.resolver(),
    target: () => options.store.currentKey(),
    admit: options.admit,
  });
  let scanned = 0,
    migrated = 0,
    failed = 0;
  const migrateObject = async (object: StoredEnvelope): Promise<void> => {
    options.signal.throwIfAborted();
    options.admit();
    const path = options.blobs.migrationPath(object);
    try {
      if ((await readStoredEnvelopeKeyId(path, options.store.resolver())) === options.source.id) {
        const info = await stat(path);
        const space = await statfs(options.dataDir, { bigint: true });
        if (space.bavail * space.bsize < BigInt(info.size) + 2n * 1024n * 1024n) throw new Error('insufficient migration staging space');
        if (await migrate.migrate(object, options.source, options.signal)) migrated += 1;
      }
    } catch (error) {
      if (options.signal.aborted) throw error;
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT' && (object.kind === 'thumb' || object.kind === 'mid')))
        failed += 1;
      for await (const _id of journal.ids()) throw new Error('held-key recovery is required', { cause: error });
    }
    scanned += 1;
    options.progress(scanned, migrated, failed);
  };
  // Walk the primary-key index instead of UNION/sorting every physical path
  // for each page. Shared objects are resealed once: subsequent owners see
  // their verified target header. Catalog commit pins all affected owners.
  let afterId = '';
  for (;;) {
    options.signal.throwIfAborted();
    options.admit();
    const photos = catalog.photoPage(options.source.id, afterId);
    for (const photo of photos) {
      if (photo.firstOriginal !== 0) await migrateObject({ kind: 'original', address: photo.contentHash, ownerId: photo.ownerId });
      await migrateObject({ kind: 'thumb', address: photo.derivativeKey, ownerId: photo.id });
      await migrateObject({ kind: 'mid', address: photo.derivativeKey, ownerId: photo.id });
      let companionAfter: StoredEnvelope | null = null;
      for (;;) {
        const companions = catalog.companions(photo.id, companionAfter, true);
        for (const object of companions) {
          await migrateObject(object);
          companionAfter = object;
        }
        if (companions.length < 32) break;
      }
      afterId = photo.id;
    }
    if (photos.length < 32) break;
  }
  afterId = '';
  const needsSource = async (object: StoredEnvelope): Promise<boolean> => {
    options.signal.throwIfAborted();
    options.admit();
    try {
      return (await readStoredEnvelopeKeyId(options.blobs.migrationPath(object), options.store.resolver())) === options.source.id;
    } catch (error) {
      return !(error instanceof Error && 'code' in error && error.code === 'ENOENT');
    }
  };
  for (;;) {
    options.signal.throwIfAborted();
    options.admit();
    const photos = catalog.photoPage(options.source.id, afterId);
    for (const photo of photos) {
      const objects: StoredEnvelope[] = [
        { kind: 'original', address: photo.contentHash, ownerId: photo.ownerId },
        { kind: 'thumb', address: photo.derivativeKey, ownerId: photo.id },
        { kind: 'mid', address: photo.derivativeKey, ownerId: photo.id },
      ];
      let needed = false;
      for (const object of objects) if (await needsSource(object)) needed = true;
      let companionAfter: StoredEnvelope | null = null;
      for (;;) {
        const companions = catalog.companions(photo.id, companionAfter);
        for (const object of companions) {
          if (await needsSource(object)) needed = true;
          companionAfter = object;
        }
        if (companions.length < 32) break;
      }
      if (!needed) catalog.dropRetainedSource(photo.id, options.source.id);
      afterId = photo.id;
    }
    if (photos.length < 32) break;
  }
  const remaining = new KeyringRepository(options.db).usage(options.source.id);
  if (remaining.photos + remaining.sidecars > 0 && failed === 0) failed = 1;
  options.progress(scanned, migrated, failed);
  return { scanned, migrated, failed };
}
