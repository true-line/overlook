import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { openLibraryDatabase } from '../../src/main/db/database.js';
import { ScopedMetadataRepository } from '../../src/main/db/scoped-metadata-repository.js';
import { KeyringRepository } from '../../src/main/db/keyring-repository.js';
import { PhotosRepository } from '../../src/main/db/photos-repository.js';
import { unavailableKeyIdsForPhoto } from '../../src/main/db/backup-key-availability.js';
import { queryGet, run } from '../../src/main/db/sql.js';
import { scopedBackupOriginals } from '../../src/main/db/scoped-backup-runtime.js';

test('scoped projections are transient and stale decrypts cannot restore removed custody', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'overlook-scoped-')), 'library.db');
  const dbKey = randomBytes(32);
  const db = openLibraryDatabase({ path, dbKey });
  run(db, `INSERT INTO keys(id, wrapped_key, created_at, kind) VALUES (1, 'test', 'now', 'item')`);
  const repo = new ScopedMetadataRepository(db);
  const row = {
    kind: 'item' as const,
    objectId: 'photo',
    keyId: 1,
    blobRef: 'a'.repeat(64),
    sealed: Buffer.concat([Buffer.from('OVLK'), Buffer.alloc(60, 1)]),
  };
  assert.throws(() => repo.put({ ...row, sealed: Buffer.from('plaintext') }), /CHECK/u);
  repo.put(row);
  const backup = scopedBackupOriginals(db);
  assert.equal(backup.blobRef('photo'), row.blobRef);
  assert.throws(() => backup.recordVerified('photo', 'b'.repeat(64), { sha256: 'c'.repeat(64), bytes: 70 }), /changed during upload/u);
  backup.recordVerified('photo', row.blobRef, { sha256: 'c'.repeat(64), bytes: 70 });
  assert.equal(repo.backupRows()[0]?.ciphertextBytes, 70);
  assert.throws(() => repo.put({ ...row, blobRef: 'b'.repeat(64) }), /reference is immutable/u);
  repo.project(row, JSON.stringify({ fileName: 'private.jpg' }));
  assert.match(repo.projection('item', 'photo') ?? '', /private.jpg/u);
  const newer = { ...row, sealed: Buffer.concat([Buffer.from('OVLK'), Buffer.alloc(60, 2)]) };
  repo.put(newer);
  assert.equal(repo.projection('item', 'photo'), undefined);
  repo.project(row, '{}');
  assert.equal(repo.projection('item', 'photo'), undefined);
  repo.project(newer, '{}');
  run(db, 'UPDATE keys SET material_present = 0 WHERE id = 1');
  repo.dropKey(1);
  repo.project(newer, '{}');
  assert.equal(repo.projection('item', 'photo'), undefined);
  assert.throws(() => repo.put({ ...row, kind: 'space', blobRef: null }), /key kind mismatch/u);
  db.close();
  const reopened = openLibraryDatabase({ path, dbKey });
  assert.equal(new ScopedMetadataRepository(reopened).projection('item', 'photo'), undefined);
  assert.deepEqual(new ScopedMetadataRepository(reopened).get('item', 'photo')?.sealed, newer.sealed);
  reopened.close();
});

