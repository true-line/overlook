import { existsSync, renameSync } from 'node:fs';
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

for (const action of ['open', 'create'] as const) {
  test(`ACCEPTANCE: unavailable startup library recovers through ${action} without closing Overlook (#1583)`, async () => {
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
      renameSync(missingPath, `${missingPath}.offline`);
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
      expect(recovered.libraries.find((entry) => entry.id === missingId)).toMatchObject({ path: missingPath, missing: true });
      expect(existsSync(missingPath)).toBe(false);
      expect(existsSync(`${missingPath}.offline`)).toBe(true);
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
