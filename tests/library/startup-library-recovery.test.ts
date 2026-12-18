import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { LibraryRegistryRuntime } from '../../src/main/library/library-registry-runtime.js';
import {
  recoverStartupLibrary,
  type StartupLibraryAction,
  type StartupLibraryRecoveryOptions,
} from '../../src/main/library/startup-library-recovery.js';
import type { SafeStorageLike } from '../../src/main/crypto/keystore.js';
import { chooseStartupLibraryAction } from '../../src/main/library/startup-library-dialog.js';

const MISSING_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAA';
const OTHER_ID = '01BRZ3NDEKTSV4RRFFQ69G5FAB';
const safeStorage: SafeStorageLike = {
  isEncryptionAvailable: () => true,
  encryptString: (value) => Buffer.from(value),
  decryptString: (value) => value.toString(),
};

function fixture(t: TestContext): { root: string; missing: string; registry: LibraryRegistryRuntime } {
  const root = mkdtempSync(join(tmpdir(), 'overlook-startup-recovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const missing = join(root, 'missing.overlooklibrary');
  const registry = new LibraryRegistryRuntime({ userDataDir: () => root });
  registry.getRegistry().register({
    id: MISSING_ID,
    name: 'Offline library',
    path: missing,
    createdAt: '2020-01-01T00:00:00.000Z',
    lastOpenedAt: '2020-01-01T00:00:00.000Z',
  });
  return { root, missing, registry };
}

function diskLibrary(directory: string, id = OTHER_ID): void {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'library.db'), 'existing encrypted database bytes');
  writeFileSync(join(directory, 'library-id'), id);
}

function options(registry: LibraryRegistryRuntime, overrides: Partial<StartupLibraryRecoveryOptions> = {}): StartupLibraryRecoveryOptions {
  return {
    registry,
    choose: () => Promise.resolve('quit'),
    pickDirectory: () => Promise.resolve(null),
    pickCreateLocation: () => Promise.resolve(null),
    safeStorage: () => safeStorage,
    validate: () => undefined,
    open: (id) => {
      const refused = registry.probeSwitchTarget(id);
      return Promise.resolve(refused === null ? { ok: true, ...registry.select(id, null) } : { ok: false, ...refused });
    },
    registryFailure: (message) => assert.fail(message),
    ...overrides,
  };
}

for (const registered of [false, true]) {
  test(`unavailable startup opens an ${registered ? 'already registered' : 'unregistered'} existing library without replacing the missing library (#1583)`, async (t) => {
    const { root, missing, registry } = fixture(t);
    const target = join(root, 'other');
    diskLibrary(target);
    if (registered) registry.addExisting(target, null);
    let choices = 0;
    assert.equal(
      await recoverStartupLibrary(
        options(registry, {
          choose: ({ name }) => {
            assert.equal(name, 'Offline library');
            choices += 1;
            assert.equal(choices, 1);
            return Promise.resolve('open');
          },
          pickDirectory: () => Promise.resolve(target),
        }),
      ),
      true,
    );
    assert.equal(choices, 1);
    assert.equal(registry.dataDir(), target);
    assert.equal(registry.getRegistry().get(MISSING_ID)?.path, missing);
    assert.equal(existsSync(missing), false);
    assert.equal(readFileSync(join(target, 'library.db'), 'utf8'), 'existing encrypted database bytes');
    assert.equal(existsSync(join(target, 'master.key')), false, 'the chooser does not open keys or content');
    assert.equal(new LibraryRegistryRuntime({ userDataDir: () => root }).dataDir(), target, 'explicit selection survives restart');
  });
}

test('create provisions a separate encrypted library and preserves the unavailable entry (#1583)', async (t) => {
  const { root, missing, registry } = fixture(t);
  const target = join(root, 'New library.overlooklibrary');
  let choices = 0;
  assert.equal(
    await recoverStartupLibrary(
      options(registry, {
        choose: () => {
          choices += 1;
          assert.equal(choices, 1);
          return Promise.resolve('create');
        },
        pickCreateLocation: () => Promise.resolve(target),
      }),
    ),
    true,
  );
  assert.equal(registry.dataDir(), target);
  assert.notEqual(registry.resolveActive().id, MISSING_ID);
  assert.ok(statSync(join(target, 'library.db')).size > 0);
  assert.ok(existsSync(join(target, 'master.key')));
  assert.equal(registry.getRegistry().get(MISSING_ID)?.path, missing);
  assert.equal(existsSync(missing), false);
  assert.equal(new LibraryRegistryRuntime({ userDataDir: () => root }).dataDir(), target);
});

