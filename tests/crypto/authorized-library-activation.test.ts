import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AuthorizedLibraryActivation } from '../../src/main/crypto/authorized-library-activation.js';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { LibraryLockSlot } from '../../src/main/library/library-lock-slot.js';
import { LibraryLockError, readLockHolder } from '../../src/main/library/library-lock.js';
import { heldKeyAdmission } from '../../src/main/crypto/held-key-admission.js';
import { recoverHeldKeyMigrations } from '../../src/main/crypto/held-key-startup.js';
import { openHeldKeyLibrary } from '../../src/main/crypto/held-key-authorized-open.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { heldKeyWorld, expectPresent } from './held-key-test-world.js';

test('authorized activation borrows a copy only during activation and clears it on failure', () => {
  const master = Buffer.alloc(32, 7);
  let borrowed: Buffer | undefined;
  let unlocked = 0;
  const activation = new AuthorizedLibraryActivation(
    () => {
      unlocked += 1;
    },
    () => {
      borrowed = activation.key;
      assert.notEqual(borrowed, master);
      assert.deepEqual(borrowed, master);
      throw new Error('activation failed');
    },
  );
  activation.open();
  assert.equal(unlocked, 1);
  assert.equal(borrowed, undefined);
  assert.throws(() => activation.open(master), /activation failed/u);
  assert.equal(unlocked, 2);
  assert.equal(activation.key, undefined);
  assert.deepEqual(borrowed, Buffer.alloc(32));
  assert.deepEqual(master, Buffer.alloc(32, 7));
});

test('a second instance cannot inspect or recover a live migration journal; the acquired lock remains held through open', async () => {
  const w = await heldKeyWorld();
  const first = new LibraryLockSlot(() => w.dir, 'migration-owner');
  const second = new LibraryLockSlot(() => w.dir, 'startup-contender');
  const master = w.store.masterKeyBytes();
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) => Buffer.from(text),
    decryptString: (bytes: Buffer) => bytes.toString(),
  };
  try {
    openLibraryDatabase({ path: join(w.dir, 'library.db'), dbKey: expectPresent(w.store.resolver()(1)) }).close();
    first.claim();
    const id = randomUUID();
    await w.journal.create(id);
    await w.journal.save(
      {
        schema: 1,
        id,
        libraryId: 'library',
        source: w.source,
        target: { id: w.target.id, ...expectPresent(w.target.reference) },
        object: expectPresent(w.objects[0]),
        phase: 'copying',
        sourceFingerprint: 'live',
        verification: null,
      },
      w.target,
    );
    const stage = join(w.journal.directory(id), 'target');
    await writeFile(stage, Buffer.from('live incomplete ciphertext'));
    const journal = await readFile(join(w.journal.directory(id), 'journal.ovlk'));
    let opened = false;
    const open = (): void => {
      opened = true;
      heldKeyAdmission.content(w.dir);
      assert.notEqual(readLockHolder(w.dir, 'observer'), null);
      assert.equal(readLockHolder(w.dir, 'startup-contender'), null);
    };
    const options = { dataDir: w.dir, libraryId: 'library', safeStorage, claim: second.claim, open };
    await assert.rejects(openHeldKeyLibrary(options, master), LibraryLockError);
    assert.equal(opened, false);
    assert.deepEqual(await readFile(join(w.journal.directory(id), 'journal.ovlk')), journal);
    assert.equal((await readFile(stage)).toString(), 'live incomplete ciphertext');
    await first.close(() => Promise.resolve());
    const pending = openHeldKeyLibrary(options, master);
    assert.throws(() => heldKeyAdmission.content(w.dir), /recovery/u);
    await pending;
    assert.equal(opened, true);
    // Recovery and ordinary activation keep the same acquired lock.
    assert.throws(() => first.claim(), LibraryLockError);
  } finally {
    master.fill(0);
    await second.close(() => Promise.resolve());
    await first.close(() => Promise.resolve());
    await w.close();
  }
});

test('recovery stays fenced if private custody fails before the database opens', async () => {
  const w = await heldKeyWorld();
  const lock = new LibraryLockSlot(() => w.dir, 'recovery-owner');
  const master = w.store.masterKeyBytes();
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) => Buffer.from(text),
    decryptString: (bytes: Buffer) => bytes.toString(),
  };
  try {
    lock.claim();
    openLibraryDatabase({ path: join(w.dir, 'library.db'), dbKey: expectPresent(w.store.resolver()(1)) }).close();
    const id = randomUUID();
    await w.journal.create(id);
    await w.journal.save(
      {
        schema: 1,
        id,
        libraryId: 'library',
        source: w.source,
        target: { id: w.target.id, ...expectPresent(w.target.reference) },
        object: expectPresent(w.objects[0]),
        phase: 'copying',
        sourceFingerprint: 'interrupted',
        verification: null,
      },
      w.target,
    );
    const before = await readFile(join(w.journal.directory(id), 'journal.ovlk'));
    const options = { dataDir: w.dir, libraryId: 'library', safeStorage };
    await assert.rejects(recoverHeldKeyMigrations({ ...options, master: Buffer.alloc(32) }));
    assert.throws(() => heldKeyAdmission.content(w.dir), /recovery/u);
    assert.deepEqual(await readFile(join(w.journal.directory(id), 'journal.ovlk')), before);
    await recoverHeldKeyMigrations({ ...options, master });
    heldKeyAdmission.content(w.dir);
  } finally {
    master.fill(0);
    heldKeyAdmission.recovery(w.dir, false);
    await lock.close(() => Promise.resolve());
    await w.close();
  }
});

test('a virtual first-run directory defers its lock until ordinary activation creates the directory', async () => {
  const w = await heldKeyWorld();
  const dataDir = join(w.dir, 'not-created-yet');
  const lock = new LibraryLockSlot(() => dataDir, 'first-open');
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) => Buffer.from(text),
    decryptString: (bytes: Buffer) => bytes.toString(),
  };
  let opened = false;
  try {
    assert.equal(existsSync(dataDir), false);
    await openHeldKeyLibrary({
      dataDir,
      libraryId: 'virtual',
      safeStorage,
      claim: lock.claim,
      open: async () => {
        assert.equal(existsSync(dataDir), false, 'recovery must not create first-run custody');
        await mkdir(dataDir);
        lock.claim();
        opened = true;
      },
    });
    assert.equal(opened, true);
    assert.notEqual(readLockHolder(dataDir, 'observer'), null);
  } finally {
    await lock.close(() => Promise.resolve());
    await w.close();
  }
});
