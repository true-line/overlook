import { restoredPhotoFacts } from '../../src/main/backup/restore-photo-comparison.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { backupManifestV16Schema, parseBackupManifest } from '../../src/main/backup/backup-manifest.js';
import { buildDisclosureBackupManifest } from '../../src/main/backup/backup-manifest-disclosure.js';
import { buildScopedBackupManifest } from '../../src/main/backup/scoped-backup-manifest.js';
import { projectVerifiedManifest } from '../../src/main/backup/restore-projection.js';
import { projectCloudCatalog, materializeCloudCatalog, cloudCatalogSchema } from '../../src/main/backup/cloud-catalog.js';
import { mergeCloudValues } from '../../src/shared/backup/cloud-sync-merge.js';
import { DEFAULT_DISCLOSURE_POLICY } from '../../src/shared/disclosure/policy.js';
import { manifest, objects } from './cloud-catalog-fixture.js';

function source() {
  const base = manifest();
  return buildDisclosureBackupManifest(backupManifestV16Schema, buildScopedBackupManifest(base, []), {
    disclosurePolicy: { ...DEFAULT_DISCLOSURE_POLICY, fields: { ...DEFAULT_DISCLOSURE_POLICY.fields, title: 'private' } },
    disclosureOverrides: [{ scope: 'photo', scopeId: 'p', field: 'title', class: 'shared', widened: true }],
  });
}

test('schema 18 strictly round-trips disclosure configuration and stable cloud projection', () => {
  const original = source();
  assert.deepEqual(parseBackupManifest(JSON.parse(JSON.stringify(original))).manifest, original);
  const catalog = projectCloudCatalog(original);
  const compiled = materializeCloudCatalog(catalog, { template: original, objects, generatedAt: original.generatedAt });
  assert.equal(compiled.schema, 18);
  assert.deepEqual(projectCloudCatalog(compiled), catalog);
});

test('schema 18 refuses absent, unsupported, incomplete or injected policy and invalid overrides', () => {
  const original = source();
  const { disclosurePolicy: _policy, ...noPolicy } = original;
  const { disclosureOverrides: _overrides, ...noOverrides } = original;
  const invalid: unknown[] = [
    noPolicy,
    noOverrides,
    { ...original, disclosurePolicy: { ...original.disclosurePolicy, version: 2 } },
    { ...original, disclosurePolicy: { version: 1, fields: { title: 'private' } } },
    { ...original, disclosurePolicy: { ...original.disclosurePolicy, capability: 'renderer-token' } },
    { ...original, disclosureOverrides: [...original.disclosureOverrides, ...original.disclosureOverrides] },
    ...['photo', 'collection'].map((scope) => ({
      ...original,
      disclosureOverrides: [{ ...original.disclosureOverrides[0], scope, scopeId: 'absent' }],
    })),
    { ...original, disclosureOverrides: [{ ...original.disclosureOverrides[0], class: 'unknown' }] },
    { ...original, disclosureOverrides: [{ ...original.disclosureOverrides[0], widened: 'true' }] },
  ];
  for (const value of invalid) assert.throws(() => parseBackupManifest(value), /invalid schema-18/u);
});

test('verified-only projection keeps library policy and only removes overrides for omitted records', () => {
  const original = source();
  const photo = original.photos[0];
  assert.ok(photo && 'blobPath' in photo);
  const projected = projectVerifiedManifest(original, [{ kind: 'original', photoId: photo.id, path: photo.blobPath, reason: 'not-found' }]);
  assert.ok('disclosurePolicy' in projected);
  assert.deepEqual(projected.disclosurePolicy, original.disclosurePolicy);
  assert.deepEqual(projected.disclosureOverrides, []);
  assert.equal(projected.photos.length, 0);
  assert.equal(parseBackupManifest(projected).restorable, true);
  assert.deepEqual(projectVerifiedManifest(original, []), original);
});

test('concurrent disclosure changes require one whole configuration choice, including override consent', () => {
  const base = projectCloudCatalog(source());
  assert.ok(base !== null && typeof base === 'object' && !Array.isArray(base));
  const local = { ...base, disclosureOverrides: [] };
  const cloud = {
    ...base,
    disclosurePolicy: { ...DEFAULT_DISCLOSURE_POLICY, fields: { ...DEFAULT_DISCLOSURE_POLICY.fields, camera: 'private' } },
  };
  const preview = mergeCloudValues(base, local, cloud);
  assert.deepEqual(
    preview.unresolved.map((row) => row.path),
    [['disclosureConfiguration']],
  );
  for (const choice of ['local', 'cloud'] as const) {
    const merged = mergeCloudValues(base, local, cloud, { '["disclosureConfiguration"]': choice });
    assert.equal(merged.unresolved.length, 0);
    assert.deepEqual(merged.merged, choice === 'local' ? local : cloud);
  }
  const { disclosurePolicy: _policy, disclosureOverrides: _overrides, ...legacy } = base;
  assert.deepEqual(mergeCloudValues(base, local, legacy).merged, local, 'a legacy writer cannot erase known policy');
  assert.deepEqual(mergeCloudValues(legacy, legacy, local).merged, local, 'a joining device receives the known policy');
});

test('restore comparison normalizes optional metadata defaults without hiding actual metadata or version differences', () => {
  const photo = manifest().photos[0];
  assert.ok(photo);
  assert.deepEqual(
    restoredPhotoFacts(photo),
    restoredPhotoFacts({
      ...photo,
      title: null,
      description: null,
      userTags: [],
      importedKeywords: [],
      suppressedKeywords: [],
      metadataVersion: 1,
    }),
  );
  for (const metadata of [
    { title: 'different' },
    { description: 'different' },
    { userTags: ['different'] },
    { importedKeywords: ['different'] },
    { suppressedKeywords: ['different'] },
    { metadataVersion: 2 },
  ])
    assert.notDeepEqual(restoredPhotoFacts(photo), restoredPhotoFacts({ ...photo, ...metadata }));
});

test('scope deletion review preserves Private overrides when keeping the scope and removes them only with the scope', () => {
  const original = source();
  const scoped = {
    ...original,
    albums: [{ id: 'c', name: 'Collection', createdAt: original.generatedAt, position: 0, photoIds: ['p'] }],
    albumTree: [{ albumId: 'c', parentId: null, inheritsVisibility: false, tags: [] }],
    totals: { ...original.totals, albums: 1 },
    disclosureOverrides: [
      { scope: 'collection' as const, scopeId: 'c', field: 'camera' as const, class: 'private' as const, widened: false },
    ],
  };
  const base = projectCloudCatalog(scoped);
  const cloud = projectCloudCatalog({
    ...scoped,
    albums: [],
    albumTree: [],
    disclosureOverrides: [],
    totals: { ...scoped.totals, albums: 0 },
  });
  const review = mergeCloudValues(base, base, cloud);
  assert.ok(review.conflicts.some((row) => row.path[0] === 'albums'));
  for (const choice of ['local', 'cloud'] as const) {
    const result = mergeCloudValues(base, base, cloud, Object.fromEntries(review.conflicts.map((row) => [row.id, choice])));
    assert.equal(result.unresolved.length, 0);
    const catalog = cloudCatalogSchema.parse(result.merged);
    assert.deepEqual(catalog.disclosureOverrides, choice === 'local' ? scoped.disclosureOverrides : []);
    assert.equal(catalog.albums.length, choice === 'local' ? 1 : 0);
  }
});
