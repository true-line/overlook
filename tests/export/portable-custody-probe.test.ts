import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { readPortableCustodyProbe } from '../../src/main/export/portable/custody-probe-profile.js';
import { assertPortableCustodyBudgets, measurePortableCustodyOperation } from '../../src/main/export/portable/custody-probe.js';

const probe = {
  included: true,
  argv: ['Overlook', '--overlook-portable-custody-probe'],
  platform: 'darwin',
  env: { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', OVERLOOK_PORTABLE_CUSTODY_PHASE: 'remember' },
} as const;
const packaged = { isPackaged: true };

test('portable probe requires the compiled flag, an explicit request and a hosted native package', () => {
  assert.equal(readPortableCustodyProbe(packaged, { ...probe, included: false }), undefined);
  assert.equal(readPortableCustodyProbe(packaged, { ...probe, argv: [] }), undefined);
  for (const env of [
    { ...probe.env, GITHUB_ACTIONS: 'false' },
    { ...probe.env, RUNNER_ENVIRONMENT: 'self-hosted' },
  ]) {
    assert.throws(() => readPortableCustodyProbe(packaged, { ...probe, env }), /requires a disposable GitHub-hosted runner/u);
  }
  assert.throws(() => readPortableCustodyProbe(packaged, { ...probe, platform: 'linux' }), /requires a native.*package/u);
  assert.throws(() => readPortableCustodyProbe({ isPackaged: false }, probe), /requires a native.*package/u);
});

test('portable probe confines both phases to a real temporary fixture profile and checks the Windows archive', (t) => {
  const profile = mkdtempSync(path.join(tmpdir(), 'overlook-portable-custody-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const options = { ...probe, env: { ...probe.env, OVERLOOK_PORTABLE_CUSTODY_PROFILE: profile } };
  assert.deepEqual(readPortableCustodyProbe(packaged, options), {
    profile: realpathSync.native(profile),
    phase: 'remember',
    runtime: 'packaged-executable',
  });
  for (const request of [undefined, 'relative', tmpdir()]) {
    assert.throws(() =>
      readPortableCustodyProbe(packaged, { ...options, env: { ...options.env, OVERLOOK_PORTABLE_CUSTODY_PROFILE: request } }),
    );
  }
  assert.throws(
    () => readPortableCustodyProbe(packaged, { ...options, env: { ...options.env, OVERLOOK_PORTABLE_CUSTODY_PHASE: 'unknown' } }),
    /Invalid portable custody probe request/u,
  );
  const nested = path.join(profile, 'overlook-portable-custody-nested');
  mkdirSync(nested);
  const redirected = profile + '-redirected';
  symlinkSync(nested, redirected, 'junction');
  t.after(() => rmSync(redirected, { force: true, recursive: true }));
  for (const requested of [nested, redirected]) {
    assert.throws(
      () => readPortableCustodyProbe(packaged, { ...options, env: { ...options.env, OVERLOOK_PORTABLE_CUSTODY_PROFILE: requested } }),
      /requires its own temporary profile/u,
    );
  }
  const archive = path.join(profile, 'app.asar');
  const archiveDirectory = path.join(nested, 'app.asar');
  const previousNoAsar = process.noAsar;
  process.noAsar = true;
  try {
    // Electron intercepts this filename. The probe gate checks filesystem shape.
    writeFileSync(archive, '');
    mkdirSync(archiveDirectory);
  } finally {
    process.noAsar = previousNoAsar;
  }
  const windows = {
    ...options,
    platform: 'win32' as const,
    env: { ...options.env, OVERLOOK_PORTABLE_CUSTODY_ARCHIVE: '1', OVERLOOK_PORTABLE_CUSTODY_PHASE: 'reopen' },
  };
  const unpackaged = { isPackaged: false, getAppPath: () => archive };
  assert.deepEqual(readPortableCustodyProbe(unpackaged, windows), {
    profile: realpathSync.native(profile),
    phase: 'reopen',
    runtime: 'pinned-electron-archive',
  });
  assert.throws(() => readPortableCustodyProbe(unpackaged, options), /requires a native.*package/u);
  assert.throws(() => readPortableCustodyProbe({ ...unpackaged, getAppPath: () => nested }, windows), /requires a native.*package/u);
  assert.throws(
    () => readPortableCustodyProbe({ ...unpackaged, getAppPath: () => archiveDirectory }, windows),
    /requires a native.*package/u,
  );
});

test('portable probe records over-budget failures without replacing the operation error', async (t) => {
  let now = 0;
  let rss = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(process.memoryUsage, 'rss', () => rss);
  const measurements: Parameters<typeof measurePortableCustodyOperation>[0] = [];
  const primary = new Error('Native operation failed');
  const exceedBudgets = (): void => {
    now += 46_000;
    rss += 400 * 1024 * 1024;
  };
  await assert.rejects(
    measurePortableCustodyOperation(measurements, 'failed', () => {
      exceedBudgets();
      return Promise.reject(primary);
    }),
    (actual) => actual === primary,
  );
  assert.deepEqual(measurements, [{ operation: 'failed', wallMs: 46_000, additionalRssBytes: 400 * 1024 * 1024 }]);
});

test('portable probe checks budgets before publishing success, including expected cancellation', async (t) => {
  let now = 0;
  let rss = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(process.memoryUsage, 'rss', () => rss);
  const measurements: Parameters<typeof measurePortableCustodyOperation>[0] = [];
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    measurePortableCustodyOperation(measurements, 'cancelled', () => {
      now += 46_000;
      return Promise.reject(controller.signal.reason as Error);
    }),
    { name: 'AbortError' },
  );
  assert.throws(() => assertPortableCustodyBudgets(measurements), /cancelled exceeded its scoped time budget/u);
  measurements.length = 0;
  await measurePortableCustodyOperation(measurements, 'rss-only', () => {
    rss += 400 * 1024 * 1024;
    return Promise.resolve();
  });
  assert.throws(() => assertPortableCustodyBudgets(measurements), /rss-only exceeded its scoped RSS budget/u);
});
