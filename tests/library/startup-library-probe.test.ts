import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { AppLockCredentialStore, type CredentialAnchor, type CredentialAnchorStore } from '../../src/main/crypto/app-lock-credentials.js';
import { KeyStore, type SafeStorageLike } from '../../src/main/crypto/keystore.js';
import { acquireLibraryLock, lockPath } from '../../src/main/library/library-lock.js';
import { LibraryRegistryRuntime } from '../../src/main/library/library-registry-runtime.js';
import { verifyStartupLibrary } from '../../src/main/library/startup-library-probe.js';
import { recoverStartupLibrary, type StartupLibraryAction } from '../../src/main/library/startup-library-recovery.js';

const safeStorage: SafeStorageLike = {
  isEncryptionAvailable: () => true,
  encryptString: (value) => Buffer.from(value),
  decryptString: (value) => value.toString(),
};

function anchorStore(): CredentialAnchorStore {
  let anchor: CredentialAnchor | null = null;
  return {
    isAvailable: () => true,
    read: () => anchor,
    write: (value) => {
      anchor = value;
    },
    clear: () => {
      anchor = null;
    },
  };
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'overlook-startup-probe-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const registry = new LibraryRegistryRuntime({ userDataDir: () => root });
  const library = registry.create({ name: 'Original', path: join(root, 'Original.overlooklibrary'), safeStorage });
  registry.getRegistry().touchOpened(library.id);
  registry.resolveActive();
  return { root, registry, library };
}

function snapshot(directory: string): Buffer[] {
  return ['library.db', 'master.key', 'keys.json'].map((name) => readFileSync(join(directory, name)));
}

test('a healthy catalog is authenticated without changing bytes, migrating nonce state or retaining its lock (#1583)', (t) => {
  const { library } = fixture(t);
  const keysPath = join(library.path, 'keys.json');
  const keys = JSON.parse(readFileSync(keysPath, 'utf8')) as { keys: Record<string, unknown>[] };
  for (const record of keys.keys) delete record['nonceHighWater'];
  writeFileSync(keysPath, JSON.stringify(keys));
  const before = snapshot(library.path);
  verifyStartupLibrary(library.path, safeStorage, { anchorStore: anchorStore() });
  assert.deepEqual(snapshot(library.path), before);
  assert.equal(existsSync(lockPath(library.path)), false);
});

for (const registered of [true, false]) {
  test(`a corrupt ${registered ? 'registered' : 'unregistered'} target cannot replace the startup selection (#1583)`, async (t) => {
    const { root, registry, library } = fixture(t);
    const corrupt = registry.create({ name: 'Corrupt', path: join(root, 'Corrupt.overlooklibrary'), safeStorage });
    if (!registered) registry.removeEntry(corrupt.id, null);
    renameSync(library.path, `${library.path}.offline`);
    writeFileSync(join(corrupt.path, 'library.db'), 'nonempty but not a SQLCipher database');
    const before = readFileSync(registry.registryPath());
    const dataBefore = snapshot(corrupt.path);
    const actions: StartupLibraryAction[] = ['open', 'quit'];
    let opened = false;
    assert.equal(
      await recoverStartupLibrary({
        registry,
        choose: () => Promise.resolve(actions.shift() ?? assert.fail('unexpected prompt')),
        pickDirectory: () => Promise.resolve(corrupt.path),
        pickCreateLocation: () => Promise.resolve(null),
        safeStorage: () => safeStorage,
        validate: (directory) => verifyStartupLibrary(directory, safeStorage, { anchorStore: anchorStore() }),
        open: (id) => {
          opened = true;
          return Promise.resolve({ ok: true, ...registry.select(id, null) });
        },
        registryFailure: (message) => assert.fail(message),
      }),
      false,
    );
    assert.equal(opened, false);
    assert.equal(actions.length, 0);
    assert.equal(registry.resolveActive().id, library.id);
    assert.deepEqual(readFileSync(registry.registryPath()), before);
    assert.deepEqual(snapshot(corrupt.path), dataBefore);
    assert.equal(existsSync(lockPath(corrupt.path)), false);
  });
}

test('a missing key registry is refused without generating replacement custody (#1583)', (t) => {
  const { library } = fixture(t);
  const keysPath = join(library.path, 'keys.json');
  rmSync(keysPath);
  assert.throws(() => verifyStartupLibrary(library.path, safeStorage, { anchorStore: anchorStore() }), /custody is missing/);
  assert.equal(existsSync(keysPath), false);
  assert.equal(existsSync(lockPath(library.path)), false);
});

