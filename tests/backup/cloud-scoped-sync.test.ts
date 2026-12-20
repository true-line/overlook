import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';
import { device, engineFor, safeStorage, testRoot } from './cloud-context-fixture.js';
import { ID } from './cloud-catalog-fixture.js';
import { MockProvider } from '../../src/main/backup/mock-provider.js';
import { RestoreEngine } from '../../src/main/backup/restore-engine.js';
import { KeyringRepository } from '../../src/main/db/keyring-repository.js';
import { ScopedMetadataRepository } from '../../src/main/db/scoped-metadata-repository.js';
import { ScopedOriginalStore } from '../../src/main/blobs/scoped-original-store.js';
import { sealKeyFile } from '../../src/main/crypto/key-file.js';
import { LibraryService } from '../../src/main/library/library-service.js';
import { createConsistencyChecker } from '../../src/main/library/consistency-factory.js';
import { REMOVE_KEY_AUTHORIZATION } from '../../src/shared/destructive-actions.js';

function required<T>(value: T | undefined): T {
  assert.ok(value !== undefined);
  return value;
}
function library(current: Awaited<ReturnType<typeof device>>) {
  return new LibraryService(current.db, { libraryChanged: () => undefined, pendingCountChanged: () => undefined }, current.keyring.scoped);
}
const plain = Buffer.from('shared test payload, independently scoped custody');
const input = {
  id: 'scoped-item',
  fileName: 'private-sentinel-source.jpg',
  fileKind: 'jpeg' as const,
  width: 1,
  height: 1,
  camera: null,
  lens: null,
  iso: null,
  aperture: null,
  shutter: null,
  focalLength: null,
  takenAt: null,
  gpsLat: 50,
  gpsLon: 10,
  place: 'private-sentinel-place',
  importedAt: '2026-01-01T00:00:00.000Z',
  importSource: 'test',
};
async function restoreTo(provider: MockProvider, root: string, master: Buffer) {
  return new RestoreEngine({
    provider,
    targetDir: root,
    safeStorage,
    thumbnails: () => ({ generateFor: () => Promise.reject(new Error('Scoped originals rebuild after key return')) }),
    events: { progress: () => undefined },
  }).run({ masterKey: master, allowReplace: false, syncLibraryId: ID });
}

test('real cloud contexts synchronize scoped edits, preserve original identity and honor complete conflict choices', async (t) => {
  const root = testRoot(t, 'overlook-scoped-cloud-');
  const provider = new MockProvider({
    rootDir: join(root, 'remote'),
    libraryId: ID,
    accountIdentity: { accountId: 'account', accountLabel: 'Synthetic' },
  });
  const a = await device(t, join(root, 'a'), provider);
  const engineA = engineFor(a);
  assert.equal((await engineA.run()).manifestUploaded, true);
  const master = a.keys.masterKeyBytes();
  t.after(() => master.fill(0));
  await restoreTo(provider, join(root, 'b'), master);
  const b = await device(t, join(root, 'b'), provider, true);
  const engineB = engineFor(b);
  assert.equal((await engineB.run()).manifestUploaded, true);
  await a.keyring.scoped.createSpace('space', { title: 'private-sentinel-space' });
  const original = await a.keyring.scoped.createItem(input, Readable.from([plain]), 'space');
  const before = await buffer(a.blobs.getEncryptedStream(original.contentHash, original.id));
  assert.equal((await engineA.run()).manifestUploaded, true);
  assert.equal((await engineB.run()).manifestUploaded, true);
  const bPhoto = required(b.repo.get(original.id));
  assert.equal(bPhoto.locked, false);
  assert.equal(bPhoto.gpsLat, input.gpsLat);
  assert.notEqual(bPhoto.keyId, original.keyId, 'numeric handles collide across independent writers');
  assert.equal(new KeyringRepository(b.db).get(bPhoto.keyId)?.keyRef, new KeyringRepository(a.db).get(original.keyId)?.keyRef);
  assert.deepEqual(await buffer(b.blobs.getStream(original.contentHash, b.keys.resolver(), original.id)), plain);
  assert.equal(b.keys.migrationKey(bPhoto.keyId), undefined, 'receiving original custody grants no nonce authority');
  const bMeta = new ScopedMetadataRepository(b.db);
  await library(b).updateMetadata({ photoIds: [original.id], title: 'B edited title', addTags: ['Private tag'] });
  assert.notEqual(bMeta.get('item', original.id)?.keyId, bPhoto.keyId);
  assert.equal((await engineB.run()).manifestUploaded, true);
  assert.equal((await engineA.run()).manifestUploaded, true);
  assert.equal(a.repo.get(original.id)?.title, 'B edited title');
  assert.deepEqual(await buffer(a.blobs.getEncryptedStream(original.contentHash, original.id)), before);
  assert.deepEqual(await buffer(b.blobs.getEncryptedStream(original.contentHash, original.id)), before);
  const decisions = a.reviews();
  await library(a).updateMetadata({ photoIds: [original.id], title: 'A concurrent title' });
  await library(b).updateMetadata({ photoIds: [original.id], title: 'B concurrent title' });
  assert.equal((await engineB.run()).manifestUploaded, true);
  a.choose('cloud');
  assert.equal((await engineA.run()).manifestUploaded, true);
  assert.equal(a.reviews(), decisions + 1);
  assert.equal(a.repo.get(original.id)?.title, 'B concurrent title');
  assert.ok(a.reviewPaths.some((paths) => paths.some((path) => path.startsWith('scopedFamilies/'))));
  await library(a).updateMetadata({ photoIds: [original.id], title: 'A chosen title' });
  await library(b).updateMetadata({ photoIds: [original.id], title: 'B other title' });
  assert.equal((await engineB.run()).manifestUploaded, true);
  a.choose('local');
  assert.equal((await engineA.run()).manifestUploaded, true);
  assert.equal((await engineB.run()).manifestUploaded, true);
  assert.equal(a.repo.get(original.id)?.title, 'A chosen title');
  assert.equal(b.repo.get(original.id)?.title, 'A chosen title');
  assert.equal(a.repo.get(original.id)?.keyId, original.keyId);
  assert.equal(b.repo.get(original.id)?.keyId, bPhoto.keyId);
  assert.deepEqual(await buffer(b.blobs.getEncryptedStream(original.contentHash, original.id)), before);
});

