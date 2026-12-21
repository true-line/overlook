import assert from 'node:assert/strict';
import test from 'node:test';
import type { MessageBoxOptions } from 'electron';
import { reviewCloudChanges } from '../../src/main/backup/cloud-conflict-review.js';
import { disclosureConflictPages } from '../../src/main/backup/cloud-disclosure-review.js';
import type { CloudReview } from '../../src/main/backup/cloud-sync-state.js';
import type { CloudConflict } from '../../src/shared/backup/cloud-sync-merge.js';
import { DEFAULT_DISCLOSURE_POLICY } from '../../src/shared/disclosure/policy.js';

function conflict(count: number): CloudConflict {
  const rows = Array.from({ length: count }, (_, index) => ({
    scope: 'photo',
    scopeId: `photo-${String(index).padStart(4, '0')}`,
    field: 'camera',
    class: 'private',
    widened: false,
  }));
  return {
    id: '["disclosureConfiguration"]',
    path: ['disclosureConfiguration'],
    reason: 'identity',
    localPresent: true,
    cloudPresent: true,
    local: { disclosurePolicy: DEFAULT_DISCLOSURE_POLICY, disclosureOverrides: rows },
    cloud: {
      disclosurePolicy: DEFAULT_DISCLOSURE_POLICY,
      disclosureOverrides: rows.map((row, index) => (index === count - 1 ? { ...row, class: 'shared', widened: true } : row)),
    },
  };
}
function review(finding: CloudConflict): CloudReview {
  return { id: 'review', epoch: 0, session: 'test', localDigest: 'digest', remoteVersion: 'remote', cloud: {}, conflicts: [finding] };
}

test('native disclosure review shows a late override difference instead of identical truncated prefixes', async () => {
  const finding = conflict(100);
  assert.equal(JSON.stringify(finding.local).slice(0, 1500), JSON.stringify(finding.cloud).slice(0, 1500));
  for (const response of [0, 1, 2, -1]) {
    const shown: MessageBoxOptions[] = [];
    const result = await reviewCloudChanges(review(finding), new AbortController().signal, (options) => {
      shown.push(options);
      return Promise.resolve({ response, checkboxChecked: false });
    });
    assert.equal(shown.length, 1);
    assert.match(shown[0]?.detail ?? '', /photo-0099/u);
    assert.match(shown[0]?.detail ?? '', /this device private \(explicit widening: no\); cloud shared \(explicit widening: yes\)/u);
    assert.equal(shown[0]?.defaultId, 0);
    assert.deepEqual(result, response === 1 ? { [finding.id]: 'local' } : response === 2 ? { [finding.id]: 'cloud' } : null);
  }
});

test('large disclosure differences require bounded pages before the complete choice and preserve cancellation', async () => {
  const base = conflict(200);
  assert.ok(base.cloud !== null && typeof base.cloud === 'object' && !Array.isArray(base.cloud));
  assert.ok(Array.isArray(base.cloud['disclosureOverrides']));
  const finding = { ...base, local: { disclosurePolicy: DEFAULT_DISCLOSURE_POLICY, disclosureOverrides: [] } };
  const pages = disclosureConflictPages(finding);
  assert.ok(pages.length > 1);
  assert.ok(pages.every((page) => page.length <= 4000));
  for (const cancel of [true, false]) {
    const shown: MessageBoxOptions[] = [];
    const result = await reviewCloudChanges(review(finding), new AbortController().signal, (options) => {
      shown.push(options);
      if (cancel) return Promise.resolve({ response: 0, checkboxChecked: false });
      return Promise.resolve({ response: options.buttons?.includes('Continue review') ? 1 : 2, checkboxChecked: false });
    });
    assert.deepEqual(result, cancel ? null : { [finding.id]: 'cloud' });
    assert.equal(shown.length, cancel ? 1 : pages.length);
    if (!cancel) {
      assert.ok(shown.slice(0, -1).every((options) => !options.buttons?.includes('Use cloud change')));
      const detail = shown.map((options) => options.detail).join('');
      assert.match(detail, /photo-0000/u);
      assert.match(detail, /photo-0199/u);
    }
  }
  const controller = new AbortController();
  await assert.rejects(
    reviewCloudChanges(review(finding), controller.signal, () => {
      controller.abort();
      return Promise.resolve({ response: 2, checkboxChecked: false });
    }),
    { name: 'AbortError' },
  );
});

test('extracting native review preserves unknown-base consent and opaque protected-family choices', async () => {
  const empty = { ...review(conflict(1)), conflicts: [] };
  for (const response of [0, 1]) {
    assert.deepEqual(
      await reviewCloudChanges(empty, new AbortController().signal, () => Promise.resolve({ response, checkboxChecked: false })),
      response === 1 ? {} : null,
    );
  }
  for (const path of [
    ['protectedFamilies', 'a'],
    ['scopedFamilies', 'item'],
  ]) {
    const finding = { ...conflict(1), path, local: { secret: 'must-not-display' }, cloud: null, cloudPresent: false };
    const result = await reviewCloudChanges(review(finding), new AbortController().signal, (options) => {
      assert.doesNotMatch(options.detail ?? '', /must-not-display/u);
      assert.match(options.detail ?? '', /encrypted records/u);
      assert.match(options.detail ?? '', /removed/u);
      return Promise.resolve({ response: 1, checkboxChecked: false });
    });
    assert.deepEqual(result, { [finding.id]: 'local' });
  }
});
