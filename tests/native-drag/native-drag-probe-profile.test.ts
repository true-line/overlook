import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';

import { nativeDragProbeProfileIfRequested } from '../../src/main/native-drag/native-drag-probe-profile.js';

const probe = {
  argv: ['Overlook', '--overlook-native-drag-probe'],
  platform: 'darwin',
  packaged: true,
  included: true,
} as const;

test('ordinary launches leave profile selection to the app', () => {
  assert.equal(nativeDragProbeProfileIfRequested({ ...probe, argv: ['Overlook'] }), undefined);
});

test('the explicit probe flag requires a packaged macOS probe build', () => {
  for (const options of [{ ...probe, platform: 'linux' } as const, { ...probe, packaged: false }, { ...probe, included: false }]) {
    assert.throws(() => nativeDragProbeProfileIfRequested(options), /requires the signed macOS probe package/u);
  }
});

test('the probe owns an isolated temporary profile and can dispose it twice', (t) => {
  const profile = nativeDragProbeProfileIfRequested(probe);
  assert.ok(profile);
  t.after(profile.dispose);
  assert.equal(dirname(profile.path), tmpdir());
  assert.ok(existsSync(profile.path));
  profile.dispose();
  assert.equal(existsSync(profile.path), false);
});