test('a missing master retains the existing recovery-key import route without minting custody (#1583)', (t) => {
  const { library } = fixture(t);
  const masterPath = join(library.path, 'master.key');
  rmSync(masterPath);
  const files = ['library.db', 'keys.json'].map((file) => join(library.path, file));
  const before = files.map((file) => readFileSync(file));
  assert.doesNotThrow(() =>
    verifyStartupLibrary(
      library.path,
      { ...safeStorage, encryptString: () => assert.fail('the startup probe must not mint custody') },
      { anchorStore: anchorStore() },
    ),
  );
  assert.deepEqual(
    files.map((file) => readFileSync(file)),
    before,
  );
  assert.equal(existsSync(masterPath), false);
  assert.equal(existsSync(lockPath(library.path)), false);
});

test('all wrapped keys must authenticate, not only the database key (#1583)', (t) => {
  const { library } = fixture(t);
  const store = KeyStore.open({ dataDir: library.path, safeStorage });
  store.rotate();
  store.close();
  const keysPath = join(library.path, 'keys.json');
  const keys = JSON.parse(readFileSync(keysPath, 'utf8')) as { keys: Record<string, unknown>[] };
  const last = keys.keys.at(-1);
  assert.ok(last);
  last['wrappedKey'] = Buffer.alloc(60).toString('base64');
  writeFileSync(keysPath, JSON.stringify(keys));
  const before = snapshot(library.path);
  assert.throws(() => verifyStartupLibrary(library.path, safeStorage, { anchorStore: anchorStore() }));
  assert.deepEqual(snapshot(library.path), before);
  assert.equal(existsSync(lockPath(library.path)), false);
});

test('locked targets reach their normal custody boundary without a password bypass (#1583)', async (t) => {
  const { library } = fixture(t);
  const anchor = anchorStore();
  const store = KeyStore.open({ dataDir: library.path, safeStorage });
  const master = store.masterKeyBytes();
  const credentials = new AppLockCredentialStore({ dataDir: library.path, safeStorage, anchorStore: anchor });
  await credentials.configure({ libraryId: library.id, password: 'correct horse battery staple', masterKey: master });
  master.fill(0);
  store.close();
  const before = snapshot(library.path);
  verifyStartupLibrary(
    library.path,
    { ...safeStorage, decryptString: () => assert.fail('must not unwrap app-locked custody') },
    { anchorStore: anchor },
  );
  assert.deepEqual(snapshot(library.path), before);
  assert.equal(existsSync(lockPath(library.path)), false);
});

test('an unavailable OS keychain reaches custody recovery without decrypting or replacing keys (#1583)', (t) => {
  const { library } = fixture(t);
  const before = snapshot(library.path);
  verifyStartupLibrary(
    library.path,
    {
      ...safeStorage,
      isEncryptionAvailable: () => false,
      decryptString: () => assert.fail('keychain is unavailable'),
    },
    { anchorStore: anchorStore() },
  );
  assert.deepEqual(snapshot(library.path), before);
  assert.equal(existsSync(lockPath(library.path)), false);
});

test('read-only key stores cannot mint, seal or advance stored nonce authority (#1583)', (t) => {
  const { root, library } = fixture(t);
  const before = snapshot(library.path);
  const store = KeyStore.open({ dataDir: library.path, safeStorage, readonly: true });
  const key = store.resolver()(1);
  assert.ok(key);
  assert.throws(() => store.currentKey(), /cannot seal/);
  assert.throws(() => store.rotate(), /cannot change custody/);
  store.close();
  assert.ok(key.every((byte) => byte === 0));
  assert.deepEqual(snapshot(library.path), before);
  const missing = join(root, 'Never created');
  assert.throws(() => KeyStore.open({ dataDir: missing, safeStorage, readonly: true }), /master key is missing/);
  assert.equal(existsSync(missing), false);
});

test('startup validation never takes or releases another active library lease (#1583)', (t) => {
  const { library } = fixture(t);
  const release = acquireLibraryLock(library.path, 'existing-owner');
  try {
    const before = readFileSync(lockPath(library.path));
    assert.throws(() => verifyStartupLibrary(library.path, safeStorage, { anchorStore: anchorStore() }), /another Overlook instance/);
    assert.deepEqual(readFileSync(lockPath(library.path)), before);
  } finally {
    release();
  }
});
