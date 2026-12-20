import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { acknowledgeCloudPublication } from '../../src/main/backup/cloud-acknowledgement.js';
import {
  assertCloudFrontiers,
  assertCloudObjectReferences,
  cloudVersion,
  nextCloudDevices,
  retainedCloudVersions,
} from '../../src/main/backup/cloud-frontiers.js';
import { CloudPublication, type CloudHead } from '../../src/main/backup/cloud-publication.js';
import { CloudObjectStore } from '../../src/main/backup/cloud-object-store.js';
import { createCloudSyncStateStore } from '../../src/main/backup/cloud-sync-state.js';
import type { CloudBundle } from '../../src/main/backup/cloud-sync-format.js';
import { MockProvider } from '../../src/main/backup/mock-provider.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { ID } from './cloud-catalog-fixture.js';

function bundle(writerId: string, parent: { head: CloudHead; bundle: CloudBundle } | null): CloudBundle {
  return {
    schema: 1,
    libraryId: ID,
    accountId: 'account',
    generation: (parent?.head.generation ?? 0) + 1,
    parent: parent?.head.fingerprint ?? null,
    writerId,
    devices: nextCloudDevices(parent, writerId),
    bootstrap: 'Ym9keQ==',
    manifest: 'Ym9keQ==',
    objects: {},
  };
}
function head(value: CloudBundle): CloudHead {
  return {
    schema: 1,
    libraryId: ID,
    accountId: 'account',
    generation: value.generation,
    parent: value.parent,
    bundlePath: `cloud-sync/bundles/${'c'.repeat(32)}.ovcb`,
    bundleSha256: 'c'.repeat(64),
    fingerprint: String(value.generation).padStart(64, '0'),
    path: 'cloud-sync/base.ovcr',
  };
}

test('writers advance only their own frontier, retaining offline devices and the global fallback', () => {
  const a1 = bundle('a'.repeat(32), null);
  const h1 = head(a1);
  const b2 = bundle('b'.repeat(32), { head: h1, bundle: a1 });
  const h2 = head(b2);
  const c3 = bundle('c'.repeat(32), { head: h2, bundle: b2 });
  const h3 = head(c3);
  const a4 = bundle('a'.repeat(32), { head: h3, bundle: c3 });
  const h4 = head(a4);
  assertCloudFrontiers(a4, { head: h3, bundle: c3 });
  assert.deepEqual(a4.devices, { ['b'.repeat(32)]: cloudVersion(h2), ['c'.repeat(32)]: cloudVersion(h3) });
  assert.deepEqual(
    retainedCloudVersions(h4, a4).map((ref) => ref.generation),
    [4, 3, 2],
  );
  assert.throws(() => assertCloudFrontiers({ ...a4, devices: {} }, { head: h3, bundle: c3 }), /another device/u);
  assert.throws(
    () => assertCloudFrontiers({ ...a4, devices: { ...a4.devices, ['b'.repeat(32)]: cloudVersion(h3) } }, { head: h3, bundle: c3 }),
    /another device/u,
  );
});

