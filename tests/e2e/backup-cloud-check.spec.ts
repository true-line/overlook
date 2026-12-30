import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import sharp from 'sharp';

import { expect, test, type LaunchedApp, type LaunchSpec } from './support/app.js';
import { mkE2eTmpDir } from './support/tmp-dir.js';

async function reopenWithPcloudFixture(launchOverlook: (spec: LaunchSpec) => Promise<LaunchedApp>, automatic: boolean) {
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
  if (automatic) await setup.page.evaluate('window.overlook.settings.set({ patch: { autoBackupOnImport: true } })');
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
globalThis.pcloudCheck = { calls: 0, legacyReads: 0, quotaRefusals: 0, mode: 'legacy-auth', reject: null };
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const check = globalThis.pcloudCheck;
  if (url.hostname === 'dl.pcloud.test') return Promise.resolve(new Response('synthetic bootstrap bytes'));
  if (url.hostname !== 'api.pcloud.com') return originalFetch(input, init);
  const respond = (result, fields = {}) => Promise.resolve(Response.json({ result, ...fields }));
  if (url.pathname === '/getfilelink') {
    if (check.mode === 'quota' || !init.body.get('path').endsWith('/recovery/bootstrap.ovrb')) return respond(2009);
    check.legacyReads += 1;
    if (check.legacyReads === 1) return respond(0, { hosts: ['dl.pcloud.test'], path: '/bootstrap' });
    return respond(check.mode === 'legacy-quota' ? 2008 : 2000, { error: 'synthetic private response' });
  }
  if (url.pathname === '/checksumfile') return check.mode === 'quota' ? respond(2009) : respond(0, { metadata: { size: 25 } });
  if (url.pathname === '/createfolderifnotexists') return respond(0);
  if (url.pathname === '/uploadfile' && check.mode === 'quota') {
    check.quotaRefusals += 1;
    return respond(2008);
  }
  if (url.pathname !== '/userinfo') throw new Error('Unexpected pCloud fixture request');
  check.calls += 1;
  if (check.calls === 1) {
    return new Promise((resolve, reject) => {
      const abort = () => {
        check.aborted = true;
        reject(init.signal.reason);
      };
      init.signal.addEventListener('abort', abort, { once: true });
      check.reject = () => {
        init.signal.removeEventListener('abort', abort);
        resolve(new Response(null, { status: 503 }));
      };
    });
  }
  return respond(0, { userid: 927001, email: 'synthetic@pcloud.e2e' });
};
await import('./out/main/index.js');`,
  );
  const { app, page } = await launchOverlook({ userData, appDir: testApp, env: pcloud });
  await page.evaluate(`(() => {
    window.cloudCheckFailures = 0;
    window.overlook.backup.onCompleted(({ cloudCheckFailure }) => {
      if (cloudCheckFailure !== undefined) window.cloudCheckFailures += 1;
    });
  })()`);
  return { app, page };
}

test('manual backup reports a failed pCloud check before upload and lets the user retry', async ({ launchOverlook }) => {
  test.setTimeout(60_000);
  const { app, page } = await reopenWithPcloudFixture(launchOverlook, false);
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
  expect(await page.evaluate('window.cloudCheckFailures')).toBe(1);
  await notification.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(notification).toContainText('Check the backup provider connection in Settings');
  expect(await app.evaluate('globalThis.pcloudCheck.legacyReads')).toBe(2);
  await expect(notification).not.toContainText('synthetic private response');
  await app.evaluate(`Object.assign(globalThis.pcloudCheck, { mode: 'legacy-quota', legacyReads: 0 })`);
  await notification.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(notification).toContainText('Cloud backup storage is full');
  expect(await app.evaluate('globalThis.pcloudCheck.legacyReads')).toBe(2);

  await app.evaluate(`globalThis.pcloudCheck.mode = 'quota'`);
  await notification.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect.poll(() => app.evaluate('globalThis.pcloudCheck.quotaRefusals')).toBe(1);
  await expect(notification).toContainText('Cloud backup storage is full');
  await expect(backup).toBeVisible();
  expect(await page.evaluate<{ pending: number; lastBackupAt: string | null }>('window.overlook.library.stats()')).toMatchObject({
    pending: 1,
    lastBackupAt: null,
  });
});

test('reopening starts a queued backup and offers Retry when the pCloud check reaches its deadline', async ({ launchOverlook }) => {
  test.setTimeout(90_000);
  const { app, page } = await reopenWithPcloudFixture(launchOverlook, true);
  const requests = (): Promise<number> => app.evaluate('globalThis.pcloudCheck.calls');
  await expect.poll(requests, { timeout: 15_000 }).toBe(1);
  await expect(page.getByTestId('backup-card').getByRole('progressbar')).toHaveCount(0);
  const backup = page.getByRole('button', { name: 'Back up', exact: true });
  await backup.click();

  await expect.poll(() => app.evaluate('globalThis.pcloudCheck.aborted === true'), { timeout: 35_000 }).toBe(true);
  const notification = page.getByRole('group', { name: 'Notification' });
  await expect(notification).toContainText('Could not check cloud backup');
  expect(await requests()).toBe(1);
  expect(await page.evaluate('window.cloudCheckFailures')).toBe(1);

  await notification.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(notification).toContainText('Check the backup provider connection in Settings');
  expect(await requests()).toBeGreaterThan(1);
  expect(await page.evaluate<{ pending: number; lastBackupAt: string | null }>('window.overlook.library.stats()')).toMatchObject({
    pending: 1,
    lastBackupAt: null,
  });
});
