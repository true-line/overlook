import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { unlink, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';

import { BlobStore } from '../../src/main/blobs/blob-store.js';
import { HeldKeyJournalStore, type HeldKeyJournal } from '../../src/main/crypto/held-key-journal.js';
import { recoverHeldKeyMigrations } from '../../src/main/crypto/held-key-startup.js';
import { heldKeyWorld, expectPresent } from './held-key-test-world.js';
import { CustodyAuthorityRepository } from '../../src/main/backup/custody-authority-repository.js';
import { BackupEngine, sidecarBackupDeps } from '../../src/main/backup/backup-engine.js';
import { MockProvider } from '../../src/main/backup/mock-provider.js';
import { ProviderError } from '../../src/main/backup/provider.js';
import { SyncLedger } from '../../src/main/backup/sync-ledger.js';
import { createBackupClaimDeps } from '../../src/main/db/backup-claims.js';
import { KeyStore } from '../../src/main/crypto/keystore.js';
import { KeyringService } from '../../src/main/crypto/keyring-service.js';
import { registerHeldKeyHandlers } from '../../src/main/crypto/held-key-ipc.js';
import { channels } from '../../src/shared/ipc/channels.js';
import { fakeRegistrar, INVALID_REQUEST } from '../ipc/fake-registrar.js';
import { parseBackupManifest } from '../../src/main/backup/backup-manifest.js';
import { HeldKeyMigrationRepository } from '../../src/main/db/held-key-migration-repository.js';
import { HeldKeyEnvelopeMigration } from '../../src/main/crypto/held-key-envelope-migration.js';
import { HeldKeyRuntime } from '../../src/main/crypto/held-key-runtime.js';
import { heldKeyAdmission } from '../../src/main/crypto/held-key-admission.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { KeyringRepository } from '../../src/main/db/keyring-repository.js';
import { PhotosRepository } from '../../src/main/db/photos-repository.js';
import { SidecarRepository } from '../../src/main/db/sidecar-repository.js';
import { run, queryGet } from '../../src/main/db/sql.js';
import type { PhotoInsert } from '../../src/shared/library/types.js';
import { heldKeyMigrationStateSchema, type HeldKeyMigrationState } from '../../src/shared/keyring/migration.js';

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
  let db = openLibraryDatabase({ path: join(w.dir, 'library.db'), dbKey: expectPresent(store.resolver()(1)) });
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
  const original = expectPresent(w.objects.find((object) => object.kind === 'original'));
  const photo = (id: string): PhotoInsert => ({
    id,
    fileName: `${id}.jpg`,
    fileKind: 'jpeg',
    width: 20,
    height: 10,
    bytes: expectPresent(w.plaintext.get('original')).length,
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
  const companion = expectPresent(w.objects.find((object) => object.kind === 'sidecar'));
  for (const id of ['owner', 'variant'])
    new SidecarRepository(db).insert({
      photoId: id,
      ownerId: 'owner',
      role: 'xmp',
      fileName: 'private.xmp',
      contentHash: companion.address,
      bytes: expectPresent(w.plaintext.get('sidecar')).length,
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
      db = openLibraryDatabase({ path: join(w.dir, 'library.db'), dbKey: expectPresent(store.resolver()(1)) });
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
    assert.equal(w.runtime.start(expectPresent(plan.token)).status, 'running');
    assert.throws(() => heldKeyAdmission.idle(), /migrating/u);
    await w.runtime.drain();
    assert.equal(w.runtime.snapshot().status, 'complete', JSON.stringify(w.runtime.snapshot()));
    assert.equal(w.runtime.snapshot().migrated, 4);
    assert.equal(w.work(), 0);
    const photos = new PhotosRepository(w.db);
    for (const id of ['owner', 'variant']) {
      const photo = expectPresent(photos.get(id));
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
    assert.throws(() => w.runtime.start(expectPresent(plan.token)), /stale/u);
  } finally {
    await w.cleanup();
  }
});

test('plans refuse stale epochs, changed write keys, unsupported publication and offloaded source originals before mutation', async () => {
  const w = await fixture();
  try {
    const stale = w.runtime.preflight(w.source.id);
    w.epoch();
    assert.throws(() => w.runtime.start(expectPresent(stale.token)), /stale/u);
    const changed = w.runtime.preflight(w.source.id);
    w.currentStore.rotate();
    w.keyring.reconcile();
    assert.throws(() => w.runtime.start(expectPresent(changed.token)), /changed/u);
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
    const authority = new CustodyAuthorityRepository(w.db).create({
      providerId: 'pcloud',
      accountId: 'test-account',
      accountLabel: 'Test account',
      remoteRoot: 'test-library',
      createdAt: '2026-12-20T00:00:00Z',
    });
    run(w.db, "UPDATE sync_ledger SET custody_authority_id = ? WHERE photo_id = 'variant'", authority.id);
    const before = queryGet(w.db, "SELECT status, last_backup_at, custody_authority_id FROM sync_ledger WHERE photo_id = 'variant'");
    await unlink(w.blobs.migrationPath(expectPresent(w.objects.find((object) => object.kind === 'original'))));
    const plan = w.runtime.preflight(w.source.id);
    w.runtime.start(expectPresent(plan.token));
    await w.runtime.drain();
    assert.equal(w.runtime.snapshot().status, 'partial');
    assert.equal(w.runtime.snapshot().failed, 1);
    assert.equal(new PhotosRepository(w.db).get('owner')?.coverage, 'excluded');
    assert.equal(w.currentStore.hasKey(w.source.id), true);
    assert.deepEqual(
      queryGet(w.db, "SELECT status, last_backup_at, custody_authority_id FROM sync_ledger WHERE photo_id = 'variant'"),
      before,
    );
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
    w.runtime.start(expectPresent(plan.token));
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
    assert.throws(() => w.runtime.start(expectPresent(plan.token)), /stale/u);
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
    assert.throws(() => w.runtime.start(expectPresent(competing.token)), /stale/u);
    const status = await invoke(channels.heldKeyMigrationStatus.name, {});
    assert.equal(heldKeyMigrationStateSchema.parse(status).status, 'running');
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

test('authorized startup rolls back an unpublished catalog transition before opening ordinary content', async () => {
  const w = await fixture();
  const master = w.currentStore.masterKeyBytes();
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) => Buffer.from(text),
    decryptString: (bytes: Buffer) => bytes.toString(),
  };
  let reopened: KeyStore | undefined;
  try {
    const original = expectPresent(w.objects.find((object) => object.kind === 'original'));
    const path = w.blobs.migrationPath(original);
    const source = await readFile(path);
    const stage = new BlobStore({ dataDir: join(w.dir, 'interrupted-stage') });
    await stage.init();
    await stage.putOriginal(Readable.from([expectPresent(w.plaintext.get('original'))]), w.currentStore.currentKey(), original.ownerId);
    const target = await readFile(stage.migrationPath(original));
    const journal = new HeldKeyJournalStore(w.dir, 'library');
    const id = randomUUID();
    await journal.create(id);
    await writeFile(join(journal.directory(id), 'before'), source);
    const digest = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
    const record: HeldKeyJournal = {
      schema: 1,
      id,
      libraryId: 'library',
      object: original,
      source: w.source,
      target: { id: w.target.id, ...expectPresent(w.target.reference) },
      phase: 'published',
      sourceFingerprint: 'interrupted',
      verification: {
        sourceCiphertext: digest(source),
        targetCiphertext: digest(target),
        plaintext: original.address,
        bytes: expectPresent(w.plaintext.get('original')).length,
      },
    };
    await journal.save(record, w.currentStore.currentKey());
    await writeFile(path, target);
    w.db.close();
    w.currentStore.close();
    await recoverHeldKeyMigrations({ dataDir: w.dir, libraryId: 'library', safeStorage, master });
    heldKeyAdmission.content(w.dir);
    assert.deepEqual(await readFile(path), source);
    reopened = KeyStore.openWithMaster({ dataDir: w.dir, safeStorage }, master);
    const db = openLibraryDatabase({ path: join(w.dir, 'library.db'), dbKey: expectPresent(reopened.resolver()(1)) });
    try {
      assert.equal(new PhotosRepository(db).get('owner')?.keyId, w.source.id);
      assert.deepEqual(
        await buffer(w.blobs.getStream(original.address, reopened.resolver(), original.ownerId)),
        w.plaintext.get('original'),
      );
    } finally {
      db.close();
    }
    // Unauthenticated state cannot be interpreted as successful cleanup.
    await journal.create(id);
    await writeFile(join(journal.directory(id), 'journal.ovlk'), Buffer.from('malformed'));
    await assert.rejects(recoverHeldKeyMigrations({ dataDir: w.dir, libraryId: 'library', safeStorage, master }));
    assert.throws(() => heldKeyAdmission.content(w.dir), /recovery/u);
  } finally {
    reopened?.close();
    master.fill(0);
    await w.cleanup();
  }
});

test('bounded discovery crosses photo pages and migrates a shared original only once, including Trash', async () => {
  const w = await fixture();
  try {
    const photos = new PhotosRepository(w.db);
    const owner = expectPresent(photos.get('owner'));
    for (let index = 0; index < 65; index += 1) {
      const id = `sibling-${String(index).padStart(3, '0')}`;
      photos.insert({ ...owner, id, assetOwnerId: 'owner', derivativeKey: createHash('sha256').update(id).digest('hex') });
    }
    run(w.db, "UPDATE photos SET deleted_at = '2026-12-20T00:00:00Z' WHERE id = 'sibling-064'");
    const plan = w.runtime.preflight(w.source.id);
    w.runtime.start(expectPresent(plan.token));
    await w.runtime.drain();
    assert.equal(w.runtime.snapshot().status, 'complete', JSON.stringify(w.runtime.snapshot()));
    assert.equal(w.runtime.snapshot().migrated, 4, 'shared bytes are resealed once; absent optional caches are not counted');
    assert.equal(new KeyringRepository(w.db).usage(w.source.id).photos, 0);
    assert.equal(new PhotosRepository(w.db).get('sibling-064')?.keyId, w.target.id);
    assert.ok(new PhotosRepository(w.db).get('sibling-064')?.deletedAt);
  } finally {
    await w.cleanup();
  }
});

test('migrated previously backed-up Trash remains recoverable through failed backup and retry; never-backed Trash stays out', async () => {
  const w = await fixture();
  try {
    run(w.db, "UPDATE photos SET deleted_at = '2026-12-20T00:00:00Z' WHERE id = 'variant'");
    const plan = w.runtime.preflight(w.source.id);
    w.runtime.start(expectPresent(plan.token));
    await w.runtime.drain();
    assert.equal(w.runtime.snapshot().status, 'complete');
    const photos = new PhotosRepository(w.db);
    const migrated = expectPresent(photos.get('variant'));
    photos.insert({ ...migrated, id: 'never-backed-trash', derivativeKey: createHash('sha256').update('never-backed').digest('hex') });
    run(w.db, "UPDATE photos SET deleted_at = '2026-12-20T00:00:00Z' WHERE id = 'never-backed-trash'");
    assert.deepEqual(
      photos.dirtyPhotos().map((photo) => photo.id),
      ['variant'],
    );
    assert.equal(photos.pendingCount(), 1);
    assert.deepEqual(
      photos
        .manifestSnapshot()
        .photos.map((photo) => photo.id)
        .sort(),
      ['owner', 'variant'],
    );
    const ledger = new SyncLedger(w.db);
    const provider = new MockProvider({ rootDir: join(w.dir, 'remote') });
    const put = provider.put.bind(provider);
    let fail = true;
    provider.put = (path, bytes) => {
      if (fail && path.startsWith('blobs/')) {
        bytes.destroy();
        return Promise.reject(new ProviderError('injected failure', 'auth'));
      }
      return put(path, bytes);
    };
    const deps = {
      provider,
      ledger,
      dirtyPhotos: () => photos.dirtyPhotos(),
      encryptedStream: (hash: string) => w.blobs.getEncryptedStream(hash),
      sealManifest: (json: string) => Promise.resolve(Buffer.from(json)),
      sealRecoveryBootstrap: () => Buffer.from('recovery-bootstrap'),
      libraryId: () => '01JZZZZZZZZZZZZZZZZZZZZZZZ',
      manifestSnapshot: () => photos.manifestSnapshot(),
      ...sidecarBackupDeps(w.db, w.blobs),
      ...createBackupClaimDeps(w.db, w.blobs),
      settings: () => ({ throttlePercent: null, wifiOnly: false, autoBackupOnImport: false }),
      network: () => 'wifi' as const,
      events: { progress: () => undefined },
      now: () => Date.now(),
      sleep: () => Promise.resolve(),
      pendingCountChanged: () => undefined,
      pendingCount: () => photos.pendingCount(),
      syncStateChanged: () => undefined,
      audit: () => undefined,
      integrityScrub: () => Promise.resolve({ checked: 0, repaired: 0, unrecoverable: 0, cycleComplete: false }),
      recoveryGenerationHealthy: () => Promise.resolve(true),
    };
    assert.equal((await new BackupEngine(deps).run()).failed, 1);
    assert.deepEqual(
      photos.dirtyPhotos().map((photo) => photo.id),
      ['variant'],
    );
    assert.ok(photos.manifestSnapshot().photos.some((photo) => photo.id === 'variant'));
    fail = false;
    const result = await new BackupEngine(deps).run();
    assert.equal(result.uploaded, 1);
    assert.equal(result.manifestUploaded, true);
    assert.equal(photos.pendingCount(), 0);
    assert.equal(ledger.status('variant'), 'synced');
    assert.ok(photos.get('variant')?.deletedAt);
    const generations = await provider.list('manifest');
    const latest = expectPresent(generations.at(-1));
    const manifest: unknown = JSON.parse((await buffer(await provider.getStream(latest.path))).toString());
    const parsed = parseBackupManifest(manifest);
    assert.ok(parsed.restorable);
    assert.deepEqual(parsed.manifest.photos.map((photo) => photo.id).sort(), ['owner', 'variant']);
    assert.deepEqual(
      photos
        .manifestSnapshot()
        .photos.map((photo) => photo.id)
        .sort(),
      ['owner', 'variant'],
    );
    assert.equal(photos.get('owner')?.coverage, 'excluded');
  } finally {
    await w.cleanup();
  }
});

test('companion-only source custody refuses an offloaded original under another key without changing its ledger or bytes', async () => {
  const w = await fixture();
  try {
    const migrate = new HeldKeyEnvelopeMigration({ ...w.options, catalog: new HeldKeyMigrationRepository(w.db) });
    for (const object of w.objects.filter((object) => object.kind !== 'sidecar')) await migrate.migrate(object, w.source);
    run(w.db, 'DELETE FROM retained_photo_keys WHERE key_id = ?', w.source.id);
    assert.equal(new KeyringRepository(w.db).usage(w.source.id).photos, 0);
    assert.equal(new KeyringRepository(w.db).usage(w.source.id).sidecars, 2);
    run(w.db, "UPDATE sync_ledger SET status = 'offloaded' WHERE photo_id = 'variant'");
    const before = queryGet(w.db, "SELECT * FROM sync_ledger WHERE photo_id = 'variant'");
    const companion = expectPresent(w.objects.find((object) => object.kind === 'sidecar'));
    const ciphertext = await readFile(w.blobs.migrationPath(companion));
    const plan = w.runtime.preflight(w.source.id);
    assert.equal(plan.allowed, false);
    assert.equal(plan.reason, 'originals-not-local');
    assert.equal(plan.token, null);
    assert.deepEqual(queryGet(w.db, "SELECT * FROM sync_ledger WHERE photo_id = 'variant'"), before);
    assert.deepEqual(await readFile(w.blobs.migrationPath(companion)), ciphertext);
  } finally {
    await w.cleanup();
  }
});

test('explicit local-only custody permits migration with a mutable selected provider while retaining exclusion', async () => {
  const w = await fixture();
  try {
    w.provider('mock');
    assert.equal(w.runtime.preflight(w.source.id).reason, 'provider-versioning');
    run(w.db, "UPDATE sync_ledger SET coverage = 'excluded', status = 'local', last_backup_at = NULL, dirty = 0");
    const plan = w.runtime.preflight(w.source.id);
    assert.equal(plan.allowed, true);
    w.runtime.start(expectPresent(plan.token));
    await w.runtime.drain();
    assert.equal(w.runtime.snapshot().status, 'complete');
    const photos = new PhotosRepository(w.db);
    assert.equal(photos.get('owner')?.coverage, 'excluded');
    assert.equal(photos.get('variant')?.coverage, 'excluded');
    assert.deepEqual(photos.dirtyPhotos(), []);
  } finally {
    await w.cleanup();
  }
});

test('companion-only migration preserves an unchanged original authority and queues previously backed-up Trash', async () => {
  const w = await fixture();
  try {
    const migrate = new HeldKeyEnvelopeMigration({ ...w.options, catalog: new HeldKeyMigrationRepository(w.db) });
    for (const object of w.objects.filter((object) => object.kind !== 'sidecar')) await migrate.migrate(object, w.source);
    run(w.db, 'DELETE FROM retained_photo_keys WHERE key_id = ?', w.source.id);
    const authority = new CustodyAuthorityRepository(w.db).create({
      providerId: 'pcloud',
      accountId: 'test-account',
      accountLabel: 'Test account',
      remoteRoot: 'test-library',
      createdAt: '2026-12-20T00:00:00Z',
    });
    run(w.db, "UPDATE sync_ledger SET status = 'synced', dirty = 0, custody_authority_id = ? WHERE photo_id = 'variant'", authority.id);
    run(w.db, "UPDATE photos SET deleted_at = '2026-12-20T00:00:00Z' WHERE id = 'variant'");
    const before = queryGet(w.db, "SELECT status, last_backup_at, custody_authority_id FROM sync_ledger WHERE photo_id = 'variant'");
    const original = expectPresent(w.objects.find((object) => object.kind === 'original'));
    const ciphertext = await readFile(w.blobs.migrationPath(original));
    const plan = w.runtime.preflight(w.source.id);
    w.runtime.start(expectPresent(plan.token));
    await w.runtime.drain();
    assert.equal(w.runtime.snapshot().status, 'complete');
    assert.equal(w.runtime.snapshot().migrated, 1);
    assert.deepEqual(
      queryGet(w.db, "SELECT status, last_backup_at, custody_authority_id FROM sync_ledger WHERE photo_id = 'variant'"),
      before,
    );
    assert.deepEqual(await readFile(w.blobs.migrationPath(original)), ciphertext);
    const photos = new PhotosRepository(w.db);
    assert.deepEqual(
      photos.dirtyPhotos().map((photo) => photo.id),
      ['variant'],
    );
    assert.equal(photos.pendingCount(), 1);
    assert.ok(photos.manifestSnapshot().photos.some((photo) => photo.id === 'variant'));
  } finally {
    await w.cleanup();
  }
});

test('a library source key cannot migrate an item-key owner through a retained derivative even before scoped metadata exists', async () => {
  const w = await fixture();
  try {
    run(
      w.db,
      `INSERT INTO keys(id, wrapped_key, created_at, key_ref, version, kind, origin, material_present)
      VALUES (4, 'unavailable', '2026-12-20T00:00:00Z', '44444444444444444444444444444444', 1, 'item', 'imported', 0)`,
    );
    const owner = expectPresent(new PhotosRepository(w.db).get('owner'));
    new PhotosRepository(w.db).insert({
      ...owner,
      id: 'scoped-owner',
      contentHash: 'f'.repeat(64),
      derivativeKey: 'e'.repeat(64),
      assetOwnerId: null,
      keyId: 4,
    });
    run(w.db, "INSERT INTO retained_photo_keys(photo_id, key_id) VALUES ('scoped-owner', ?)", w.source.id);
    const original = expectPresent(w.objects.find((object) => object.kind === 'original'));
    const before = await readFile(w.blobs.migrationPath(original));
    const plan = w.runtime.preflight(w.source.id);
    assert.equal(plan.allowed, false);
    assert.equal(plan.reason, 'unsupported-domain');
    assert.equal(plan.token, null);
    assert.deepEqual(await readFile(w.blobs.migrationPath(original)), before);
  } finally {
    await w.cleanup();
  }
});
