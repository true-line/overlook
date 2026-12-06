import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeCloudSequence } from '../../src/shared/backup/cloud-sequence.js';
test('ordered memberships merge independent adds, removals and one-sided reorders', () => {
  assert.deepEqual(mergeCloudSequence(['a', 'b'], ['a', 'b', 'local'], ['a', 'b', 'cloud']), ['a', 'b', 'cloud', 'local']);
  assert.deepEqual(mergeCloudSequence(['a', 'b', 'c'], ['a', 'c'], ['a', 'b', 'c', 'd']), ['a', 'c', 'd']);
  assert.deepEqual(mergeCloudSequence(['a', 'b', 'c'], ['b', 'a', 'c'], ['a', 'b', 'c', 'd']), ['b', 'a', 'c', 'd']);
  assert.equal(mergeCloudSequence(['a', 'b', 'c'], ['b', 'a', 'c'], ['a', 'c', 'b']), null);
  assert.equal(mergeCloudSequence([], ['x', 'x'], []), null);
});
test('independent insertions are deterministic across device roles; cycles need review', () => {
  const base = ['a', 'b'];
  const left = ['a', 'x', 'b'];
  const right = ['a', 'y', 'b'];
  assert.deepEqual(mergeCloudSequence(base, left, right), mergeCloudSequence(base, right, left));
  assert.equal(mergeCloudSequence(['a', 'b'], ['a', 'x', 'b'], ['a', 'b', 'x']), null);
});
