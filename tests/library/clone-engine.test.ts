import assert from 'node:assert/strict';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rmdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3-multiple-ciphers';

import { BlobStore } from '../../src/main/blobs/blob-store.js';
import { KeyStore } from '../../src/main/crypto/keystore.js';
import { AppLockCredentialStore } from '../../src/main/crypto/app-lock-credentials.js';
import { TestFileCredentialAnchorStore } from '../../src/main/crypto/test-credential-anchor.js';
import { readRecoveryKeyFile } from '../../src/main/crypto/recovery-key-facade.js';
import { openRecoveryKey } from '../../src/main/crypto/recovery.js';
import { run } from '../../src/main/db/sql.js';
import { openLibraryDatabaseReadOnly } from '../../src/main/db/database.js';
import { MIGRATIONS, migrate } from '../../src/main/db/migrations.js';
import { ulid } from '../../src/main/import/ulid.js';
import { createCloneApplication } from '../../src/main/library/clone-application.js';
import { CloneEngine, CloneTransferError } from '../../src/main/library/clone-engine.js';
import { CLONE_PENDING_MARKER, CloneJournalStore, clonePackagePath } from '../../src/main/library/clone-journal.js';
import { readLibraryDocumentIdentity } from '../../src/main/library/library-document-router.js';
import { LibraryRegistryRuntime } from '../../src/main/library/library-registry-runtime.js';
import { writeLibraryId } from '../../src/main/library/library-id.js';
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

test('FAT32 checks the complete envelope size before reserving a clone', async (t) => {
  const w = await setup(t);
  await w.photo('limit', 'file-size metadata fixture');
  const fat = w.makeEngine({ windowsFormat: () => Promise.resolve('FAT32'), freeBytes: () => Promise.resolve(10_000_000_000) });
  const exfat = w.makeEngine({ windowsFormat: () => Promise.resolve('exFAT'), freeBytes: () => Promise.resolve(10_000_000_000) });
  // 31 header bytes and 1024 chunk prefixes fit exactly below 2^32 bytes.
  run(w.source.db, 'UPDATE photos SET bytes = ? WHERE id = ?', 4_294_941_664, 'limit');
  await fat.probe(w.source, w.destinationParent);
  run(w.source.db, 'UPDATE photos SET bytes = bytes + 1 WHERE id = ?', 'limit');
  const refusal = { name: 'CloneTransferError', reason: 'destination-file-too-large' };
  await assert.rejects(fat.probe(w.source, w.destinationParent), refusal);
  await assert.rejects(fat.start(w.source, w.destinationParent, 'Too large'), refusal);
  await exfat.probe(w.source, w.destinationParent);
  assert.deepEqual(await readdir(w.destinationParent), []);
  assert.deepEqual(await w.journals.list(), { entries: [], unreadable: 0 });
  assert.deepEqual(w.registry.list(), [w.sourceEntry]);
});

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

