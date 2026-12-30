import { access, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import sharp from 'sharp';

import { AUTO_BACKUP_EDIT_DEBOUNCE_MS } from '../../src/main/backup/auto-backup.js';
import { expect, test } from './support/app.js';
import { mkE2eTmpDir } from './support/tmp-dir.js';

test('a stopped backup resumes for an existing library on its first registry launch', async ({ launchOverlook }) => {
  test.setTimeout(120_000);
  const batchSize = 256;
  const card = mkE2eTmpDir('overlook-e2e-backup-import-');
  const jpeg = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'black' } })
    .jpeg()
    .toBuffer();
  for (let index = 0; index < batchSize; index += 1) {
    // A JPEG comment makes each generated image distinct to the import deduper.
    const comment = Buffer.from([0xff, 0xfe, 0, 4, index >> 8, index & 0xff]);
    await writeFile(join(card, `${String(index)}.jpg`), Buffer.concat([jpeg.subarray(0, 2), comment, jpeg.subarray(2)]));
  }

  const first = await launchOverlook({
    prefix: 'overlook-e2e-backup-restart-',
    readyTestId: null,
    env: { OVERLOOK_IMPORT_SOURCE: card, OVERLOOK_BACKUP_FAULT: 'put' },
  });
  await first.page.getByRole('button', { name: 'Start a new library' }).click();
  await first.page.getByRole('button', { name: 'Import', exact: true }).click();
  await first.page.getByRole('button', { name: `Import ${String(batchSize)} photos` }).click();
  await expect(first.page.getByText(`All ${String(batchSize)} photos imported and encrypted.`)).toBeVisible({ timeout: 45_000 });
  await first.page.getByRole('button', { name: 'Show in library' }).click();
  await expect(first.page.getByTestId('screen-reader-announcer-assertive')).toContainText(/Backup: \d+ failed/u, { timeout: 25_000 });
  await expect(first.page.getByTestId('sync-state')).toContainText(`${String(batchSize)} → Local mock`);
  await expect(first.page.getByRole('button', { name: 'Back up', exact: true })).toBeVisible();
  await first.page.evaluate('window.overlook.settings.set({ patch: { autoBackupOnImport: false } })');
  await first.close();

  const manualOnly = await launchOverlook({ userData: first.userData });
  await expect(manualOnly.page.getByRole('button', { name: 'Back up', exact: true })).toBeVisible();
  // Allow the startup scheduler to fire before checking that no upload happened.
  await delay(AUTO_BACKUP_EDIT_DEBOUNCE_MS * 2);
  expect(await manualOnly.page.evaluate<{ pending: number; lastBackupAt: string | null }>('window.overlook.library.stats()')).toMatchObject(
    {
      pending: batchSize,
      lastBackupAt: null,
    },
  );
  await manualOnly.page.evaluate('window.overlook.settings.set({ patch: { autoBackupOnImport: true } })');
  await manualOnly.close();

  // Recreate the layout of a pre-registry installation: the database and its
  // backup ledger already exist, but migration must register the library in place.
  await access(join(first.userData, 'library', 'library.db'));
  await rename(join(first.userData, 'libraries.json'), join(first.userData, 'libraries.saved.json'));
  const reopened = await launchOverlook({ userData: first.userData });
  await expect(reopened.page.getByTestId('sync-state')).toContainText('All backed up', { timeout: 20_000 });
  await expect(reopened.page.getByRole('button', { name: 'Back up', exact: true })).toBeHidden();
  await expect(reopened.page.getByRole('button', { name: 'Import', exact: true })).toBeVisible();
  expect(await reopened.page.evaluate<{ pending: number; lastBackupAt: string | null }>('window.overlook.library.stats()')).toMatchObject({
    pending: 0,
    lastBackupAt: expect.any(String),
  });
});