test('acknowledgement atomically saves the confirmed base and releases staging after restart', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'overlook-cloud-ack-'));
  const dbKey = randomBytes(32);
  const master = randomBytes(32);
  let db = openLibraryDatabase({ path: join(root, 'library.db'), dbKey });
  t.after(() => {
    db.close();
    dbKey.fill(0);
    master.fill(0);
    rmSync(root, { recursive: true, force: true });
  });
  const provider = new MockProvider({
    rootDir: join(root, 'remote'),
    libraryId: ID,
    accountIdentity: { accountId: 'account', accountLabel: 'Synthetic' },
  });
  let store = createCloudSyncStateStore(db, ID, 'account');
  const writerId = store.load().writerId;
  const staged = new CloudObjectStore({
    provider,
    objects: {},
    save: () => {
      throw new Error('use delta persistence');
    },
    beginStage: (logical, path) => store.beginStage(logical, path),
    saveBinding: (logical, binding) => store.verifyStage(logical, binding),
    signal: () => new AbortController().signal,
  });
  await staged.put('blobs/aa/original', Readable.from(['verified encrypted bytes']));
  const contents = { photos: [], albums: [] };
  const candidate = { ...bundle(writerId, null), objects: staged.snapshot() };
  store.update((state) => ({ ...state, publicationPlan: { contents, objects: candidate.objects } }));
  const publication = () =>
    new CloudPublication({
      provider,
      libraryId: ID,
      accountId: 'account',
      masterKey: () => Buffer.from(master),
      loadIntent: () => store.load().intent,
      saveIntent: (intent) => store.update((state) => ({ ...state, intent })),
      ownedStaging: () => store.staging(),
    });
  const current = publication();
  const intent = await current.prepare(candidate, null);
  const confirmed = await current.commit(intent);
  assert.equal(store.load().base, null);
  assert.equal(store.load().intent?.fingerprint, confirmed.fingerprint);
  db.close();
  db = openLibraryDatabase({ path: join(root, 'library.db'), dbKey });
  store = createCloudSyncStateStore(db, ID, 'account');
  assert.equal(store.load().writerId, writerId);
  const pending = store.load().intent;
  assert.ok(pending);
  assert.equal((await publication().commit(pending)).fingerprint, confirmed.fingerprint);
  assert.throws(
    () =>
      acknowledgeCloudPublication(
        {
          ...store,
          clearStaging: (paths) => {
            store.clearStaging(paths);
            throw new Error('crash before commit');
          },
        },
        confirmed,
        contents,
      ),
    /crash/u,
  );
  assert.equal(store.load().base, null);
  assert.ok(store.load().intent);
  assert.equal(Object.keys(store.staging()).length, 1);
  acknowledgeCloudPublication(store, confirmed, contents);
  assert.equal(store.load().intent, null);
  assert.equal(store.load().base?.version, confirmed.fingerprint);
  assert.deepEqual(store.load().objects, candidate.objects);
  assert.deepEqual(store.staging(), {});
});

test('old frontier paths require verified fresh staging, and streaming/listing verify actual remote custody', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'overlook-cloud-restage-'));
  const provider = new MockProvider({ rootDir: root });
  const opened: { stream: Readable; closed: Promise<void> }[] = [];
  const getStream = provider.getStream.bind(provider);
  t.mock.method(provider, 'getStream', async (...args: Parameters<MockProvider['getStream']>) => {
    const stream = await getStream(...args);
    const closed = new Promise<void>((resolve) => stream.once('close', resolve));
    opened.push({ stream, closed });
    return stream;
  });
  t.after(async () => {
    // Corrupt reads reject before the upstream descriptor necessarily closes.
    // Windows cannot remove its scratch directory until those handles retire.
    for (const { stream } of opened) stream.destroy();
    await Promise.all(opened.map(({ closed }) => closed));
    rmSync(root, { recursive: true, force: true });
  });
  const owned: Record<string, { logical: string; binding: CloudBundle['objects'][string] }> = {};
  const paths: string[] = [];
  const store = new CloudObjectStore({
    provider,
    objects: {},
    save: () => undefined,
    beginStage: (_logical, path) => paths.push(path),
    saveBinding: (logical, binding) => {
      owned[binding.path] = { logical, binding };
    },
    signal: () => new AbortController().signal,
  });
  await store.put('blobs/aa/original', Readable.from(['first ciphertext']));
  const first = store.snapshot()['blobs/aa/original'];
  assert.ok(first);
  assert.equal(paths.length, 1);
  assertCloudObjectReferences(store.snapshot(), {}, owned);
  assert.throws(() => assertCloudObjectReferences(store.snapshot(), {}, {}), /retired/u);
  await store.restage('blobs/aa/original', first);
  const fresh = store.snapshot()['blobs/aa/original'];
  assert.ok(fresh);
  assert.notEqual(fresh.path, first.path);
  assertCloudObjectReferences(store.snapshot(), {}, owned);
  await provider.delete(fresh.path);
  assert.deepEqual(await store.list('blobs/aa'), [], 'an authenticated map is not proof of remote presence');
  await provider.put(fresh.path, Readable.from(['wrong ciphertext']));
  await assert.rejects(async () => {
    for await (const _chunk of await store.getStream('blobs/aa/original')) {
      /* consume to authenticate */
    }
  }, /changed/u);
});
