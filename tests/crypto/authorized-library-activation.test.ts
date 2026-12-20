import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AuthorizedLibraryActivation } from '../../src/main/crypto/authorized-library-activation.js';

test('authorized activation borrows a copy only during activation and clears it on failure', () => {
  const master = Buffer.alloc(32, 7);
  let borrowed: Buffer | undefined;
  let unlocked = 0;
  const activation = new AuthorizedLibraryActivation(
    () => {
      unlocked += 1;
    },
    () => {
      borrowed = activation.key;
      assert.notEqual(borrowed, master);
      assert.deepEqual(borrowed, master);
      throw new Error('activation failed');
    },
  );
  activation.open();
  assert.equal(unlocked, 1);
  assert.equal(borrowed, undefined);
  assert.throws(() => activation.open(master), /activation failed/u);
  assert.equal(unlocked, 2);
  assert.equal(activation.key, undefined);
  assert.deepEqual(borrowed, Buffer.alloc(32));
  assert.deepEqual(master, Buffer.alloc(32, 7));
});
