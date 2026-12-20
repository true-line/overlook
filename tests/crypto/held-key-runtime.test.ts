import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';

import { heldKeyWorld } from './held-key-test-world.js';
import { KeyStore } from '../../src/main/crypto/keystore.js';
import { KeyringService } from '../../src/main/crypto/keyring-service.js';
import { registerHeldKeyHandlers } from '../../src/main/crypto/held-key-ipc.js';
import { channels } from '../../src/shared/ipc/channels.js';
import { fakeRegistrar, INVALID_REQUEST } from '../ipc/fake-registrar.js';
import { HeldKeyRuntime } from '../../src/main/crypto/held-key-runtime.js';
import { heldKeyAdmission } from '../../src/main/crypto/held-key-admission.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { KeyringRepository } from '../../src/main/db/keyring-repository.js';
import { PhotosRepository } from '../../src/main/db/photos-repository.js';
import { SidecarRepository } from '../../src/main/db/sidecar-repository.js';
import { run, queryGet } from '../../src/main/db/sql.js';
import type { PhotoInsert } from '../../src/shared/library/types.js';
import type { HeldKeyMigrationState } from '../../src/shared/keyring/migration.js';

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

async function fixture() {
  const w = await heldKeyWorld();
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString(),
  };
  let store = w.store;
  let db = openLibraryDatabase({ path: join(w.dir, 'library.db'), dbKey: store.resolver()(1)! });
  const keyring = new KeyringService({
    keyStore: () => store,
    repo: () => new KeyringRepository(db),
    now: () => new Date().toISOString(),
    readKeyFile: () => Promise.reject(new Error('unused')),
    writeFile: () => Promise.resolve(),
    pickExportDestination: () => Promise.resolve(null),
    pickImportSource: () => Promise.resolve(null),
    probe: () => Promise.resolve(true),
    custodyChanged: () => undefined,
    audit: () => undefined,
  });
  keyring.reconcile();
  const original = w.objects.find((object) => object.kind === 'original')!;
  const photo = (id: string): PhotoInsert => ({
    id,
    fileName: `${id}.jpg`,
    fileKind: 'jpeg',
    width: 20,
    height: 10,
    bytes: w.plaintext.get('original')!.length,
    contentHash: original.address,
    keyId: w.source.id,
    camera: 'private camera',
    lens: null,
    iso: null,
    aperture: null,
    shutter: null,
    focalLength: null,
    takenAt: null,
    gpsLat: 12,
    gpsLon: 34,
    place: 'private place',
    importedAt: '2026-12-20T00:00:00Z',
    importSource: 'test',
  });
  const photos = new PhotosRepository(db);
  photos.insert(photo('owner'));
  const variantKey = createHash('sha256').update('independent variant derivative').digest('hex');
  photos.insert({ ...photo('variant'), assetOwnerId: 'owner', variantSourceId: 'owner', derivativeKey: variantKey });
  for (const size of ['thumb', 'mid'] as const)
    await w.blobs.putThumb(Readable.from([Buffer.from('independent')]), store.currentKey(), 'variant', variantKey, size);
  run(db, 'INSERT INTO retained_photo_keys(photo_id, key_id) VALUES (?, ?)', 'variant', w.target.id);
  const companion = w.objects.find((object) => object.kind === 'sidecar')!;
  for (const id of ['owner', 'variant'])
    new SidecarRepository(db).insert({
      photoId: id,
      ownerId: 'owner',
      role: 'xmp',
      fileName: 'private.xmp',
      contentHash: companion.address,
      bytes: w.plaintext.get('sidecar')!.length,
      keyId: w.source.id,
      importedAt: '2026-12-20T00:00:00Z',
    });
  run(db, "UPDATE sync_ledger SET status = 'synced', dirty = 0, last_backup_at = '2026-12-19T00:00:00Z'");
  run(db, "UPDATE sync_ledger SET coverage = 'excluded', coverage_origin = 'user' WHERE photo_id = 'owner'");
  let epoch = 1,
    libraryId = 'library',
    unlocked = true,
    provider = 'pcloud',
    work = 0;
  let beforeClose: (() => Promise<void>) | undefined;
  const states: HeldKeyMigrationState[] = [];
  const audit: string[] = [];
  const runtime = new HeldKeyRuntime({
    parts: () => ({ db, keyStore: store }),
    keyring: () => keyring,
    dataDir: () => w.dir,
    libraryId: () => libraryId,
    epoch: () => epoch,
    unlocked: () => unlocked,
    safeStorage: () => safeStorage,
    busy: () => work > 0,
    providerId: () => provider,
    quiesce: async () => {
      await beforeClose?.();
      db.close();
      store.close();
    },
    reopen: (master) => {
      store = KeyStore.openWithMaster({ dataDir: w.dir, safeStorage }, master);
      db = openLibraryDatabase({ path: join(w.dir, 'library.db'), dbKey: store.resolver()(1)! });
    },
    workChanged: (delta) => {
      work += delta;
    },
    changed: () => undefined,
    progress: (state) => states.push(state),
    audit: (line) => audit.push(line),
  });
  return {
    ...w,
    runtime,
    states,
    audit,
    keyring,
    get db() {
      return db;
    },
    get currentStore() {
      return store;
    },
    epoch: () => {
      epoch += 1;
    },
    switchLibrary: () => {
      libraryId = 'another-library';
      epoch += 1;
    },
    lock: () => {
      unlocked = false;
      epoch += 1;
    },
    provider: (id: string) => {
      provider = id;
    },
    stallClose: (callback: () => Promise<void>) => {
      beforeClose = callback;
    },
    work: () => work,
    cleanup: async () => {
      runtime.cancel();
      await runtime.drain();
      if (db.open) db.close();
      store.close();
      heldKeyAdmission.recovery(w.dir, false);
      await w.close();
    },
  };
}

