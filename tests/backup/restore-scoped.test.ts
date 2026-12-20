import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';

import { BackupEngine, type BackupEngineDeps } from '../../src/main/backup/backup-engine.js';
import { createRecoveryBootstrapSealer } from '../../src/main/backup/recovery-bootstrap.js';
import { SyncLedger } from '../../src/main/backup/sync-ledger.js';
import { RestoreEngine } from '../../src/main/backup/restore-engine.js';
import { BlobStore } from '../../src/main/blobs/blob-store.js';
import { ScopedOriginalStore } from '../../src/main/blobs/scoped-original-store.js';
import { KeyStore } from '../../src/main/crypto/keystore.js';
import { createKeyringService } from '../../src/main/crypto/keyring-factory.js';
import { sealScopedMetadata } from '../../src/main/crypto/scoped-metadata.js';
import { createDecryptStream } from '../../src/main/crypto/envelope.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { KeyringRepository } from '../../src/main/db/keyring-repository.js';
import { PhotosRepository } from '../../src/main/db/photos-repository.js';
import { ScopedMetadataRepository } from '../../src/main/db/scoped-metadata-repository.js';
import { scopedBackupOriginals } from '../../src/main/db/scoped-backup-runtime.js';
import { GENERATED_AT, LIBRARY_ID, fakeSafeStorage, restoreWorld, sealManifest } from './restore-test-world.js';

