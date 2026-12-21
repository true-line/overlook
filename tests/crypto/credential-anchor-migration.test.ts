import assert from 'node:assert/strict';
import type { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { AppLockController } from '../../src/main/crypto/app-lock-controller.js';
import { AppLockCredentialStore } from '../../src/main/crypto/app-lock-credentials.js';
import { OsCredentialAnchorStore } from '../../src/main/crypto/credential-anchor.js';
import { LibraryCredentialAnchorStore } from '../../src/main/crypto/library-credential-anchor.js';
import { writeLibraryId } from '../../src/main/library/library-id.js';
import { LibraryLockSlot } from '../../src/main/library/library-lock-slot.js';
import { OVERLOOK_APP_LOCK_ANCHOR_MIGRATION_SERVICE, OVERLOOK_APP_LOCK_ANCHOR_SERVICE } from '../../src/shared/app-identity.js';

const id = '01J40000000000000000000001';
const copyId = '01J40000000000000000000002';
const password = 'Fixture Password 4762!';
const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (value: string) => Buffer.from(value),
  decryptString: (value: Buffer) => value.toString('utf8'),
};

interface NativeOperation {
  readonly operation: string;
  readonly target: string;
}

function nativeStore() {
  const items = new Map<string, string>();
  const operations: NativeOperation[] = [];
  let ignore: (op: NativeOperation) => boolean = () => false;
  const spawn = ((_command: string, _args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
    const operation = options.env?.['OVERLOOK_ANCHOR_OPERATION'] ?? 'available';
    const target = options.env?.['OVERLOOK_ANCHOR_TARGET'] ?? '';
    const op = { operation, target };
    operations.push(op);
    if (!ignore(op)) {
      if (operation === 'write') items.set(target, options.env?.['OVERLOOK_ANCHOR_VALUE'] ?? '');
      if (operation === 'clear') items.delete(target);
    }
    const stdout = operation === 'read' ? (items.get(target) ?? '__OVERLOOK_CREDENTIAL_NOT_FOUND__') : '';
    return { pid: 1, output: [null, stdout, ''], stdout, stderr: '', status: 0, signal: null };
  }) as unknown as typeof spawnSync;
  return {
    items,
    operations,
    spawn,
    ignore: (predicate: (op: NativeOperation) => boolean) => {
      ignore = predicate;
    },
  };
}