test('runtime migrates shared originals and companions, keeps variant bytes/metadata and backup exclusion, then permits old-key removal', async () => {
  const w = await fixture();
  try {
    const plan = w.runtime.preflight(w.source.id);
    assert.equal(plan.allowed, true);
    assert.equal(w.runtime.start(plan.token!).status, 'running');
    assert.throws(() => heldKeyAdmission.idle(), /migrating/u);
    await w.runtime.drain();
    assert.equal(w.runtime.snapshot().status, 'complete', JSON.stringify(w.runtime.snapshot()));
    assert.equal(w.runtime.snapshot().migrated, 4);
    assert.equal(w.work(), 0);
    const photos = new PhotosRepository(w.db);
    for (const id of ['owner', 'variant']) {
      const photo = photos.get(id)!;
      assert.equal(photo.keyId, w.target.id);
      assert.equal(photo.locked, false);
      assert.equal(photo.place, 'private place');
      assert.equal(photo.gpsLat, 12);
      assert.deepEqual(await buffer(w.blobs.getStream(photo.contentHash, w.currentStore.resolver(), 'owner')), w.plaintext.get('original'));
    }
    assert.equal(photos.get('owner')?.coverage, 'excluded');
    assert.equal(queryGet<{ status: string }>(w.db, "SELECT status FROM sync_ledger WHERE photo_id = 'variant'")?.status, 'local');
    assert.equal(new KeyringRepository(w.db).usage(w.source.id).photos, 0);
    assert.equal(new KeyringRepository(w.db).usage(w.source.id).sidecars, 0);
    assert.equal(w.keyring.remove(w.source.id).removed, true);
    assert.equal(photos.get('variant')?.locked, false);
    assert.ok(w.audit.some((line) => line.includes('KEYRING-MIGRATE')));
    assert.ok(w.audit.every((line) => !line.includes('private')));
    assert.throws(() => w.runtime.start(plan.token!), /stale/u);
  } finally {
    await w.cleanup();
  }
});

