import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { createHash } from 'node:crypto';
import { mock, test } from 'node:test';

import { BlobStore } from '../../src/main/blobs/blob-store.js';
import { ScopedOriginalStore } from '../../src/main/blobs/scoped-original-store.js';
import { KeyStore } from '../../src/main/crypto/keystore.js';
import { createKeyringService } from '../../src/main/crypto/keyring-factory.js';
import { ScopedMetadataService } from '../../src/main/crypto/scoped-metadata-service.js';
import { ScopedKeyringTasks } from '../../src/main/crypto/scoped-keyring-tasks.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { KeyringRepository } from '../../src/main/db/keyring-repository.js';
import { PhotosRepository } from '../../src/main/db/photos-repository.js';
import { ScopedMetadataRepository } from '../../src/main/db/scoped-metadata-repository.js';
import { openLibraryBlobStore } from '../../src/main/library/library-blob-store.js';

function deferred() {
  let resolve!: () => void;
  return {
    promise: new Promise<void>((done) => {
      resolve = done;
    }),
    resolve: () => resolve(),
  };
}

for (const phase of ['verify', 'late-success', 'late-failure'] as const) {
  test(`scoped recovery drains ${phase} before releasing library custody`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'overlook-scoped-lifecycle-'));
    const safeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (value: string) => Buffer.from(value),
      decryptString: (value: Buffer) => value.toString(),
    };
    const store = KeyStore.open({ dataDir: directory, safeStorage });
    const db = openLibraryDatabase({ path: join(directory, 'library.db'), dbKey: randomBytes(32) });
    try {
      const keys = new KeyringRepository(db);
      const item = store.mintScopedKey('item');
      keys.register(
        store.listKeys().map((facts) => ({
          id: facts.id,
          keyRef: facts.keyRef!,
          version: facts.version!,
          kind: facts.kind ?? 'library',
          origin: 'local',
          fingerprint: null,
          createdAt: facts.createdAt,
          retiredAt: facts.kind === 'library' ? null : facts.createdAt,
          present: true,
        })),
      );
      const photos = new PhotosRepository(db),
        metadata = new ScopedMetadataRepository(db);
      const { store: blobs, ready } = openLibraryBlobStore(db, directory);
      const source = new BlobStore({ dataDir: join(directory, 'source') });
      await Promise.all([ready, source.init()]);
      const original = await source.putOriginal(Readable.from([Buffer.from('recovered item')]), item, 'item');
      await new ScopedMetadataService('library', store, keys, metadata, db, photos).insertPhoto(
        {
          id: 'item',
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
          importedAt: '2026-01-01T00:00:00Z',
          importSource: 'test',
          keyId: item.id,
        },
        item.id,
      );
      const ref = metadata.get('item', 'item')!.blobRef!;
      const staged = new ScopedOriginalStore(directory);
      const ciphertext = await buffer(source.getEncryptedStream(original.contentHash));
      await staged.restore(ref, Readable.from([ciphertext]), {
        sha256: createHash('sha256').update(ciphertext).digest('hex'),
        bytes: ciphertext.length,
      });
      const entered = deferred(),
        release = deferred();
      if (phase === 'verify') {
        mock.method(blobs, 'verifyOriginal', async () => {
          entered.resolve();
          await release.promise;
          return false;
        });
      } else {
        const restore = blobs.restoreOriginal.bind(blobs);
        mock.method(blobs, 'restoreOriginal', async (...args: Parameters<BlobStore['restoreOriginal']>) => {
          const acceptedCiphertext = await buffer(args[1]);
          entered.resolve();
          await release.promise;
          if (phase === 'late-failure') throw new Error('late filesystem failure');
          // Model an operation already past its cancellation point.
          await restore(args[0], Readable.from([acceptedCiphertext]), args[2], args[3]);
        });
      }
      let events = 0;
      const service = createKeyringService({
        db,
        libraryId: 'library',
        keyStore: store,
        blobStore: blobs,
        scopedRecovery: { dataDir: directory, ready: Promise.resolve() },
        harnessEnv: () => undefined,
        invalidate: () => {
          events++;
        },
        pendingCountChanged: () => {
          events++;
        },
        schedulePreviewRepair: () => {
          events++;
        },
        libraryChanged: () => {
          events++;
        },
      });
      await entered.promise;
      let closed = false;
      const closing = service.close().then(() => {
        closed = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(closed, false);
      release.resolve();
      await closing;
      assert.equal(events, 0);
      assert.equal(staged.has(ref), true);
      assert.equal(blobs.hasOriginal(original.contentHash, 'item'), phase === 'late-success');
      db.close();
      store.close();
    } finally {
      if (db.open) db.close();
      store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test('closed scoped work cannot start a queued or new task', async () => {
  const tasks = new ScopedKeyringTasks(() => assert.fail('cancelled work must not report a failure'));
  let ran = false;
  tasks.run(() => {
    ran = true;
    return Promise.resolve();
  });
  await tasks.close();
  tasks.run(() => {
    ran = true;
    return Promise.resolve();
  });
  await tasks.close();
  assert.equal(ran, false);
});
