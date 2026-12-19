import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { CopyImportDiagnostics, closeWithFailureDiagnostics } from '../e2e/support/copy-import-diagnostics.js';

test('copy-import snapshots redact native, escaped and encoded fixture roots while preserving errors (#1281)', () => {
  const diagnostics = new CopyImportDiagnostics();
  const source = 'C:\\Users\\runner\\source card';
  const profile = '/private/runner/profile';
  const spellings = [
    source,
    source.replaceAll('\\', '/'),
    JSON.stringify(source).slice(1, -1),
    encodeURI(source),
    encodeURIComponent(source),
    profile,
  ];
  const result = diagnostics.format({
    snapshot: `process=running\nENOENT ${spellings.map((root) => `${root}/image.jpg`).join('\n')}`,
    roots: [
      { path: source, label: '<source>' },
      { path: profile, label: '<profile>' },
    ],
    repetition: 2,
    retry: 0,
  });
  for (const value of spellings) assert.equal(result.includes(value), false, value);
  assert.match(result, /ENOENT <source>/u);
  assert.match(result, /<profile>\/image\.jpg/u);
  assert.match(result, /repetition=2; retry=0/u);
});

test('progress bursts keep fixed latest slots separate from the original application error (#1281)', () => {
  const diagnostics = new CopyImportDiagnostics();
  diagnostics.recordProgress('stage', 'importing');
  for (let index = 1; index <= 30; index += 1) {
    diagnostics.recordProgress('copy', `${String(index)}/30`);
    diagnostics.recordProgress('thumbnails', `${String(index)}/30`);
  }
  const result = diagnostics.format({ snapshot: '[overlook] import failed: EIO', roots: [], repetition: 1, retry: 0 });
  assert.match(result, /import failed: EIO/u);
  assert.match(result, /"copy":"30\/30","thumbnails":"30\/30"/u);
  assert.doesNotMatch(result, /"copy":"1\/30"/u);
});

test('a reporting failure cannot skip app cleanup or replace the test verdict (#1281)', async (t) => {
  const errors = t.mock.method(console, 'error', () => undefined);
  let closed = false;
  await closeWithFailureDiagnostics({
    status: 'timedOut',
    expectedStatus: 'passed',
    report: () => {
      throw new Error('snapshot failed');
    },
    close: () => {
      closed = true;
      return Promise.resolve();
    },
  });
  assert.equal(closed, true);
  assert.equal(errors.mock.callCount(), 1);
});

test('real Playwright whole-test timeouts report stalled onboarding/completion before closing the tracked app (#1281)', (t) => {
  // This runs Playwright's real deadline/fixture teardown with a fake app, not
  // Electron or a browser. Native import qualification stays in hosted E2E.
  const directory = mkdtempSync(join(tmpdir(), 'overlook-copy-diagnostics-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const helper = new URL('../e2e/support/copy-import-diagnostics.js', import.meta.url).href;
  const playwrightTest = import.meta.resolve('@playwright/test');
  const cli = fileURLToPath(new URL('cli.js', import.meta.resolve('playwright/package.json')));
  const config = join(directory, 'playwright.config.mjs');
  writeFileSync(
    config,
    `export default { testDir: ${JSON.stringify(directory)}, testMatch: '*.spec.mjs', timeout: 1000, globalTimeout: 15000, workers: 1, retries: 0, reporter: 'list', outputDir: ${JSON.stringify(join(directory, 'output'))} };`,
  );
  writeFileSync(
    join(directory, 'timeout.spec.mjs'),
    `
import { test as base } from ${JSON.stringify(playwrightTest)};
import { CopyImportDiagnostics, closeWithFailureDiagnostics } from ${JSON.stringify(helper)};
const test = base.extend({
  observedApp: async ({}, use, testInfo) => {
    const diagnostics = new CopyImportDiagnostics();
    let state = 'running';
    await use(diagnostics);
    await closeWithFailureDiagnostics({
      status: testInfo.status,
      expectedStatus: testInfo.expectedStatus,
      report: () => console.log(diagnostics.format({
        snapshot: 'process=' + state + '\\n[overlook] import error ENOENT /fixture/source/image.jpg /fixture/profile/library.db',
        roots: [{ path: '/fixture/source', label: '<source>' }, { path: '/fixture/profile', label: '<profile>' }],
        repetition: 1,
        retry: testInfo.retry,
      })),
      close: async () => { state = 'closed'; console.log('fixture-close:' + diagnostics.phase); },
    });
  },
});
for (const phase of ['Onboarding: Start a new library is available', 'Import 3 photos: clean encrypted-completion summary is visible']) {
  test(phase, async ({ observedApp }) => {
    observedApp.phase = phase;
    observedApp.recordProgress('copy', '1/3');
    await new Promise(() => {});
  });
}
`,
  );
  const env: NodeJS.ProcessEnv = { ...process.env, CI: '1', ELECTRON_RUN_AS_NODE: '1' };
  delete env['NODE_OPTIONS'];
  const result = spawnSync(process.execPath, [cli, 'test', '--config', config], { env, encoding: 'utf8', timeout: 20_000 });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.status, 1, output);
  assert.equal(result.signal, null, output);
  assert.match(output, /Test timeout of 1000ms exceeded/u);
  assert.match(output, /2 failed/u);
  for (const phase of ['Onboarding: Start a new library is available', 'Import 3 photos: clean encrypted-completion summary is visible']) {
    const report = output.indexOf(`[copy-import] phase=${phase}`);
    const close = output.indexOf(`fixture-close:${phase}`);
    assert.ok(report >= 0 && close > report, output);
  }
  assert.match(output, /process=running/u);
  assert.doesNotMatch(output, /process=closed/u);
  assert.match(output, /"copy":"1\/3"/u);
  assert.match(output, /ENOENT <source>\/image\.jpg <profile>\/library\.db/u);
  assert.doesNotMatch(output, /ENOENT \/fixture\/source/u);
});
