import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { mergeCloudValues, type CloudValue } from '../../src/shared/backup/cloud-sync-merge.js';

const photo = { id: 'p', contentHash: 'original', title: 'before', description: 'before', deletedAt: null };
const snapshot = (photos: CloudValue[], extra: Record<string, CloudValue> = {}): CloudValue => ({ photos, albums: [], ...extra });

describe('cloud common-base reconciliation', () => {
  it('merges independent additions and field changes without timestamp priority', () => {
    const base = snapshot([photo]);
    const local = snapshot([
      { ...photo, title: 'local' },
      { ...photo, id: 'l' },
    ]);
    const cloud = snapshot([
      { ...photo, description: 'cloud' },
      { ...photo, id: 'r' },
    ]);
    const result = mergeCloudValues(base, local, cloud);
    assert.deepEqual(result.unresolved, []);
    assert.deepEqual(
      result.merged,
      snapshot([
        { ...photo, id: 'l' },
        { ...photo, title: 'local', description: 'cloud' },
        { ...photo, id: 'r' },
      ]),
    );
  });

  it('requires a bound choice for different edits to the same field', () => {
    const base = snapshot([photo]);
    const local = snapshot([{ ...photo, title: 'local' }]);
    const cloud = snapshot([{ ...photo, title: 'cloud' }]);
    const first = mergeCloudValues(base, local, cloud);
    assert.equal(first.unresolved.length, 1);
    const id = first.unresolved[0]?.id;
    assert.ok(id);
    const resolved = mergeCloudValues(base, local, cloud, { [id]: 'cloud' });
    assert.deepEqual(resolved.unresolved, []);
    assert.deepEqual(resolved.merged, cloud);
    assert.throws(() => mergeCloudValues(base, local, local, { [id]: 'cloud' }), /stale/u);
  });

  it('does not let an unchanged root bypass remote deletion review', () => {
    const base = snapshot([photo]);
    for (const cloud of [snapshot([]), snapshot([{ ...photo, deletedAt: 'later' }])]) {
      const result = mergeCloudValues(base, base, cloud);
      assert.equal(result.unresolved.length, 1);
      assert.equal(result.unresolved[0]?.reason, 'delete-review');
      assert.deepEqual(result.merged, base);
    }
  });

  it('reviews delete versus edit in both directions and coalesces equal changes', () => {
    const base = snapshot([photo]);
    const edit = snapshot([{ ...photo, title: 'edited' }]);
    const gone = snapshot([]);
    assert.equal(mergeCloudValues(base, edit, gone).unresolved[0]?.reason, 'delete-edit');
    assert.equal(mergeCloudValues(base, gone, edit).unresolved[0]?.reason, 'delete-edit');
    assert.deepEqual(mergeCloudValues(base, edit, edit).merged, edit);
    assert.deepEqual(mergeCloudValues(base, gone, gone).unresolved, []);
  });

  it('merges independent tag additions and removals', () => {
    const base = snapshot([{ ...photo, userTags: ['keep', 'remove'] }]);
    const local = snapshot([{ ...photo, userTags: ['keep', 'local'] }]);
    const cloud = snapshot([{ ...photo, userTags: ['keep', 'remove', 'cloud'] }]);
    const result = mergeCloudValues(base, local, cloud);
    assert.deepEqual(result.merged, snapshot([{ ...photo, userTags: ['cloud', 'keep', 'local'] }]));
    assert.deepEqual(result.unresolved, []);
  });

  it('keeps original identity replacement and concurrent ordering explicit', () => {
    const base = snapshot([photo], { albums: [{ id: 'a', photoIds: ['a', 'b', 'c'] }] });
    const local = snapshot([photo], { albums: [{ id: 'a', photoIds: ['b', 'a', 'c'] }] });
    const cloud = snapshot([{ ...photo, contentHash: 'replacement' }], { albums: [{ id: 'a', photoIds: ['a', 'c', 'b'] }] });
    assert.deepEqual(
      mergeCloudValues(base, local, cloud)
        .unresolved.map((item) => item.reason)
        .sort(),
      ['identity', 'order'],
    );
  });

  it('does not discard competing edit heads or unknown-base changes', () => {
    const base = snapshot([photo], { editHeads: { p: 'base' } });
    const local = snapshot([photo], { editHeads: { p: 'local' } });
    const cloud = snapshot([photo], { editHeads: { p: 'cloud' } });
    assert.equal(mergeCloudValues(base, local, cloud).unresolved[0]?.reason, 'edit-head');
    assert.equal(mergeCloudValues({}, snapshot([{ ...photo, title: 'l' }]), snapshot([{ ...photo, title: 'r' }])).unresolved.length, 1);
  });

  it('rejects repeated identities before a merge can hide records', () => {
    assert.throws(() => mergeCloudValues(snapshot([photo]), snapshot([photo, photo]), snapshot([{ ...photo, title: 'x' }])), /repeats/u);
  });
});
