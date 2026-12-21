import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';
import { scopedWorld } from '../crypto/scoped-key-return-fixture.js';
import { snapshotCloudCatalog } from '../../src/main/backup/cloud-catalog-snapshot.js';
import { cloudCatalogSchema, materializeCloudCatalog, projectCloudCatalog } from '../../src/main/backup/cloud-catalog.js';
import { cloudLocalIdentity } from '../../src/main/backup/cloud-local-bindings.js';
import { mergeCloudValues } from '../../src/shared/backup/cloud-sync-merge.js';
import type { CloudBundle } from '../../src/main/backup/cloud-sync-format.js';
import { run } from '../../src/main/db/sql.js';
import { ID, now } from './cloud-catalog-fixture.js';

function required<T>(value: T | undefined): T {
  assert.ok(value !== undefined);
  return value;
}

test('scoped cloud comparison and compilation retain opaque documents and independent original custody', async (t) => {
  const w = await scopedWorld(ID);
  t.after(w.close);
  const value = snapshotCloudCatalog(w.db, ID);
  const catalog = cloudCatalogSchema.parse(value);
  const item = required(catalog.scopedMetadata?.find((entry) => entry.kind === 'item'));
  const original = required(w.photos.get('item'));
  const path = `blobs/${original.derivativeKey.slice(0, 2)}/${original.derivativeKey}`;
  const ciphertext = await buffer(w.blobs.getEncryptedStream(original.contentHash, original.id));
  const identity = cloudLocalIdentity(w.db, path);
  assert.equal(identity.keyRef, w.registry.get(original.keyId)?.keyRef);
  assert.notEqual(identity.keyRef, item.keyRef);
  const objects: CloudBundle['objects'] = {
    [path]: {
      path: `objects/${'a'.repeat(32)}`,
      sha256: createHash('sha256').update(ciphertext).digest('hex'),
      bytes: ciphertext.length,
      ...identity,
    },
  };
  const template = w.photos.scopedManifestSnapshot();
  const compiled = materializeCloudCatalog(value, { template, objects, generatedAt: now });
  assert.equal(compiled.schema, 18);
  assert.ok('scopedMetadata' in compiled);
  assert.equal(compiled.photos[0]?.assetOwnerId, undefined);
  assert.equal(compiled.photos[0]?.contentHash, item.blobRef);
  assert.equal(compiled.photos[0]?.keyId, original.keyId);
  assert.equal(compiled.scopedMetadata.find((entry) => entry.kind === 'item')?.keyId, w.metadataKey);
  assert.deepEqual(projectCloudCatalog(compiled), value);
  for (const secret of [original.contentHash, original.fileName, 'private space', 'edited'])
    assert.ok(!JSON.stringify(value).includes(secret));
  assert.doesNotMatch(JSON.stringify(value), /"keyId"|"ciphertext"|"metadataVersion"/u);
  const mapped = {
    ...template,
    keyring: template.keyring.map((key) => ({ ...key, keyId: key.keyId + 100 })),
    photos: template.photos.map((photo) => ({ ...photo, keyId: photo.keyId + 100 })),
  };
  const received = materializeCloudCatalog(value, { template: mapped, objects, generatedAt: now });
  assert.equal(received.schema, 18);
  assert.ok('scopedMetadata' in received);
  assert.equal(received.photos[0]?.keyId, original.keyId + 100);
  assert.equal(received.scopedMetadata.find((entry) => entry.kind === 'item')?.keyId, w.metadataKey + 100);
  assert.deepEqual(projectCloudCatalog(received), value);
  assert.throws(
    () =>
      materializeCloudCatalog(value, {
        template,
        objects: { [path]: { ...required(objects[path]), ownerId: 'another-item' } },
        generatedAt: now,
      }),
    /identity changed/u,
  );
  assert.throws(
    () =>
      materializeCloudCatalog(value, {
        template,
        objects: { [path]: { ...required(objects[path]), keyRef: item.keyRef, keyVersion: item.version } },
        generatedAt: now,
      }),
    /domain/u,
  );
});

test('concurrent scoped item edits choose a complete family and space documents never field-merge', async (t) => {
  const w = await scopedWorld(ID);
  t.after(w.close);
  const base = snapshotCloudCatalog(w.db, ID);
  await w.keyring.scoped.updateItems(
    [
      {
        id: 'item',
        update: (doc) => {
          assert.ok(doc !== null && typeof doc === 'object' && !Array.isArray(doc));
          return { ...doc, title: 'local title' };
        },
      },
    ],
    () => undefined,
  );
  const local = snapshotCloudCatalog(w.db, ID);
  await w.keyring.scoped.updateItems(
    [
      {
        id: 'item',
        update: (doc) => {
          assert.ok(doc !== null && typeof doc === 'object' && !Array.isArray(doc));
          return { ...doc, title: 'cloud title' };
        },
      },
    ],
    () => undefined,
  );
  const cloud = snapshotCloudCatalog(w.db, ID);
  const pending = mergeCloudValues(base, local, cloud);
  assert.equal(pending.unresolved.length, 1);
  const conflict = required(pending.conflicts[0]);
  assert.equal(conflict.path[0], 'scopedFamilies');
  for (const choice of ['local', 'cloud'] as const) {
    const result = mergeCloudValues(base, local, cloud, { [conflict.id]: choice });
    assert.deepEqual(result.unresolved, []);
    const chosen = cloudCatalogSchema.parse(choice === 'local' ? local : cloud);
    const merged = cloudCatalogSchema.parse(result.merged);
    assert.deepEqual(merged.scopedMetadata, chosen.scopedMetadata);
    assert.deepEqual(merged.photos, chosen.photos);
  }
  await w.keyring.scoped.updateSpace('space', () => ({ title: 'local' }));
  const spaceLocal = snapshotCloudCatalog(w.db, ID);
  await w.keyring.scoped.updateSpace('space', () => ({ title: 'cloud' }));
  const spaceCloud = snapshotCloudCatalog(w.db, ID);
  assert.equal(mergeCloudValues(cloud, spaceLocal, spaceCloud).unresolved.length, 1);
});

for (const status of ['local', 'synced'] as const) {
  test(`scoped cloud Trash inventory retains only recoverable items (${status})`, async (t) => {
    const w = await scopedWorld(ID);
    t.after(w.close);
    run(w.db, "UPDATE sync_ledger SET status = ? WHERE photo_id = 'item'", status);
    run(w.db, "UPDATE photos SET deleted_at = '2026-12-20T00:00:00Z' WHERE id = 'item'");
    const value = snapshotCloudCatalog(w.db, ID);
    const catalog = cloudCatalogSchema.parse(value);
    assert.equal(catalog.photos.length, status === 'synced' ? 1 : 0);
    assert.equal(catalog.scopedMetadata?.filter((row) => row.kind === 'item').length, catalog.photos.length);
    assert.equal(catalog.scopedMetadata?.filter((row) => row.kind === 'space').length, 1);
    assert.deepEqual(mergeCloudValues(value, value, value).unresolved, []);
    assert.ok(w.metadata.get('item', 'item'), 'snapshot preserves local Trash custody');
  });
}
