import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';
import { createKeyringService } from '../../src/main/crypto/keyring-factory.js';
import { KeyStore } from '../../src/main/crypto/keystore.js';
import { sealKeyFile } from '../../src/main/crypto/key-file.js';
import { ScopedOriginalStore } from '../../src/main/blobs/scoped-original-store.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { KeyringRepository } from '../../src/main/db/keyring-repository.js';
import { PhotosRepository } from '../../src/main/db/photos-repository.js';
import { ScopedMetadataRepository } from '../../src/main/db/scoped-metadata-repository.js';
import { openLibraryBlobStore } from '../../src/main/library/library-blob-store.js';
import { REMOVE_KEY_AUTHORIZATION } from '../../src/shared/destructive-actions.js';

function required<T>(value: T | undefined): T {
  assert.ok(value !== undefined);
  return value;
}
async function world() {
  const root = await mkdtemp(join(tmpdir(), 'overlook-scoped-key-return-'));
  const keys = KeyStore.open({
    dataDir: root,
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (text: string) => Buffer.from(text),
      decryptString: (data: Buffer) => data.toString(),
    },
  });
  const db = openLibraryDatabase({ path: join(root, 'library.db'), dbKey: required(keys.resolver()(1)) });
  const { store: blobs, ready } = openLibraryBlobStore(db, root);
  const registry = new KeyringRepository(db),
    photos = new PhotosRepository(db),
    metadata = new ScopedMetadataRepository(db);
  const keyring = createKeyringService({
    db,
    keyStore: keys,
    blobStore: blobs,
    libraryId: 'library',
    scopedRecovery: { dataDir: root, ready },
    harnessEnv: () => undefined,
    invalidate: () => undefined,
    libraryChanged: () => undefined,
    pendingCountChanged: () => undefined,
    schedulePreviewRepair: () => undefined,
  });
  const space = await keyring.scoped.createSpace('space', { title: 'private space' });
  const item = await keyring.scoped.createItem(
    {
      id: 'item',
      fileName: 'private.jpg',
      fileKind: 'jpeg',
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
    },
    Readable.from(['independently scoped original']),
    space.id,
  );
  keys.forkForSync();
  keyring.reconcile();
  await keyring.scoped.updateItems(
    [
      {
        id: item.id,
        update: (document) => {
          assert.ok(document !== null && typeof document === 'object' && !Array.isArray(document));
          return { ...document, title: 'edited' };
        },
      },
    ],
    () => undefined,
  );
  const metadataKey = required(metadata.get('item', item.id)).keyId;
  assert.notEqual(metadataKey, item.keyId);
  const files = new Map<number, string>();
  for (const id of [item.keyId, metadataKey, space.keyId]) {
    const row = required(registry.get(id)),
      bytes = required(keys.keyBytes(id)),
      path = join(root, `key-${String(id)}`);
    try {
      await writeFile(path, sealKeyFile(bytes, { kind: row.kind, keyRef: row.keyRef, version: row.version }, 'test-password'));
    } finally {
      bytes.fill(0);
    }
    files.set(id, path);
  }
  return {
    root,
    keys,
    db,
    blobs,
    registry,
    photos,
    metadata,
    keyring,
    item,
    space,
    metadataKey,
    importKey: (id: number) => keyring.importKey(required(files.get(id)), 'test-password'),
    close: async () => {
      await keyring.close();
      db.close();
      keys.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test('explicit key return authenticates staged originals and reports only fully unlocked scoped objects', async (t) => {
  const w = await world();
  t.after(w.close);
  const ref = required(w.metadata.get('item', 'item')?.blobRef);
  assert.ok(ref !== null);
  const ciphertext = await buffer(w.blobs.getEncryptedStream(w.item.contentHash, w.item.id));
  const staged = new ScopedOriginalStore(w.root);
  await staged.restore(ref, Readable.from([ciphertext]), {
    sha256: createHash('sha256').update(ciphertext).digest('hex'),
    bytes: ciphertext.length,
  });
  await w.blobs.deleteOriginal(w.item.contentHash, w.item.id);
  assert.equal(w.keyring.remove(w.item.keyId, REMOVE_KEY_AUTHORIZATION).locked, 1);
  assert.equal(w.keyring.remove(w.metadataKey, REMOVE_KEY_AUTHORIZATION).locked, 0);
  assert.equal(w.keyring.remove(w.space.keyId, REMOVE_KEY_AUTHORIZATION).locked, 1);
  assert.equal((await w.importKey(w.item.keyId)).unlocked, 0);
  assert.equal(w.registry.wasRemoved(w.item.keyId), false);
  assert.equal(staged.has(ref), true);
  assert.equal(w.blobs.hasOriginal(w.item.contentHash, w.item.id), false);
  assert.equal((await w.importKey(w.metadataKey)).unlocked, 0);
  assert.equal(w.photos.get('item')?.locked, true);
  assert.equal((await w.importKey(w.space.keyId)).unlocked, 2);
  assert.equal(w.photos.get('item')?.title, 'edited');
  assert.equal(w.photos.get('item')?.locked, false);
  assert.equal(staged.has(ref), false);
  assert.equal(
    (await buffer(w.blobs.getStream(w.item.contentHash, w.keys.resolver(), w.item.id))).toString(),
    'independently scoped original',
  );
});

test('library close cancels and drains an active original-key import before taking custody', async (t) => {
  const w = await world();
  t.after(w.close);
  w.keyring.remove(w.item.keyId, REMOVE_KEY_AUTHORIZATION);
  const stream = new PassThrough();
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  t.mock.method(w.blobs, 'getStream', () => {
    entered();
    return stream;
  });
  const importing = w.importKey(w.item.keyId);
  void importing.catch(() => undefined);
  await started;
  await w.keyring.close();
  await assert.rejects(importing, /abort/iu);
  assert.equal(stream.destroyed, true);
  assert.equal(w.keys.hasKey(w.item.keyId), false);
  assert.equal(w.registry.wasRemoved(w.item.keyId), true);
});
