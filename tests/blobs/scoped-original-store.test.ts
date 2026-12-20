import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';

import { BlobStore } from '../../src/main/blobs/blob-store.js';
import { ScopedOriginalStore } from '../../src/main/blobs/scoped-original-store.js';

test('restored scoped originals remain encrypted until their key authenticates them', async () => {
  const root = mkdtempSync(join(tmpdir(), 'overlook-scoped-original-'));
  const source = new BlobStore({ dataDir: join(root, 'source') });
  const target = new BlobStore({ dataDir: join(root, 'target') });
  await source.init();
  await target.init();
  const key = randomBytes(32);
  const original = await source.putOriginal(Readable.from([Buffer.from('private image')]), { id: 2, key }, 'photo');
  const ciphertext = await buffer(source.getEncryptedStream(original.contentHash));
  const expected = { sha256: createHash('sha256').update(ciphertext).digest('hex'), bytes: ciphertext.length };
  const ref = randomBytes(32).toString('hex');
  const staged = new ScopedOriginalStore(join(root, 'target'));
  await assert.rejects(staged.restore(ref, Readable.from([ciphertext]), { ...expected, bytes: 1 }));
  assert.equal(staged.has(ref), false);
  await staged.restore(ref, Readable.from([ciphertext]), expected);
  await staged.restore(ref, Readable.from([ciphertext]), expected);
  const other = Buffer.from('different ciphertext');
  await assert.rejects(
    staged.restore(ref, Readable.from([other]), { sha256: createHash('sha256').update(other).digest('hex'), bytes: other.length }),
    /conflicts/u,
  );
  await assert.rejects(staged.materialize(ref, target, original.contentHash, () => undefined, 'photo'));
  assert.equal(target.hasOriginal(original.contentHash), false);
  await staged.materialize(ref, target, original.contentHash, (id) => (id === 2 ? key : undefined), 'photo');
  assert.equal(await target.verifyOriginal(original.contentHash, (id) => (id === 2 ? key : undefined), 'photo'), true);
  assert.equal(staged.has(ref), true);
});

test('scoped ephemeral originals with the same plaintext keep separate ciphertext entries', async () => {
  const root = mkdtempSync(join(tmpdir(), 'overlook-scoped-cache-'));
  const sourceA = new BlobStore({ dataDir: join(root, 'a') });
  const sourceB = new BlobStore({ dataDir: join(root, 'b') });
  const target = new BlobStore({ dataDir: join(root, 'target') });
  await Promise.all([sourceA.init(), sourceB.init(), target.init()]);
  const firstKey = randomBytes(32);
  const secondKey = randomBytes(32);
  const plain = Buffer.from('same plaintext');
  const first = await sourceA.putOriginal(Readable.from([plain]), { id: 1, key: firstKey }, 'first');
  const second = await sourceB.putOriginal(Readable.from([plain]), { id: 2, key: secondKey }, 'second');
  assert.equal(first.contentHash, second.contentHash);
  const firstRef = 'a'.repeat(64);
  const secondRef = 'b'.repeat(64);
  await target.stageEphemeralOriginal(first.contentHash, sourceA.getEncryptedStream(first.contentHash), () => firstKey, 'first', firstRef);
  await target.stageEphemeralOriginal(
    second.contentHash,
    sourceB.getEncryptedStream(second.contentHash),
    () => secondKey,
    'second',
    secondRef,
  );
  assert.deepEqual(await buffer(target.getEphemeralStream(firstRef, () => firstKey, 'first')), plain);
  assert.deepEqual(await buffer(target.getEphemeralStream(secondRef, () => secondKey, 'second')), plain);
  await target.promoteEphemeralOriginal(first.contentHash, firstRef);
  assert.equal(await target.verifyOriginal(first.contentHash, () => firstKey, 'first'), true);
});
