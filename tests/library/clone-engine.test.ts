import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';

import { BlobStore } from '../../src/main/blobs/blob-store.js';
import { KeyStore } from '../../src/main/crypto/keystore.js';
import { CloneEngine, CloneTransferError } from '../../src/main/library/clone-engine.js';
import { CLONE_PENDING_MARKER, CloneJournalStore, clonePackagePath } from '../../src/main/library/clone-journal.js';
import { readLibraryDocumentIdentity } from '../../src/main/library/library-document-router.js';
import { LibraryRegistryRuntime } from '../../src/main/library/library-registry-runtime.js';
import { AT, fixture, safeStorage } from './clone-fixture.js';

async function setup(t: TestContext) {
  const world = await fixture(t);
  const registryRuntime = new LibraryRegistryRuntime({ userDataDir: () => world.root });
  const registry = registryRuntime.getRegistry();
  const sourceEntry = registry.register({ id: world.libraryId, name: 'Source', path: world.dataDir, createdAt: AT, lastOpenedAt: AT });
  const journals = new CloneJournalStore(join(world.root, 'clone-journals'));
  const makeEngine = (options: Partial<ConstructorParameters<typeof CloneEngine>[0]> = {}) =>
    new CloneEngine({
      registry,
      journals,
      safeStorage,
      syncRegistry: () => Promise.resolve(),
      ...options,
    });
  return { ...world, registryRuntime, registry, sourceEntry, journals, makeEngine };
}

test('registers a fully verified package with a separate identity and copies library settings', async (t) => {
  const w = await setup(t);
  const photo = await w.photo('remote', 'readable cloud original', true);
  const settings = JSON.stringify({ sortOrder: 'name', copiedProviderCredentials: 'exclude this field' });
  await writeFile(join(w.dataDir, 'settings.json'), settings);
  const clone = await w.makeEngine().start(w.source, w.destinationParent, 'Another library');

  assert.notEqual(clone.id, w.libraryId);
  assert.equal(clone.name, 'Another library');
  assert.equal(clone.lastOpenedAt, null);
  assert.deepEqual(w.registry.list(), [w.sourceEntry, clone]);
  assert.equal(readLibraryDocumentIdentity(clone.path), clone.id);
  assert.deepEqual(await w.journals.list(), { entries: [], unreadable: 0 });
  assert.equal(await readFile(join(w.dataDir, 'settings.json'), 'utf8'), settings);
  assert.equal(w.ledger.status('remote'), 'offloaded');
  assert.match(await readFile(join(clone.path, 'settings.json'), 'utf8'), /"sortOrder": "name"/u);
  assert.doesNotMatch(await readFile(join(clone.path, 'settings.json'), 'utf8'), /copiedProviderCredentials/u);

  const keys = KeyStore.open({ dataDir: clone.path, safeStorage, readonly: true });
  try {
    assert.equal(
      (await buffer(new BlobStore({ dataDir: clone.path }).getStream(photo.contentHash, keys.resolver(), 'remote'))).toString(),
      'readable cloud original',
    );
  } finally {
    keys.close();
  }
});

for (const phase of ['reserved', 'verified', 'published', 'registered'] as const) {
  test(`reconciles interruption at ${phase} without exposing an uncommitted clone`, async (t) => {
    const w = await setup(t);
    await w.photo('local', 'original');
    const fault = w.makeEngine({
      checkpoint: (observed) => {
        if (observed === phase) throw new Error('simulated interruption');
      },
    });
    await assert.rejects(fault.start(w.source, w.destinationParent, 'Resumable'), /simulated interruption/u);

    const {
      entries: [journal],
    } = await w.journals.list();
    assert.ok(journal);
    const partial = clonePackagePath(journal);
    const restartedRegistry = new LibraryRegistryRuntime({ userDataDir: () => w.root });
    const restarted = w.makeEngine({ registry: restartedRegistry.getRegistry() });
    assert.equal(readLibraryDocumentIdentity(partial), null);
    assert.deepEqual(restartedRegistry.addExisting(partial, null), { ok: false, reason: 'not-a-library' });
    assert.equal(restartedRegistry.getRegistry().list().length, phase === 'registered' ? 2 : 1);
    const clone = (await restarted.finishCommitted(journal)) ?? (await restarted.resume(journal, w.source));
    assert.equal(readLibraryDocumentIdentity(clone.path), journal.id);
    assert.deepEqual(restartedRegistry.getRegistry().list(), [w.sourceEntry, clone]);
    assert.deepEqual(await w.journals.list(), { entries: [], unreadable: 0 });
  });
}

test('insufficient space refuses before journaling or reserving a destination', async (t) => {
  const w = await setup(t);
  await w.photo('local', 'original');
  const engine = w.makeEngine({ freeBytes: () => Promise.resolve(0) });
  await assert.rejects(
    engine.start(w.source, w.destinationParent, 'Needs space'),
    (error: unknown) => error instanceof CloneTransferError && error.reason === 'insufficient-space',
  );
  assert.deepEqual(await w.journals.list(), { entries: [], unreadable: 0 });
  assert.deepEqual(await readdir(w.destinationParent), []);
  assert.deepEqual(w.registry.list(), [w.sourceEntry]);
});

test('discard only removes an owned package and never removes a committed library', async (t) => {
  const w = await setup(t);
  const fault = w.makeEngine({
    checkpoint: () => {
      throw new Error('simulated interruption');
    },
  });
  await assert.rejects(fault.start(w.source, w.destinationParent, 'Interrupted'), /simulated interruption/u);
  const {
    entries: [journal],
  } = await w.journals.list();
  assert.ok(journal);
  const directory = clonePackagePath(journal);
  await writeFile(join(directory, CLONE_PENDING_MARKER), 'foreign marker');
  await w.makeEngine().discard(journal);
  assert.equal(await readFile(join(directory, CLONE_PENDING_MARKER), 'utf8'), 'foreign marker');

  const clone = await w.makeEngine().start(w.source, w.destinationParent, 'Committed');
  await w.makeEngine().discard({ ...journal, id: clone.id });
  assert.ok(existsSync(join(clone.path, 'library.db')));
  assert.equal(readLibraryDocumentIdentity(clone.path), clone.id);
});

test('a corrupt staged catalog remains pending and never becomes registered', async (t) => {
  const w = await setup(t);
  const fault = w.makeEngine({
    checkpoint: (phase) => {
      if (phase === 'verified') throw new Error('simulated interruption');
    },
  });
  await assert.rejects(fault.start(w.source, w.destinationParent, 'Interrupted'), /simulated interruption/u);
  const {
    entries: [journal],
  } = await w.journals.list();
  assert.ok(journal);
  await writeFile(join(clonePackagePath(journal), 'clone-catalog.db'), 'not a database');
  await assert.rejects(w.makeEngine().resume(journal, w.source));
  assert.deepEqual(w.registry.list(), [w.sourceEntry]);
  assert.equal(readLibraryDocumentIdentity(clonePackagePath(journal)), null);
  await w.makeEngine().discard(journal);
  assert.deepEqual(await readdir(w.destinationParent), []);
});
