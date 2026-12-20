import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { BlobStore } from '../../src/main/blobs/blob-store.js';
import { createKeyringService } from '../../src/main/crypto/keyring-factory.js';
import { createEncryptStream } from '../../src/main/crypto/envelope.js';
import { KeyStore } from '../../src/main/crypto/keystore.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { PhotosRepository } from '../../src/main/db/photos-repository.js';
import { backupManifestV16Schema } from '../../src/main/backup/backup-manifest.js';
import { cloudDigest } from '../../src/main/backup/cloud-sync-format.js';
import { CloudObjectStore } from '../../src/main/backup/cloud-object-store.js';
import { CloudPublication } from '../../src/main/backup/cloud-publication.js';
import { createCloudSyncStateStore } from '../../src/main/backup/cloud-sync-state.js';
import { prepareLegacyCloudCatalog, legacyCatalogUnchanged } from '../../src/main/backup/cloud-legacy-catalog.js';
import { discoverRestore } from '../../src/main/backup/restore-discovery.js';
import { sealRecoveryBootstrap } from '../../src/main/backup/recovery-bootstrap.js';
import { MockProvider } from '../../src/main/backup/mock-provider.js';
import { ID, manifest as fixture, now } from './cloud-catalog-fixture.js';
const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (value: string) => Buffer.from(value),
  decryptString: (value: Buffer) => value.toString(),
};
async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'overlook-cloud-legacy-'));
  const keys = KeyStore.open({ safeStorage, dataDir: join(root, 'local') });
  const master = keys.masterKeyBytes();
  const dbKey = keys.keyBytes(1);
  assert.ok(dbKey);
  const db = openLibraryDatabase({ path: join(root, 'local', 'library.db'), dbKey });
  dbKey.fill(0);
  t.after(() => {
    db.close();
    keys.close();
    master.fill(0);
    rmSync(root, { recursive: true, force: true });
  });
  const blobs = new BlobStore({ dataDir: join(root, 'local') });
  await blobs.init();
  const plaintext = Buffer.from('synthetic original custody protocol bytes');
  const stored = await blobs.putOriginal(Readable.from([plaintext]), keys.currentKey(), 'p');
  const keyRef = keys.currentKey().reference?.keyRef;
  assert.ok(keyRef);
  const base = fixture();
  const photo = base.photos[0];
  assert.ok(photo);
  const path = `blobs/${stored.contentHash.slice(0, 2)}/${stored.contentHash}`;
  const manifest = backupManifestV16Schema.parse({
    ...base,
    keyring: [{ ...base.keyring[0], keyId: 1, keyRef }],
    photos: [{ ...photo, bytes: plaintext.length, contentHash: stored.contentHash, blobPath: path }],
    totals: { photos: 1, bytes: plaintext.length, albums: 0 },
  });
  const provider = new MockProvider({
    rootDir: join(root, 'remote'),
    libraryId: ID,
    accountIdentity: { accountId: 'account', accountLabel: 'Synthetic' },
  });
  await provider.put(path, blobs.getEncryptedStream(stored.contentHash));
  const sealed2 = await buffer(
    Readable.from([JSON.stringify(manifest)]).pipe(createEncryptStream(keys.currentKey(), { photoId: 'manifest' })),
  );
  const sealed3 = await buffer(
    Readable.from([JSON.stringify(manifest)]).pipe(createEncryptStream(keys.currentKey(), { photoId: 'manifest' })),
  );
  await provider.put('manifest/gen-2.ovlk', Readable.from([sealed2]));
  await provider.put('manifest/gen-3.ovlk', Readable.from([sealed3]));
  await provider.put(
    'recovery/bootstrap.ovrb',
    Readable.from([
      sealRecoveryBootstrap(
        {
          schema: 2,
          libraryId: ID,
          generatedAt: now,
          manifestGeneration: 3,
          manifestSha256: cloudDigest(sealed3),
          previousManifest: { generation: 2, sha256: cloudDigest(sealed2) },
          keys: keys.exportWrappedKeys(),
        },
        master,
      ),
    ]),
  );
  new PhotosRepository(db).restoreManifest(manifest, keys.exportWrappedKeys());
  const store = createCloudSyncStateStore(db, ID, 'account');
  const objects = new CloudObjectStore({
    provider,
    objects: {},
    save: () => undefined,
    beginStage: (logical, physical) => store.beginStage(logical, physical),
    saveBinding: (logical, binding) => store.verifyStage(logical, binding),
    signal: () => new AbortController().signal,
  });
  const progress: number[] = [];
  const options = { provider, db, keys, blobs, store, objects, admit: () => undefined, progress: (done: number) => progress.push(done) };
  return { ...options, options, master, path, manifest, progress };
}

test('legacy adoption fences an authenticated complete recovery copy without changing source bytes', async (t) => {
  const w = await setup(t);
  const original = await w.provider.verify(w.path);
  const bootstrap = await w.provider.verify('recovery/bootstrap.ovrb');
  const remote = await prepareLegacyCloudCatalog(w.options, new AbortController().signal);
  assert.ok(remote);
  assert.equal(remote.bundle.generation, 1);
  assert.equal(remote.bundle.legacy?.generation, 3);
  assert.deepEqual(w.progress, [1]);
  assert.equal(await legacyCatalogUnchanged(w.provider, remote, new AbortController().signal), true);
  assert.notEqual(remote.bundle.objects[w.path]?.path, w.path);
  const publication = new CloudPublication({
    provider: w.provider,
    libraryId: ID,
    accountId: 'account',
    masterKey: () => Buffer.from(w.master),
    loadIntent: () => w.store.load().intent,
    saveIntent: (intent) => w.store.update((state) => ({ ...state, intent })),
    ownedStaging: () => w.store.staging(),
  });
  const head = await publication.commit(await publication.prepare(remote.bundle, null));
  assert.equal(head.generation, 1);
  const found = await discoverRestore(w.provider, w.master);
  assert.equal(found.candidates[0]?.manifest.photos[0]?.contentHash, w.manifest.photos[0]?.contentHash);
  assert.deepEqual(await w.provider.verify(w.path), original);
  assert.deepEqual(await w.provider.verify('recovery/bootstrap.ovrb'), bootstrap);
});

test('legacy adoption rejects corrupt provider ciphertext before publishing any head', async (t) => {
  const w = await setup(t);
  await w.provider.put(w.path, Readable.from(['corrupt legacy original']));
  await assert.rejects(prepareLegacyCloudCatalog(w.options, new AbortController().signal), /verification/u);
  await assert.rejects(w.provider.probe('cloud-sync/base.ovcr'));
  assert.equal(w.store.load().intent, null);
});

test('legacy adoption preserves a local scoped space while compiling the ordinary remote catalog', async (t) => {
  const w = await setup(t);
  const keyring = createKeyringService({
    db: w.db,
    keyStore: w.keys,
    blobStore: w.blobs,
    libraryId: ID,
    harnessEnv: () => undefined,
    invalidate: () => undefined,
    libraryChanged: () => undefined,
    pendingCountChanged: () => undefined,
    schedulePreviewRepair: () => undefined,
  });
  try {
    await keyring.scoped.createSpace('local-space', { title: 'private local space' });
    const remote = await prepareLegacyCloudCatalog(w.options, new AbortController().signal);
    assert.ok(remote);
    assert.equal(remote.manifest.schema, 16);
    assert.equal(remote.manifest.photos.length, 1);
    assert.equal(
      keyring.list().some((key) => key.kind === 'space'),
      true,
    );
  } finally {
    await keyring.close();
  }
});
