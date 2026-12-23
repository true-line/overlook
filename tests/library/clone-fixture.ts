import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { TestContext } from 'node:test';
import { manifestBlobPath } from '../../src/main/backup/backup-manifest-coverage.js';
import { CustodyAuthorityRepository } from '../../src/main/backup/custody-authority-repository.js';
import { custodyRemoteRoot } from '../../src/main/backup/custody-handle.js';
import { MockProvider } from '../../src/main/backup/mock-provider.js';
import { SyncLedger } from '../../src/main/backup/sync-ledger.js';
import { BlobStore } from '../../src/main/blobs/blob-store.js';
import { KeyStore, type SafeStorageLike } from '../../src/main/crypto/keystore.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { PhotosRepository } from '../../src/main/db/photos-repository.js';
import { ulid } from '../../src/main/import/ulid.js';
import { writeLibraryId } from '../../src/main/library/library-id.js';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { run } from '../../src/main/db/sql.js';

export const AT = '2026-12-01T00:00:00.000Z';
export const safeStorage: SafeStorageLike = {
  isEncryptionAvailable: () => true,
  encryptString: (value) => Buffer.from(value),
  decryptString: (value) => value.toString(),
};

function insertPhoto(repo: PhotosRepository, id: string, blob: { bytes: number; contentHash: string; keyId: number }): void {
  repo.insert({
    id,
    fileName: `${id}.jpg`,
    fileKind: 'jpeg',
    width: 10,
    height: 10,
    bytes: blob.bytes,
    contentHash: blob.contentHash,
    camera: null,
    lens: null,
    iso: null,
    aperture: null,
    shutter: null,
    focalLength: null,
    takenAt: null,
    gpsLat: null,
    gpsLon: null,
    place: null,
    importedAt: AT,
    importSource: 'test',
    keyId: blob.keyId,
  });
}

export async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'overlook-clone-test-'));
  const dataDir = join(root, 'source');
  const destinationParent = join(root, 'destination');
  await mkdir(dataDir);
  await mkdir(destinationParent);
  const libraryId = ulid();
  writeLibraryId(dataDir, libraryId);
  const keys = KeyStore.open({ dataDir, safeStorage, recordMasterBackup: false });
  const dbPath = join(dataDir, 'library.db');
  const db = openLibraryDatabase({ path: dbPath, dbKey: keys.currentKey().key });
  t.after(async () => {
    db.close();
    keys.close();
    await rm(root, { recursive: true, force: true });
  });
  const key = keys.exportWrappedKeys()[0];
  assert.ok(key);
  run(
    db,
    'INSERT INTO keys (id, wrapped_key, created_at, key_ref, version) VALUES (?, ?, ?, ?, ?)',
    key.id,
    key.wrappedKey,
    AT,
    key.keyRef,
    key.version,
  );
  const repo = new PhotosRepository(db);
  const blobs = new BlobStore({ dataDir });
  await blobs.init();
  const resolveKey = keys.resolver();
  const ledger = new SyncLedger(db);
  const provider = new MockProvider({ rootDir: join(root, 'mock-remote'), libraryId });
  const { accountId, accountLabel } = await provider.accountIdentity();
  const custody = new CustodyAuthorityRepository(db).create({
    providerId: provider.id,
    accountId,
    accountLabel,
    remoteRoot: custodyRemoteRoot(libraryId),
    createdAt: AT,
  });
  const requested: string[] = [];
  const getStream = provider.getStream.bind(provider);
  provider.getStream = (remotePath, signal) => {
    requested.push(remotePath);
    return getStream(remotePath, signal);
  };

  async function photo(id: string, content: string, offloaded = false) {
    const blob = await blobs.putOriginal(Readable.from([Buffer.from(content)]), keys.currentKey(), id);
    insertPhoto(repo, id, blob);
    if (offloaded) {
      await provider.put(manifestBlobPath(blob.contentHash), blobs.getEncryptedStream(blob.contentHash));
      ledger.setStatus(id, 'syncing');
      ledger.setStatus(id, 'synced');
      ledger.markOffloaded(id, custody.id);
      await blobs.deleteOriginal(blob.contentHash, id);
    }
    return blob;
  }

  return {
    root,
    dataDir,
    db,
    dbPath,
    blobs,
    keys,
    ledger,
    libraryId,
    custody,
    source: { dataDir, db, blobs, resolveKey, provider: () => provider },
    destinationParent,
    provider,
    requested,
    photo,
  };
}
