import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createKeyringService } from '../../src/main/crypto/keyring-factory.js';
import { KeyStore } from '../../src/main/crypto/keystore.js';
import { sealKeyFile } from '../../src/main/crypto/key-file.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { KeyringRepository } from '../../src/main/db/keyring-repository.js';
import { PhotosRepository } from '../../src/main/db/photos-repository.js';
import { ScopedMetadataRepository } from '../../src/main/db/scoped-metadata-repository.js';
import { openLibraryBlobStore } from '../../src/main/library/library-blob-store.js';

function required<T>(value: T | undefined): T {
  assert.ok(value !== undefined);
  return value;
}
export async function scopedWorld(libraryId = 'library') {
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
    libraryId,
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
