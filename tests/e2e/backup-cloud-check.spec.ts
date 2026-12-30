import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import sharp from 'sharp';

import { expect, test } from './support/app.js';
import { mkE2eTmpDir } from './support/tmp-dir.js';

test('manual backup reports a failed pCloud check before upload and lets the user retry', async ({ launchOverlook }) => {
  test.setTimeout(60_000);
  const userData = mkE2eTmpDir('overlook-e2e-cloud-check-');
  const card = mkE2eTmpDir('overlook-e2e-cloud-check-import-');
  await sharp({ create: { width: 8, height: 8, channels: 3, background: 'black' } })
    .jpeg()
    .toFile(join(card, 'synthetic.jpg'));
  const pcloud = { OVERLOOK_PCLOUD_ENABLED: '1', OVERLOOK_PCLOUD_CLIENT_ID: 'public-e2e-client' };
  const setup = await launchOverlook({ userData, readyTestId: null, env: { ...pcloud, OVERLOOK_IMPORT_SOURCE: card } });
  await setup.page.getByRole('button', { name: 'Start a new library' }).click();
  const importButton = setup.page.getByRole('button', { name: 'Import', exact: true });
  await expect(importButton).toBeVisible();
  await setup.page.evaluate(`window.overlook.settings.set({ patch: { providerId: 'pcloud', autoBackupOnImport: false } })`);
  await importButton.click();
  await setup.page.getByRole('button', { name: 'Import 1 photo', exact: true }).click();
  await setup.page.getByRole('button', { name: 'Show in library' }).click();
  await setup.close();

  const custody = join(userData, 'provider-auth', 'pcloud');
  mkdirSync(custody, { recursive: true });
  const record = JSON.stringify({
    accessToken: 'synthetic-fixture-only',
    apiHost: 'api.pcloud.com',
    connectedAt: '2026-07-18T00:00:00.000Z',
    accountId: '927001',
    accountLabel: 'synthetic@pcloud.e2e',
  });
  writeFileSync(join(custody, 'pcloud-auth.bin'), Buffer.from(Buffer.from(record, 'utf8').map((byte) => byte ^ 0x5f)));

  // Install before the main process constructs its pCloud adapter. Keep
  // requests for the provider entirely in the synthetic transport.
  const testApp = mkE2eTmpDir('overlook-e2e-cloud-check-app-');
  symlinkSync(join(process.cwd(), 'out'), join(testApp, 'out'), 'junction');
  writeFileSync(join(testApp, 'package.json'), JSON.stringify({ name: 'overlook', main: 'entry.mjs' }));
  writeFileSync(
    join(testApp, 'entry.mjs'),
    `const originalFetch = globalThis.fetch;
globalThis.pcloudCheck = { calls: 0, reject: null };
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname !== 'api.pcloud.com') return originalFetch(input, init);
  if (url.pathname !== '/userinfo') throw new Error('Unexpected pCloud fixture request');
  globalThis.pcloudCheck.calls += 1;
  if (globalThis.pcloudCheck.calls === 1) {
    return new Promise((resolve, reject) => {
      const abort = () => reject(init.signal.reason);
      init.signal.addEventListener('abort', abort, { once: true });
      globalThis.pcloudCheck.reject = () => {
        init.signal.removeEventListener('abort', abort);
        resolve(new Response(null, { status: 503 }));
      };
    });
  }
  return Promise.resolve(Response.json({ result: 2000, error: 'synthetic private response' }));
};
await import('./out/main/index.js');`,
  );
  const { app, page } = await launchOverlook({ userData, appDir: testApp, env: pcloud });
  const backup = page.getByRole('button', { name: 'Back up', exact: true });
  const requests = (): Promise<number> => app.evaluate('globalThis.pcloudCheck.calls');
  expect(await requests()).toBe(0);
  await backup.click();
  await expect.poll(requests).toBe(1);
  await expect(page.getByTestId('backup-card').getByRole('progressbar')).toHaveCount(0);
  await backup.click();
  await app.evaluate('globalThis.pcloudCheck.reject()');
  const notification = page.getByRole('group', { name: 'Notification' });
  await expect(notification).toContainText('Could not check cloud backup');
  expect(await requests()).toBe(1);
  await notification.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect.poll(requests).toBe(2);
  await expect(notification).toContainText('Check the backup provider connection in Settings');
  await expect(notification).not.toContainText('synthetic private response');
  await expect(backup).toBeVisible();
  expect(await page.evaluate<{ pending: number; lastBackupAt: string | null }>('window.overlook.library.stats()')).toMatchObject({
    pending: 1,
    lastBackupAt: null,
  });
});
