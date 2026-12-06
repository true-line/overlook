import { createActiveProvider } from '../../src/main/backup/active-provider.js';
import { createManifestSyncTrigger } from '../../src/main/backup/backup-run-lifecycle.js';
import { BackupEngine, sidecarBackupDeps } from '../../src/main/backup/backup-engine.js';
import { SyncLedger } from '../../src/main/backup/sync-ledger.js';
import { createBackupClaimDeps } from '../../src/main/db/backup-claims.js';
import { libraryDataBackupDeps } from '../../src/main/backup/library-data-backup-deps.js';
import { createRecoveryHealthCheck } from '../../src/main/backup/recovery-health.js';
import { discoverRestore } from '../../src/main/backup/restore-discovery.js';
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
const deviceClosers = new WeakMap<TestContext, Array<() => Promise<void>>>();
function testRoot(t: TestContext, prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const closers: Array<() => Promise<void>> = [];
  deviceClosers.set(t, closers);
  t.after(async () => {
    const results = await Promise.allSettled(closers.map((close) => close()));
    rmSync(root, { recursive: true, force: true });
    if (results.some((result) => result.status === 'rejected')) throw new Error('Test device cleanup failed.', { cause: results });
  });
  return root;
}
async function device(
  t: TestContext,
  dir: string,
  provider: MockProvider,
  existing = false,
  source: { readonly receivedSource?: boolean; readonly accountId?: string } = {},
) {
  const closers = deviceClosers.get(t);
  if (closers === undefined) throw new Error('Test root must own device cleanup.');
  const keys = KeyStore.open({ safeStorage, dataDir: dir });
  const owner: { runtime?: CloudSyncRuntime; db?: ReturnType<typeof openLibraryDatabase> } = {};
  closers.push(async () => {
    try {
      await owner.runtime?.close();
    } finally {
      try {
        owner.db?.close();
      } finally {
        keys.close();
      }
    }
  });
  const dbKey = keys.keyBytes(1);
  assert.ok(dbKey);
  const db = openLibraryDatabase({ path: join(dir, 'library.db'), dbKey });
  owner.db = db;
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
    accountId: () => source.accountId ?? 'account',
    admit: () => undefined,
    createContext: (raw, scope, uploadSignal, admit) =>
      createCloudSyncContext(
        {
          parts,
          libraryId: ID,
          receivedSource: source.receivedSource === true,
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
  const pinned = runtime.wrap(provider);
  const facade = createActiveProvider({ registry: { get: () => pinned }, activeId: () => provider.id, defaultId: () => provider.id });
  const hooks = runtime.hooks(() => provider.id);
  const signal = new AbortController().signal;
  owner.runtime = runtime;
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
  const root = testRoot(t, 'overlook-cloud-context-');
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
  const root = testRoot(t, 'overlook-legacy-context-');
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

function engineFor(current: Awaited<ReturnType<typeof device>>, hooks = current.hooks) {
  const device = current;
  return new BackupEngine({
    provider: device.facade,
    cloudSync: hooks,
    ledger: new SyncLedger(device.db),
    dirtyPhotos: () => device.repo.dirtyPhotos(),
    encryptedStream: (hash) => device.blobs.getEncryptedStream(hash),
    sealManifest: () => Promise.reject(new Error('Mutable publication must not run')),
    sealRecoveryBootstrap: () => {
      throw new Error('Mutable bootstrap must not run');
    },
    libraryId: () => ID,
    manifestSnapshot: () => device.repo.manifestSnapshot(),
    ...libraryDataBackupDeps(device.db, device.repo),
    ...sidecarBackupDeps(device.db, device.blobs),
    ...createBackupClaimDeps(device.db, device.blobs),
    settings: () => ({ throttlePercent: null, wifiOnly: false, autoBackupOnImport: false }),
    network: () => 'wifi',
    events: { progress: () => undefined },
    now: () => Date.now(),
    sleep: () => Promise.resolve(),
    pendingCountChanged: () => undefined,
    pendingCount: () => device.repo.pendingCount(),
    syncStateChanged: () => undefined,
    audit: () => undefined,
    integrityScrub: () => Promise.resolve({ checked: 0, repaired: 0, unrecoverable: 0, cycleComplete: true }),
    recoveryGenerationHealthy: createRecoveryHealthCheck(device.facade, () => ID, device.keys),
  });
}

test('BackupEngine publishes and recovers original-source changes through concrete cloud contexts', async (t) => {
  const root = testRoot(t, 'overlook-cloud-engine-');
  const provider = new MockProvider({
    rootDir: join(root, 'remote'),
    libraryId: ID,
    accountIdentity: { accountId: 'account', accountLabel: 'Synthetic' },
  });
  const a = await device(t, join(root, 'a'), provider);
  const engineA = engineFor(a);
  assert.equal((await engineA.run()).manifestUploaded, true);
  const master = a.keys.masterKeyBytes();
  try {
    await new RestoreEngine({
      provider,
      targetDir: join(root, 'b'),
      safeStorage,
      thumbnails: () => ({ generateFor: () => Promise.reject(new Error('Empty initial library')) }),
      events: { progress: () => undefined },
    }).run({ masterKey: master, allowReplace: false, syncLibraryId: ID });
    const b = await device(t, join(root, 'b'), provider, true);
    const engineB = engineFor(b);
    assert.equal((await engineB.run()).manifestUploaded, true);
    const stored = await a.blobs.putOriginal(Readable.from(['real engine original']), a.keys.currentKey(), 'p');
    a.repo.insert({ ...fixture().photos[0]!, contentHash: stored.contentHash, bytes: stored.bytes, keyId: a.keys.currentKey().id });
    const published = await engineA.run();
    assert.equal(published.failed, 0);
    assert.equal(published.uploaded, 1);
    assert.equal(published.manifestUploaded, true);
    assert.equal((await engineB.run()).manifestUploaded, true);
    assert.equal(b.repo.get('p')?.contentHash, stored.contentHash);
    run(b.db, "UPDATE photos SET user_title = 'Synced copy edit' WHERE id = 'p'");
    new SyncLedger(b.db).markDirty('p');
    assert.equal((await engineB.run()).manifestUploaded, true);
    assert.equal((await engineA.run()).manifestUploaded, true);
    assert.equal(a.repo.get('p')?.title, 'Synced copy edit');
    const discovery = await discoverRestore(provider, master);
    assert.equal(discovery.candidates[0]?.manifest.photos[0]?.title, 'Synced copy edit');
    assert.equal(discovery.bootstrap.libraryId, ID);
  } finally {
    master.fill(0);
  }
});

test('a catalog edit during publication keeps debt and coalesces an automatic follow-up snapshot', { timeout: 15_000 }, async (t) => {
  const root = testRoot(t, 'overlook-cloud-debt-');
  const provider = new MockProvider({
    rootDir: join(root, 'remote'),
    libraryId: ID,
    accountIdentity: { accountId: 'account', accountLabel: 'Synthetic' },
  });
  const a = await device(t, join(root, 'a'), provider);
  let changed = false;
  const engine: BackupEngine = engineFor(a, {
    ...a.hooks,
    publish: async (manifest, signal) => {
      if (!changed) {
        changed = true;
        a.repo.setGalleryPolicy({ showUnavailable: false, minimumMegapixels: null });
        engine.oweManifest();
      }
      await a.hooks.publish(manifest, signal);
    },
  });
  let runs = 0;
  let complete = (): void => undefined;
  const done = new Promise<void>((resolve) => {
    complete = resolve;
  });
  const trigger = createManifestSyncTrigger({
    engine,
    active: () => true,
    pendingCount: () => a.repo.pendingCount(),
    run: async () => {
      runs++;
      const result = await engine.run(undefined, false);
      if (runs === 2) complete();
      return result;
    },
  });
  trigger();
  trigger();
  await done;
  assert.equal(runs, 2);
  assert.equal(engine.hasManifestDebt(), false);
  const master = a.keys.masterKeyBytes();
  try {
    assert.equal((await discoverRestore(provider, master)).candidates[0]?.manifest.schema, 16);
  } finally {
    master.fill(0);
  }
  assert.equal(a.repo.galleryPolicy().showUnavailable, false);
});

test('a synced source cannot initialize a missing home or publish to a different remembered account', async (t) => {
  const root = testRoot(t, 'overlook-cloud-source-account-');
  const provider = new MockProvider({
    rootDir: join(root, 'remote'),
    libraryId: ID,
    accountIdentity: { accountId: 'account', accountLabel: 'Synthetic' },
  });
  const source = await device(t, join(root, 'a'), provider);
  await source.publish();
  const master = source.keys.masterKeyBytes();
  try {
    await new RestoreEngine({
      provider,
      targetDir: join(root, 'b'),
      safeStorage,
      thumbnails: () => ({ generateFor: () => Promise.reject(new Error('Empty initial library')) }),
      events: { progress: () => undefined },
    }).run({ masterKey: master, allowReplace: false, syncLibraryId: ID });
  } finally {
    master.fill(0);
  }
  const other = new MockProvider({
    rootDir: join(root, 'other'),
    libraryId: ID,
    accountIdentity: { accountId: 'other', accountLabel: 'Other synthetic account' },
  });
  const copied = await device(t, join(root, 'b'), other, true, { receivedSource: true, accountId: 'other' });
  await assert.rejects(copied.hooks.beforeRun(true, copied.signal), /original pCloud account/u);
  assert.deepEqual(await other.list('cloud-sync'), [], 'wrong-account rejection performs no cloud mutations');
  const missingProvider = new MockProvider({
    rootDir: join(root, 'missing'),
    libraryId: ID,
    accountIdentity: { accountId: 'account', accountLabel: 'Synthetic' },
  });
  const oldCopy = await device(t, join(root, 'old-copy'), missingProvider, false, { receivedSource: true });
  await assert.rejects(oldCopy.hooks.beforeRun(true, oldCopy.signal), /original cloud library is unavailable/u);
  assert.deepEqual(await missingProvider.list('cloud-sync'), [], 'a legacy marker never authorizes initializing a replacement home');
});

test('BackupEngine caller cancellation stops an active immutable upload and preserves retryable local custody', async (t) => {
  const root = testRoot(t, 'overlook-cloud-caller-cancel-');
  const provider = new MockProvider({
    rootDir: join(root, 'remote'),
    libraryId: ID,
    accountIdentity: { accountId: 'account', accountLabel: 'Synthetic' },
  });
  const a = await device(t, join(root, 'a'), provider);
  const engine = engineFor(a);
  const stored = await a.blobs.putOriginal(Readable.from(['caller cancellation original']), a.keys.currentKey(), 'p');
  a.repo.insert({ ...fixture().photos[0]!, contentHash: stored.contentHash, bytes: stored.bytes, keyId: a.keys.currentKey().id });
  let enter = (): void => undefined;
  let release = (): void => undefined;
  let settle = (): void => undefined;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const put = provider.put.bind(provider);
  let first = true;
  provider.put = async (path, source) => {
    if (!first || !path.startsWith('cloud-sync/objects/')) return put(path, source);
    first = false;
    const bytes = await buffer(source);
    enter();
    await released;
    try {
      return await put(path, Readable.from([bytes]));
    } finally {
      settle();
    }
  };
  const caller = new AbortController();
  const pending = engine.run(caller.signal);
  let outcome = 'pending';
  void pending.then(
    () => {
      outcome = 'returned';
    },
    () => {
      outcome = 'rejected';
    },
  );
  try {
    await entered;
    caller.abort();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(outcome, 'returned', 'batch caller returns before the uninterruptible server acknowledgement');
    const result = await pending;
    assert.equal(result.manifestUploaded, false);
    assert.equal(result.failed, 0, 'caller cancellation is not a ciphertext failure');
    assert.equal(a.repo.get('p')?.syncState, 'local');
    assert.equal(a.blobs.hasOriginal(stored.contentHash), true);
    assert.notEqual(a.repo.get('p')?.syncState, 'offloaded');
    assert.equal(createCloudSyncStateStore(a.db, ID, 'account').stageRows().length, 1, 'unknown upload keeps its durable reservation');
  } finally {
    release();
    await settled;
    await pending.catch(() => undefined);
  }
  const retry = await engine.run();
  assert.equal(retry.failed, 0);
  assert.equal(retry.manifestUploaded, true);
});
