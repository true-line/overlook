import { buffer } from 'node:stream/consumers';
import { createEncryptStream } from '../../src/main/crypto/envelope.js';
import { sealRecoveryBootstrap } from '../../src/main/backup/recovery-bootstrap.js';
import { cloudDigest } from '../../src/main/backup/cloud-sync-format.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { BlobStore } from '../../src/main/blobs/blob-store.js';
import { ProtectedBlobStore } from '../../src/main/blobs/protected-blob-store.js';
import { KeyStore } from '../../src/main/crypto/keystore.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { PhotosRepository } from '../../src/main/db/photos-repository.js';
import { createCloudSyncContext } from '../../src/main/backup/cloud-sync-context.js';
import { CloudSyncRuntime } from '../../src/main/backup/cloud-sync-runtime.js';
import { snapshotCloudCatalog } from '../../src/main/backup/cloud-catalog-snapshot.js';
import { materializeCloudCatalog } from '../../src/main/backup/cloud-catalog.js';
import { MockProvider } from '../../src/main/backup/mock-provider.js';
import { RestoreEngine } from '../../src/main/backup/restore-engine.js';
import { createCloudSyncStateStore } from '../../src/main/backup/cloud-sync-state.js';
import { run } from '../../src/main/db/sql.js';
import { ID, manifest as fixture } from './cloud-catalog-fixture.js';
const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (s: string) => Buffer.from(s),
  decryptString: (b: Buffer) => b.toString(),
};
async function device(t: TestContext, dir: string, provider: MockProvider, existing = false) {
  const keys = KeyStore.open({ safeStorage, dataDir: dir });
  const dbKey = keys.keyBytes(1);
  assert.ok(dbKey);
  const db = openLibraryDatabase({ path: join(dir, 'library.db'), dbKey });
  dbKey.fill(0);
  const repo = new PhotosRepository(db);
  if (!existing) {
    const base = fixture();
    const keyRef = keys.currentKey().reference?.keyRef;
    assert.ok(keyRef);
    repo.restoreManifest(
      { ...base, keyring: [{ ...base.keyring[0]!, keyRef }], photos: [], keyIds: [], totals: { photos: 0, bytes: 0, albums: 0 } },
      keys.exportWrappedKeys(),
    );
  }
  const blobs = new BlobStore({ dataDir: dir });
  await blobs.init();
  const protectedBlobs = new ProtectedBlobStore(dir);
  const ready = protectedBlobs.init();
  await ready;
  const parts = {
    db,
    keyStore: keys,
    blobStore: blobs,
    blobStoreReady: Promise.resolve(),
    protected: {
      cancel: () => undefined,
      cloudSyncBinding: () => ({
        ready,
        has: protectedBlobs.has.bind(protectedBlobs),
        restoreEncrypted: protectedBlobs.restoreEncrypted.bind(protectedBlobs),
        ciphertextInfo: protectedBlobs.ciphertextInfo.bind(protectedBlobs),
        revoke: () => Promise.resolve(),
      }),
    },
  };
  let reviews = 0;
  const reviewPaths: string[][] = [];
  const runtime = new CloudSyncRuntime({
    libraryId: ID,
    accountId: () => 'account',
    admit: () => undefined,
    createContext: (raw, scope, uploadSignal, admit) =>
      createCloudSyncContext(
        {
          parts,
          libraryId: ID,
          epoch: () => 0,
          admit,
          changed: () => undefined,
          progress: () => undefined,
          review: (review) => {
            reviews++;
            reviewPaths.push(review.conflicts.map((c) => c.path.join('/')));
            return Promise.resolve(Object.fromEntries(review.conflicts.map((c) => [c.id, 'cloud' as const])));
          },
        },
        raw,
        scope,
        uploadSignal,
        admit,
      ),
  });
  const facade = runtime.wrap(provider);
  const hooks = runtime.hooks(() => provider.id);
  const signal = new AbortController().signal;
  t.after(async () => {
    await runtime.close();
    db.close();
    keys.close();
  });
  const publish = async () => {
    assert.equal(await hooks.beforeRun(true, signal), 'ready');
    const value = snapshotCloudCatalog(db, ID);
    const state = createCloudSyncStateStore(db, ID, 'account').load();
    const compiled = materializeCloudCatalog(value, {
      template: repo.manifestSnapshot(),
      objects: state.objects,
      generatedAt: new Date().toISOString(),
    });
    await hooks.publish(compiled, signal);
  };
  return { keys, db, repo, blobs, facade, hooks, signal, publish, reviews: () => reviews, reviewPaths };
}