for (const custody of ['missing', 'available', 'mismatch'] as const)
  test(`scoped recovery verifies original/document binding with ${custody} keys`, async () => {
    const world = await restoreWorld(0);
    const db = openLibraryDatabase({ path: join(mkdtempSync(join(tmpdir(), 'scope-source-')), 'library.db'), dbKey: randomBytes(32) });
    const keys = new KeyringRepository(db);
    const key = { id: 99, key: randomBytes(32), reference: { keyRef: 'a'.repeat(32), version: 1 } };
    const spaceKey = { id: 100, key: randomBytes(32), reference: { keyRef: 'b'.repeat(32), version: 1 } };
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
      {
        id: spaceKey.id,
        ...spaceKey.reference,
        kind: 'space',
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
    const sealed = await sealScopedMetadata(
      key,
      { libraryId: LIBRARY_ID, kind: 'item', objectId: 'photo' },
      custody === 'mismatch' ? { ...metadata, contentHash: 'f'.repeat(64) } : metadata,
    );
    if (custody !== 'missing') {
      world.keyStore.importKey(key.id, key.key, { ...key.reference, kind: 'item', origin: 'imported' });
      world.keyStore.importKey(spaceKey.id, spaceKey.key, { ...spaceKey.reference, kind: 'space', origin: 'imported' });
    }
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
    const scoped = new ScopedMetadataRepository(db);
    const row = { kind: 'item' as const, objectId: 'photo', keyId: key.id, blobRef, sealed };
    scoped.put(row);
    const spaceSealed = await sealScopedMetadata(
      spaceKey,
      { libraryId: LIBRARY_ID, kind: 'space', objectId: 'space' },
      { name: 'private space' },
    );
    scoped.put({ kind: 'space', objectId: 'space', keyId: spaceKey.id, blobRef: null, sealed: spaceSealed });
    scoped.assignSpace('photo', 'space');
    scoped.project(
      { kind: 'space', objectId: 'space', keyId: spaceKey.id, blobRef: null, sealed: spaceSealed },
      JSON.stringify({ name: 'private space' }),
    );
    scoped.project(row, JSON.stringify(metadata));
    const backup: BackupEngineDeps = {
      provider: world.provider,
      ledger: new SyncLedger(db),
      dirtyPhotos: () => [
        {
          id: 'photo',
          contentHash: original.contentHash,
          bytes: original.bytes,
          fileName: metadata.fileName,
          keyId: key.id,
          status: 'local',
        },
      ],
      encryptedStream: (hash) => source.getEncryptedStream(hash),
      scopedOriginals: scopedBackupOriginals(db),
      sealManifest: (json) => sealManifest(JSON.parse(json) as unknown, world.keyStore),
      sealRecoveryBootstrap: createRecoveryBootstrapSealer(world.keyStore, () => LIBRARY_ID),
      libraryId: () => LIBRARY_ID,
      manifestSnapshot: () => photos.manifestSnapshot(),
      settings: () => ({ throttlePercent: null, wifiOnly: false, autoBackupOnImport: false }),
      network: () => 'wifi',
      events: { progress: () => undefined },
      now: () => Date.now(),
      sleep: () => Promise.resolve(),
      pendingCountChanged: () => undefined,
      syncStateChanged: () => undefined,
      audit: () => undefined,
      integrityScrub: () => Promise.resolve({ checked: 0, repaired: 0, unrecoverable: 0, cycleComplete: false }),
      recoveryGenerationHealthy: () => Promise.resolve(true),
    };
    const backedUp = await new BackupEngine(backup).run();
    assert.equal(backedUp.uploaded, 1);
    assert.equal(backedUp.manifestUploaded, true);
    const published = await buffer(
      (await world.provider.getStream('manifest/gen-2.ovlk')).pipe(createDecryptStream(world.keyStore.resolver(), { photoId: 'manifest' })),
    );
    assert.equal(published.includes(Buffer.from(metadata.fileName)), false);
    assert.equal(published.includes(Buffer.from('private space')), false);
    assert.equal(published.includes(Buffer.from(original.contentHash)), false);
    const claims = scopedBackupOriginals(db).claimsForRefs?.([blobRef]) ?? [];
    assert.equal(claims[0]?.contentHash, original.contentHash);
    if (custody === 'mismatch') {
      const engine = new RestoreEngine(world.deps);
      const verification = await engine.verify({ masterKey: world.masterKey, allowReplace: false });
      assert.equal(verification.generation, 2);
      await assert.rejects(engine.run({ masterKey: world.masterKey, allowReplace: false, verification }), /scoped.*(original|metadata)/iu);
      assert.equal(existsSync(join(world.targetDir, 'library.db')), false, 'mismatched generation is never activated');
      db.close();
      return;
    }
    const result = await new RestoreEngine(world.deps).run({ masterKey: world.masterKey, allowReplace: false });
    assert.equal(result.generation, 2);
    const recoveredKeys = KeyStore.open({ safeStorage: fakeSafeStorage, dataDir: world.targetDir });
    const dbKey = recoveredKeys.resolver()(1);
    assert.ok(dbKey);
    const recoveredDb = openLibraryDatabase({ path: join(world.targetDir, 'library.db'), dbKey });
    assert.equal(new PhotosRepository(recoveredDb).get('photo')?.locked, true);
    assert.equal(new ScopedOriginalStore(world.targetDir).has(blobRef), true);
    assert.equal(
      recoveredKeys.importKey(key.id, key.key, { ...key.reference, kind: 'item', origin: 'imported' }),
      custody === 'missing' ? 'imported' : 'already-present',
    );
    new KeyringRepository(recoveredDb).setPresent(key.id, true);
    assert.equal(new PhotosRepository(recoveredDb).get('photo')?.locked, true);
    assert.equal(
      recoveredKeys.importKey(spaceKey.id, spaceKey.key, { ...spaceKey.reference, kind: 'space', origin: 'imported' }),
      custody === 'missing' ? 'imported' : 'already-present',
    );
    new KeyringRepository(recoveredDb).setPresent(spaceKey.id, true);
    const recoveredBlobs = new BlobStore({ dataDir: world.targetDir });
    const ready = recoveredBlobs.init();
    let finish!: () => void;
    const refreshed = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const recoveredService = createKeyringService({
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
    assert.equal(new ScopedOriginalStore(world.targetDir).has(blobRef), false);
    await recoveredService.close();
    recoveredDb.close();
    recoveredKeys.close();
    db.close();
  });
