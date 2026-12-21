import { disclosureBackupSnapshot } from '../../src/main/disclosure/disclosure-backup.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { manifest, ID, now, keyRef } from './cloud-catalog-fixture.js';
import { backupManifestV16Schema, type BackupManifestV16 } from '../../src/main/backup/backup-manifest.js';
import { cloudCatalogSchema, projectCloudCatalog } from '../../src/main/backup/cloud-catalog.js';
import { snapshotCloudCatalog } from '../../src/main/backup/cloud-catalog-snapshot.js';
import { applyCloudLibraryData } from '../../src/main/backup/cloud-library-data-apply.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { PhotosRepository } from '../../src/main/db/photos-repository.js';
import { queryGet } from '../../src/main/db/sql.js';
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'overlook-cloud-library-apply-'));
  const db = openLibraryDatabase({ path: join(root, 'library.db'), dbKey: randomBytes(32) });
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const source = manifest();
  new PhotosRepository(db).restoreManifest(source, [
    { id: 1, keyRef, version: 1, kind: 'library', origin: 'received', wrappedKey: 'synthetic', createdAt: now, status: 'held' },
  ]);
  let revocations = 0;
  const apply = (incoming: BackupManifestV16) =>
    db.transaction(() =>
      applyCloudLibraryData({
        db,
        manifest: incoming,
        previous: cloudCatalogSchema.parse(snapshotCloudCatalog(db, ID)),
        revokeProtected: () => {
          revocations += 1;
        },
        protectedObjectLocal: () => true,
      }),
    )();
  return { db, source, apply, disclosure: disclosureBackupSnapshot(db), revocations: () => revocations };
}
test('cloud collections apply membership, folder visibility and boards without changing local custody', (t) => {
  const w = setup(t);
  const next = backupManifestV16Schema.parse({
    ...w.source,
    albums: [{ id: 'a', name: 'Album', createdAt: now, position: 1, photoIds: ['p'] }],
    folders: [{ id: 'f', name: 'Folder', createdAt: now, position: 0, parentId: null, tags: ['folder-tag'], showInAllPhotos: false }],
    albumTree: [{ albumId: 'a', parentId: 'f', inheritsVisibility: true, tags: ['album-tag'] }],
    hiddenAlbumIds: ['a'],
    boards: [
      {
        id: 'b',
        title: 'Board',
        notes: 'Note',
        size: { width: 100, height: 100 },
        background: 'paper',
        placements: [],
        position: 0,
        createdAt: now,
      },
    ],
    totals: { ...w.source.totals, albums: 1 },
  });
  const before = queryGet<{ status: string; dirty: number }>(w.db, 'SELECT status,dirty FROM sync_ledger WHERE photo_id = ?', 'p');
  w.apply(next);
  assert.deepEqual(snapshotCloudCatalog(w.db, ID), projectCloudCatalog({ ...next, schema: 18, scopedMetadata: [], ...w.disclosure }));
  assert.deepEqual(queryGet(w.db, 'SELECT status,dirty FROM sync_ledger WHERE photo_id = ?', 'p'), before);
  assert.equal(w.revocations(), 0);
  w.apply(next);
  assert.deepEqual(snapshotCloudCatalog(w.db, ID), projectCloudCatalog({ ...next, schema: 18, scopedMetadata: [], ...w.disclosure }));
});
test('cloud revisions preserve immutable documents, advance heads and roll back invalid histories', (t) => {
  const w = setup(t);
  const revision = { id: 'r', photoId: 'p', parentId: null, createdAt: now, document: { version: 1, operations: [] }, current: true };
  const next = backupManifestV16Schema.parse({ ...w.source, editRevisions: [revision] });
  w.apply(next);
  assert.equal(queryGet<{ head: string }>(w.db, 'SELECT edit_head AS head FROM photos WHERE id = ?', 'p')?.head, 'r');
  assert.throws(
    () => w.apply({ ...next, editRevisions: [{ ...revision, document: { version: 1, operations: ['changed'] } }] }),
    /immutable/u,
  );
  assert.deepEqual(snapshotCloudCatalog(w.db, ID), projectCloudCatalog({ ...next, schema: 18, scopedMetadata: [], ...w.disclosure }));
  const cycle = {
    ...next,
    editRevisions: [
      { ...revision, id: 'r2', parentId: 'r3' },
      { ...revision, id: 'r3', parentId: 'r2', current: false },
    ],
  };
  assert.throws(() => w.apply(cycle), /cycle/u);
  assert.deepEqual(snapshotCloudCatalog(w.db, ID), projectCloudCatalog({ ...next, schema: 18, scopedMetadata: [], ...w.disclosure }));
});
