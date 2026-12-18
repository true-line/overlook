import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';

import type { OverlookApi } from '../../src/shared/ipc/api.js';
import { mkE2eTmpDir } from './support/tmp-dir.js';

function launch(userData: string, extra: Record<string, string> = {}): Promise<ElectronApplication> {
  return electron.launch({
    args: ['.'],
    env: { ...process.env, OVERLOOK_USER_DATA: userData, OVERLOOK_INSECURE_KEYSTORE: '1', ...extra },
  });
}

for (const scenario of ['missing-directory', 'corrupt-database'] as const) {
  for (const action of ['open', 'create'] as const) {
    test(`ACCEPTANCE: ${scenario} startup library recovers through ${action} without closing Overlook (#1583)`, async () => {
      test.setTimeout(90_000);
      const userData = mkE2eTmpDir('overlook-startup-recovery-');
      let app = await launch(userData, { OVERLOOK_SEED: '1' });
      let target = join(userData, 'New library.overlooklibrary');
      try {
        let page = await app.firstWindow();
        await page.getByTestId('virtual-grid').waitFor();
        const current = await page.evaluate(async () => {
          const api = (globalThis as unknown as { overlook: OverlookApi }).overlook;
          return (await api.libraries.current()).library;
        });
        const missingId = current.id;
        const missingPath = current.path;
        if (action === 'open') {
          const other = await page.evaluate(async () => {
            const api = (globalThis as unknown as { overlook: OverlookApi }).overlook;
            return (await api.libraries.create({ name: 'Other library', path: null })).library;
          });
          target = other.path;
        }
        await app.close();
        if (scenario === 'missing-directory') renameSync(missingPath, `${missingPath}.offline`);
        else writeFileSync(join(missingPath, 'library.db'), 'nonempty corrupt database');
        app = await launch(userData, {
          OVERLOOK_STARTUP_LIBRARY_ACTION: action,
          ...(action === 'open' ? { OVERLOOK_PICK_LIBRARY_DIR: target } : { OVERLOOK_PICK_LIBRARY_CREATE_LOCATION: target }),
        });
        page = await app.firstWindow();
        await page.getByTestId('empty-state').waitFor();
        const recovered = await page.evaluate(async () => {
          const api = (globalThis as unknown as { overlook: OverlookApi }).overlook;
          return { current: (await api.libraries.current()).library, libraries: (await api.libraries.list()).libraries };
        });
        expect(recovered.current.path).toBe(target);
        expect(recovered.current.id).not.toBe(missingId);
        expect(recovered.libraries.find((entry) => entry.id === missingId)?.path).toBe(missingPath);
        if (scenario === 'missing-directory') {
          expect(existsSync(missingPath)).toBe(false);
          expect(existsSync(`${missingPath}.offline`)).toBe(true);
        } else expect(readFileSync(join(missingPath, 'library.db'), 'utf8')).toBe('nonempty corrupt database');
        await app.close();
        app = await launch(userData);
        page = await app.firstWindow();
        await page.getByTestId('empty-state').waitFor();
        expect(
          await page.evaluate(async () => {
            const api = (globalThis as unknown as { overlook: OverlookApi }).overlook;
            return (await api.libraries.current()).library.path;
          }),
        ).toBe(target);
      } finally {
        await app.close();
      }
    });
  }
}

test('ACCEPTANCE: malformed registry reaches the desktop recovery error and stays untouched (#1583)', async () => {
  test.setTimeout(60_000);
  const userData = mkE2eTmpDir('overlook-startup-bad-registry-');
  const registryPath = join(userData, 'libraries.json');
  const reportPath = join(userData, 'startup-error.json');
  writeFileSync(registryPath, '{damaged');
  const executable = createRequire(import.meta.url)('electron') as string;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OVERLOOK_USER_DATA: userData,
    OVERLOOK_INSECURE_KEYSTORE: '1',
    OVERLOOK_STARTUP_ERROR_REPORT: reportPath,
  };
  delete env['ELECTRON_RUN_AS_NODE'];
  delete env['OVERLOOK_E2E_OWNER_PID'];
  delete env['OVERLOOK_E2E_OWNER_START'];
  // Match Playwright's Electron launch on Linux; the direct spawn deliberately
  // avoids its injected loader so this exercises the real desktop entry point.
  const args = process.platform === 'linux' ? ['--no-sandbox', '.'] : ['.'];
  const child = spawn(executable, args, { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let errors = '';
  child.stderr.on('data', (value: Buffer) => {
    errors += value.toString();
  });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });
    expect(code, errors).toBe(1);
    expect(existsSync(reportPath), errors).toBe(true);
    expect(readFileSync(reportPath, 'utf8')).toContain('Overlook will not overwrite');
    expect(readFileSync(registryPath, 'utf8')).toBe('{damaged');
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM');
  }
});
