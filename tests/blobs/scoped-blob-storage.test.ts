import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';

import { BlobStore } from '../../src/main/blobs/blob-store.js';
import type { EnvelopeKey, KeyResolver } from '../../src/main/crypto/envelope.js';

test('identical originals retain distinct item-key custody and independent deletion', async () => {
  const refs = new Map([
    ['a', 'a'.repeat(64)],
    ['b', 'b'.repeat(64)],
  ]);
  const keys: EnvelopeKey[] = [1, 2, 3].map((id) => ({ id, key: randomBytes(32) }));
  const resolve: KeyResolver = (id) => keys.find((key) => key.id === id)?.key;
  const store = new BlobStore({
    dataDir: mkdtempSync(join(tmpdir(), 'overlook-scoped-blobs-')),
    scopedRefForPhoto: (id) => refs.get(id),
  });
  await store.init();
  const bytes = Buffer.from('same content in three encryption domains');
  const ordinary = await store.putOriginal(Readable.from([bytes]), keys[0]!, 'ordinary');
  const first = await store.putScopedOriginal(Readable.from([bytes]), keys[1]!, 'a', refs.get('a')!);
  const second = await store.putScopedOriginal(Readable.from([bytes]), keys[2]!, 'b', refs.get('b')!);
  assert.equal(first.contentHash, ordinary.contentHash);
  assert.equal(second.contentHash, ordinary.contentHash);
  for (const id of ['ordinary', 'a', 'b']) {
    assert.equal(store.hasOriginal(ordinary.contentHash, id), true);
    assert.deepEqual(await buffer(store.getStream(ordinary.contentHash, resolve, id)), bytes);
  }
  const ciphertext = await buffer(store.getEncryptedStream(ordinary.contentHash, 'a'));
  await assert.rejects(store.putScopedOriginal(Readable.from([bytes]), keys[2]!, 'b', refs.get('a')!), /custody/u);
  await store.deleteOriginal(ordinary.contentHash, 'a');
  assert.equal(store.hasOriginal(ordinary.contentHash, 'a'), false);
  await store.restoreOriginal(ordinary.contentHash, Readable.from([ciphertext]), resolve, 'a');
  assert.deepEqual(await buffer(store.getStream(ordinary.contentHash, resolve, 'a')), bytes);
  await store.deleteOriginal(ordinary.contentHash, 'a');
  assert.deepEqual(await buffer(store.getStream(ordinary.contentHash, resolve, 'b')), bytes);
  assert.deepEqual(await buffer(store.getStream(ordinary.contentHash, resolve, 'ordinary')), bytes);
});