test('retry accepts a reconnected library without rewriting the registry or creating keys (#1583)', async (t) => {
  const { missing, registry } = fixture(t);
  const before = registry.getRegistry().get(MISSING_ID);
  assert.equal(
    await recoverStartupLibrary(
      options(registry, {
        choose: () => {
          diskLibrary(missing, MISSING_ID);
          return Promise.resolve('retry');
        },
      }),
    ),
    true,
  );
  assert.deepEqual(registry.getRegistry().get(MISSING_ID), before);
  assert.equal(registry.resolveActive().id, MISSING_ID);
  assert.equal(existsSync(join(missing, 'master.key')), false);
});

test('cancelled pickers, invalid targets, registered create destinations and foreign locks stay in recovery until explicit Quit (#1583)', async (t) => {
  const { root, missing, registry } = fixture(t);
  const target = join(root, 'other');
  diskLibrary(target);
  const actions: StartupLibraryAction[] = ['open', 'create', 'open', 'create', 'open', 'quit'];
  const directories = [null, join(root, 'not-a-library'), target];
  const destinations = [null, missing];
  const failures: string[] = [];
  let encryptions = 0;
  const before = registry.getRegistry().get(MISSING_ID);
  assert.equal(
    await recoverStartupLibrary(
      options(registry, {
        choose: ({ message }) => {
          failures.push(message);
          return Promise.resolve(actions.shift() ?? assert.fail('unexpected prompt'));
        },
        pickDirectory: () => Promise.resolve(directories.shift() ?? null),
        pickCreateLocation: () => Promise.resolve(destinations.shift() ?? null),
        safeStorage: () => ({
          ...safeStorage,
          encryptString: (value) => {
            encryptions += 1;
            return safeStorage.encryptString(value);
          },
        }),
        open: () => Promise.resolve({ ok: false, reason: 'locked-elsewhere', host: 'Other computer' }),
      }),
    ),
    false,
  );
  assert.equal(actions.length, 0, 'neither cancellation nor errors exit the loop');
  assert.ok(failures.some((message) => message.includes('already registered')));
  assert.match(failures.at(-1) ?? '', /Other computer/);
  assert.equal(encryptions, 0, 'a missing registered location is refused before key creation');
  assert.equal(existsSync(missing), false);
  assert.equal(registry.resolveActive().id, MISSING_ID);
  // Registering the chosen existing library is allowed, but never removes or selects the missing one.
  assert.deepEqual(registry.getRegistry().get(MISSING_ID), before);
});

for (const shape of ['absent', 'empty', 'directory'] as const) {
  test(`a registered ${shape} database offers recovery rather than fresh onboarding (#1583)`, async (t) => {
    const { missing, registry } = fixture(t);
    mkdirSync(missing);
    if (shape === 'empty') writeFileSync(join(missing, 'library.db'), '');
    if (shape === 'directory') mkdirSync(join(missing, 'library.db'));
    let prompted = false;
    assert.equal(
      await recoverStartupLibrary(
        options(registry, {
          choose: () => {
            prompted = true;
            return Promise.resolve('quit');
          },
        }),
      ),
      false,
    );
    assert.equal(prompted, true);
    assert.equal(existsSync(join(missing, 'master.key')), false);
  });
}

test('fresh profiles stay pristine and interrupted activation is recovered before availability classification (#1583)', async (t) => {
  const { root, missing, registry } = fixture(t);
  const pristine = new LibraryRegistryRuntime({ userDataDir: () => join(root, 'pristine') });
  const noPrompt = () => Promise.reject(new Error('unexpected recovery chooser'));
  assert.equal(await recoverStartupLibrary(options(pristine, { choose: noPrompt })), true);
  assert.equal(existsSync(join(root, 'pristine')), false);
  diskLibrary(missing, MISSING_ID);
  renameSync(missing, `${missing}.restore-previous`);
  assert.equal(await recoverStartupLibrary(options(registry, { choose: noPrompt })), true);
  assert.equal(existsSync(missing), true);
  assert.equal(existsSync(`${missing}.restore-previous`), false);
});