test('plans refuse stale epochs, changed write keys, unsupported publication and offloaded source originals before mutation', async () => {
  const w = await fixture();
  try {
    const stale = w.runtime.preflight(w.source.id);
    w.epoch();
    assert.throws(() => w.runtime.start(stale.token!), /stale/u);
    const changed = w.runtime.preflight(w.source.id);
    w.currentStore.rotate();
    w.keyring.reconcile();
    assert.throws(() => w.runtime.start(changed.token!), /changed/u);
    w.provider('google-drive');
    assert.equal(w.runtime.preflight(w.source.id).reason, 'provider-versioning');
    w.provider('pcloud');
    run(w.db, "UPDATE sync_ledger SET status = 'offloaded' WHERE photo_id = 'variant'");
    assert.equal(w.runtime.preflight(w.source.id).reason, 'originals-not-local');
    assert.equal(new PhotosRepository(w.db).get('owner')?.keyId, w.source.id);
  } finally {
    await w.cleanup();
  }
});

test('a missing original yields partial completion without deleting keys or changing exclusion', async () => {
  const w = await fixture();
  try {
    await unlink(w.blobs.migrationPath(w.objects.find((object) => object.kind === 'original')!));
    const plan = w.runtime.preflight(w.source.id);
    w.runtime.start(plan.token!);
    await w.runtime.drain();
    assert.equal(w.runtime.snapshot().status, 'partial');
    assert.equal(w.runtime.snapshot().failed, 1);
    assert.equal(new PhotosRepository(w.db).get('owner')?.coverage, 'excluded');
    assert.equal(w.currentStore.hasKey(w.source.id), true);
  } finally {
    await w.cleanup();
  }
});

test('lock cancels and drains quiescence without reopening a library or exposing old-library progress', async () => {
  const w = await fixture();
  const entered = latch(),
    release = latch();
  try {
    w.stallClose(async () => {
      entered.resolve();
      await release.promise;
    });
    const plan = w.runtime.preflight(w.source.id);
    w.runtime.start(plan.token!);
    await entered.promise;
    w.lock();
    const drain = heldKeyAdmission.close('lock');
    release.resolve();
    await drain;
    assert.equal(w.runtime.snapshot().status, 'cancelled');
    assert.equal(w.db.open, false);
    assert.equal(w.work(), 0);
    w.switchLibrary();
    assert.equal(w.runtime.snapshot().status, 'idle');
    assert.throws(() => w.runtime.start(plan.token!), /stale/u);
  } finally {
    release.resolve();
    await w.cleanup();
  }
});

test('typed IPC rejects forged authority, prevents concurrent starts, and keeps cancel/status usable while fenced', async () => {
  const w = await fixture();
  const entered = latch(),
    release = latch();
  const { registrar, invoke } = fakeRegistrar();
  let locked = false;
  registerHeldKeyHandlers(
    w.runtime,
    () => {
      if (locked) throw new Error('locked');
    },
    registrar,
  );
  try {
    assert.deepEqual(await invoke(channels.heldKeyMigrationStart.name, { sourceId: 2, targetId: 3 }), INVALID_REQUEST);
    assert.deepEqual(
      await invoke(channels.heldKeyMigrationStart.name, { token: '00000000-0000-4000-8000-000000000000', targetId: 3 }),
      INVALID_REQUEST,
    );
    assert.deepEqual(await invoke(channels.heldKeyMigrationStart.name, { token: '00000000-0000-4000-8000-000000000000' }), {
      __overlookIpcFailure: true,
      error: { code: 'IPC_HANDLER_FAILED' },
    });
    const plan = w.runtime.preflight(w.source.id);
    const competing = w.runtime.preflight(w.source.id);
    w.stallClose(async () => {
      entered.resolve();
      await release.promise;
    });
    await invoke(channels.heldKeyMigrationStart.name, { token: plan.token });
    await entered.promise;
    assert.equal(w.runtime.preflight(w.source.id).reason, 'busy');
    assert.throws(() => w.runtime.start(competing.token!), /stale/u);
    const status = await invoke(channels.heldKeyMigrationStatus.name, {});
    assert.equal((status as HeldKeyMigrationState).status, 'running');
    await invoke(channels.heldKeyMigrationCancel.name, {});
    release.resolve();
    await w.runtime.drain();
    assert.equal(w.runtime.snapshot().status, 'cancelled');
    locked = true;
    assert.deepEqual(await invoke(channels.heldKeyMigrationStatus.name, {}), {
      __overlookIpcFailure: true,
      error: { code: 'IPC_HANDLER_FAILED' },
    });
  } finally {
    release.resolve();
    await w.cleanup();
  }
});
