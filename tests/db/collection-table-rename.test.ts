import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import Database from 'better-sqlite3-multiple-ciphers';

import { albumTreeSnapshot } from '../../src/main/db/album-tree-repository.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { migrate, MIGRATIONS } from '../../src/main/db/migrations.js';
import { PhotosRepository } from '../../src/main/db/photos-repository.js';
import { ScopedMetadataRepository } from '../../src/main/db/scoped-metadata-repository.js';
import { queryAll, queryGet, run } from '../../src/main/db/sql.js';

const AT = '2026-07-01T00:00:00.000Z';
const PREDICATE = { version: 1, groups: [] };

function createSchema57Library(path: string, dbKey: Buffer): void {
  const old = new Database(path);
  try {
    old.pragma("cipher='sqlcipher'");
    old.pragma(`key="x'${dbKey.toString('hex')}'"`);
    old.pragma('foreign_keys = ON');
    migrate(
      old,
      MIGRATIONS.filter(({ version }) => version <= 57),
    );
    old.exec(`
      INSERT INTO keys (id, wrapped_key, created_at) VALUES (1, 'test', '${AT}');
      INSERT INTO photos (id, file_name, file_kind, width, height, bytes, content_hash,
                         derivative_key, imported_at, import_source, key_id, in_all_photos)
      VALUES ('p1', 'p1.jpg', 'jpeg', 20, 10, 100, '${'a'.repeat(64)}', '${'a'.repeat(64)}', '${AT}', 'test', 1, 0),
             ('p2', 'p2.jpg', 'jpeg', 20, 10, 200, '${'b'.repeat(64)}', '${'b'.repeat(64)}', '${AT}', 'test', 1, 0);
      INSERT INTO sync_ledger (photo_id, status, dirty) VALUES ('p1', 'synced', 0), ('p2', 'synced', 0);
      INSERT INTO albums (id, name, created_at, position, kind, parent_id, show_in_all_photos, inherits_visibility, predicate)
      VALUES ('folder', 'Trips', '${AT}', 0, 'folder', NULL, 0, 0, NULL),
             ('album', 'Hikes', '${AT}', 1, 'album', 'folder', 0, 1, NULL),
             ('smart', 'Recent', '${AT}', 2, 'smart', NULL, 1, 0, '${JSON.stringify(PREDICATE)}');
      INSERT INTO album_photos (album_id, photo_id, position) VALUES ('album', 'p2', 0), ('album', 'p1', 1);
      INSERT INTO album_tags (id, name, created_at) VALUES ('tag', 'Travel', '${AT}');
      INSERT INTO album_tag_links (album_id, tag_id) VALUES ('folder', 'tag'), ('album', 'tag');
      INSERT INTO interop_albums (interop_id, origin_product, origin_local_id, local_album_id, album_json, received_at)
      VALUES ('interop', 'image-trail', 'external', 'album', '{}', '${AT}');
    `);
  } finally {
    old.close();
  }
}

function openUpgradedLibrary(t: TestContext): Database.Database {
  const dir = mkdtempSync(join(tmpdir(), 'overlook-collection-upgrade-'));
  const path = join(dir, 'library.db');
  const dbKey = randomBytes(32);
  createSchema57Library(path, dbKey);
  const db = openLibraryDatabase({ path, dbKey });
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return db;
}

