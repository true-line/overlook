import { discoverRestore } from '../../src/main/backup/restore-discovery.js';
import { materializeCloudCatalog } from '../../src/main/backup/cloud-catalog.js';
import { sealRecoveryBootstrap } from '../../src/main/backup/recovery-bootstrap.js';
import { sealManifest } from './restore-test-world.js';
import { Readable } from 'node:stream';
import { RestoreEngine } from '../../src/main/backup/restore-engine.js';
import { run } from '../../src/main/db/sql.js';
import { sampleJpeg } from '../../src/main/library/seed.js';
import { DisclosureService } from '../../src/main/disclosure/disclosure-service.js';
import { disclosureBackupSnapshot, restoreDisclosureConfiguration } from '../../src/main/disclosure/disclosure-backup.js';
import { LEGACY_RECOVERY_DISCLOSURE } from '../../src/shared/disclosure/configuration.js';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { MockProvider } from '../../src/main/backup/mock-provider.js';
import { snapshotCloudCatalog } from '../../src/main/backup/cloud-catalog-snapshot.js';
import { DisclosureRepository } from '../../src/main/disclosure/disclosure-repository.js';
import { DEFAULT_DISCLOSURE_POLICY } from '../../src/shared/disclosure/policy.js';
import { device, engineFor, testRoot, safeStorage } from './cloud-context-fixture.js';
import { ID, manifest as fixture } from './cloud-catalog-fixture.js';

test('the production cloud snapshot retains a stricter library disclosure policy (#1138)', async (t) => {
  const root = testRoot(t, 'overlook-disclosure-recovery-');
  const provider = new MockProvider({
    rootDir: join(root, 'remote'),
    libraryId: ID,
    accountIdentity: { accountId: 'account', accountLabel: 'Synthetic' },
  });
  const a = await device(t, join(root, 'a'), provider);
  const policy = { ...DEFAULT_DISCLOSURE_POLICY, fields: { ...DEFAULT_DISCLOSURE_POLICY.fields, title: 'private' as const } };
  new DisclosureRepository(a.db).writePolicy(policy);
  const snapshot = snapshotCloudCatalog(a.db, ID);
  assert.ok(snapshot !== null && typeof snapshot === 'object' && !Array.isArray(snapshot));
  assert.deepEqual(snapshot['disclosurePolicy'], policy);
  assert.equal((await engineFor(a).run()).manifestUploaded, true);
});

test('bootstrap recovery and subsequent two-device sync retain policy, overrides and complete choices', async (t) => {
  const root = testRoot(t, 'overlook-disclosure-sync-');
  const provider = new MockProvider({
    rootDir: join(root, 'remote'),
    libraryId: ID,
    accountIdentity: { accountId: 'account', accountLabel: 'Synthetic' },
  });
  const a = await device(t, join(root, 'a'), provider);
  const photo = fixture().photos[0];
  assert.ok(photo);
  const stored = await a.blobs.putOriginal(Readable.from([sampleJpeg(1)]), a.keys.currentKey(), photo.id);
  a.repo.insert({ ...photo, ...stored, keyId: a.keys.currentKey().id });
  run(a.db, 'INSERT INTO collections (id, name, created_at, position) VALUES (?, ?, ?, ?)', 'c', 'Test', photo.importedAt, 0);
  run(a.db, 'INSERT INTO collection_photos (album_id, photo_id, position) VALUES (?, ?, ?)', 'c', photo.id, 0);
  const source = new DisclosureRepository(a.db);
  source.writePolicy({
    ...DEFAULT_DISCLOSURE_POLICY,
    fields: { ...DEFAULT_DISCLOSURE_POLICY.fields, title: 'private', captureTime: 'private' },
  });
  source.setOverride('collection', 'c', 'camera', 'private', false);
  source.setOverride('photo', photo.id, 'title', 'shared', true);
  const expected = disclosureBackupSnapshot(a.db);
  const engineA = engineFor(a);
  assert.equal((await engineA.run()).manifestUploaded, true);
  assert.deepEqual(disclosureBackupSnapshot(a.db), expected, 'publication preserves source policy');
  const master = a.keys.masterKeyBytes();
  try {
    const candidate = (await discoverRestore(provider, master)).candidates[0];
    assert.ok(candidate && 'disclosurePolicy' in candidate.manifest);
    assert.deepEqual(candidate.manifest.disclosureOverrides, expected.disclosureOverrides, 'published overrides');
    const restore = new RestoreEngine({
      provider,
      targetDir: join(root, 'b'),
      safeStorage,
      thumbnails: (store) => ({
        generateFor: async (request) => {
          for (const size of ['thumb', 'mid'] as const)
            await store.putThumb(Readable.from([Buffer.from(size)]), request.key, request.photoId, request.contentHash, size);
          return { generated: true, width: 10, height: 20 };
        },
      }),
      events: { progress: () => undefined },
    });
    const verification = await restore.verify({ masterKey: master, allowReplace: false });
    assert.equal(verification.photos, 1);
    assert.deepEqual(verification.missing, []);
    await restore.run({ masterKey: master, allowReplace: false, syncLibraryId: ID, verification });
  } finally {
    master.fill(0);
  }
  const b = await device(t, join(root, 'b'), provider, true);
  assert.deepEqual(disclosureBackupSnapshot(b.db), expected);
  const service = new DisclosureService({
    db: b.db,
    getPhoto: (id) => b.repo.get(id),
    exportableIds: () => [photo.id],
    audit: () => undefined,
  });
  assert.equal(service.policy().fields.title, 'private', 'the Settings policy read is restored');
  assert.equal(service.scopeFields('photo', photo.id).find((row) => row.field === 'title')?.resolved, 'shared');
  assert.equal(service.plan(photo.id, 'export', 'shared').decisions.find((row) => row.field === 'camera')?.class, 'private');
  const engineB = engineFor(b);
  assert.equal((await engineB.run()).manifestUploaded, true);
  assert.equal(b.reviews(), 0, 'the exact restored common base avoids a spurious conflict');
  const revision = service.consentRevision();
  source.setOverride('collection', 'c', 'lens', 'private', false);
  engineA.oweManifest();
  assert.equal((await engineA.run()).manifestUploaded, true);
  assert.equal((await engineB.run()).manifestUploaded, true);
  assert.ok(service.consentRevision() > revision, 'a live planner sees externally received changes');
  assert.deepEqual(disclosureBackupSnapshot(b.db), disclosureBackupSnapshot(a.db));
  source.writePolicy({ ...source.policy(), fields: { ...source.policy().fields, tags: 'private' } });
  service.setField('camera', 'public');
  const local = disclosureBackupSnapshot(a.db);
  const cloud = disclosureBackupSnapshot(b.db);
  engineB.oweManifest();
  assert.equal((await engineB.run()).manifestUploaded, true);
  assert.equal(await a.hooks.beforeRun(false, a.signal), 'conflict', 'non-interactive concurrent policy changes stop');
  assert.deepEqual(disclosureBackupSnapshot(a.db), local);
  a.choose('cloud');
  assert.equal((await engineA.run()).manifestUploaded, true);
  assert.ok(a.reviewPaths.some((paths) => paths.includes('disclosureConfiguration')));
  assert.deepEqual(disclosureBackupSnapshot(a.db), cloud);
  assert.equal((await engineB.run()).manifestUploaded, true);
  assert.deepEqual(disclosureBackupSnapshot(b.db), cloud);
});

