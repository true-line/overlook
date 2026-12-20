import { join } from 'node:path';
import { test, expect, _electron as electron } from '@playwright/test';
import { REMOVE_CLOUD_COPY_AUTHORIZATION } from '../../src/shared/destructive-actions.js';
import type { OverlookApi } from '../../src/shared/ipc/api.js';
import { mkE2eTmpDir } from './support/tmp-dir.js';

test('held-key migration uses real IPC, survives reopening and permits separate source removal', async () => {
  test.setTimeout(150_000);
  const userData = mkE2eTmpDir('overlook-e2e-held-key-');
  const keyFile = join(mkE2eTmpDir('overlook-e2e-held-key-file-'), 'overlook-key.key');
  const password = 'Correct Horse Battery 9!';
  const env = {
    ...process.env,
    OVERLOOK_USER_DATA: userData,
    OVERLOOK_INSECURE_KEYSTORE: '1',
    OVERLOOK_SEED: '4',
    OVERLOOK_SEED_RETIRED_KEY_FROM: '2',
    OVERLOOK_KEY_EXPORT_DESTINATION: keyFile,
    OVERLOOK_KEY_IMPORT_SOURCE: keyFile,
  };
  let app = await electron.launch({ args: ['.'], env });
  try {
    const page = await app.firstWindow();
    await page.getByTestId('virtual-grid').waitFor();
    await page.evaluate(() =>
      (globalThis as unknown as { overlook: OverlookApi }).overlook.settings.set({ patch: { autoBackupOnImport: false } }),
    );
    await page.getByRole('button', { name: 'Settings' }).click();
    await page.getByRole('tab', { name: 'Privacy' }).click();
    await page.getByTestId('keyring-export-2').click();
    await page.getByLabel('Encrypt key file with password').fill(password);
    await page.getByLabel('Confirm password').fill(password);
    await page.getByText('I understand this password cannot be reset or recovered.').click();
    await page.getByTestId('keyring-dialog-export').click();
    await expect(page.getByTestId('keyring-done')).toContainText('Key file saved', { timeout: 30_000 });
    await page.getByTestId('keyring-dialog-done').click();
    await page.getByTestId('keyring-remove-2').click();
    await page.getByText('I have an exported copy of this key').click();
    await page.getByRole('button', { name: 'Remove key permanently' }).click();
    await expect(page.getByTestId('keyring-done')).toContainText('KEY #2 removed');
    await page.getByTestId('keyring-dialog-done').click();
    await page.getByTestId('keyring-import').click();
    await page.getByTestId('keyring-choose-file').click();
    await page.getByLabel('Password', { exact: true }).fill(password);
    await page.getByTestId('keyring-dialog-import').click();
    await expect(page.getByTestId('keyring-done')).toContainText('KEY #2 imported', { timeout: 30_000 });
    await page.getByTestId('keyring-dialog-done').click();

    // The seed's two source-key rows claim remote copies. Mock is a
    // mutable provider, so the real preflight must refuse those claims.
    await page.getByTestId('keyring-migrate-2').click();
    await expect(page.getByRole('alert')).toContainText('This backup provider cannot preserve the required ciphertext generations');
    await expect(page.getByTestId('keyring-migration-start')).toHaveCount(0);
    await page.getByTestId('keyring-migration-close').click();
    const sourceIds = await page.evaluate(async () => {
      const { photos } = await (globalThis as unknown as { overlook: OverlookApi }).overlook.library.page({ source: 'all', limit: 20 });
      return photos.filter((photo) => photo.keyId === 2).map((photo) => photo.id);
    });
    expect(sourceIds).toHaveLength(2);
    // Explicitly choose local-only custody through the production coverage
    // ceremony; do not spoof immutable-provider support or edit the database.
    const exclusion = await page.evaluate(
      ({ ids, authorization }) =>
        (globalThis as unknown as { overlook: OverlookApi }).overlook.coverage.exclude({ photoIds: ids, authorization }),
      { ids: sourceIds, authorization: REMOVE_CLOUD_COPY_AUTHORIZATION },
    );
    expect(exclusion.failed).toBe(0);
    expect(exclusion.excluded).toBe(2);
    await page.getByTestId('keyring-migrate-2').click();
    await expect(page.getByRole('dialog', { name: 'Migrate imported key custody' })).toContainText('KEY #2 → KEY #3');
    await page.getByTestId('keyring-migration-start').click();
    await expect(page.getByTestId('keyring-migration-status')).toContainText('Back up to update remote custody', { timeout: 30_000 });
    await page.getByTestId('keyring-migration-close').click();
    await expect(page.getByTestId('keyring-row-2')).toContainText('nothing sealed');
    const keys = await page.evaluate(() => (globalThis as unknown as { overlook: OverlookApi }).overlook.keyring.list());
    expect(keys.keys.find((key) => key.id === 2)?.usage).toEqual({ photos: 0, sidecars: 0, metadata: 0, bytes: 0 });
    // Removal is a separate Tier M ceremony; migration never removes the key.
    await page.getByTestId('keyring-remove-2').click();
    await expect(page.getByRole('button', { name: 'Remove key', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: 'Remove key', exact: true }).click();
    await expect(page.getByTestId('keyring-done')).toContainText('KEY #2 removed · nothing became locked');
    await page.getByTestId('keyring-dialog-done').click();
    await page.keyboard.press('Escape');
    await expect(page.locator('.ovl-tile--locked')).toHaveCount(0);
    await app.close();
    app = await electron.launch({ args: ['.'], env: { ...env, OVERLOOK_SEED: '0' } });
    const reopened = await app.firstWindow();
    await reopened.getByTestId('virtual-grid').waitFor();
    await expect(reopened.locator('.ovl-tile--locked')).toHaveCount(0);
    const pageResult = await reopened.evaluate(() =>
      (globalThis as unknown as { overlook: OverlookApi }).overlook.library.page({ source: 'all', limit: 20 }),
    );
    expect(pageResult.photos).toHaveLength(4);
    expect(pageResult.photos.filter((photo) => photo.keyId === 2)).toHaveLength(0);
    expect(
      pageResult.photos
        .filter((photo) => sourceIds.includes(photo.id))
        .every((photo) => photo.keyId === 3 && photo.coverage === 'excluded'),
    ).toBe(true);
  } finally {
    await app.close();
  }
});
