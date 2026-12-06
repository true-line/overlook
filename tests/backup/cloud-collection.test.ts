import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { MockProvider } from '../../src/main/backup/mock-provider.js';
import { CloudObjectStore } from '../../src/main/backup/cloud-object-store.js';
import { CloudPublication, type CloudHead } from '../../src/main/backup/cloud-publication.js';
import { acknowledgeCloudPublication } from '../../src/main/backup/cloud-acknowledgement.js';
import { CloudCollection } from '../../src/main/backup/cloud-collection.js';
import { nextCloudCleanupDebt } from '../../src/main/backup/cloud-cleanup-debt.js';
import { nextCloudDevices } from '../../src/main/backup/cloud-frontiers.js';
import { createCloudSyncStateStore } from '../../src/main/backup/cloud-sync-state.js';
import { openCloudRecord, sealCloudRecord, type CloudBundle, type CloudPendingObject } from '../../src/main/backup/cloud-sync-format.js';
import { ProviderError } from '../../src/main/backup/provider.js';
import { ID } from './cloud-catalog-fixture.js';
function world(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'overlook-cloud-collection-'));
  const master = randomBytes(32);
  const db = openLibraryDatabase({ path: join(root, 'library.db'), dbKey: randomBytes(32) });
  t.after(() => {
    db.close();
    master.fill(0);
    rmSync(root, { recursive: true, force: true });
  });
  const provider = new MockProvider({
    rootDir: join(root, 'remote'),
    libraryId: ID,
    accountIdentity: { accountId: 'account', accountLabel: 'Synthetic' },
  });
  const store = createCloudSyncStateStore(db, ID, 'account');
  const writerId = store.load().writerId;
  const objects = new CloudObjectStore({
    provider,
    objects: {},
    save: () => undefined,
    beginStage: (logical, path) => store.beginStage(logical, path),
    saveBinding: (logical, binding) => store.verifyStage(logical, binding),
    signal: () => new AbortController().signal,
  });
  const publication = new CloudPublication({
    provider,
    libraryId: ID,
    accountId: 'account',
    masterKey: () => Buffer.from(master),
    loadIntent: () => store.load().intent,
    saveIntent: (intent) => store.update((state) => ({ ...state, intent })),
    ownedStaging: () => store.staging(),
    pendingStaging: () => store.stageRows(),
  });
  const collection = new CloudCollection({
    provider,
    libraryId: ID,
    accountId: 'account',
    masterKey: () => Buffer.from(master),
    db,
    store,
    publication,
    admit: () => undefined,
  });
  async function publish(
    parent: { head: CloudHead; bundle: CloudBundle } | null,
    bindings: CloudBundle['objects'],
    pendingObjects: CloudPendingObject[] = [],
  ) {
    const bundle: CloudBundle = {
      schema: 1,
      libraryId: ID,
      accountId: 'account',
      generation: (parent?.head.generation ?? 0) + 1,
      parent: parent?.head.fingerprint ?? null,
      writerId,
      devices: nextCloudDevices(parent, writerId),
      cleanupDebt: nextCloudCleanupDebt(parent, writerId),
      bootstrap: 'AQ==',
      manifest: 'AQ==',
      objects: bindings,
      pendingObjects,
    };
    const contents = { generation: bundle.generation };
    store.update((state) => ({ ...state, publicationPlan: { contents, objects: bindings } }));
    const head = await publication.commit(await publication.prepare(bundle, parent?.head ?? null));
    acknowledgeCloudPublication(store, head, contents);
    return { head, bundle };
  }
  return { provider, store, objects, publication, collection, publish, master };
}

