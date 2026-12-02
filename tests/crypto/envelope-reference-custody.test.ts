import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import Database from 'better-sqlite3-multiple-ciphers';

import { BlobStore } from '../../src/main/blobs/blob-store.js';
import { createDecryptStream, createEncryptStream } from '../../src/main/crypto/envelope.js';
import { KeyStore, type SafeStorageLike } from '../../src/main/crypto/keystore.js';
import { recoveryBootstrapResolver } from '../../src/main/backup/recovery-bootstrap.js';
import { verifyRestoredCustody } from '../../src/main/backup/restore-key-custody.js';
import { queryAll } from '../../src/main/db/sql.js';
import { withEnvelopeKey } from '../../src/main/crypto/envelope-key-resolver.js';
import { verifyUnprotectOriginal } from '../../src/main/crypto/unprotect-target.js';

const safeStorage: SafeStorageLike = {
  isEncryptionAvailable: () => true,
  encryptString: (value) => Buffer.from(value),
  decryptString: (value) => value.toString(),
};
function keys() {
  const dataDir = mkdtempSync(join(tmpdir(), 'overlook-reference-'));
  return { dataDir, store: KeyStore.open({ dataDir, safeStorage }) };
}
async function world() {
  const { dataDir, store } = keys();
  const blobs = new BlobStore({
    dataDir,
    keyIdForReference: (reference) =>
      store.listKeys().find((key) => key.keyRef === reference.keyRef && key.version === reference.version)?.id,
  });
  await blobs.init();
  return { dataDir, store, blobs };
}
const plaintext = Buffer.from('self-describing original');

// Reference resolution must not depend on the source library's local row id.
test('reads original, sidecar and restored custody under a different local numeric id (#1131)', async (t) => {
  const w = await world();
  const target = keys().store;
  t.after(() => {
    w.store.close();
    target.close();
  });
  const key = w.store.currentKey();
  assert.ok(key.reference);
  const original = await w.blobs.putOriginal(Readable.from([plaintext]), key, 'owner');
  const sidecar = await w.blobs.putSidecar(Readable.from([plaintext]), key, 'owner');
  target.importKey(17, key.key, { ...key.reference, kind: 'library', origin: 'imported' });
  assert.notDeepEqual(target.resolver()(1), key.key, 'numeric id 1 resolves to unrelated material');
  const resolver = target.resolver();
  assert.equal(resolver.byReference?.(key.reference)?.id, 17);
  assert.deepEqual(await buffer(w.blobs.getStream(original.contentHash, resolver, 'owner')), plaintext);
  assert.deepEqual(await buffer(w.blobs.getSidecarStream('owner', sidecar.contentHash, resolver)), plaintext);
  assert.equal(
    new BlobStore({ dataDir: w.dataDir }).sidecarKeyId('owner', sidecar.contentHash, withEnvelopeKey({ ...key, id: 17 })),
    17,
    'authorized target key resolves sidecar identity without a fallback',
  );
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(
    "CREATE TABLE photos (id TEXT PRIMARY KEY, key_id INTEGER); CREATE TABLE retained_photo_keys (photo_id TEXT, key_id INTEGER, PRIMARY KEY(photo_id, key_id)); INSERT INTO photos VALUES ('restored', 1)",
  );
  await verifyRestoredCustody(
    db,
    w.blobs,
    resolver,
    target,
    [{ id: 'restored', assetOwnerId: 'owner', contentHash: original.contentHash }],
    new Set(),
  );
  assert.deepEqual(queryAll(db, 'SELECT * FROM retained_photo_keys'), [{ photo_id: 'restored', key_id: 17 }]);
  const item = {
    photoId: 'restored',
    sourceBlobRef: 'protected-source',
    targetBlobRef: original.contentHash,
    sharedOriginalKeyId: 17,
    sealedTargetMetadata: Buffer.alloc(0),
    hasThumb: false,
    hasMid: false,
    phase: 'verify' as const,
  };
  const layout = { ownerPhotoId: 'owner', derivativeKey: original.contentHash };
  const migrationResolver = withEnvelopeKey(target.currentKey(), resolver);
  assert.equal(await verifyUnprotectOriginal(w.blobs, item, layout, migrationResolver), 17, 'unprotect records the actual reference key');
  await assert.rejects(
    verifyUnprotectOriginal(w.blobs, { ...item, sharedOriginalKeyId: 1 }, layout, migrationResolver),
    /failed verification/u,
  );

  target.removeKey(17);
  assert.equal(resolver.byReference?.(key.reference), undefined, 'previous resolver observes key removal');
  await assert.rejects(buffer(w.blobs.getStream(original.contentHash, resolver, 'owner')), /no key available/u);
  target.importKey(17, key.key, { ...key.reference, kind: 'library', origin: 'imported' });
  target.close();
  assert.equal(resolver.byReference?.(key.reference), undefined, 'close/lock revokes reference reads');
});