test('legacy recovery is all Private while a newly created library keeps its defaults', async (t) => {
  const root = testRoot(t, 'overlook-disclosure-legacy-');
  const provider = new MockProvider({
    rootDir: join(root, 'remote'),
    libraryId: ID,
    accountIdentity: { accountId: 'account', accountLabel: 'Synthetic' },
  });
  const a = await device(t, join(root, 'a'), provider);
  assert.deepEqual(new DisclosureRepository(a.db).policy(), DEFAULT_DISCLOSURE_POLICY);
  const latest = materializeCloudCatalog(snapshotCloudCatalog(a.db, ID), {
    template: a.repo.manifestSnapshot(),
    objects: {},
    generatedAt: new Date().toISOString(),
  });
  assert.ok('disclosurePolicy' in latest);
  const { disclosurePolicy: _policy, disclosureOverrides: _overrides, scopedMetadata: _scoped, ...legacy } = latest;
  const sealed = await sealManifest({ ...legacy, schema: 16 }, a.keys);
  await provider.put('manifest/gen-1.ovlk', Readable.from([sealed]));
  const master = a.keys.masterKeyBytes();
  try {
    await provider.put(
      'recovery/bootstrap.ovrb',
      Readable.from([
        sealRecoveryBootstrap({ schema: 1, libraryId: ID, generatedAt: latest.generatedAt, keys: a.keys.exportWrappedKeys() }, master),
      ]),
    );
    await new RestoreEngine({
      provider,
      targetDir: join(root, 'b'),
      safeStorage,
      thumbnails: () => ({ generateFor: () => Promise.reject(new Error('No photos')) }),
      events: { progress: () => undefined },
    }).run({ masterKey: master, allowReplace: false });
  } finally {
    master.fill(0);
  }
  const b = await device(t, join(root, 'b'), provider, true);
  assert.deepEqual(disclosureBackupSnapshot(b.db), LEGACY_RECOVERY_DISCLOSURE);
  restoreDisclosureConfiguration(a.db, {}, true);
  assert.deepEqual(disclosureBackupSnapshot(a.db), LEGACY_RECOVERY_DISCLOSURE);
  const saved = disclosureBackupSnapshot(a.db);
  restoreDisclosureConfiguration(a.db, {});
  assert.deepEqual(disclosureBackupSnapshot(a.db), saved, 'a legacy cloud catalog never resets known policy');
  assert.throws(() => restoreDisclosureConfiguration(a.db, { disclosurePolicy: { version: 2 }, disclosureOverrides: [] }), /Invalid/u);
  assert.deepEqual(disclosureBackupSnapshot(a.db), saved, 'invalid received policy cannot partly replace local state');
});
