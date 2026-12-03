import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { test } from 'node:test';
import { initializeC2pa } from '../../src/main/provenance/c2pa-initialization.js';
import { createC2paMessageQueue } from '../../src/main/provenance/c2pa-message-queue.js';

test('SDK resource, WASM and import startup failures remain unavailable, never asset unsupported (#1112)', async () => {
  assert.equal(await initializeC2pa({ readWasm: () => Promise.reject(new Error('missing packaged WASM')) }), null);
  assert.equal(await initializeC2pa({ readWasm: () => Promise.resolve(Buffer.from('invalid WASM')) }), null);
  assert.equal(
    await initializeC2pa({
      readWasm: () => Promise.resolve(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0])),
      loadSdk: () => Promise.reject(new Error('SDK unavailable')),
    }),
    null,
  );
});
test('a fast control message cannot overtake a slow Blob hydration (#1112)', async () => {
  let release: () => void = () => undefined;
  const hydrated = new Promise<void>((resolve) => {
    release = resolve;
  });
  const delivered: string[] = [];
  const errors: unknown[] = [];
  const enqueue = createC2paMessageQueue((error) => errors.push(error));
  enqueue(async () => {
    await hydrated;
    delivered.push('large Blob');
  });
  enqueue(() => {
    delivered.push('small control');
    return Promise.resolve();
  });
  await nextTurn();
  assert.equal(delivered.length, 0);
  release();
  await nextTurn();
  assert.deepEqual(delivered, ['large Blob', 'small control']);
  assert.equal(errors.length, 0);
  enqueue(() => Promise.reject(new Error('hydration failed')));
  enqueue(() => {
    delivered.push('must not dispatch');
    return Promise.resolve();
  });
  await nextTurn();
  assert.equal(errors.length, 1);
  assert.equal(delivered.length, 2);
});