async function fixture(t: TestContext, hardened = false) {
  const root = fs.mkdtempSync(join(tmpdir(), 'overlook-anchor-migration-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'library');
  writeLibraryId(dataDir, id);
  const masterKey = Buffer.alloc(32, 42);
  const native = nativeStore();
  const platform = { platform: 'win32', spawn: native.spawn } as const;
  const legacy = new OsCredentialAnchorStore({ dataDir, ...platform });
  const store = new AppLockCredentialStore({ dataDir, safeStorage, anchorStore: legacy });
  await store.configure({ libraryId: id, password, masterKey });
  if (hardened) assert.equal(await store.setAnchorPolicy(password, 'hardened'), true);
  const legacyTarget = `${OVERLOOK_APP_LOCK_ANCHOR_SERVICE}:${createHash('sha256').update(dataDir).digest('hex')}`;
  const scopedTarget = `${OVERLOOK_APP_LOCK_ANCHOR_SERVICE}:${id}`;
  const markerTarget = `${OVERLOOK_APP_LOCK_ANCHOR_MIGRATION_SERVICE}:${id}`;
  const open = (dir = dataDir) => {
    const lock = new LibraryLockSlot(() => dir, 'anchor-migration-fixture');
    const anchorStore = new LibraryCredentialAnchorStore({ dataDir: dir, ...platform, withMigrationLock: lock.withCredentialMigration });
    return new AppLockCredentialStore({ dataDir: dir, safeStorage, anchorStore });
  };
  return { root, dataDir, masterKey, native, legacyTarget, scopedTarget, markerTarget, open, platform };
}

test('ordinary controller unlock migrates an existing hardened anchor without accessing media', async (t) => {
  const world = await fixture(t, true);
  const media = join(world.dataDir, 'blobs');
  fs.mkdirSync(media);
  const encrypted = join(media, 'fixture.bin');
  fs.writeFileSync(encrypted, Buffer.from('opaque media fixture'));
  fs.utimesSync(encrypted, new Date('2006-05-03T00:00:00Z'), new Date('2006-05-03T00:00:00Z'));
  const mediaModifiedAt = fs.statSync(encrypted).mtimeMs;
  const original = fs.readFileSync(encrypted);
  const before = fs.readFileSync(join(world.dataDir, 'master.key'));
  const expectedAnchor = world.native.items.get(world.legacyTarget);
  const credentials = world.open();
  let opened = 0;
  const controller = new AppLockController({
    credentials,
    openAuthorized: (master) => {
      assert.deepEqual(master, world.masterKey);
      opened += 1;
    },
    closeAuthorized: () => Promise.resolve(),
  });

  assert.deepEqual(controller.snapshot(), { state: 'locked', libraryId: id });
  assert.deepEqual(await controller.unlock('incorrect password'), { ok: false, reason: 'wrong-password' });
  assert.equal(world.native.items.has(world.scopedTarget), false);

  const mediaReads: string[] = [];
  const observe = (value: unknown): void => {
    if (typeof value === 'string' && value.startsWith(media)) mediaReads.push(value);
  };
  const read = fs.readFileSync;
  const list = fs.readdirSync;
  t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => {
    observe(args[0]);
    return read(...args);
  });
  t.mock.method(fs, 'readdirSync', (...args: Parameters<typeof list>) => {
    observe(args[0]);
    return list(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await controller.unlock(password), { ok: true });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }

  assert.equal(opened, 1);
  assert.deepEqual(mediaReads, []);
  assert.equal(fs.statSync(encrypted).mtimeMs, mediaModifiedAt);
  assert.deepEqual(fs.readFileSync(encrypted), original);
  assert.deepEqual(fs.readFileSync(join(world.dataDir, 'master.key')), before);
  assert.equal(world.native.items.get(world.scopedTarget), expectedAnchor);
  assert.equal(world.native.items.has(world.legacyTarget), false);
  const committed = world.native.operations.findIndex((op) => op.operation === 'write' && op.target === world.markerTarget);
  const retired = world.native.operations.findIndex((op) => op.operation === 'clear' && op.target === world.legacyTarget);
  assert.ok(committed >= 0 && retired > committed);
  assert.ok(
    world.native.operations.slice(committed + 1, retired).some((op) => op.operation === 'read' && op.target === world.scopedTarget),
  );
  assert.ok(
    world.native.operations.slice(committed + 1, retired).some((op) => op.operation === 'read' && op.target === world.markerTarget),
  );
});

test('an unconfirmed scoped write retains the path anchor, then authenticated retry finishes the migration', async (t) => {
  const world = await fixture(t, true);
  const expected = world.native.items.get(world.legacyTarget);
  world.native.ignore(({ operation, target }) => operation === 'write' && target === world.markerTarget);
  assert.deepEqual(await world.open().unlock(password), { ok: false, reason: 'storage-unavailable' });
  assert.equal(world.native.items.get(world.legacyTarget), expected);
  world.native.ignore(() => false);
  const unlocked = await world.open().unlock(password);
  assert.ok(unlocked.ok);
  unlocked.masterKey.fill(0);
  assert.equal(world.native.items.has(world.legacyTarget), false);
  assert.equal(world.native.items.get(world.scopedTarget), expected);
});

test('authenticated native-key unlock can finish a committed migration and the anchor follows a move', async (t) => {
  const world = await fixture(t);
  const credentials = world.open();
  const released = await credentials.releaseUnlockKey(password);
  assert.ok(released.ok);
  assert.equal(world.native.items.has(world.scopedTarget), false);
  world.native.ignore(({ operation, target }) => operation === 'clear' && target === world.legacyTarget);
  try {
    const first = credentials.unlockWithKey(released.unlockKey);
    assert.ok(first.ok);
    first.masterKey.fill(0);
    assert.equal(world.native.items.has(world.legacyTarget), true);
    world.native.ignore(() => false);
    const retry = world.open().unlockWithKey(released.unlockKey);
    assert.ok(retry.ok);
    retry.masterKey.fill(0);
    assert.equal(world.native.items.has(world.legacyTarget), false);
    const moved = join(world.root, 'moved');
    fs.renameSync(world.dataDir, moved);
    const afterMove = world.open(moved).unlockWithKey(released.unlockKey);
    assert.ok(afterMove.ok);
    assert.deepEqual(afterMove.masterKey, world.masterKey);
    afterMove.masterKey.fill(0);
  } finally {
    released.unlockKey.fill(0);
  }
});

test('a detached identity remains recovery-required without transferring source custody', async (t) => {
  const world = await fixture(t);
  const expected = world.native.items.get(world.legacyTarget);
  writeLibraryId(world.dataDir, copyId);
  const detached = world.open();
  assert.deepEqual(detached.status(), { state: 'recovery-required', reason: 'anchor-mismatch' });
  assert.deepEqual(await detached.unlock(password), { ok: false, reason: 'recovery-required' });
  assert.equal(world.native.items.get(world.legacyTarget), expected);
  assert.equal(world.native.items.has(`${OVERLOOK_APP_LOCK_ANCHOR_SERVICE}:${copyId}`), false);
});

test('a committed migration retains hardened recovery when the native library anchor is lost', async (t) => {
  const world = await fixture(t, true);
  world.native.ignore(({ operation, target }) => operation === 'clear' && target === world.legacyTarget);
  const result = await world.open().unlock(password);
  assert.ok(result.ok);
  result.masterKey.fill(0);
  assert.equal(world.native.items.has(world.legacyTarget), true);
  assert.equal(world.native.items.has(world.markerTarget), true);

  world.native.items.delete(world.scopedTarget);
  const reopened = world.open();
  assert.deepEqual(reopened.status(), { state: 'recovery-required', reason: 'anchor-missing' });
  assert.deepEqual(await reopened.unlock(password), { ok: false, reason: 'recovery-required' });
  assert.equal(world.native.items.has(world.scopedTarget), false);
  assert.equal(world.native.items.has(world.legacyTarget), true);
});

test('a migrated library rotates and removes only its own OS custody', async (t) => {
  const world = await fixture(t);
  const credentials = world.open();
  const next = 'Rotated Fixture Password 5391!';
  assert.equal(await credentials.changePassword(password, next), true);
  assert.deepEqual(await credentials.unlock(password), { ok: false, reason: 'wrong-password' });
  const foreignTarget = `${OVERLOOK_APP_LOCK_ANCHOR_SERVICE}:${copyId}`;
  const foreign = JSON.stringify({ libraryId: copyId, generation: 2, recordHash: 'b'.repeat(64) });
  world.native.items.set(foreignTarget, foreign);

  assert.equal(await credentials.remove(next), true);
  assert.deepEqual(credentials.status(), { state: 'unconfigured' });
  assert.equal(world.native.items.has(world.scopedTarget), false);
  assert.equal(world.native.items.get(foreignTarget), foreign);
});

test('an unreadable scoped record blocks path fallback and remains unchanged after password authentication', async (t) => {
  const world = await fixture(t);
  world.native.items.set(world.scopedTarget, 'unreadable fixture');
  const legacy = world.native.items.get(world.legacyTarget);
  assert.deepEqual(await world.open().unlock(password), { ok: false, reason: 'storage-unavailable' });
  assert.equal(world.native.items.get(world.scopedTarget), 'unreadable fixture');
  assert.equal(world.native.items.get(world.legacyTarget), legacy);
});