test('opening a schema-57 library renames its collection tables in place', (t) => {
  const db = openUpgradedLibrary(t);
  const photos = new PhotosRepository(db);
  assert.equal(migrate(db), 0, 'startup recorded the migration');
  assert.deepEqual(
    queryAll<{ name: string }>(
      db,
      `
      SELECT name FROM sqlite_schema WHERE name IN (
        'albums', 'album_photos', 'album_tags', 'album_tag_links',
        'collections', 'collection_photos', 'collection_tags', 'collection_tag_links',
        'idx_albums_parent', 'idx_album_photos_photo', 'idx_photos_hidden_by_albums',
        'idx_collections_parent', 'idx_collection_photos_photo', 'idx_photos_hidden_by_collections',
        'ordinary_visible_photos'
      ) ORDER BY name`,
    ).map(({ name }) => name),
    [
      'collection_photos',
      'collection_tag_links',
      'collection_tags',
      'collections',
      'idx_collection_photos_photo',
      'idx_collections_parent',
      'idx_photos_hidden_by_collections',
      'ordinary_visible_photos',
    ],
  );
  assert.deepEqual(db.pragma('foreign_key_check'), []);
  assert.deepEqual(
    photos.page({ source: 'all', limit: 10 }).photos.map(({ id }) => id),
    [],
    'existing gallery exclusion is preserved',
  );
  const backup = photos.manifestSnapshot();
  assert.deepEqual(backup.albums, [{ id: 'album', name: 'Hikes', createdAt: AT, position: 1, photoIds: ['p2', 'p1'] }]);
  assert.equal(backup.databaseSchema, Math.max(...MIGRATIONS.map(({ version }) => version)));
  assert.deepEqual(queryGet(db, "SELECT recommendation_key FROM collection_tags WHERE id = 'tag'"), { recommendation_key: 'travel' });
  assert.deepEqual(albumTreeSnapshot(db), {
    folders: [{ id: 'folder', name: 'Trips', createdAt: AT, position: 0, parentId: null, showInAllPhotos: false, tags: ['Travel'] }],
    albumTree: [{ albumId: 'album', parentId: 'folder', inheritsVisibility: true, tags: ['Travel'] }],
    smartAlbums: [{ id: 'smart', name: 'Recent', createdAt: AT, position: 2, parentId: null, predicate: PREDICATE, tags: [] }],
  });
  assert.deepEqual(
    photos.integrityItems({ afterId: null, limit: 10 }).map(({ id }) => id),
    ['p1', 'p2'],
  );

  assert.throws(() => run(db, "UPDATE collections SET parent_id = 'absent' WHERE id = 'album'"), /FOREIGN KEY constraint failed/u);
  assert.throws(() => run(db, "DELETE FROM collections WHERE id = 'folder'"), /FOREIGN KEY constraint failed/u);
  run(db, "DELETE FROM collections WHERE id = 'album'");
  assert.deepEqual(queryAll(db, 'SELECT * FROM collection_photos'), []);
  assert.deepEqual(queryAll(db, 'SELECT album_id FROM collection_tag_links'), [{ album_id: 'folder' }]);
  assert.deepEqual(queryGet(db, 'SELECT local_album_id FROM interop_albums'), { local_album_id: null });
});

test('schema-57 upgrade preserves the scoped metadata membership guards', (t) => {
  const db = openUpgradedLibrary(t);
  const memberRef = 'c'.repeat(64);
  const scopedRef = 'd'.repeat(64);
  db.exec(`
    INSERT INTO keys (id, wrapped_key, created_at, kind) VALUES (2, 'test', '${AT}', 'item');
    INSERT INTO photos (id, file_name, file_kind, width, height, bytes, content_hash,
                       derivative_key, imported_at, import_source, key_id)
    VALUES ('member', '[locked]', 'other', 0, 0, 4, '${memberRef}', '${memberRef}', '${AT}', 'scoped', 1),
           ('scoped', '[locked]', 'other', 0, 0, 4, '${scopedRef}', '${scopedRef}', '${AT}', 'scoped', 1);
    INSERT INTO collection_photos (album_id, photo_id, position) VALUES ('album', 'member', 2);
  `);
  const metadata = new ScopedMetadataRepository(db);
  const item = {
    kind: 'item' as const,
    objectId: 'scoped',
    keyId: 2,
    blobRef: scopedRef,
    sealed: Buffer.concat([Buffer.from('OVLK'), Buffer.alloc(60, 1)]),
  };
  metadata.put(item);
  assert.deepEqual(queryGet(db, "SELECT id FROM temp.ordinary_visible_photos WHERE id = 'scoped'"), { id: 'scoped' });

  assert.throws(() => metadata.put({ ...item, objectId: 'member', blobRef: memberRef }), /unsealed associated metadata/u);
  assert.throws(
    () => run(db, "UPDATE scoped_metadata SET object_id = 'member', blob_ref = ? WHERE kind = 'item' AND object_id = 'scoped'", memberRef),
    /unsealed associated metadata/u,
  );
  assert.throws(
    () => run(db, "INSERT INTO collection_photos (album_id, photo_id, position) VALUES ('album', 'scoped', 3)"),
    /requires sealed associated metadata/u,
  );
  assert.throws(
    () => run(db, "UPDATE collection_photos SET photo_id = 'scoped' WHERE album_id = 'album' AND photo_id = 'member'"),
    /requires sealed associated metadata/u,
  );
});
