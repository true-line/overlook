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
  const memberships: string[] = [];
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
    libraryChanged: (event) => {
      if (event.photoIds.length > 0) memberships.push(event.membership);
    },
  });
  try {
    await ready;
    const plain = Buffer.from('identical original in three custody domains');
    const contentHash = createHash('sha256').update(plain).digest('hex');
    await blobs.putOriginal(Readable.from([plain]), store.currentKey(), 'ordinary');
    const metadata = new ScopedMetadataRepository(db);
    const photos = new PhotosRepository(db);
    const space = await keyring.scoped.createSpace('space', { name: 'private space' });
    for (const id of ['first', 'second']) {
      const photo = await keyring.scoped.createItem(
        {
          id,
          fileName: `${id}.jpg`,
          fileKind: 'jpeg',
          width: 1,
          height: 1,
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
        },
        Readable.from([plain]),
        space.id,
      );
      assert.equal(photo.contentHash, contentHash);
      assert.equal(photo.locked, false);
      assert.notEqual(metadata.get('item', id)?.blobRef, contentHash);
    }
    assert.deepEqual(memberships, ['library', 'library'], 'main-created items invalidate gallery membership');
    const originalKeyId = photos.get('first')!.keyId;
    const originalIdentity = new KeyringRepository(db).get(originalKeyId)!;
    const originalCiphertext = await buffer(blobs.getEncryptedStream(contentHash, 'first'));
    store.forkForSync();
    keyring.reconcile();
    assert.equal(store.migrationKey(originalKeyId), undefined);
    await keyring.scoped.updateItems(
      [
        {
          id: 'first',
          update: (document) => {
            assert.ok(document !== null && typeof document === 'object' && !Array.isArray(document));
            return { ...document, title: 'private edited title' };
          },
        },
      ],
      () => undefined,
    );
    assert.equal(photos.get('first')?.title, 'private edited title');
    assert.equal(photos.get('first')?.keyId, originalKeyId);
    assert.notEqual(metadata.get('item', 'first')?.keyId, originalKeyId);
    assert.equal(new KeyringRepository(db).get(originalKeyId)?.keyRef, originalIdentity.keyRef);
    assert.equal(new KeyringRepository(db).get(originalKeyId)?.version, originalIdentity.version);
    assert.deepEqual(await buffer(blobs.getEncryptedStream(contentHash, 'first')), originalCiphertext);
    const beforeRollback = metadata.get('item', 'first')!.sealed;
    await assert.rejects(
      keyring.scoped.updateItems(
        [
          {
            id: 'first',
            update: (document) => {
              assert.ok(document !== null && typeof document === 'object' && !Array.isArray(document));
              return { ...document, title: 'must roll back' };
            },
          },
        ],
        () => {
          throw new Error('ordinary batch mutation failed');
        },
      ),
      /batch mutation failed/u,
    );
    assert.deepEqual(metadata.get('item', 'first')?.sealed, beforeRollback);
    assert.equal(photos.get('first')?.title, 'private edited title');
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
