import assert from 'node:assert/strict';
import { test } from 'node:test';
import { manifest, objects, now } from './cloud-catalog-fixture.js';
import { mergeCloudValues } from '../../src/shared/backup/cloud-sync-merge.js';
import { materializeCloudCatalog, projectCloudCatalog } from '../../src/main/backup/cloud-catalog.js';

test('cloud comparison removes device storage handles while preserving user facts', () => {
  const source = manifest();
  const received = {
    ...source,
    generatedAt: '2026-12-05T13:00:00.000Z',
    keyIds: [7],
    keyring: source.keyring.map((key) => ({ ...key, keyId: 7, origin: 'received' as const })),
    photos: source.photos.map((photo) => ({
      ...photo,
      keyId: 7,
      metadataVersion: 20,
      assetOwnerId: 'local-owner',
      derivativeKey: '78'.repeat(32),
    })),
  };
  assert.deepEqual(projectCloudCatalog(received), projectCloudCatalog(source));
  assert.notDeepEqual(
    projectCloudCatalog({ ...source, photos: source.photos.map((photo) => ({ ...photo, title: 'An actual edit' })) }),
    projectCloudCatalog(source),
  );
});
test('a compiled manifest names the immutable ciphertext owner and mapped key id', () => {
  const source = manifest();
  const received = {
    ...source,
    keyIds: [7],
    keyring: source.keyring.map((key) => ({ ...key, keyId: 7 })),
    photos: source.photos.map((photo) => ({ ...photo, keyId: 7 })),
  };
  const compiled = materializeCloudCatalog(projectCloudCatalog(source), { template: received, objects, generatedAt: now });
  assert.equal(compiled.photos[0]?.keyId, 7);
  assert.equal(compiled.photos[0]?.assetOwnerId, 'canonical-owner');
  assert.deepEqual(projectCloudCatalog(compiled), projectCloudCatalog(source));
  assert.throws(
    () => materializeCloudCatalog(projectCloudCatalog(source), { template: received, objects: {}, generatedAt: now }),
    /custody binding/u,
  );
});
test('excluded metadata claims no original and remains excluded', () => {
  const source = manifest();
  const projection = projectCloudCatalog(source);
  assert.ok(projection !== null && typeof projection === 'object' && !Array.isArray(projection));
  assert.ok(Array.isArray(projection['photos']));
  const photo = projection['photos'][0];
  assert.ok(photo !== null && typeof photo === 'object' && !Array.isArray(photo));
  const compiled = materializeCloudCatalog(
    { ...projection, photos: [{ ...photo, coverage: 'excluded' }] },
    { template: source, objects: {}, generatedAt: now },
  );
  assert.equal('blobPath' in (compiled.photos[0] ?? {}), false);
  assert.deepEqual(compiled.coverage, { excludedCount: 1, excludedBytes: 42 });
});
test('independent collection additions compile into one valid global order', () => {
  const base = manifest();
  const local = {
    ...base,
    albums: [{ id: 'local-album', name: 'Local', createdAt: now, position: 0, photoIds: ['p'] }],
    albumTree: [{ albumId: 'local-album', parentId: null, inheritsVisibility: false, tags: [] }],
    totals: { ...base.totals, albums: 1 },
  };
  const cloud = {
    ...base,
    albums: [{ id: 'cloud-album', name: 'Cloud', createdAt: now, position: 0, photoIds: ['p'] }],
    albumTree: [{ albumId: 'cloud-album', parentId: null, inheritsVisibility: false, tags: [] }],
    totals: { ...base.totals, albums: 1 },
  };
  const merged = mergeCloudValues(projectCloudCatalog(base), projectCloudCatalog(local), projectCloudCatalog(cloud));
  assert.deepEqual(merged.unresolved, []);
  const compiled = materializeCloudCatalog(merged.merged, { template: base, objects, generatedAt: now });
  assert.equal(compiled.albums.length, 2);
  assert.equal(new Set(compiled.albums.map((album) => album.position)).size, 2);
});