test('the inactive application path upgrades only the private encrypted catalog snapshot', async (t) => {
  const w = await setup(t);
  const sourceId = ulid();
  const sourcePath = join(w.root, 'previous-schema');
  await mkdir(sourcePath);
  writeLibraryId(sourcePath, sourceId);
  w.registry.register({ id: sourceId, name: 'Previous schema', path: sourcePath, createdAt: AT, lastOpenedAt: AT });
  const keys = KeyStore.open({ dataDir: sourcePath, safeStorage, recordMasterBackup: false });
  const catalogPath = join(sourcePath, 'library.db');
  const catalog = new Database(catalogPath);
  try {
    catalog.pragma("cipher='sqlcipher'");
    catalog.pragma(`key="x'${keys.currentKey().key.toString('hex')}'"`);
    migrate(
      catalog,
      MIGRATIONS.filter(({ version }) => version <= 57),
    );
    assert.ok(catalog.prepare("SELECT name FROM sqlite_master WHERE name = 'albums'").get());
  } finally {
    catalog.close();
    keys.close();
  }
  const before = await readFile(catalogPath);
  const app = createCloneApplication({
    fixture: false,
    registryRuntime: w.registryRuntime,
    safeStorage,
    current: () => ({ id: w.libraryId, parts: undefined, ordinary: true }),
    authorize: () => undefined,
    authorizeSource: () => Promise.resolve(undefined),
    provider: () => undefined,
    setBusy: () => undefined,
  });
  assert.deepEqual(await app.requirements(sourceId), { ok: true, appLock: 'ordinary', albums: [] });
  const clone = await app.start(sourceId, w.destinationParent, 'Current schema');
  assert.ok(clone.ok);
  const entry = w.registry.get(clone.id);
  assert.ok(entry);
  const cloneKeys = KeyStore.open({ dataDir: entry.path, safeStorage, readonly: true });
  try {
    const dbKey = cloneKeys.resolver()(1);
    assert.ok(dbKey);
    const cloned = openLibraryDatabaseReadOnly({ path: join(entry.path, 'library.db'), dbKey });
    try {
      assert.ok(cloned.prepare("SELECT name FROM sqlite_master WHERE name = 'collections'").get());
    } finally {
      cloned.close();
    }
  } finally {
    cloneKeys.close();
  }
  assert.deepEqual(await readFile(catalogPath), before);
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

test('a capacity refusal after reclaiming staging can be retried', async (t) => {
  const w = await setup(t);
  const interrupted = w.makeEngine({
    checkpoint: () => {
      throw new Error('simulated interruption');
    },
  });
  await assert.rejects(interrupted.start(w.source, w.destinationParent, 'Retry clone'), /simulated interruption/u);
  const [journal] = (await w.journals.list()).entries;
  assert.ok(journal);
  await assert.rejects(w.makeEngine({ freeBytes: () => Promise.resolve(0) }).resume(journal, w.source), {
    name: 'CloneTransferError',
    reason: 'insufficient-space',
  });
  assert.deepEqual(await readdir(w.destinationParent), []);
  const retry = await w.journals.load(journal.id);
  assert.equal(retry?.restartPending, true);
  assert.ok(retry);
  const clone = await w.makeEngine().resume(retry, w.source);
  assert.equal(clone.id, journal.id);
  assert.deepEqual(w.registry.list(), [w.sourceEntry, clone]);
});

for (const phase of ['verified', 'registered'] as const) {
  test(`a different volume identity leaves the ${phase} journal and its marker untouched`, async (t) => {
    const w = await setup(t);
    const interrupted = w.makeEngine({
      recoveryIdentity: () => Promise.resolve('original-volume'),
      checkpoint: (observed) => {
        if (observed === phase) throw new Error('simulated interruption');
      },
    });
    await assert.rejects(interrupted.start(w.source, w.destinationParent, 'Bound clone'), /simulated interruption/u);
    const [journal] = (await w.journals.list()).entries;
    assert.ok(journal);
    const marker = join(clonePackagePath(journal), CLONE_PENDING_MARKER);
    const before = await readFile(marker);
    const changed = w.makeEngine({ recoveryIdentity: () => Promise.resolve('different-volume') });
    const refusal = { name: 'CloneTransferError', reason: 'destination-changed' };
    await assert.rejects(changed.resume(journal, w.source), refusal);
    if (phase === 'registered') await assert.rejects(changed.finishCommitted(journal), refusal);
    assert.deepEqual(await readFile(marker), before);
    assert.deepEqual(await w.journals.load(journal.id), journal);
  });
}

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

test('a disconnected destination remains pending until the same package returns', async (t) => {
  const w = await setup(t);
  await w.photo('local', 'source original');
  const fault = w.makeEngine({
    checkpoint: (phase) => {
      if (phase === 'verified') throw new Error('simulated interruption');
    },
  });
  await assert.rejects(fault.start(w.source, w.destinationParent, 'Removable copy'), /simulated interruption/u);
  const {
    entries: [journal],
  } = await w.journals.list();
  assert.ok(journal);
  const detached = join(w.root, 'detached-volume');
  await rename(w.destinationParent, detached);
  const destinationChanged = (error: unknown) => error instanceof CloneTransferError && error.reason === 'destination-changed';
  await assert.rejects(w.makeEngine().resume(journal, w.source), destinationChanged);
  await mkdir(w.destinationParent);
  await assert.rejects(w.makeEngine().resume(journal, w.source), destinationChanged);
  assert.deepEqual(await readdir(w.destinationParent), []);
  await rmdir(w.destinationParent);
  assert.deepEqual(w.registry.list(), [w.sourceEntry]);
  assert.deepEqual(await w.journals.load(journal.id), journal);
  await rename(detached, w.destinationParent);
  const clone = await w.makeEngine().resume(journal, w.source);
  assert.equal(clone.id, journal.id);
  assert.deepEqual(w.registry.list(), [w.sourceEntry, clone]);
});

test('registration failure leaves the verified package hidden until registry writes recover', async (t) => {
  const w = await setup(t);
  const tempPath = join(w.root, 'libraries.json.tmp');
  await mkdir(tempPath);
  await assert.rejects(w.makeEngine().start(w.source, w.destinationParent, 'Pending registration'), /EISDIR|EPERM|EACCES/u);
  const {
    entries: [journal],
  } = await w.journals.list();
  assert.ok(journal);
  assert.equal(readLibraryDocumentIdentity(clonePackagePath(journal)), null);
  assert.deepEqual(w.registry.list(), [w.sourceEntry]);
  const restarted = new LibraryRegistryRuntime({ userDataDir: () => w.root }).getRegistry();
  assert.deepEqual(restarted.list(), [w.sourceEntry]);
  await rmdir(tempPath);
  const clone = await w.makeEngine({ registry: restarted }).resume(journal, w.source);
  assert.deepEqual(restarted.list(), [w.sourceEntry, clone]);
});

test('a conflicting identity before publication never registers or rewrites the source', async (t) => {
  const w = await setup(t);
  await w.photo('local', 'source original');
  const sourceIdentity = await readFile(join(w.dataDir, 'library-id'));
  const engine = w.makeEngine({
    checkpoint: (phase) => {
      if (phase !== 'verified') return;
      const [folder] = readdirSync(w.destinationParent);
      assert.ok(folder);
      writeFileSync(join(w.destinationParent, folder, 'library-id'), sourceIdentity, { flag: 'wx' });
    },
  });
  await assert.rejects(
    engine.start(w.source, w.destinationParent, 'Conflicting identity'),
    (error: unknown) => error instanceof CloneTransferError && error.reason === 'conflict',
  );
  const {
    entries: [reserved],
  } = await w.journals.list();
  assert.ok(reserved);
  assert.equal(readLibraryDocumentIdentity(clonePackagePath(reserved)), null);
  assert.deepEqual(await readFile(join(w.dataDir, 'library-id')), sourceIdentity);
  assert.deepEqual(w.registry.list(), [w.sourceEntry]);
});

test('hardened enrollment precedes staging and a sensitive resume uses a fresh identity', async (t) => {
  const w = await setup(t);
  await w.photo('photo', 'locked fixture original');
  const anchorStore = (directory: string) => new TestFileCredentialAnchorStore(join(w.root, `${basename(directory)}.anchor`));
  const sourceLock = new AppLockCredentialStore({ dataDir: w.dataDir, safeStorage, anchorStore: anchorStore(w.dataDir) });
  const sourcePassword = 'Fixture source app password 16!';
  const masterKey = w.keys.masterKeyBytes();
  try {
    await sourceLock.configure({ libraryId: w.libraryId, password: sourcePassword, masterKey }, 'hardened');
  } finally {
    masterKey.fill(0);
  }
  const before = await readFile(join(w.dataDir, 'master.key'));
  const source = { ...w.source, lockPolicy: 'hardened' as const, ownerAuthorized: () => true };
  const appLock = {
    sourcePassword,
    destinationPassword: 'Fixture destination app password 29!',
    recoveryPassword: 'Fixture recovery passphrase 37!',
    recoveryPath: join(w.root, 'interrupted.key'),
  };
  const interrupted = w.makeEngine({
    anchorStore,
    checkpoint: (phase) => {
      if (phase === 'published') throw new Error('simulated interruption');
    },
  });
  await assert.rejects(
    interrupted.start(source, w.destinationParent, 'Locked clone', undefined, undefined, { albums: [], appLock }),
    /simulated interruption/u,
  );
  const {
    entries: [journal],
  } = await w.journals.list();
  assert.ok(journal);
  const pending = clonePackagePath(journal);
  assert.equal(readLibraryDocumentIdentity(pending), null);
  assert.deepEqual(w.registry.list(), [w.sourceEntry]);
  assert.equal((await readFile(join(pending, 'master.key'))).subarray(0, 4).toString(), 'OVLK');
  const pendingMaster = openRecoveryKey(await readRecoveryKeyFile(appLock.recoveryPath), appLock.recoveryPassword);
  const destinationLock = new AppLockCredentialStore({ dataDir: pending, safeStorage, anchorStore: anchorStore(pending) });
  const pendingUnlock = await destinationLock.unlock(appLock.destinationPassword);
  assert.ok(pendingUnlock.ok);
  assert.deepEqual(pendingUnlock.masterKey, pendingMaster);
  pendingUnlock.masterKey.fill(0);
  pendingMaster.fill(0);

  const retryCredentials = {
    albums: [],
    appLock: { ...appLock, recoveryPath: join(w.root, 'committed.key') },
  };
  await assert.rejects(
    w.makeEngine({ anchorStore, freeBytes: () => Promise.resolve(0) }).resume(journal, source, undefined, undefined, retryCredentials),
    { name: 'CloneTransferError', reason: 'insufficient-space' },
  );
  const retry = await w.journals.load(journal.id);
  assert.equal(retry?.restartPending, true);
  assert.ok(retry);
  const resumed = await w.makeEngine({ anchorStore }).resume(retry, source, undefined, undefined, retryCredentials);
  assert.notEqual(resumed.id, journal.id);
  assert.equal(existsSync(pending), false);
  assert.equal(anchorStore(pending).read(), null);
  assert.equal(existsSync(appLock.recoveryPath), true);
  assert.equal(
    new AppLockCredentialStore({ dataDir: resumed.path, safeStorage, anchorStore: anchorStore(resumed.path) }).anchorPolicy(),
    'hardened',
  );
  assert.deepEqual(await readFile(join(w.dataDir, 'master.key')), before);
  assert.deepEqual(w.registry.list(), [w.sourceEntry, resumed]);
});

for (const ambiguous of [false, true]) {
  test(`discard tracks whether native enrollment could have written an anchor (${ambiguous ? 'ambiguous write' : 'unavailable store'})`, async (t) => {
    const w = await setup(t);
    const sourcePassword = 'Fixture source app password 16!';
    const master = w.keys.masterKeyBytes();
    const sourceAnchor = new TestFileCredentialAnchorStore(join(w.root, 'source-anchor'));
    try {
      await new AppLockCredentialStore({ dataDir: w.dataDir, safeStorage, anchorStore: sourceAnchor }).configure({
        libraryId: w.libraryId,
        password: sourcePassword,
        masterKey: master,
      });
    } finally {
      master.fill(0);
    }
    let available = ambiguous;
    let clears = 0;
    const native = new TestFileCredentialAnchorStore(join(w.root, 'destination-anchor'));
    const engine = w.makeEngine({
      anchorStore: () => ({
        isAvailable: () => available,
        read: () => native.read(),
        write: (anchor) => {
          native.write(anchor);
          available = false;
          throw new Error('fixture ambiguous native write');
        },
        clear: () => {
          clears += 1;
          if (!available) throw new Error('fixture store unavailable');
          native.clear();
        },
      }),
    });
    const grant = { ...w.source, lockPolicy: 'usability' as const, ownerAuthorized: () => true };
    await assert.rejects(
      engine.start(grant, w.destinationParent, 'Failed enrollment', undefined, undefined, {
        albums: [],
        appLock: {
          sourcePassword,
          destinationPassword: 'Fixture destination app password 29!',
          recoveryPassword: 'Fixture recovery passphrase 37!',
          recoveryPath: join(w.root, 'failed-enrollment.key'),
        },
      }),
      ambiguous ? /ambiguous native write/u : /credential store is unavailable/u,
    );
    const [journal] = (await w.journals.list()).entries;
    assert.ok(journal);
    assert.equal(journal.anchorWritePending === true, ambiguous);
    if (ambiguous) {
      await assert.rejects(engine.discard(journal), { name: 'CloneTransferError', reason: 'destination-custody' });
      assert.deepEqual(await w.journals.load(journal.id), journal);
      assert.ok(native.read());
      available = true;
    }
    await engine.discard(journal);
    assert.equal(clears, ambiguous ? 2 : 0);
    assert.equal(native.read(), null);
    assert.deepEqual(await w.journals.list(), { entries: [], unreadable: 0 });
  });
}