test('damaged registry stays fail-closed and byte-for-byte untouched (#1583)', async (t) => {
  const { root, registry } = fixture(t);
  writeFileSync(registry.registryPath(), '{damaged');
  const fresh = new LibraryRegistryRuntime({ userDataDir: () => root });
  let error = '';
  assert.equal(
    await recoverStartupLibrary(
      options(fresh, {
        choose: () => Promise.reject(new Error('a damaged registry cannot authorize another library')),
        registryFailure: (message) => {
          error = message;
        },
      }),
    ),
    false,
  );
  assert.ok(error.includes('Overlook will not overwrite'));
  assert.equal(readFileSync(registry.registryPath(), 'utf8'), '{damaged');
});

test('a failed switch that already selected its target stays in recovery through picker cancellation (#1583)', async (t) => {
  const { root, registry } = fixture(t);
  const target = join(root, 'other');
  diskLibrary(target);
  const actions: StartupLibraryAction[] = ['open', 'open', 'quit'];
  const paths = [target, null];
  const messages: string[] = [];
  assert.equal(
    await recoverStartupLibrary(
      options(registry, {
        choose: ({ message }) => {
          messages.push(message);
          return Promise.resolve(actions.shift() ?? assert.fail('unexpected prompt'));
        },
        pickDirectory: () => Promise.resolve(paths.shift() ?? null),
        open: (id) => {
          registry.select(id, null);
          return Promise.reject(new Error('Activation failed'));
        },
      }),
    ),
    false,
  );
  assert.deepEqual(messages.slice(1), ['Activation failed', 'Activation failed']);
  assert.equal(actions.length, 0);
});

test('opening a moved package reuses the document router and leaves its app-lock record untouched (#1583)', async (t) => {
  const { root, missing, registry } = fixture(t);
  const target = join(root, 'moved.overlooklibrary');
  diskLibrary(target, MISSING_ID);
  writeFileSync(join(target, 'app-lock.json'), 'sealed custody record');
  let choices = 0;
  assert.equal(
    await recoverStartupLibrary(
      options(registry, {
        choose: () => {
          choices += 1;
          assert.equal(choices, 1);
          return Promise.resolve('open');
        },
        pickDirectory: () => Promise.resolve(target),
      }),
    ),
    true,
  );
  assert.equal(registry.dataDir(), target);
  assert.equal(registry.resolveActive().id, MISSING_ID);
  assert.equal(readFileSync(join(target, 'app-lock.json'), 'utf8'), 'sealed custody record');
  assert.equal(existsSync(missing), false);
});

test('Create refuses a missing registered package reached through an aliased parent before minting keys (#1583)', (t) => {
  const { root, missing, registry } = fixture(t);
  const alias = join(root, 'alias');
  symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    const before = readFileSync(registry.registryPath());
    let encrypted = false;
    assert.throws(
      () =>
        registry.create({
          name: 'Replacement',
          path: join(alias, 'missing.overlooklibrary'),
          safeStorage: {
            ...safeStorage,
            encryptString: () => {
              encrypted = true;
              throw new Error('must not mint');
            },
          },
        }),
      /already registered/,
    );
    assert.equal(encrypted, false);
    assert.equal(existsSync(missing), false);
    assert.deepEqual(readFileSync(registry.registryPath()), before);
  } finally {
    // Unlink the self-referencing junction before recursive fixture cleanup on Windows.
    unlinkSync(alias);
  }
});

test('Escape/window dismissal retries while an explicit Quit response exits (#1583)', async () => {
  const failure = { name: 'Offline', message: 'Unavailable' };
  assert.equal(await chooseStartupLibraryAction(failure, (prompt) => Promise.resolve({ response: prompt.cancelId ?? -1 })), 'retry');
  assert.equal(
    await chooseStartupLibraryAction(failure, (prompt) => Promise.resolve({ response: prompt.buttons?.indexOf('Quit') ?? -1 })),
    'quit',
  );
  assert.equal(await chooseStartupLibraryAction(failure, () => Promise.resolve({ response: -1 })), 'retry');
});