test('two real contexts preserve Sync & Open identity and combine changes through the same cloud library', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'overlook-cloud-context-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const provider = new MockProvider({
    rootDir: join(root, 'remote'),
    libraryId: ID,
    accountIdentity: { accountId: 'account', accountLabel: 'Synthetic' },
  });
  const a = await device(t, join(root, 'a'), provider);
  await a.publish();
  const master = a.keys.masterKeyBytes();
  try {
    await new RestoreEngine({
      provider,
      targetDir: join(root, 'b'),
      safeStorage,
      thumbnails: () => ({
        generateFor: () => Promise.reject(new Error('No images in initial fixture')),
      }),
      events: { progress: () => undefined },
    }).run({ masterKey: master, allowReplace: false, syncLibraryId: ID });
  } finally {
    master.fill(0);
  }
  const b = await device(t, join(root, 'b'), provider, true);
  assert.notEqual(b.keys.currentKey().reference?.keyRef, a.keys.currentKey().reference?.keyRef);
  await b.publish();
  assert.equal(b.reviews(), 0, 'exact restored base avoids unknown-base prompts');
  const stored = await a.blobs.putOriginal(Readable.from(['synthetic original bytes']), a.keys.currentKey(), 'p');
  const basePhoto = fixture().photos[0];
  assert.ok(basePhoto);
  a.repo.insert({ ...basePhoto, contentHash: stored.contentHash, bytes: stored.bytes, keyId: a.keys.currentKey().id });
  assert.equal(await a.hooks.beforeRun(true, a.signal), 'ready');
  const logical = `blobs/${stored.contentHash.slice(0, 2)}/${stored.contentHash}`;
  await a.facade.put(logical, a.blobs.getEncryptedStream(stored.contentHash));
  // Publication consumes the staged binding exactly as BackupEngine does.
  const staged = createCloudSyncStateStore(a.db, ID, 'account').staging();
  const bindings = Object.fromEntries(Object.values(staged).map((row) => [row.logical, row.binding]));
  const manifest = materializeCloudCatalog(snapshotCloudCatalog(a.db, ID), {
    template: a.repo.manifestSnapshot(),
    objects: bindings,
    generatedAt: new Date().toISOString(),
  });
  await a.hooks.publish(manifest, a.signal);
  assert.equal(await b.hooks.beforeRun(true, b.signal), 'ready');
  assert.equal(b.repo.get('p')?.contentHash, stored.contentHash);
  assert.equal(b.blobs.hasOriginal(stored.contentHash), true);
  run(b.db, "UPDATE photos SET favorite = 1 WHERE id = 'p'");
  await b.publish();
  run(a.db, "UPDATE photos SET user_title = 'Device A title' WHERE id = 'p'");
  await a.publish();
  assert.equal(a.repo.get('p')?.favorite, true);
  assert.equal(await b.hooks.beforeRun(true, b.signal), 'ready');
  assert.equal(b.repo.get('p')?.title, 'Device A title');
  run(a.db, "UPDATE photos SET user_title = 'A conflict' WHERE id = 'p'");
  run(b.db, "UPDATE photos SET user_title = 'B conflict' WHERE id = 'p'");
  await b.publish();
  assert.equal(await a.hooks.beforeRun(false, a.signal), 'conflict');
  assert.equal(a.repo.get('p')?.title, 'A conflict');
  assert.equal(await a.hooks.beforeRun(true, a.signal), 'ready');
  assert.equal(a.repo.get('p')?.title, 'B conflict');
  assert.equal(a.reviews(), 1, JSON.stringify(a.reviewPaths));
});

test('a later legacy-writer change is reviewed against the actual cloud head rather than ignored', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'overlook-legacy-context-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const provider = new MockProvider({
    rootDir: join(root, 'remote'),
    libraryId: ID,
    accountIdentity: { accountId: 'account', accountLabel: 'Synthetic' },
  });
  const a = await device(t, join(root, 'a'), provider);
  const initial = materializeCloudCatalog(snapshotCloudCatalog(a.db, ID), {
    template: a.repo.manifestSnapshot(),
    objects: {},
    generatedAt: new Date().toISOString(),
  });
  const master = a.keys.masterKeyBytes();
  async function legacy(generation: number, manifest: typeof initial, previous: string | null): Promise<string> {
    const sealed = await buffer(
      Readable.from([JSON.stringify(manifest)]).pipe(createEncryptStream(a.keys.currentKey(), { photoId: 'manifest' })),
    );
    const sha256 = cloudDigest(sealed);
    await provider.put(`manifest/gen-${String(generation)}.ovlk`, Readable.from([sealed]));
    await provider.put(
      'recovery/bootstrap.ovrb',
      Readable.from([
        sealRecoveryBootstrap(
          {
            schema: 2,
            libraryId: ID,
            generatedAt: manifest.generatedAt,
            manifestGeneration: generation,
            manifestSha256: sha256,
            previousManifest: previous === null ? null : { generation: generation - 1, sha256: previous },
            keys: a.keys.exportWrappedKeys(),
          },
          master,
        ),
      ]),
    );
    return sha256;
  }
  try {
    const first = await legacy(1, initial, null);
    await a.publish();
    const newer = {
      ...initial,
      albums: [{ id: 'legacy-album', name: 'Legacy addition', createdAt: initial.generatedAt, position: 0, photoIds: [] }],
      totals: { ...initial.totals, albums: 1 },
      albumTree: [{ albumId: 'legacy-album', parentId: null, inheritsVisibility: false, tags: [] }],
    };
    await legacy(2, newer, first);
    assert.equal(await a.hooks.beforeRun(false, a.signal), 'conflict');
    assert.equal(a.repo.albums().length, 0);
    assert.equal(await a.hooks.beforeRun(true, a.signal), 'ready');
    assert.equal(a.repo.albums()[0]?.name, 'Legacy addition');
    await a.publish();
    const decisions = a.reviews();
    assert.equal(await a.hooks.beforeRun(true, a.signal), 'ready');
    assert.equal(a.reviews(), decisions, 'reviewed legacy fingerprint is bound into the next publication');
  } finally {
    master.fill(0);
  }
});
