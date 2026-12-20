import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { test } from 'node:test';

import { KeyStore } from '../../src/main/crypto/keystore.js';
import { createKeyringService } from '../../src/main/crypto/keyring-factory.js';
import { ScopedMetadataService } from '../../src/main/crypto/scoped-metadata-service.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { KeyringRepository } from '../../src/main/db/keyring-repository.js';
import { PhotosRepository } from '../../src/main/db/photos-repository.js';
import { PhotoMetadataRepository } from '../../src/main/db/photo-metadata-repository.js';
import { ScopedMetadataRepository } from '../../src/main/db/scoped-metadata-repository.js';
import { queryGet, run } from '../../src/main/db/sql.js';
import { openLibraryBlobStore } from '../../src/main/library/library-blob-store.js';
import { createActivityFacade } from '../../src/main/activity/activity-publication.js';
import { HistoryService } from '../../src/main/history/history-service.js';
import { toggleFavoriteWithActivity, toggleFavoritesWithActivity } from '../../src/main/library/favorite-mutation-handler.js';
import { LibraryService } from '../../src/main/library/library-service.js';

function required<T>(value: T | undefined): T {
  assert.ok(value !== undefined);
  return value;
}

function photo(id: string) {
  return {
    id,
    fileName: `${id}.jpg`,
    fileKind: 'jpeg' as const,
    width: 1,
    height: 1,
    camera: null,
    lens: null,
    iso: null,
    aperture: null,
    shutter: null,
    focalLength: null,
    takenAt: null,
    gpsLat: null,
    gpsLon: null,
    place: null,
    importedAt: '2026-01-01T00:00:00Z',
    importSource: 'test',
    title: 'before',
    importedKeywords: ['Imported'],
  };
}