test('cloud sync preserves explicit key removal and fresh recovery keeps scoped bytes locked until key import', async (t) => {
  const root = testRoot(t, 'overlook-scoped-cloud-return-');
  const provider = new MockProvider({
    rootDir: join(root, 'remote'),
    libraryId: ID,
    accountIdentity: { accountId: 'account', accountLabel: 'Synthetic' },
  });
  const a = await device(t, join(root, 'a'), provider);
  await a.keyring.scoped.createSpace('space', { title: 'private space' });
  const original = await a.keyring.scoped.createItem(input, Readable.from([plain]), 'space');
  const engineA = engineFor(a);
  assert.equal((await engineA.run()).manifestUploaded, true);
  const master = a.keys.masterKeyBytes();
  t.after(() => master.fill(0));
  await restoreTo(provider, join(root, 'b'), master);
  const b = await device(t, join(root, 'b'), provider, true);
  await b.keyring.refreshScopedKeys(b.keys.listKeys().map((key) => key.id));
  const engineB = engineFor(b);
  assert.equal((await engineB.run()).manifestUploaded, true);
  const bPhoto = required(b.repo.get(original.id));
  const row = required(new KeyringRepository(b.db).get(bPhoto.keyId));
  const bytes = required(b.keys.keyBytes(row.id)),
    keyPath = join(root, 'original.key');
  try {
    await writeFile(keyPath, sealKeyFile(bytes, { kind: row.kind, keyRef: row.keyRef, version: row.version }, 'test-password'));
  } finally {
    bytes.fill(0);
  }
  assert.equal(b.keyring.remove(row.id, REMOVE_KEY_AUTHORIZATION).removed, true);
  assert.equal(b.repo.get(original.id)?.locked, true);
  engineB.oweManifest();
  assert.equal((await engineB.run()).manifestUploaded, true);
  assert.equal(b.keys.hasKey(row.id), false, 'the older remote wrapped-key set cannot override local removal');
  assert.equal(b.repo.get(original.id)?.locked, true);
  await restoreTo(provider, join(root, 'c'), master);
  const c = await device(t, join(root, 'c'), provider, true);
  const locked = required(c.repo.get(original.id));
  assert.equal(locked.locked, true);
  assert.equal(locked.fileName, '[locked]');
  assert.equal(locked.gpsLat, null);
  const metadata = new ScopedMetadataRepository(c.db);
  const ref = required(metadata.get('item', original.id)?.blobRef);
  assert.ok(ref !== null);
  assert.equal(new ScopedOriginalStore(join(root, 'c')).has(ref), true);
  const consistency = createConsistencyChecker({
    db: c.db,
    repo: c.repo,
    blobStore: c.blobs,
    provider,
    libraryChanged: () => undefined,
    audit: () => undefined,
  });
  assert.deepEqual((await consistency.scan()).lyingRows, []);
  const result = await c.keyring.importKey(keyPath, 'test-password');
  assert.equal(result.outcome, 'imported');
  assert.equal(result.unlocked, 1);
  assert.equal(c.repo.get(original.id)?.locked, false);
  assert.equal(c.repo.get(original.id)?.fileName, input.fileName);
  assert.equal(new ScopedOriginalStore(join(root, 'c')).has(ref), false);
  assert.deepEqual(await buffer(c.blobs.getStream(original.contentHash, c.keys.resolver(), original.id)), plain);
  assert.equal((await b.keyring.importKey(keyPath, 'test-password')).unlocked, 1);
  assert.equal(b.repo.get(original.id)?.locked, false);
});
