import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ExternalOpenRuntime } from '../../src/main/import/external-open-runtime.js';
import { startIntake, type StartupMode } from '../../src/main/startup-intake.js';

const runtime: ExternalOpenRuntime = {
  whenReady: () => Promise.resolve(),
  rendererReady: () => undefined,
  followAuthorization: () => undefined,
  handleLibraryDocuments: () => Promise.resolve(),
  finishBootstrap: () => undefined,
  close: () => undefined,
};

function callsForStartup(mode: StartupMode): string[] {
  const calls: string[] = [];
  startIntake(mode, '/tmp/isolated-profile', {
    createExternalOpenRuntime: ({ isolatedHarnessProfile }) => {
      assert.equal(isolatedHarnessProfile, true);
      calls.push('desktop intake');
      return runtime;
    },
    createHeadlessExternalOpenRuntime: () => {
      calls.push('headless intake');
      return runtime;
    },
    registerSingleInstance: () => calls.push('single instance'),
    registerEarlyRuntime: () => calls.push('window security'),
  });
  return calls;
}

test('desktop startup retains intake, single-instance registration, and window security', () => {
  assert.deepEqual(callsForStartup('desktop'), ['desktop intake', 'single instance', 'window security']);
});

test('headless startup avoids desktop intake and window registration', () => {
  assert.deepEqual(callsForStartup('headless'), ['headless intake']);
});

test('the native drag probe registers window security without desktop intake or single-instance registration', () => {
  assert.deepEqual(callsForStartup('drag-probe'), ['window security', 'headless intake']);
});
