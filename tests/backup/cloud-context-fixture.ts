import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { createActiveProvider } from '../../src/main/backup/active-provider.js';
import { BackupEngine, sidecarBackupDeps } from '../../src/main/backup/backup-engine.js';
import { SyncLedger } from '../../src/main/backup/sync-ledger.js';
import { createBackupClaimDeps } from '../../src/main/db/backup-claims.js';
import { libraryDataBackupDeps } from '../../src/main/backup/library-data-backup-deps.js';
import { createRecoveryHealthCheck } from '../../src/main/backup/recovery-health.js';
import { ProtectedBlobStore } from '../../src/main/blobs/protected-blob-store.js';
import { KeyStore } from '../../src/main/crypto/keystore.js';
import { createKeyringService, type LibraryKeyringService } from '../../src/main/crypto/keyring-factory.js';
import { openLibraryBlobStore } from '../../src/main/library/library-blob-store.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { PhotosRepository } from '../../src/main/db/photos-repository.js';
import { createCloudSyncContext } from '../../src/main/backup/cloud-sync-context.js';
import { CloudSyncRuntime } from '../../src/main/backup/cloud-sync-runtime.js';
import { snapshotCloudCatalog } from '../../src/main/backup/cloud-catalog-snapshot.js';
import { materializeCloudCatalog } from '../../src/main/backup/cloud-catalog.js';
import type { MockProvider } from '../../src/main/backup/mock-provider.js';
import { createCloudSyncStateStore } from '../../src/main/backup/cloud-sync-state.js';
import { ID, manifest as fixture } from './cloud-catalog-fixture.js';

export const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (s: string) => Buffer.from(s),
  decryptString: (b: Buffer) => b.toString(),
};
const deviceClosers = new WeakMap<TestContext, Array<() => Promise<void>>>();
export function testRoot(t: TestContext, prefix: string): string {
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
export async function device(
  t: TestContext,
  dir: string,
  provider: MockProvider,
  existing = false,
  source: { readonly receivedSource?: boolean; readonly accountId?: string } = {},
) {
  const closers = deviceClosers.get(t);
  if (closers === undefined) throw new Error('Test root must own device cleanup.');
  const keys = KeyStore.open({ safeStorage, dataDir: dir });
  const owner: { runtime?: CloudSyncRuntime; keyring?: LibraryKeyringService; db?: ReturnType<typeof openLibraryDatabase> } = {};
  closers.push(async () => {
    try {
      await owner.runtime?.close();
    } finally {
      try {
        await owner.keyring?.close();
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
  const { store: blobs, ready: blobStoreReady } = openLibraryBlobStore(db, dir);
  await blobStoreReady;
  const keyring = createKeyringService({
    db,
    keyStore: keys,
    blobStore: blobs,
    libraryId: ID,
    scopedRecovery: { dataDir: dir, ready: blobStoreReady },
    harnessEnv: () => undefined,
    invalidate: () => undefined,
    libraryChanged: () => undefined,
    pendingCountChanged: () => undefined,
    schedulePreviewRepair: () => undefined,
  });
  owner.keyring = keyring;
  const protectedBlobs = new ProtectedBlobStore(dir);
  const ready = protectedBlobs.init();
  await ready;
  const parts = {
    db,
    scoped: keyring.scopedCloud,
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
  let choice: 'local' | 'cloud' = 'cloud';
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
            return Promise.resolve(Object.fromEntries(review.conflicts.map((c) => [c.id, choice])));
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
      template: repo.scopedManifestSnapshot(),
      objects: state.objects,
      generatedAt: new Date().toISOString(),
    });
    await hooks.publish(compiled, signal);
  };
  return {
    keys,
    db,
    repo,
    blobs,
    facade,
    hooks,
    signal,
    publish,
    keyring,
    runtime,
    parts,
    choose: (value: 'local' | 'cloud') => {
      choice = value;
    },
    reviews: () => reviews,
    reviewPaths,
  };
}

export function engineFor(current: Awaited<ReturnType<typeof device>>, hooks = current.hooks) {
  const device = current;
  return new BackupEngine({
    provider: device.facade,
    cloudSync: hooks,
    ledger: new SyncLedger(device.db),
    dirtyPhotos: () => device.repo.dirtyPhotos(),
    encryptedStream: (hash, id) => device.blobs.getEncryptedStream(hash, id),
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
