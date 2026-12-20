import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';

import { BackupEngine, type BackupEngineDeps } from '../../src/main/backup/backup-engine.js';
import { reconcileMissing } from '../../src/main/backup/backup-reconcile.js';
import { FaultInjectingProvider, MockProvider } from '../../src/main/backup/mock-provider.js';
import { SyncLedger } from '../../src/main/backup/sync-ledger.js';
import { BlobStore } from '../../src/main/blobs/blob-store.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { lockedDirtySnapshot } from '../../src/main/db/backup-key-availability.js';
import { PhotosRepository } from '../../src/main/db/photos-repository.js';
import { run } from '../../src/main/db/sql.js';

test('scoped upload verifies an opaque remote path before recording its ciphertext claim', async () => {
  const root = mkdtempSync(join(tmpdir(), 'overlook-scoped-upload-'));
  const db = openLibraryDatabase({ path: join(root, 'library.db'), dbKey: randomBytes(32) });
  run(db, "INSERT INTO keys(id, wrapped_key, created_at) VALUES (1, 'test', '2026-01-01T00:00:00.000Z')");
  const blobs = new BlobStore({ dataDir: root });
  await blobs.init();
  const original = await blobs.putOriginal(Readable.from([Buffer.from('private image')]), { id: 1, key: randomBytes(32) }, 'photo');
  const repo = new PhotosRepository(db);
  repo.insert({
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
    importedAt: '2026-01-01T00:00:00.000Z',
    importSource: 'test',
    keyId: 1,
  });
  run(
    db,
    `INSERT INTO photo_sidecars(photo_id, role, file_name, content_hash, bytes, key_id, imported_at)
    VALUES ('photo', 'xmp', 'sidecar.xmp', ?, 1, 1, '2026-01-01T00:00:00.000Z')`,
    'b'.repeat(64),
  );
  assert.deepEqual(lockedDirtySnapshot(db), { photoIds: [], keyIds: [] });
  run(db, "DELETE FROM photo_sidecars WHERE photo_id = 'photo'");
  const provider = new MockProvider({ rootDir: mkdtempSync(join(tmpdir(), 'scope-remote-')) });
  const faulty = new FaultInjectingProvider(provider);
  const ref = randomBytes(32).toString('hex');
  const claims: { sha256: string; bytes: number }[] = [];
  const deps: BackupEngineDeps = {
    provider: faulty,
    ledger: new SyncLedger(db),
    dirtyPhotos: () => repo.dirtyPhotos(),
    encryptedStream: (hash) => blobs.getEncryptedStream(hash),
    scopedOriginals: {
      blobRef: () => ref,
      recordVerified: (_id, _ref, claim) => claims.push(claim),
      claimsForRefs: (refs) =>
        refs.includes(ref)
          ? [
              {
                id: 'photo',
                contentHash: original.contentHash,
                bytes: original.bytes,
                fileName: 'private.jpg',
                keyId: 1,
                status: 'synced',
                deleted: false,
                blobRef: ref,
              },
            ]
          : [],
    },
    hasLocalOriginal: (hash) => blobs.hasOriginal(hash),
    sealManifest: (json) => Promise.resolve(Buffer.from(json)),
    sealRecoveryBootstrap: () => Buffer.alloc(0),
    libraryId: () => '01JZZZZZZZZZZZZZZZZZZZZZZZ',
    manifestSnapshot: () => {
      throw new Error('scoped publication is not ready');
    },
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
  const engine = new BackupEngine(deps);
  faulty.arm('verify-mismatch');
  assert.equal((await engine.run()).failed, 1);
  assert.equal(claims.length, 0);
  faulty.disarm('verify-mismatch');
  const result = await engine.run();
  assert.equal(result.uploaded, 1);
  assert.equal(result.manifestUploaded, false);
  assert.deepEqual(await provider.verify(`blobs/${ref.slice(0, 2)}/${ref}`), claims[0]);
  assert.equal(
    (await provider.list('blobs')).some((entry) => entry.path.endsWith(original.contentHash)),
    false,
  );
  const reconciled = reconcileMissing(deps, () => true, [`blobs/${ref.slice(0, 2)}/${ref}`]);
  assert.equal(reconciled.blocked, 0);
  assert.equal(reconciled.uploadNow[0]?.contentHash, original.contentHash);
  assert.equal(deps.ledger.isDirty('photo'), true);
  db.close();
});