test('item and space custody both gate the photo projection and backup eligibility', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'overlook-scoped-photo-')), 'library.db');
  const db = openLibraryDatabase({ path, dbKey: randomBytes(32) });
  run(
    db,
    `INSERT INTO keys(id, wrapped_key, created_at, kind) VALUES (1, 'test', 'now', 'library'), (2, 'test', 'now', 'item'), (3, 'test', 'now', 'space')`,
  );
  const photos = new PhotosRepository(db);
  photos.insert({
    id: 'photo',
    fileName: '[locked]',
    fileKind: 'other',
    width: 0,
    height: 0,
    bytes: 4,
    contentHash: 'c'.repeat(64),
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
    importSource: 'scoped',
    keyId: 1,
  });
  const metadata = new ScopedMetadataRepository(db);
  const item = {
    kind: 'item' as const,
    objectId: 'photo',
    keyId: 2,
    blobRef: 'c'.repeat(64),
    sealed: Buffer.concat([Buffer.from('OVLK'), Buffer.alloc(60, 3)]),
  };
  const space = {
    kind: 'space' as const,
    objectId: 'space',
    keyId: 3,
    blobRef: null,
    sealed: Buffer.concat([Buffer.from('OVLK'), Buffer.alloc(60, 4)]),
  };
  metadata.put(item);
  metadata.put(space);
  metadata.assignSpace('photo', 'space');
  assert.throws(() => run(db, `UPDATE photos SET file_name = 'private.jpg' WHERE id = 'photo'`), /contains metadata/u);
  run(db, `INSERT INTO collections(id, name, created_at, position) VALUES ('album', 'name', 'now', 1)`);
  assert.throws(
    () => run(db, `INSERT INTO collection_photos(album_id, photo_id, position) VALUES ('album', 'photo', 1)`),
    /requires sealed associated metadata/u,
  );
  assert.equal(photos.get('photo')?.locked, true);
  metadata.project(item, JSON.stringify({ fileName: 'private.jpg', fileKind: 'jpeg', width: 10, height: 10 }));
  assert.equal(metadata.projection('item', 'photo'), undefined);
  assert.equal(photos.get('photo')?.locked, true);
  metadata.project(space, '{}');
  metadata.project(item, JSON.stringify({ fileName: 'private.jpg', fileKind: 'jpeg', width: 10, height: 10 }));
  assert.equal(photos.get('photo')?.locked, false);
  assert.equal(photos.get('photo')?.fileName, 'private.jpg');
  assert.deepEqual(
    photos.page({ source: 'all', limit: 10, query: 'private' }).photos.map((photo) => photo.id),
    ['photo'],
  );
  photos.insert({
    id: 'ordinary',
    fileName: 'private.jpg',
    fileKind: 'jpeg',
    width: 10,
    height: 10,
    bytes: 4,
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
    place: null,
    importedAt: '2026-01-01T00:00:00Z',
    importSource: 'camera',
    keyId: 1,
  });
  const first = photos.page({ source: 'all', limit: 1, query: 'private' });
  assert.ok(first.nextCursor);
  const second = photos.page({ source: 'all', limit: 1, query: 'private', cursor: first.nextCursor });
  assert.deepEqual(new Set([...first.photos, ...second.photos].map((photo) => photo.id)), new Set(['photo', 'ordinary']));
  assert.throws(() => photos.manifestSnapshot(), /scoped metadata requires a backup manifest/u);
  assert.equal(queryGet<{ file_name: string }>(db, `SELECT file_name FROM main.photos WHERE id = 'photo'`)?.file_name, '[locked]');
  const keys = new KeyringRepository(db);
  assert.equal(keys.usage(3).photos, 1);
  assert.deepEqual(keys.photoIds(3), ['photo']);
  keys.setPresent(3, false);
  metadata.dropKey(3);
  assert.equal(metadata.projection('item', 'photo'), undefined);
  metadata.project(item, JSON.stringify({ fileName: 'private.jpg' }));
  assert.equal(metadata.projection('item', 'photo'), undefined);
  assert.equal(photos.get('photo')?.locked, true);
  assert.equal(photos.get('photo')?.fileName, '[locked]');
  assert.deepEqual(
    photos.page({ source: 'all', limit: 10, query: 'private' }).photos.map((photo) => photo.id),
    ['ordinary'],
  );
  assert.equal(photos.get('photo')?.missingKeyId, 3);
  assert.deepEqual(unavailableKeyIdsForPhoto(db, 'photo'), [2, 3]);
  assert.equal(photos.pendingCount(), 1);
  db.close();
});
