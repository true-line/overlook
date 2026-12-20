import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { CoverageRepository } from '../../src/main/db/coverage-repository.js';
import { createOriginalRecoveryNotification } from '../../src/main/db/original-availability.js';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';
import { scopedWorld } from '../crypto/scoped-key-return-fixture.js';
import { VariantRepository } from '../../src/main/db/variant-repository.js';
import { createPurgeService } from '../../src/main/library/purge-factory.js';
import { createConsistencyChecker } from '../../src/main/library/consistency-factory.js';
import { createOriginalRecoveryRuntime } from '../../src/main/library/original-recovery-runtime.js';
import { OriginalAvailabilityRepository } from '../../src/main/db/original-availability.js';
import { ScopedOriginalStore } from '../../src/main/blobs/scoped-original-store.js';
import { MockProvider } from '../../src/main/backup/mock-provider.js';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

function required<T>(value: T | undefined): T {
  assert.ok(value !== undefined);
  return value;
}

test('production custody separates ordinary dedup, consistency and purge from identical scoped bytes', async (t) => {
  const w = await scopedWorld();
  t.after(w.close);
  const photo = required(w.photos.get('item'));
  assert.equal(w.photos.hasContentHash(photo.contentHash), false, 'scope does not deduplicate an ordinary import');
  assert.deepEqual(new VariantRepository(w.db).family(photo.contentHash).variants, []);
  assert.deepEqual(w.photos.previewRepairCandidates(undefined, [photo.id]), [], 'ordinary preview repair cannot downgrade scoped custody');
  await w.blobs.putOriginal(Readable.from(['independently scoped original']), w.keys.currentKey(), 'ordinary');
  w.photos.insert({ ...photo, id: 'ordinary', derivativeKey: photo.contentHash, keyId: w.keys.currentKey().id });
  assert.equal(w.photos.hasContentHash(photo.contentHash), true);
  assert.deepEqual(
    new VariantRepository(w.db).family(photo.contentHash).variants.map((row) => row.id),
    ['ordinary'],
  );
  const provider = new MockProvider({ rootDir: join(w.root, 'remote') });
  const consistency = createConsistencyChecker({
    db: w.db,
    repo: w.photos,
    blobStore: w.blobs,
    provider,
    libraryChanged: () => undefined,
    audit: () => undefined,
  });
  assert.deepEqual((await consistency.scan()).lyingRows, []);
  const scopedInfo = await w.blobs.inspectOriginal(photo.contentHash, photo.id);
  const ordinaryInfo = await w.blobs.inspectOriginal(photo.contentHash, 'ordinary');
  assert.notEqual(scopedInfo.fingerprint, ordinaryInfo.fingerprint);
  const ref = required(w.metadata.get('item', photo.id)?.blobRef);
  assert.ok(ref !== null);
  const coverage = new CoverageRepository(w.db);
  assert.equal(required(coverage.rows([photo.id])[0]).contentHash, ref);
  const availability = new OriginalAvailabilityRepository(w.db);
  availability.repair(photo.id, 'error');
  availability.repair('ordinary', 'error');
  createOriginalRecoveryNotification(w.db, () => undefined)(photo.contentHash, photo.id);
  assert.equal(w.photos.get(photo.id)?.originalFailure, null);
  assert.equal(w.photos.get('ordinary')?.originalFailure, 'missing-original');
  const ciphertext = await buffer(w.blobs.getEncryptedStream(photo.contentHash, photo.id));
  const staged = new ScopedOriginalStore(w.root);
  await staged.restore(ref, Readable.from([ciphertext]), {
    sha256: createHash('sha256').update(ciphertext).digest('hex'),
    bytes: ciphertext.length,
  });
  await w.blobs.deleteOriginal(photo.contentHash, photo.id);
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  t.after(() => release());
  const lateRestore = w.blobs.restoreOriginal(
    photo.contentHash,
    Readable.from(
      (async function* () {
        started();
        await gate;
        yield ciphertext;
      })(),
    ),
    w.keys.resolver(),
    photo.id,
  );
  void lateRestore.catch(() => undefined);
  await entered;
  w.photos.softDelete([photo.id]);
  const purge = createPurgeService({
    db: w.db,
    repo: w.photos,
    blobStore: w.blobs,
    cleanup: {
      transfer: () => {
        throw new Error('not excluding');
      },
    },
    remoteProvider: () => Promise.resolve(provider),
    custodyChanged: () => undefined,
    oweManifest: () => undefined,
    libraryChanged: () => undefined,
    audit: () => undefined,
    retention: () => 'off',
  });
  assert.equal((await purge.purge([photo.id])).purged, 1);
  release();
  await assert.rejects(lateRestore, /custody changed/iu);
  assert.equal(w.metadata.get('item', photo.id), undefined);
  assert.equal(staged.has(ref), false);
  await assert.rejects(access(join(w.root, 'scoped-blobs', ref.slice(0, 2), ref)), { code: 'ENOENT' });
  assert.deepEqual(
    await buffer(w.blobs.getStream(photo.contentHash, w.keys.resolver(), 'ordinary')),
    Buffer.from('independently scoped original'),
  );
});

test('ordinary local-original recovery refuses a scoped item before reading or re-sealing bytes', async (t) => {
  const w = await scopedWorld();
  t.after(w.close);
  new OriginalAvailabilityRepository(w.db).repair('item', 'error');
  const recovery = createOriginalRecoveryRuntime(
    { db: w.db, keyStore: w.keys, blobStore: w.blobs, blobStoreReady: Promise.resolve() },
    () => undefined,
  );
  t.after(() => recovery.close());
  assert.equal(await recovery.recover('item', '/not-read-by-scoped-recovery'), 'unavailable');
  assert.equal(w.photos.get('item')?.keyId, w.item.keyId);
});
