import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { BlobStore } from '../../src/main/blobs/blob-store.js';
import { ProtectedBlobStore } from '../../src/main/blobs/protected-blob-store.js';
import { createEncryptStream } from '../../src/main/crypto/envelope.js';
import { KeyStore, type SafeStorageLike } from '../../src/main/crypto/keystore.js';
import { ProtectedPhotoMigrationService } from '../../src/main/crypto/protected-photo-migration-service.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { PhotosRepository } from '../../src/main/db/photos-repository.js';
import { KeyringRepository } from '../../src/main/db/keyring-repository.js';
import { ProtectedPhotoMigrationRepository } from '../../src/main/db/protected-photo-migration-repository.js';
import { VariantRepository } from '../../src/main/db/variant-repository.js';
import { run } from '../../src/main/db/sql.js';

const safeStorage: SafeStorageLike = {
  isEncryptionAvailable: () => true,
  encryptString: (value) => Buffer.from(value),
  decryptString: (value) => value.toString(),
};
const AT = '2026-12-02T00:00:00.000Z';
async function world() {
  const dataDir = mkdtempSync(join(tmpdir(), 'overlook-imported-repair-'));
  const source = KeyStore.open({ safeStorage, dataDir: mkdtempSync(join(tmpdir(), 'overlook-imported-source-')) });
  const target = KeyStore.open({ safeStorage, dataDir });
  const key = source.currentKey();
  assert.ok(key.reference);
  // The source has already consumed prefix zero for different plaintext.
  const prefixZero = key.reserveNoncePrefix?.();
  assert.ok(prefixZero);
  assert.equal(prefixZero.readBigUInt64BE(), 0n);
  await buffer(
    Readable.from([Buffer.from('different source object')]).pipe(
      createEncryptStream({ ...key, reserveNoncePrefix: () => prefixZero }, { photoId: 'different-source' }),
    ),
  );
  target.importKey(17, key.key, { ...key.reference, kind: 'library', origin: 'imported' });
  const db = openLibraryDatabase({ path: join(dataDir, 'library.db'), dbKey: target.currentKey().key });
  const registry = new KeyringRepository(db);
  for (const entry of target.listKeys()) {
    assert.ok(entry.keyRef);
    registry.register([
      {
        id: entry.id,
        keyRef: entry.keyRef,
        version: entry.version ?? 1,
        kind: entry.kind ?? 'library',
        origin: entry.origin ?? 'local',
        createdAt: entry.createdAt,
        retiredAt: entry.status === 'active' ? null : AT,
        present: true,
        fingerprint: null,
      },
    ]);
  }
  const ordinary = new BlobStore({ dataDir, keyIdForReference: (reference) => registry.byRef(reference.keyRef, reference.version)?.id });
  const protectedBlobs = new ProtectedBlobStore(dataDir);
  await ordinary.init();
  await protectedBlobs.init();
  const original = Buffer.from('imported shared original');
  const ref = await ordinary.putOriginal(Readable.from([original]), key, 'owner');
  for (const size of ['thumb', 'mid'] as const)
    await ordinary.putThumb(Readable.from([Buffer.from(`owner ${size}`)]), key, 'owner', ref.contentHash, size);
  const photos = new PhotosRepository(db);
  photos.insert({
    id: 'owner',
    fileName: 'owner.jpg',
    fileKind: 'jpeg',
    width: 10,
    height: 10,
    bytes: original.length,
    contentHash: ref.contentHash,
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
    keyId: 17,
  });
  new VariantRepository(db).duplicate(photos.get('owner')!, 'return', AT);
  const returned = photos.get('return');
  assert.ok(returned);
  for (const size of ['thumb', 'mid'] as const)
    await ordinary.putThumb(Readable.from([Buffer.from(`return ${size}`)]), key, 'return', returned.derivativeKey, size);
  run(
    db,
    `INSERT INTO protected_album_records (album_id, record_version, migration_state, credential_generation, metadata_generation, credential_record, sealed_metadata, created_at, updated_at) VALUES ('protected', 1, 'active', 1, 1, x'01', x'02', ?, ?)`,
    AT,
    AT,
  );
  const migrations = new ProtectedPhotoMigrationRepository(db);
  const service = new ProtectedPhotoMigrationService({
    libraryId: 'imported-repair',
    ordinaryBlobs: ordinary,
    protectedBlobs,
    photos,
    migrations,
    oweManifest: () => undefined,
  });
  const albumKey = randomBytes(32);
  const protect = service.prepareProtect({ albumId: 'protected', albumKey, photoIds: ['return'] });
  await service.runToCompletion(protect, { targetAlbumKey: albumKey, libraryResolver: target.resolver() });
  return { source, target, db, ordinary, protectedBlobs, photos, migrations, service, albumKey, hash: ref.contentHash, dataDir };
}
for (const missing of [false, true])
  test(`imported keys remain read-only during shared-original return (${missing ? 'missing' : 'present'}) (#1131)`, async (t) => {
    const w = await world();
    t.after(() => {
      w.db.close();
      w.target.close();
      w.source.close();
    });
    assert.equal(w.target.migrationKey(17), undefined);
    const protectedRow = w.migrations.getProtected('return');
    assert.ok(protectedRow);
    const before = await buffer(w.ordinary.getEncryptedStream(w.hash));
    if (missing) await w.ordinary.deleteOriginal(w.hash);
    const removal = w.service.prepareUnprotect({ albumId: 'protected', albumKey: w.albumKey, photoIds: ['return'] });
    const authority = {
      sourceAlbumKey: w.albumKey,
      targetLibraryKey: w.target.currentKey(),
      libraryResolver: w.target.resolver(),
      libraryMigrationKey: (id: number) => w.target.migrationKey(id),
    };
    if (missing) {
      await assert.rejects(w.service.runToCompletion(removal, authority), /shared ordinary asset key is unavailable/u);
      assert.equal(w.ordinary.hasOriginal(w.hash), false, 'no envelope is sealed with the imported key');
      assert.equal(await w.protectedBlobs.verify('protected', protectedRow.blobRef, 'original', w.albumKey, w.hash), true);
      await w.service.repairStartup();
      assert.ok(w.migrations.getProtected('return'));
    } else {
      await w.service.runToCompletion(removal, authority);
      assert.equal(w.photos.get('return')?.keyId, 17);
      assert.deepEqual(await buffer(w.ordinary.getEncryptedStream(w.hash)), before);
    }
    assert.equal(w.target.exportWrappedKeys().find((entry) => entry.id === 17)?.nonceHighWater, undefined);
    const reopened = KeyStore.open({ safeStorage, dataDir: w.dataDir });
    t.after(() => reopened.close());
    assert.equal(reopened.migrationKey(17), undefined, 'restart does not grant sealing authority');
    assert.ok(reopened.resolver()(17), 'read custody remains available');
  });
