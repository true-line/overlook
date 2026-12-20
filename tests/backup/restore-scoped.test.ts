import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';

import { buildBackupManifestV16 } from '../../src/main/backup/backup-manifest.js';
import { RestoreEngine } from '../../src/main/backup/restore-engine.js';
import { BlobStore } from '../../src/main/blobs/blob-store.js';
import { ScopedOriginalStore } from '../../src/main/blobs/scoped-original-store.js';
import { KeyStore } from '../../src/main/crypto/keystore.js';
import { createKeyringService } from '../../src/main/crypto/keyring-factory.js';
import { sealScopedMetadata } from '../../src/main/crypto/scoped-metadata.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { KeyringRepository } from '../../src/main/db/keyring-repository.js';
import { PhotosRepository } from '../../src/main/db/photos-repository.js';
import { GENERATED_AT, LIBRARY_ID, fakeSafeStorage, put, restoreWorld, sealManifest } from './restore-test-world.js';

test('recovery retains scoped ciphertext and a locked catalog when the item key is absent', async () => {
  const world = await restoreWorld(0);
  const db = openLibraryDatabase({ path: join(mkdtempSync(join(tmpdir(), 'scope-source-')), 'library.db'), dbKey: randomBytes(32) });
  const keys = new KeyringRepository(db);
  const key = { id: 99, key: randomBytes(32), reference: { keyRef: 'a'.repeat(32), version: 1 } };
  keys.register([
    {
      id: key.id,
      ...key.reference,
      kind: 'item',
      origin: 'local',
      fingerprint: null,
      createdAt: GENERATED_AT,
      retiredAt: GENERATED_AT,
      present: true,
    },
  ]);
  const source = new BlobStore({ dataDir: mkdtempSync(join(tmpdir(), 'scope-blob-')) });
  await source.init();
  const plain = Buffer.from('scoped original');
  const original = await source.putOriginal(Readable.from([plain]), key, 'photo');
  const ciphertext = await buffer(source.getEncryptedStream(original.contentHash));
  const blobRef = randomBytes(32).toString('hex');
  const metadata = {
    id: 'photo',
    fileName: 'private.jpg',
    fileKind: 'jpeg',
    width: 1,
    height: 1,
    bytes: original.bytes,
    contentHash: original.contentHash,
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
    importedAt: GENERATED_AT,
    importSource: 'test',
    keyId: key.id,
  } as const;
  const sealed = await sealScopedMetadata(key, { libraryId: LIBRARY_ID, kind: 'item', objectId: 'photo' }, metadata);
  const photos = new PhotosRepository(db);
  photos.insert({
    ...metadata,
    fileName: '[locked]',
    fileKind: 'other',
    width: 0,
    height: 0,
    contentHash: blobRef,
    importSource: 'scoped',
  });
  const snapshot = photos.manifestSnapshot();
  const manifest = {
    ...buildBackupManifestV16({
      libraryId: LIBRARY_ID,
      generatedAt: GENERATED_AT,
      snapshot: {
        ...snapshot,
        protectedAlbums: [],
        protectedPhotos: [],
        activity: [],
        boards: [],
        sidecars: [],
        galleryPolicy: photos.galleryPolicy(),
        hiddenAlbumIds: [],
        folders: [],
        albumTree: [],
        smartAlbums: [],
        editRevisions: [],
        provenance: [],
        variantFamilies: [],
      },
    }),
    schema: 17,
    scopedMetadata: [
      {
        kind: 'item',
        objectId: 'photo',
        keyId: key.id,
        blobRef,
        spaceId: null,
        sealedMetadata: sealed.toString('base64'),
        ciphertext: { sha256: createHash('sha256').update(ciphertext).digest('hex'), bytes: ciphertext.length },
      },
    ],
  };
  await put(world.provider, `blobs/${blobRef.slice(0, 2)}/${blobRef}`, ciphertext);
  await put(world.provider, 'manifest/gen-2.ovlk', await sealManifest(manifest, world.keyStore));
  const result = await new RestoreEngine(world.deps).run({ masterKey: world.masterKey, allowReplace: false });
  assert.equal(result.generation, 2);
  const recoveredKeys = KeyStore.open({ safeStorage: fakeSafeStorage, dataDir: world.targetDir });
  const dbKey = recoveredKeys.resolver()(1);
  assert.ok(dbKey);
  const recoveredDb = openLibraryDatabase({ path: join(world.targetDir, 'library.db'), dbKey });
  assert.equal(new PhotosRepository(recoveredDb).get('photo')?.locked, true);
  assert.equal(new ScopedOriginalStore(world.targetDir).has(blobRef), true);
  assert.equal(recoveredKeys.importKey(key.id, key.key, { ...key.reference, kind: 'item', origin: 'imported' }), 'imported');
  new KeyringRepository(recoveredDb).setPresent(key.id, true);
  const recoveredBlobs = new BlobStore({ dataDir: world.targetDir });
  const ready = recoveredBlobs.init();
  let finish!: () => void;
  const refreshed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  createKeyringService({
    db: recoveredDb,
    libraryId: LIBRARY_ID,
    keyStore: recoveredKeys,
    blobStore: recoveredBlobs,
    scopedRecovery: { dataDir: world.targetDir, ready },
    harnessEnv: () => undefined,
    invalidate: () => undefined,
    pendingCountChanged: () => undefined,
    schedulePreviewRepair: () => undefined,
    libraryChanged: () => finish(),
  });
  await Promise.race([
    refreshed,
    new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('scoped refresh timed out')), 5000)),
  ]);
  assert.equal(new PhotosRepository(recoveredDb).get('photo')?.fileName, 'private.jpg');
  assert.deepEqual(await buffer(recoveredBlobs.getStream(original.contentHash, recoveredKeys.resolver(), 'photo')), plain);
  recoveredDb.close();
  recoveredKeys.close();
  db.close();
});