test('rotation dedup preserves the existing ciphertext and its actual registry key (#1131)', async (t) => {
  const w = await world();
  t.after(() => w.store.close());
  const original = await w.blobs.putOriginal(Readable.from([plaintext]), w.store.currentKey(), 'owner');
  const sidecar = await w.blobs.putSidecar(Readable.from([plaintext]), w.store.currentKey(), 'owner');
  const before = await buffer(w.blobs.getEncryptedStream(original.contentHash));
  assert.equal(before[4], 2);
  w.store.rotate();
  const duplicate = await w.blobs.putOriginal(Readable.from([plaintext]), w.store.currentKey(), 'duplicate');
  const sidecarDuplicate = await w.blobs.putSidecar(Readable.from([plaintext]), w.store.currentKey(), 'owner');
  assert.equal(duplicate.keyId, original.keyId);
  assert.equal(sidecarDuplicate.keyId, sidecar.keyId);
  assert.equal(w.blobs.sidecarKeyId('owner', sidecar.contentHash), sidecar.keyId);
  assert.deepEqual(await buffer(w.blobs.getEncryptedStream(original.contentHash)), before);
  assert.ok((await w.blobs.inspectOriginal(original.contentHash)).bytes > plaintext.length);
  assert.equal(await w.blobs.verifyOriginal(original.contentHash, w.store.resolver(), 'owner'), true);
  const unconfigured = new BlobStore({ dataDir: w.dataDir });
  await assert.rejects(
    unconfigured.putOriginal(Readable.from([plaintext]), w.store.currentKey(), 'duplicate'),
    /reference is unavailable/u,
  );
  assert.deepEqual(await buffer(w.blobs.getEncryptedStream(original.contentHash)), before, 'failed lookup never replaces existing custody');
});

test('legacy custody writes v1 until registry adoption, then v2; both remain readable (#1131)', async (t) => {
  const w = keys();
  w.store.close();
  const file = JSON.parse(readFileSync(join(w.dataDir, 'keys.json'), 'utf8')) as {
    keys: { keyRef?: string; version?: number; kind?: string; origin?: string }[];
  };
  for (const record of file.keys) {
    delete record.keyRef;
    delete record.version;
    delete record.kind;
    delete record.origin;
  }
  writeFileSync(join(w.dataDir, 'keys.json'), JSON.stringify(file));
  const store = KeyStore.open({ dataDir: w.dataDir, safeStorage });
  t.after(() => store.close());
  const context = { photoId: 'legacy' };
  const legacy = await buffer(Readable.from([plaintext]).pipe(createEncryptStream(store.currentKey(), context)));
  assert.equal(legacy[4], 1);
  store.adoptRegistryFacts(1, { keyRef: 'ab'.repeat(16), version: 1, kind: 'library', origin: 'local' });
  const modern = await buffer(Readable.from([plaintext]).pipe(createEncryptStream(store.currentKey(), context)));
  assert.equal(modern[4], 2);
  for (const sealed of [legacy, modern])
    assert.deepEqual(await buffer(Readable.from([sealed]).pipe(createDecryptStream(store.resolver(), context))), plaintext);
  const recovered = recoveryBootstrapResolver(
    { schema: 1, libraryId: '01JZZZZZZZZZZZZZZZZZZZZZZZ', generatedAt: '2026-12-02T00:00:00.000Z', keys: store.exportWrappedKeys() },
    store.masterKeyBytes(),
  );
  assert.deepEqual(await buffer(Readable.from([modern]).pipe(createDecryptStream(recovered, context))), plaintext);
});

test('local-custody inspection admits both formats and rejects malformed/truncated v2 framing (#1131)', async (t) => {
  const w = await world();
  t.after(() => w.store.close());
  const key = w.store.currentKey();
  const legacy = await w.blobs.putOriginal(Readable.from([Buffer.from('legacy')]), { id: key.id, key: key.key }, 'old');
  assert.ok(await w.blobs.inspectOriginal(legacy.contentHash));
  const modern = await w.blobs.putOriginal(Readable.from([plaintext]), key, 'owner');
  const ciphertext = await buffer(w.blobs.getEncryptedStream(modern.contentHash));
  const path = join(w.dataDir, 'blobs', modern.contentHash.slice(0, 2), modern.contentHash.slice(2, 4), modern.contentHash);
  for (const corrupt of [ciphertext.subarray(0, 30), ciphertext.subarray(0, 55)]) {
    writeFileSync(path, corrupt);
    await assert.rejects(w.blobs.inspectOriginal(modern.contentHash), /envelope/u);
  }
  const invalidVersion = Buffer.from(ciphertext);
  invalidVersion.writeUInt16BE(0, 21);
  writeFileSync(path, invalidVersion);
  await assert.rejects(w.blobs.inspectOriginal(modern.contentHash), /version/u);
  writeFileSync(path, ciphertext);
  assert.ok(await w.blobs.inspectOriginal(modern.contentHash));
});
