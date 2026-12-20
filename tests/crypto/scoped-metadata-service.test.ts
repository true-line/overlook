import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { KeyStore } from '../../src/main/crypto/keystore.js';
import { ScopedMetadataService } from '../../src/main/crypto/scoped-metadata-service.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { KeyringRepository } from '../../src/main/db/keyring-repository.js';
import { ScopedMetadataRepository } from '../../src/main/db/scoped-metadata-repository.js';
import { PhotosRepository } from '../../src/main/db/photos-repository.js';
import { queryGet } from '../../src/main/db/sql.js';
import { createManifestDebtStore } from '../../src/main/backup/manifest-debt.js';
import type { PhotoInsert } from '../../src/shared/library/types.js';

test('scoped documents rebuild only while custody is available and authenticate imported keys', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'overlook-scoped-service-'));
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString(),
  };
  const store = KeyStore.open({ dataDir: dir, safeStorage });
  const db = openLibraryDatabase({ path: join(dir, 'library.db'), dbKey: randomBytes(32) });
  const keys = new KeyringRepository(db);
  const metadata = new ScopedMetadataRepository(db);
  const library = store.listKeys()[0]!;
  keys.register([
    {
      id: library.id,
      keyRef: library.keyRef!,
      version: library.version!,
      kind: 'library',
      origin: 'local',
      fingerprint: null,
      createdAt: library.createdAt,
      retiredAt: null,
      present: true,
    },
  ]);
  const key = store.mintScopedKey('item');
  const facts = store.listKeys().find((entry) => entry.id === key.id)!;
  keys.register([
    {
      id: key.id,
      keyRef: facts.keyRef!,
      version: facts.version!,
      kind: 'item',
      origin: 'local',
      fingerprint: null,
      createdAt: facts.createdAt,
      retiredAt: facts.createdAt,
      present: true,
    },
  ]);
  const photos = new PhotosRepository(db);
  const service = new ScopedMetadataService('library', store, keys, metadata, db, photos);
  const document = {
    id: 'photo',
    fileName: 'private.jpg',
    fileKind: 'jpeg',
    width: 10,
    height: 10,
    contentHash: 'a'.repeat(64),
    camera: null,
    lens: null,
    iso: null,
    aperture: null,
    shutter: null,
    focalLength: null,
    takenAt: null,
    gpsLat: null,
    gpsLon: null,
    place: 'secret',
    importSource: 'camera',
  };
  const photo: PhotoInsert = {
    ...document,
    fileKind: 'jpeg',
    id: 'photo2',
    bytes: 100,
    importedAt: '2026-01-01T00:00:00Z',
    keyId: key.id,
  };
  await service.insertPhoto(photo, key.id);
  assert.equal(photos.get(photo.id)?.fileName, 'private.jpg');
  assert.equal(queryGet<{ file_name: string }>(db, 'SELECT file_name FROM main.photos WHERE id = ?', photo.id)?.file_name, '[locked]');
  const opaque = metadata.get('item', photo.id)?.blobRef;
  assert.match(opaque ?? '', /^[0-9a-f]{64}$/u);
  assert.notEqual(opaque, photo.contentHash);
  assert.equal(queryGet<{ content_hash: string }>(db, 'SELECT content_hash FROM main.photos WHERE id = ?', photo.id)?.content_hash, opaque);
  assert.deepEqual(
    photos.page({ source: 'all', limit: 10, query: 'private' }).photos.map((item) => item.id),
    [photo.id],
  );
  await service.put('item', 'photo', key.id, document);
  const debt = createManifestDebtStore(db);
  debt.save(false);
  await service.put('item', 'photo', key.id, document);
  assert.equal(debt.load(), true);
  await assert.rejects(
    service.put('item', 'photo', key.id, { ...document, contentHash: 'b'.repeat(64) }),
    /changing a scoped original requires a separate custody operation/u,
  );
  assert.equal(keys.usage(key.id).metadata, 2);
  assert.deepEqual(keys.photoIds(key.id), [photo.id]);
  assert.equal(keys.standaloneMetadataCount(key.id), 1);
  const space = store.mintScopedKey('space');
  const spaceFacts = store.listKeys().find((entry) => entry.id === space.id)!;
  keys.register([
    {
      id: space.id,
      keyRef: spaceFacts.keyRef!,
      version: spaceFacts.version!,
      kind: 'space',
      origin: 'local',
      fingerprint: null,
      createdAt: spaceFacts.createdAt,
      retiredAt: spaceFacts.createdAt,
      present: true,
    },
  ]);
  await service.put('space', 'space', space.id, { name: 'private space' });
  metadata.assignSpace(photo.id, 'space');
  assert.equal(metadata.projection('item', photo.id), undefined);
  await service.refreshKey(space.id);
  assert.equal(photos.get(photo.id)?.fileName, 'private.jpg');
  const spaceBytes = store.keyBytes(space.id)!;
  store.removeKey(space.id);
  keys.setPresent(space.id, false);
  metadata.dropKey(space.id);
  assert.equal(metadata.projection('item', photo.id), undefined);
  assert.equal(photos.get(photo.id)?.locked, true);
  store.importKey(space.id, spaceBytes, { keyRef: spaceFacts.keyRef!, version: spaceFacts.version!, kind: 'space', origin: 'imported' });
  keys.setPresent(space.id, true);
  await service.refreshKey(space.id);
  assert.equal(photos.get(photo.id)?.fileName, 'private.jpg');
  spaceBytes.fill(0);
  const sealed = metadata.get('item', 'photo')!.sealed;
  assert.equal(sealed.includes(Buffer.from('private.jpg')), false);
  assert.equal((JSON.parse(metadata.projection('item', 'photo')!) as { fileName: string }).fileName, document.fileName);
  const candidate = store.keyBytes(key.id)!;
  store.removeKey(key.id);
  keys.setPresent(key.id, false);
  metadata.dropKey(key.id);
  assert.equal(photos.get(photo.id)?.locked, true);
  assert.equal(photos.get(photo.id)?.fileName, '[locked]');
  assert.deepEqual(photos.page({ source: 'all', limit: 10, query: 'private' }).photos, []);
  assert.equal(await service.probe(key.id, randomBytes(32)), false);
  assert.equal(await service.probe(key.id, candidate), true);
  await service.refreshKey(key.id);
  assert.equal(metadata.projection('item', 'photo'), undefined);
  store.importKey(key.id, candidate, { keyRef: facts.keyRef!, version: facts.version!, kind: 'item', origin: 'imported' });
  keys.setPresent(key.id, true);
  await service.refreshKey(key.id);
  assert.equal((JSON.parse(metadata.projection('item', 'photo')!) as { fileName: string }).fileName, document.fileName);
  assert.equal(photos.get(photo.id)?.fileName, 'private.jpg');
  const writer = store.mintScopedKey('item');
  const writerFacts = store.listKeys().find((entry) => entry.id === writer.id)!;
  keys.register([
    {
      id: writer.id,
      keyRef: writerFacts.keyRef!,
      version: writerFacts.version!,
      kind: 'item',
      origin: 'local',
      fingerprint: null,
      createdAt: writerFacts.createdAt,
      retiredAt: writerFacts.createdAt,
      present: true,
    },
  ]);
  const beforeEdit = await service.read('item', photo.id);
  assert.ok(beforeEdit !== null && typeof beforeEdit === 'object' && !Array.isArray(beforeEdit));
  const publish = await service.preparePut('item', photo.id, writer.id, { ...beforeEdit, title: 'sealed edit' });
  publish();
  assert.equal(metadata.get('item', photo.id)?.keyId, writer.id);
  assert.equal(photos.get(photo.id)?.keyId, key.id);
  assert.equal(photos.get(photo.id)?.title, 'sealed edit');
  assert.equal(queryGet<{ user_title: string | null }>(db, 'SELECT user_title FROM main.photos WHERE id = ?', photo.id)?.user_title, null);
  store.removeKey(key.id);
  keys.setPresent(key.id, false);
  metadata.dropKey(key.id);
  await service.refreshKey(writer.id);
  assert.equal(photos.get(photo.id)?.locked, true);
  assert.equal(photos.get(photo.id)?.fileName, '[locked]');
  assert.equal(metadata.projection('item', photo.id), undefined);
  store.importKey(key.id, candidate, { keyRef: facts.keyRef!, version: facts.version!, kind: 'item', origin: 'imported' });
  keys.setPresent(key.id, true);
  await service.refreshKey(key.id);
  assert.equal(photos.get(photo.id)?.locked, false);
  assert.equal(photos.get(photo.id)?.title, 'sealed edit');
  candidate.fill(0);
  db.close();
  store.close();
});
