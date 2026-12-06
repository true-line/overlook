import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { CloudLibraryProgress } from '../../src/shared/library/cloud-library.js';
import { protectCloudBackupSource, readCloudBackupSource } from '../../src/main/backup/cloud-backup-source.js';
import { BlobStore } from '../../src/main/blobs/blob-store.js';
import { KeyStore } from '../../src/main/crypto/keystore.js';
import { sealRecoveryKey } from '../../src/main/crypto/recovery.js';
import { CloudLibraryRuntime } from '../../src/main/library/cloud-library-runtime.js';
import { LibraryRegistry } from '../../src/main/library/library-registry.js';
import { fakeSafeStorage, LIBRARY_ID, put, restoreWorld } from './restore-test-world.js';
import { buffer } from 'node:stream/consumers';

test('cloud sync opens only complete copies and keeps failures retryable (#1521)', { timeout: 60_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'overlook-cloud-picker-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const world = await restoreWorld(1, 2);
  const photo = world.photos[0];
  assert.ok(photo);
  t.after(() => world.keyStore.close());

  const path = join(dir, 'libraries.json');
  const registry = new LibraryRegistry({ filePath: path });
  const local = registry.register({
    id: '01AAAAAAAAAAAAAAAAAAAAAAAA',
    name: 'Local library',
    path: join(dir, 'local'),
    createdAt: new Date().toISOString(),
    lastOpenedAt: new Date().toISOString(),
  });
  const keyPath = join(dir, 'remote.key');
  const password = 'cloud-library-test-password';
  await writeFile(keyPath, sealRecoveryKey(world.masterKey, password));
  const root = join(dir, 'synced');
  let work = 0;
  let activeId = local.id;
  let waitedForBackup = false;
  let onProgress = (_progress: CloudLibraryProgress): void => undefined;
  let connected = false;
  const runtime = new CloudLibraryRuntime({
    root,
    workerUrl: new URL('../../src/main/import/thumbnail-worker.js', import.meta.url),
    registry: () => registry,
    connectedProvider: () => Promise.resolve(connected ? world.provider : null),
    authorizationEpoch: () => 1,
    admit: () => undefined,
    busy: () => work !== 0,
    workChanged: (delta) => {
      work += delta;
    },
    waitForProviderIdle: async () => {
      if (work === 0) return;
      await new Promise<void>((resolve) => setImmediate(resolve));
      waitedForBackup = true;
      work -= 1;
    },
    safeStorage: () => fakeSafeStorage,
    progress: (progress) => onProgress(progress),
    open: async (id) => {
      assert.equal(work, 0);
      const saved = new LibraryRegistry({ filePath: path }).get(id);
      assert.ok(saved);
      assert.equal(await readFile(join(saved.path, 'library-id'), 'utf8'), id);
      const keys = KeyStore.open({ dataDir: saved.path, safeStorage: fakeSafeStorage });
      try {
        assert.notEqual(keys.currentKey().id, world.keyStore.currentKey().id);
        const store = new BlobStore({ dataDir: saved.path });
        const original = await buffer(store.getStream(photo.contentHash, keys.resolver(), photo.id));
        assert.deepEqual(original, world.plaintextById.get(photo.id));
      } finally {
        keys.close();
      }
      activeId = id;
      return { ok: true, library: { ...saved, open: true, missing: false, lockedBy: null }, requiresRestart: false };
    },
  });
  const request = { id: LIBRARY_ID, providerId: world.provider.id, keyPath, password };

  assert.deepEqual(await runtime.list(), { libraries: [], unavailable: false });
  connected = true;
  const remoteList = {
    libraries: [{ id: LIBRARY_ID, providerId: world.provider.id, providerLabel: world.provider.label }],
    unavailable: false,
  };
  assert.deepEqual(await runtime.list(), remoteList);

  const retryable = async (): Promise<void> => {
    assert.equal(activeId, local.id);
    assert.equal(registry.get(LIBRARY_ID), undefined);
    assert.equal(work, 0);
    assert.deepEqual(await runtime.list(), remoteList);
  };
  assert.deepEqual(await runtime.sync({ ...request, password: 'wrong' }), { failure: 'wrong-key' });
  await retryable();

  const abandoned = join(root, '.cloud-sync-staging', 'abandoned');
  await mkdir(join(root, '.cloud-sync-staging'), { recursive: true });
  await writeFile(abandoned, 'left by an interrupted process');
  let readStarted = (): void => undefined;
  const reading = new Promise<void>((resolve) => {
    readStarted = resolve;
  });
  const read = t.mock.method(world.provider, 'getStream', (_path: string, signal?: AbortSignal) => {
    readStarted();
    assert.ok(!existsSync(abandoned));
    assert.ok(signal);
    return new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('restore cancelled')), { once: true });
    });
  });
  const pending = runtime.sync(request);
  await reading;
  runtime.cancel(LIBRARY_ID);
  assert.deepEqual(await pending, { failure: 'cancelled' });
  read.mock.restore();
  await retryable();
  assert.deepEqual(await readdir(root), []);

  // Cancel at the last stage to exercise the commit boundary, too.
  onProgress = ({ stage }) => {
    if (stage === 'activating') runtime.cancel(LIBRARY_ID);
  };
  assert.deepEqual(await runtime.sync(request), { failure: 'cancelled' });
  await retryable();
  assert.deepEqual(await readdir(root), []);

  const savedBlob = await buffer(await world.provider.getStream(photo.blobPath));
  await world.provider.delete(photo.blobPath);
  onProgress = () => undefined;
  assert.deepEqual(await runtime.sync(request), { failure: 'corrupt' });
  await retryable();
  assert.deepEqual(await readdir(root), []);
  await put(world.provider, photo.blobPath, savedBlob);

  const stages = new Set<CloudLibraryProgress['stage']>();
  onProgress = ({ stage }) => {
    if (stage === 'downloading' && !stages.has(stage)) work += 1;
    stages.add(stage);
  };
  assert.deepEqual(await runtime.sync(request), { failure: null });
  assert.ok(stages.has('downloading'));
  assert.ok(stages.has('rebuilding'));
  assert.equal(waitedForBackup, true);
  assert.equal(activeId, LIBRARY_ID);
  assert.deepEqual(registry.get(local.id), local);
  assert.deepEqual(await runtime.list(), { libraries: [], unavailable: false });
  const installed = registry.get(LIBRARY_ID);
  assert.ok(installed);
  assert.equal(readCloudBackupSource(installed.path), world.provider.id);

  const newerManifest = 'manifest/gen-2.ovlk';
  const newerCatalog = Buffer.from('newer catalog from the source device');
  await put(world.provider, newerManifest, newerCatalog);
  const synced = protectCloudBackupSource(world.provider, LIBRARY_ID).forLibrary(LIBRARY_ID);
  await assert.rejects(put(synced, 'manifest/gen-3.ovlk', Buffer.from('older catalog')), /read-only/u);
  await assert.rejects(synced.delete(newerManifest), /read-only/u);
  assert.ok(synced.copyIfAbsent);
  await assert.rejects(synced.copyIfAbsent(newerManifest, 'manifest/gen-3.ovlk'), /read-only/u);
  assert.deepEqual(await buffer(await synced.getStream(newerManifest)), newerCatalog);
});