test('collection deletes only released payloads and preserves immutable receipts and current ciphertext', async (t) => {
  const w = world(t);
  const logical = 'blobs/aa/original';
  const signal = new AbortController().signal;
  await w.objects.put(logical, Readable.from(['old encrypted bytes']));
  const firstBindings = w.objects.snapshot();
  const first = await w.publish(null, firstBindings);
  await assert.rejects(w.objects.put(logical, Readable.from(['new encrypted bytes'])), /retry/u);
  await w.objects.put(logical, Readable.from(['new encrypted bytes']));
  const secondBindings = w.objects.snapshot();
  const second = await w.publish(first, secondBindings);
  const third = await w.publish(second, secondBindings);
  assert.equal(third.bundle.cleanupDebt?.length, 1);
  await w.collection.collect(signal);
  const old = firstBindings[logical];
  const current = secondBindings[logical];
  assert.ok(old);
  assert.ok(current);
  await assert.rejects(w.provider.probe(old.path), (error) => error instanceof ProviderError && error.kind === 'not-found');
  await assert.rejects(w.provider.probe(first.head.bundlePath));
  assert.ok((await w.provider.probe(first.head.path)).bytes > 0, 'fencing receipt is permanent');
  assert.ok((await w.provider.probe(current.path)).bytes > 0, 'current and fallback data remain intact');
  assert.deepEqual(await w.collection.filterDebt(third.bundle.cleanupDebt ?? [], signal), []);
  await assert.rejects(w.collection.remove(logical, signal), /device retains/u);
});

test('unsettled uploads remain per-object reservations while other versions can publish', async (t) => {
  const w = world(t);
  const signal = new AbortController().signal;
  const pending = { logical: 'blobs/aa/original', path: `cloud-sync/objects/aa/${'c'.repeat(32)}` };
  w.store.beginStage(pending.logical, pending.path);
  const first = await w.publish(null, {}, [pending]);
  await assert.rejects(w.publish(first, {}), /lost its reservation/u);
  const second = await w.publish(first, {}, [pending]);
  await assert.rejects(w.collection.remove(pending.logical, signal), /pending/u);
  await w.provider.put(pending.path, Readable.from(['completed encrypted upload']));
  w.store.markStageSettled(pending.logical, pending.path);
  await w.collection.retireUnused(new Set(), signal);
  const third = await w.publish(second, {});
  assert.deepEqual(third.bundle.pendingObjects, []);
  await w.collection.remove(pending.logical, signal);
  await assert.rejects(w.provider.probe(pending.path));
});

test('collection and staging evidence cannot be substituted for a publication receipt', () => {
  const master = randomBytes(32);
  try {
    const bytes = sealCloudRecord(
      { schema: 1, libraryId: ID, accountId: 'account', retiredVersion: { generation: 1, fingerprint: 'a'.repeat(64) }, phase: 'objects' },
      master,
      'cleanup',
    );
    assert.throws(() => openCloudRecord(bytes, master, ID, 'receipt'), /invalid/u);
    const staged = sealCloudRecord(
      {
        schema: 1,
        libraryId: ID,
        accountId: 'account',
        writerId: 'b'.repeat(32),
        logical: 'blobs/aa/original',
        path: `cloud-sync/objects/aa/${'c'.repeat(32)}`,
        outcome: 'removed',
      },
      master,
      'staging',
    );
    assert.throws(() => openCloudRecord(staged, master, ID, 'cleanup'), /invalid/u);
  } finally {
    master.fill(0);
  }
});

test('unused completed staging retires only the bounded batch', async (t) => {
  const w = world(t);
  const signal = new AbortController().signal;
  for (let i = 0; i < 3; i++) {
    const path = `cloud-sync/objects/aa/${String(i).padStart(32, '0')}`;
    w.store.beginStage('blobs/aa/synthetic', path);
    await w.provider.put(path, Readable.from(['unused completed ciphertext']));
    w.store.markStageSettled('blobs/aa/synthetic', path);
  }
  await w.collection.retireUnused(new Set(), signal, 1);
  assert.equal(w.store.stageRows().length, 2);
  await w.collection.retireUnused(new Set(), signal, 1);
  assert.equal(w.store.stageRows().length, 1);
});
