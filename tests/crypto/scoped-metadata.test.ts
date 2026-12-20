import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';

import { openScopedMetadata, sealScopedMetadata } from '../../src/main/crypto/scoped-metadata.js';
import type { EnvelopeKey, KeyResolver } from '../../src/main/crypto/envelope.js';

test('scoped metadata is authenticated to its library, kind, object and key reference', async () => {
  const key: EnvelopeKey = { id: 8, key: randomBytes(32), reference: { keyRef: randomBytes(16).toString('hex'), version: 1 } };
  const resolver: KeyResolver = Object.assign((id: number) => (id === key.id ? key.key : undefined), {
    byReference: (ref: { keyRef: string; version: number }) =>
      ref.keyRef === key.reference?.keyRef && ref.version === key.reference.version ? { id: key.id, key: key.key } : undefined,
  });
  const context = { libraryId: 'library', kind: 'item' as const, objectId: 'photo' };
  const metadata = { fileName: 'private-name.jpg', tags: ['private-tag'] };
  const sealed = await sealScopedMetadata(key, context, metadata);
  assert.equal(sealed.includes(Buffer.from('private-name.jpg')), false);
  assert.deepEqual(await openScopedMetadata(resolver, context, sealed), metadata);
  await assert.rejects(openScopedMetadata(resolver, { ...context, objectId: 'other' }, sealed));
  await assert.rejects(openScopedMetadata(resolver, { ...context, kind: 'space' }, sealed));
  await assert.rejects(openScopedMetadata(resolver, { ...context, libraryId: 'other' }, sealed));
  const corrupted = Buffer.from(sealed);
  corrupted[corrupted.length - 1] = (corrupted[corrupted.length - 1] ?? 0) ^ 1;
  await assert.rejects(openScopedMetadata(resolver, context, corrupted));
  await assert.rejects(openScopedMetadata(() => undefined, context, sealed));
});