async function world() {
  const directory = await mkdtemp(join(tmpdir(), 'overlook-scoped-metadata-api-'));
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) => Buffer.from(text),
    decryptString: (bytes: Buffer) => bytes.toString(),
  };
  const keys = KeyStore.open({ dataDir: directory, safeStorage });
  const db = openLibraryDatabase({ path: join(directory, 'library.db'), dbKey: required(keys.resolver()(1)) });
  const { store: blobs, ready } = openLibraryBlobStore(db, directory);
  const keyring = createKeyringService({
    db,
    libraryId: 'library',
    keyStore: keys,
    blobStore: blobs,
    scopedRecovery: { dataDir: directory, ready },
    harnessEnv: () => undefined,
    invalidate: () => undefined,
    libraryChanged: () => undefined,
    pendingCountChanged: () => undefined,
    schedulePreviewRepair: () => undefined,
  });
  const events: string[][] = [];
  const library = new LibraryService(
    db,
    {
      libraryChanged: (ids) => {
        events.push([...ids]);
      },
      pendingCountChanged: () => undefined,
    },
    keyring.scoped,
  );
  await ready;
  const photos = new PhotosRepository(db);
  photos.insert({ ...photo('ordinary'), bytes: 3, contentHash: createHash('sha256').update('ordinary').digest('hex'), keyId: 1 });
  await keyring.scoped.createItem(photo('scoped'), Readable.from([Buffer.from('private original')]));
  // Existing user policy is the fixture; metadata edits must not change it.
  run(db, "UPDATE sync_ledger SET coverage = 'excluded' WHERE photo_id = 'scoped'");
  return {
    keys,
    db,
    keyring,
    library,
    photos,
    events,
    metadata: new ScopedMetadataRepository(db),
    registry: new KeyringRepository(db),
    ordinary: new PhotoMetadataRepository(db),
    close: async () => {
      await keyring.close();
      db.close();
      keys.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test('normal metadata API publishes sealed and ordinary edits together and reports unavailable custody', async (t) => {
  const w = await world();
  t.after(w.close);
  w.keys.forkForSync();
  w.keyring.reconcile();
  const result = await w.library.updateMetadata({ photoIds: ['scoped', 'ordinary'], title: 'edited', addTags: ['Travel'] });
  assert.equal(result.updated, 2);
  assert.equal(result.missing, 0);
  assert.equal(result.pendingCount, 1);
  assert.equal(w.events.length, 1);
  assert.deepEqual(new Set(result.photoIds), new Set(['scoped', 'ordinary']));
  assert.equal(w.photos.get('scoped')?.title, 'edited');
  assert.equal(queryGet<{ title: string | null }>(w.db, "SELECT user_title AS title FROM main.photos WHERE id = 'scoped'")?.title, null);
  assert.equal(queryGet<{ coverage: string }>(w.db, "SELECT coverage FROM sync_ledger WHERE photo_id = 'scoped'")?.coverage, 'excluded');
  const originalKeyId = required(w.photos.get('scoped')).keyId;
  const metadataKeyId = required(w.metadata.get('item', 'scoped')).keyId;
  assert.notEqual(originalKeyId, metadataKeyId);
  assert.equal((await w.library.manageTag({ operation: 'rename', source: 'Travel', target: 'Journey' })).updated, 2);
  assert.deepEqual(w.photos.get('scoped')?.tags, ['Imported', 'Journey']);
  const meta = required(w.registry.get(metadataKeyId)),
    metaBytes = required(w.keys.keyBytes(metadataKeyId));
  const original = required(w.registry.get(originalKeyId)),
    originalBytes = required(w.keys.keyBytes(originalKeyId));
  try {
    w.keys.removeKey(metadataKeyId);
    w.registry.setPresent(metadataKeyId, false);
    w.metadata.dropKey(metadataKeyId);
    assert.deepEqual(w.library.metadataSummary(['scoped', 'ordinary']).missing, 1);
    assert.equal((await w.library.updateMetadata({ photoIds: ['scoped', 'ordinary'], title: 'ordinary only' })).missing, 1);
    const managed = await w.library.manageTag({ operation: 'remove', source: 'Journey' });
    assert.equal(managed.updated, 1);
    assert.equal(managed.missing, 1);
    w.keys.removeKey(originalKeyId);
    w.registry.setPresent(originalKeyId, false);
    w.metadata.dropKey(originalKeyId);
    w.keys.importKey(metadataKeyId, metaBytes, { keyRef: meta.keyRef, version: meta.version, kind: meta.kind, origin: 'imported' });
    w.registry.setPresent(metadataKeyId, true);
    await w.keyring.refreshScopedKeys([metadataKeyId]);
    assert.equal(w.photos.get('scoped')?.locked, true);
    assert.equal(w.photos.get('scoped')?.title, null);
    w.keys.importKey(originalKeyId, originalBytes, {
      keyRef: original.keyRef,
      version: original.version,
      kind: original.kind,
      origin: 'imported',
    });
    w.registry.setPresent(originalKeyId, true);
    await w.keyring.refreshScopedKeys([originalKeyId]);
    assert.equal(w.photos.get('scoped')?.title, 'edited');
    assert.deepEqual(w.photos.get('scoped')?.tags, ['Imported', 'Journey']);
  } finally {
    metaBytes.fill(0);
    originalBytes.fill(0);
  }
});

function deferred() {
  let resolve!: () => void;
  return {
    promise: new Promise<void>((done) => {
      resolve = done;
    }),
    resolve: () => resolve(),
  };
}

for (const phase of ['ordinary', 'scoped', 'cancel'] as const) {
  test(`mixed metadata publication rejects ${phase} changes without a partial update`, async (t) => {
    const w = await world(),
      entered = deferred(),
      release = deferred();
    t.after(async () => {
      release.resolve();
      await w.close();
    });
    const before = required(w.metadata.get('item', 'scoped')).sealed;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- The original is explicitly rebound with apply(this, args) below.
    const prepare = ScopedMetadataService.prototype.preparePut;
    let first = true;
    t.mock.method(
      ScopedMetadataService.prototype,
      'preparePut',
      async function (this: ScopedMetadataService, ...args: Parameters<ScopedMetadataService['preparePut']>) {
        const publish = await prepare.apply(this, args);
        if (first) {
          first = false;
          entered.resolve();
          await release.promise;
        }
        return publish;
      },
    );
    const pending = w.library.updateMetadata({ photoIds: ['scoped', 'ordinary'], title: 'stale batch' });
    void pending.catch(() => undefined);
    await entered.promise;
    let closing: Promise<void> | undefined;
    if (phase === 'ordinary') w.ordinary.update({ photoIds: ['ordinary'], title: 'newer ordinary' });
    else if (phase === 'scoped')
      await w.keyring.scoped.updateItems(
        [
          {
            id: 'scoped',
            update: (document) => {
              assert.ok(document !== null && typeof document === 'object' && !Array.isArray(document));
              return { ...document, title: 'newer scoped' };
            },
          },
        ],
        () => undefined,
      );
    else {
      let closed = false;
      closing = w.keyring.close().then(() => {
        closed = true;
      });
      await new Promise<void>((done) => setImmediate(done));
      assert.equal(closed, false);
    }
    release.resolve();
    await assert.rejects(pending, phase === 'cancel' ? /abort/iu : /changed/iu);
    await closing;
    assert.equal(w.photos.get('ordinary')?.title, phase === 'ordinary' ? 'newer ordinary' : 'before');
    assert.equal(w.photos.get('scoped')?.title, phase === 'scoped' ? 'newer scoped' : 'before');
    if (phase !== 'scoped') assert.deepEqual(w.metadata.get('item', 'scoped')?.sealed, before);
    assert.deepEqual(w.events, []);
  });
}

test('scoped Favorite and mixed bulk Undo/Redo publish sealed state and history atomically', async (t) => {
  const w = await world();
  t.after(w.close);
  const activity = createActivityFacade(w.db, () => undefined);
  const history = new HistoryService(w.db, w.library);
  assert.equal(
    (
      await toggleFavoriteWithActivity(
        () => w.library,
        () => activity,
        'scoped',
      )
    ).favorite,
    true,
  );
  assert.equal(w.library.favoriteState('scoped'), true);
  assert.equal((await history.undo('single-undo')).applied, true);
  assert.equal(w.library.favoriteState('scoped'), false);
  assert.equal((await history.redo('single-redo')).applied, true);
  const bulk = await toggleFavoritesWithActivity(
    () => w.library,
    () => activity,
    ['scoped', 'ordinary', 'missing', 'scoped'],
  );
  assert.equal(bulk.updated, 2);
  assert.equal(bulk.missing, 1);
  assert.equal(w.library.favoriteState('scoped'), false);
  assert.equal(w.library.favoriteState('ordinary'), true);
  assert.equal((await history.undo('bulk-undo')).applied, true);
  assert.equal(w.library.favoriteState('scoped'), true);
  assert.equal(w.library.favoriteState('ordinary'), false);
  assert.equal((await history.redo('bulk-redo')).applied, true);
  assert.equal(w.library.favoriteState('scoped'), false);
  assert.equal(w.library.favoriteState('ordinary'), true);
  assert.equal(queryGet<{ favorite: number }>(w.db, "SELECT favorite FROM main.photos WHERE id = 'scoped'")?.favorite, 0);
  assert.equal(queryGet<{ coverage: string }>(w.db, "SELECT coverage FROM sync_ledger WHERE photo_id = 'scoped'")?.coverage, 'excluded');
  w.keys.removeKey(required(w.metadata.get('item', 'scoped')).keyId);
  w.keyring.reconcile();
  assert.equal(w.library.favoriteState('scoped'), undefined);
  assert.equal((await history.undo('locked-undo')).applied, false);
  assert.equal((await w.library.toggleFavorites(['scoped', 'ordinary'])).missing, 1);
});

test('failed Favorite history publication rolls back ordinary and sealed writes without notifications', async (t) => {
  const w = await world();
  t.after(w.close);
  const activity = createActivityFacade(w.db, () => undefined);
  const before = required(w.metadata.get('item', 'scoped')).sealed;
  run(
    w.db,
    "CREATE TEMP TRIGGER reject_favorite_activity BEFORE INSERT ON activity_events BEGIN SELECT RAISE(ABORT, 'history rejected'); END",
  );
  await assert.rejects(
    toggleFavoritesWithActivity(
      () => w.library,
      () => activity,
      ['ordinary', 'scoped'],
    ),
    /history rejected/u,
  );
  assert.equal(w.library.favoriteState('ordinary'), false);
  assert.equal(w.library.favoriteState('scoped'), false);
  assert.deepEqual(w.metadata.get('item', 'scoped')?.sealed, before);
  assert.deepEqual(w.events, []);
  assert.equal(activity.page(10).events.length, 0);
});

for (const phase of ['ordinary', 'scoped', 'key-removal', 'close'] as const) {
  test(`Favorite preparation rejects ${phase} races without partial history`, async (t) => {
    const w = await world(),
      entered = deferred(),
      release = deferred();
    t.after(async () => {
      release.resolve();
      await w.close();
    });
    const activity = createActivityFacade(w.db, () => undefined);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- Original is rebound with apply(this, args).
    const prepare = ScopedMetadataService.prototype.preparePut;
    let first = true;
    t.mock.method(
      ScopedMetadataService.prototype,
      'preparePut',
      async function (this: ScopedMetadataService, ...args: Parameters<ScopedMetadataService['preparePut']>) {
        const publish = await prepare.apply(this, args);
        if (first) {
          first = false;
          entered.resolve();
          await release.promise;
        }
        return publish;
      },
    );
    const pending = toggleFavoritesWithActivity(
      () => w.library,
      () => activity,
      ['ordinary', 'scoped'],
    );
    void pending.catch(() => undefined);
    await entered.promise;
    let closing: Promise<void> | undefined;
    if (phase === 'ordinary') w.photos.toggleFavorite('ordinary');
    else if (phase === 'scoped') await w.library.updateMetadata({ photoIds: ['scoped'], title: 'newer edit' });
    else if (phase === 'key-removal') {
      w.keys.removeKey(required(w.metadata.get('item', 'scoped')).keyId);
      w.keyring.reconcile();
    } else closing = w.keyring.close();
    release.resolve();
    await assert.rejects(pending, phase === 'close' ? /abort/iu : /changed/iu);
    await closing;
    assert.equal(w.library.favoriteState('ordinary'), phase === 'ordinary');
    assert.equal(w.library.favoriteState('scoped'), phase === 'key-removal' ? undefined : false);
    assert.equal(activity.page(10).events.length, 0);
  });
}
