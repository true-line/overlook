import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { CloudLibraryProgress } from '../../src/shared/library/cloud-library.js';
import { BlobStore } from '../../src/main/blobs/blob-store.js';
import { KeyStore } from '../../src/main/crypto/keystore.js';
import { sealRecoveryKey } from '../../src/main/crypto/recovery.js';
import { CloudLibraryRuntime } from '../../src/main/library/cloud-library-runtime.js';
import { LibraryRegistry } from '../../src/main/library/library-registry.js';
import { fakeSafeStorage, LIBRARY_ID, put, restoreWorld } from './restore-test-world.js';
import { buffer } from 'node:stream/consumers';

test('remote sync keeps failed and canceled libraries retryable and switches only after complete installation (#1521)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'overlook-cloud-picker-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const world = await restoreWorld();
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
    safeStorage: () => fakeSafeStorage,
    progress: (progress) => onProgress(progress),
    open: async (id) => {
      assert.equal(work, 0);
      const saved = new LibraryRegistry({ filePath: path }).get(id);
      assert.ok(saved);
      assert.equal(await readFile(join(saved.path, 'library-id'), 'utf8'), id);
      const keys = KeyStore.open({ dataDir: saved.path, safeStorage: fakeSafeStorage });
      try {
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
    stages.add(stage);
  };
  assert.deepEqual(await runtime.sync(request), { failure: null });
  assert.ok(stages.has('downloading'));
  assert.ok(stages.has('rebuilding'));
  assert.equal(activeId, LIBRARY_ID);
  assert.deepEqual(registry.get(local.id), local);
  assert.deepEqual(await runtime.list(), { libraries: [], unavailable: false });
});
