import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { manifest, ID, now, hash } from './cloud-catalog-fixture.js';
import { applyCloudPhotos } from '../../src/main/backup/cloud-photo-apply.js';
import { CustodyAuthorityRepository } from '../../src/main/backup/custody-authority-repository.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { PhotosRepository } from '../../src/main/db/photos-repository.js';
import { queryGet, run } from '../../src/main/db/sql.js';
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'overlook-cloud-photo-apply-'));
  const db = openLibraryDatabase({ path: join(root, 'library.db'), dbKey: randomBytes(32) });
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  run(db, "INSERT INTO keys (id,wrapped_key,created_at) VALUES (1,'synthetic',?),(2,'synthetic',?)", now, now);
  const authority = new CustodyAuthorityRepository(db).create({
    providerId: 'pcloud',
    accountId: 'synthetic-account',
    accountLabel: 'Synthetic',
    remoteRoot: `Overlook/${ID}`,
    createdAt: now,
  });
  const repo = new PhotosRepository(db);
  const incoming = manifest();
  const options = {
    db,
    manifest: incoming,
    authorityId: authority.id,
    now,
    hasLocalOriginal: () => false,
    changes: { updated: new Set(incoming.photos.map((photo) => photo.id)), removed: new Set<string>() },
  };
  return { db, repo, incoming, options, apply: () => db.transaction(() => applyCloudPhotos(options))() };
}
test('new cloud original enters named remote custody without pretending it is local', (t) => {
  const w = setup(t);
  w.apply();
  assert.equal(w.repo.get('p')?.syncState, 'offloaded');
  assert.equal(w.repo.get('p')?.originalFailure, null);
  assert.equal(
    queryGet<{ id: number }>(w.db, 'SELECT custody_authority_id AS id FROM sync_ledger WHERE photo_id = ?', 'p')?.id,
    w.options.authorityId,
  );
});
test('remote metadata preserves actual local envelope owner, key and derivatives', (t) => {
  const w = setup(t);
  const photo = w.incoming.photos[0];
  assert.ok(photo);
  w.repo.insert({ ...photo, keyId: 2, assetOwnerId: 'local-owner', derivativeKey: '67'.repeat(32) });
  const before = w.repo.get('p');
  assert.ok(before);
  w.db.transaction(() =>
    applyCloudPhotos({
      ...w.options,
      hasLocalOriginal: () => true,
      manifest: { ...w.incoming, photos: [{ ...photo, title: 'Cloud edit', assetOwnerId: 'cloud-owner' }] },
    }),
  )();
  const updated = w.repo.get('p');
  assert.ok(updated);
  assert.equal(updated.title, 'Cloud edit');
  assert.equal(updated.keyId, 2);
  assert.equal(updated.assetOwnerId, 'local-owner');
  assert.equal(updated.derivativeKey, before.derivativeKey);
  assert.equal(queryGet<{ dirty: number }>(w.db, 'SELECT dirty FROM sync_ledger WHERE photo_id = ?', 'p')?.dirty, 1);
});
test('concurrent duplicate keeps valid local custody and a separate derivative address', (t) => {
  const w = setup(t);
  const photo = w.incoming.photos[0];
  assert.ok(photo);
  w.repo.insert({ ...photo, id: 'local', keyId: 2, assetOwnerId: 'local-owner', derivativeKey: hash });
  w.options.changes.removed.add('local');
  w.db.transaction(() =>
    applyCloudPhotos({
      ...w.options,
      manifest: { ...w.incoming, photos: [{ ...photo, derivativeKey: '89'.repeat(32) }] },
      hasLocalOriginal: () => true,
    }),
  )();
  assert.equal(w.repo.get('p')?.keyId, 2);
  assert.equal(w.repo.get('p')?.assetOwnerId, 'local-owner');
  assert.equal(w.repo.get('p')?.derivativeKey, '89'.repeat(32));
  assert.equal(w.repo.get('p')?.syncState, 'local');
  assert.equal(w.repo.get('local')?.deletedAt, now);
});
test('exclusion cannot strand an already offloaded sole copy', (t) => {
  const w = setup(t);
  w.apply();
  const photo = w.incoming.photos[0];
  assert.ok(photo);
  const { blobPath: _path, ...metadata } = photo as typeof photo & { blobPath: string };
  const excluded = { ...w.incoming, photos: [{ ...metadata, coverage: 'excluded' as const }] };
  assert.throws(() => w.db.transaction(() => applyCloudPhotos({ ...w.options, manifest: excluded }))(), /Retrieve/u);
  assert.equal(w.repo.get('p')?.coverage, 'included');
  assert.equal(w.repo.get('p')?.syncState, 'offloaded');
});
test('metadata cannot replace immutable original identity or use revoked custody', (t) => {
  const w = setup(t);
  w.apply();
  const photo = w.incoming.photos[0];
  assert.ok(photo);
  const before = w.repo.get('p');
  assert.throws(
    () =>
      w.db.transaction(() =>
        applyCloudPhotos({ ...w.options, manifest: { ...w.incoming, photos: [{ ...photo, contentHash: 'ef'.repeat(32) }] } }),
      )(),
    /replacement/u,
  );
  assert.deepEqual(w.repo.get('p'), before);
  run(w.db, "UPDATE custody_authorities SET state = 'provider-required' WHERE id = ?", w.options.authorityId);
  assert.throws(() => w.apply(), /not bound/u);
  assert.deepEqual(w.repo.get('p'), before);
});
