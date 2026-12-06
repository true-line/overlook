import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';

import { createActiveProvider } from '../../src/main/backup/active-provider.js';
import {
  CloudHeadConflict,
  CloudPublication,
  cloudSlot,
  type CloudHead,
  type CloudPublicationIntent,
} from '../../src/main/backup/cloud-publication.js';
import {
  cloudDigest,
  openCloudRecord,
  readCloudBytes,
  sealCloudRecord,
  type CloudBundle,
} from '../../src/main/backup/cloud-sync-format.js';
import { MockProvider } from '../../src/main/backup/mock-provider.js';
import { ProviderError, type StorageProvider } from '../../src/main/backup/provider.js';

const ID = `01J${'0'.repeat(23)}`;
const ACCOUNT = { accountId: 'synthetic-account', accountLabel: 'Synthetic account' };
const MASTER = randomBytes(32);

function setup(t: TestContext) {
  const rootDir = mkdtempSync(join(tmpdir(), 'overlook-cloud-publication-'));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const provider = new MockProvider({ rootDir, accountIdentity: ACCOUNT });
  const journal = { pending: null as CloudPublicationIntent | null };
  const options = {
    provider,
    libraryId: ID,
    accountId: ACCOUNT.accountId,
    masterKey: () => Buffer.from(MASTER),
    loadIntent: () => journal.pending,
    saveIntent: (value: CloudPublicationIntent | null) => {
      journal.pending = value;
    },
  };
  return { provider, journal, options, store: new CloudPublication(options) };
}
function snapshot(parent: CloudHead | null, contents: string): CloudBundle {
  return {
    schema: 1,
    writerId: 'a'.repeat(32),
    devices: {},
    libraryId: ID,
    accountId: ACCOUNT.accountId,
    generation: parent === null ? 0 : parent.generation + 1,
    parent: parent?.fingerprint ?? null,
    bootstrap: Buffer.from('synthetic-bootstrap').toString('base64'),
    manifest: Buffer.from(contents).toString('base64'),
    objects: {},
  };
}
async function base(state: ReturnType<typeof setup>): Promise<CloudHead> {
  const head = await state.store.commit(await state.store.prepare(snapshot(null, 'base'), null));
  assert.ok(state.journal.pending, 'confirmation retains intent until durable acknowledgement');
  state.journal.pending = null; // Synthetic in-memory acknowledgement; SQLCipher atomicity is tested separately.
  return head;
}
function deferred() {
  let resolve = (): void => {
    throw new Error('not ready');
  };
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('two devices contend for one generation: one wins and the other preserves a conflict (#1561)', async (t) => {
  const first = setup(t);
  const initial = await base(first);
  const secondJournal = { pending: null as CloudPublicationIntent | null };
  const second = new CloudPublication({
    ...first.options,
    loadIntent: () => secondJournal.pending,
    saveIntent: (value) => {
      secondJournal.pending = value;
    },
  });
  const a = await first.store.prepare(snapshot(initial, 'device A'), initial);
  const b = await second.prepare(snapshot(initial, 'device B'), initial);
  const results = await Promise.allSettled([first.store.commit(a), second.commit(b)]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  const rejected = results.find((result) => result.status === 'rejected');
  assert.ok(rejected?.status === 'rejected' && rejected.reason instanceof CloudHeadConflict);
  const head = await first.store.head();
  assert.ok(head);
  assert.equal(head.generation, 1);
  assert.equal(head.parent, initial.fingerprint);
  const bundle = await first.store.bundle(head);
  assert.ok(['device A', 'device B'].includes(Buffer.from(bundle.manifest, 'base64').toString()));
  assert.ok(first.journal.pending !== null && secondJournal.pending !== null);
  assert.equal(await first.store.head().then((value) => value?.fingerprint), head.fingerprint);
});

test('cancellation returns before a late copy, which cannot overwrite another winner (#1561)', async (t) => {
  const state = setup(t);
  const initial = await base(state);
  const entered = deferred();
  const release = deferred();
  const settled = deferred();
  const original = state.provider.copyIfAbsent.bind(state.provider);
  let calls = 0;
  state.provider.copyIfAbsent = async (source, target, signal) => {
    if (++calls === 1) {
      entered.resolve();
      await release.promise;
      try {
        return await original(source, target);
      } finally {
        settled.resolve();
      }
    }
    return original(source, target, signal);
  };
  const intent = await state.store.prepare(snapshot(initial, 'late A'), initial);
  const controller = new AbortController();
  const pending = state.store.commit(intent, controller.signal);
  await entered.promise;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.ok(state.journal.pending);
  const other = new CloudPublication({ ...state.options, loadIntent: () => null, saveIntent: () => undefined });
  const winner = await other.commit(await other.prepare(snapshot(initial, 'winning B'), initial));
  release.resolve();
  await settled.promise;
  assert.equal((await state.store.head())?.fingerprint, winner.fingerprint);
  await assert.rejects(state.store.commit(intent), CloudHeadConflict);
  assert.equal(Buffer.from((await state.store.bundle(winner)).manifest, 'base64').toString(), 'winning B');
});

test('restart reconciles a late successful claim without publishing it twice (#1561)', async (t) => {
  const state = setup(t);
  const initial = await base(state);
  const entered = deferred();
  const release = deferred();
  const settled = deferred();
  const original = state.provider.copyIfAbsent.bind(state.provider);
  state.provider.copyIfAbsent = async (source, target) => {
    entered.resolve();
    await release.promise;
    try {
      return await original(source, target);
    } finally {
      settled.resolve();
    }
  };
  const intent = await state.store.prepare(snapshot(initial, 'late success'), initial);
  const controller = new AbortController();
  const pending = state.store.commit(intent, controller.signal);
  await entered.promise;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  release.resolve();
  await settled.promise;
  const restarted = new CloudPublication(state.options);
  const head = await restarted.commit(intent);
  assert.equal(head.generation, 1);
  assert.equal(state.journal.pending?.fingerprint, head.fingerprint, 'restart confirmation retains the intent until local acknowledgement');
  state.journal.pending = null;
  assert.equal((await restarted.head())?.fingerprint, head.fingerprint);
  await assert.rejects(state.provider.probe(cloudSlot(2)), ProviderError);
});

test('unknown publication prevents preparing another snapshot; journal persistence precedes the claim (#1561)', async (t) => {
  const state = setup(t);
  const initial = await base(state);
  await state.store.prepare(snapshot(initial, 'pending'), initial);
  await assert.rejects(state.store.prepare(snapshot(initial, 'replacement'), initial), /Reconcile/);
  assert.equal((await state.store.head())?.fingerprint, initial.fingerprint);
  const broken = new CloudPublication({
    ...state.options,
    loadIntent: () => null,
    saveIntent: () => {
      throw new Error('disk full');
    },
  });
  await assert.rejects(broken.prepare(snapshot(initial, 'not journaled'), initial), /disk full/);
  assert.equal((await state.store.head())?.fingerprint, initial.fingerprint);
});

test('account, parent, library and source bindings reject mismatched or corrupted publication (#1561)', async (t) => {
  const state = setup(t);
  const initial = await base(state);
  await assert.rejects(state.store.prepare({ ...snapshot(initial, 'bad'), parent: '0'.repeat(64) }, initial), ProviderError);
  const intent = await state.store.prepare(snapshot(initial, 'prepared'), initial);
  await assert.rejects(state.store.commit({ ...intent, target: cloudSlot(50) }), ProviderError);
  await state.provider.put(intent.source, Readable.from([Buffer.from('corrupt')]));
  await assert.rejects(state.store.commit(intent), ProviderError);
  assert.equal((await state.store.head())?.fingerprint, initial.fingerprint);
  state.provider.setAccountIdentity({ accountId: 'another-account', accountLabel: 'Another' });
  await assert.rejects(state.store.commit(intent), (error) => error instanceof ProviderError && error.kind === 'auth');
});

test('cloud records authenticate their kind, library and complete bytes; bounded reads cancel safely (#1561)', async () => {
  const value = snapshot(null, 'body');
  const bytes = sealCloudRecord(value, MASTER, 'bundle');
  assert.deepEqual(openCloudRecord(bytes, MASTER, ID, 'bundle'), value);
  assert.throws(() => openCloudRecord(bytes, randomBytes(32), ID, 'bundle'), ProviderError);
  assert.throws(() => openCloudRecord(bytes, MASTER, `01K${'0'.repeat(23)}`, 'bundle'), ProviderError);
  assert.throws(() => openCloudRecord(bytes, MASTER, ID, 'receipt'), ProviderError);
  const broken = Buffer.from(bytes);
  broken[broken.length - 1] = (broken.at(-1) ?? 0) ^ 1;
  assert.throws(() => openCloudRecord(broken, MASTER, ID, 'bundle'), ProviderError);
  assert.notEqual(cloudDigest(bytes), cloudDigest(broken));
  await assert.rejects(readCloudBytes(Readable.from([bytes]), bytes.length - 1), ProviderError);
  const source = new PassThrough();
  const controller = new AbortController();
  const pending = readCloudBytes(source, 1024, controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(source.destroyed, true);
});

test('conditional capability survives the active-provider adapter and is never fabricated (#1561)', async (t) => {
  const state = setup(t);
  const active = createActiveProvider({ registry: { get: () => state.provider }, activeId: () => 'mock', defaultId: () => 'mock' });
  await state.provider.put('prepared/a', Readable.from(['a']));
  assert.equal(await active.copyIfAbsent?.('prepared/a', 'slot/a'), true);
  assert.equal(await active.copyIfAbsent?.('prepared/a', 'slot/a'), false);
  const unsupported: StorageProvider = { ...active, copyIfAbsent: undefined };
  const store = new CloudPublication({ ...state.options, provider: unsupported });
  await assert.rejects(
    store.prepare(snapshot(null, 'unsupported'), null),
    (error) => error instanceof ProviderError && error.mutationNotStarted,
  );
  assert.equal(await store.head(), null);
});
