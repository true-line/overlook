import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';

import { KeyStore } from '../../src/main/crypto/keystore.js';
import { createKeyringService } from '../../src/main/crypto/keyring-factory.js';
import { ScopedMetadataService } from '../../src/main/crypto/scoped-metadata-service.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { KeyringRepository } from '../../src/main/db/keyring-repository.js';
import { PhotosRepository } from '../../src/main/db/photos-repository.js';
import { ScopedMetadataRepository } from '../../src/main/db/scoped-metadata-repository.js';
import { openLibraryBlobStore } from '../../src/main/library/library-blob-store.js';

test('production library storage retains identical ordinary and scoped originals independently', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'overlook-scoped-production-'));
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString(),
  };
  const store = KeyStore.open({ dataDir: directory, safeStorage });
  const db = openLibraryDatabase({ path: join(directory, 'library.db'), dbKey: store.resolver()(1)! });
  const { store: blobs, ready } = openLibraryBlobStore(db, directory);
  const keyring = createKeyringService({
    db,
    libraryId: 'library',
    keyStore: store,
    blobStore: blobs,
    scopedRecovery: { dataDir: directory, ready },
    harnessEnv: () => undefined,
    invalidate: () => undefined,
    pendingCountChanged: () => undefined,
    schedulePreviewRepair: () => undefined,
    libraryChanged: () => undefined,
  });
  try {
    await ready;
    const plain = Buffer.from('identical original in three custody domains');
    const contentHash = createHash('sha256').update(plain).digest('hex');
    await blobs.putOriginal(Readable.from([plain]), store.currentKey(), 'ordinary');
    const metadata = new ScopedMetadataRepository(db);
    const service = new ScopedMetadataService('library', store, new KeyringRepository(db), metadata, db, new PhotosRepository(db));
    for (const id of ['first', 'second']) {
      const key = keyring.mintScopedKey('item');
      await service.insertPhoto(
        {
          id,
          fileName: `${id}.jpg`,
          fileKind: 'jpeg',
          width: 1,
          height: 1,
          bytes: plain.length,
          contentHash,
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
          importedAt: '2026-01-01T00:00:00Z',
          importSource: 'test',
          keyId: key.id,
        },
        key.id,
      );
      const envelopeKey = store.migrationKey(key.id)!;
      await blobs.putScopedOriginal(Readable.from([plain]), envelopeKey, id, metadata.get('item', id)!.blobRef!);
    }
    for (const id of ['ordinary', 'first', 'second']) {
      assert.equal(blobs.hasOriginal(contentHash, id), true);
      assert.deepEqual(await buffer(blobs.getStream(contentHash, store.resolver(), id)), plain);
    }
    const saved = await buffer(blobs.getEncryptedStream(contentHash, 'first'));
    await blobs.deleteOriginal(contentHash, 'first');
    assert.equal(blobs.hasOriginal(contentHash, 'first'), false);
    await blobs.restoreOriginal(contentHash, Readable.from([saved]), store.resolver(), 'first');
    assert.deepEqual(await buffer(blobs.getStream(contentHash, store.resolver(), 'first')), plain);
    await blobs.deleteOriginal(contentHash, 'first');
    assert.deepEqual(await buffer(blobs.getStream(contentHash, store.resolver(), 'second')), plain);
    assert.deepEqual(await buffer(blobs.getStream(contentHash, store.resolver(), 'ordinary')), plain);
  } finally {
    await keyring.close();
    db.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
