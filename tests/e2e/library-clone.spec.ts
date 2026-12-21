import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';

import type { OverlookApi } from '../../src/shared/ipc/api.js';
import { appExited, expect, expectRendererReload, test } from './support/app.js';
import { mkE2eTmpDir } from './support/tmp-dir.js';

const fixtureEnvironment = { OVERLOOK_E2E_CLONE: '1', OVERLOOK_APP_LOCK_TEST_ANCHOR: '1' };

async function chooseClone(page: Page, source: string): Promise<void> {
  await page.getByTestId('library-trigger').click();
  await page.getByRole('button', { name: `Actions for ${source}` }).click();
  await page.getByRole('menuitem', { name: 'Clone library…' }).click();
}

function listLibraries(page: Page) {
  return page.evaluate(() => (globalThis as unknown as { overlook: OverlookApi }).overlook.libraries.list());
}

function backup(page: Page) {
  return page.evaluate(() => (globalThis as unknown as { overlook: OverlookApi }).overlook.backup.run({}));
}

async function snapshotBackup(root: string): Promise<Buffer[]> {
  const files = (await readdir(root, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
  const paths = files.map((entry) => join(entry.parentPath, entry.name)).sort();
  return Promise.all(paths.map((path) => readFile(path)));
}

test('ACCEPTANCE: the library switcher clones an active library and opens the independent package (#687)', async ({ launchOverlook }) => {
  test.setTimeout(90_000);
  const destination = mkE2eTmpDir('overlook-e2e-clone-destination-');
  const launched = await launchOverlook({
    prefix: 'overlook-e2e-clone-active-',
    env: { ...fixtureEnvironment, OVERLOOK_SEED: '3', OVERLOOK_PICK_LIBRARY_CLONE_DIR: destination },
  });
  const { page } = launched;
  const source = (await listLibraries(page)).libraries.find((library) => library.open);
  expect(source).toBeDefined();
  const sourceRemote = join(launched.userData, 'mock-remote', source?.id ?? '');
  expect(await backup(page)).toMatchObject({ failed: 0, skipped: null });
  const sourceBackup = await snapshotBackup(sourceRemote);
  expect(sourceBackup.length).toBeGreaterThan(0);

  await chooseClone(page, 'My Library');
  await expect(page.getByRole('textbox', { name: 'Display name' })).toHaveValue('Copy of My Library');
  await page.getByRole('textbox', { name: 'Display name' }).fill('Independent copy');
  await page.getByRole('button', { name: 'Choose destination…' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'available' })).toBeVisible();
  await page.getByRole('button', { name: 'Clone', exact: true }).click();
  await expect(page.getByText('Created Independent copy.')).toBeVisible();

  const clone = (await listLibraries(page)).libraries.find((library) => library.name === 'Independent copy');
  expect(clone?.id).not.toBe(source?.id);
  expect(clone?.open).toBe(false);
  expect(clone?.path).toContain(destination);
  const cloneRemote = join(launched.userData, 'mock-remote', clone?.id ?? '');
  expect(existsSync(cloneRemote)).toBe(false);
  await expectRendererReload(launched, () => page.getByRole('button', { name: 'Open clone' }).click());
  await expect(page.getByTestId('library-trigger')).toContainText('Independent copy');
  await expect(page.getByTestId('virtual-grid').locator('.ovl-grid__cell')).toHaveCount(3);
  expect(await backup(page)).toMatchObject({ uploaded: 3, failed: 0, skipped: null });
  expect((await snapshotBackup(cloneRemote)).length).toBeGreaterThan(0);
  expect(await snapshotBackup(sourceRemote)).toEqual(sourceBackup);
  expect((await listLibraries(page)).libraries.find((library) => library.id === source?.id)?.path).toBe(source?.path);
  expect(await readFile(join(source?.path ?? '', 'library-id'), 'utf8')).toBe(source?.id);
});

test('ACCEPTANCE: after a crash an inactive clone is hidden until explicitly resumed (#687)', async ({ launchOverlook }) => {
  test.setTimeout(120_000);
  const destination = mkE2eTmpDir('overlook-e2e-clone-interrupted-');
  const launched = await launchOverlook({
    prefix: 'overlook-e2e-clone-inactive-',
    env: { ...fixtureEnvironment, OVERLOOK_SEED: '1', OVERLOOK_PICK_LIBRARY_CLONE_DIR: destination, OVERLOOK_E2E_CLONE_FAULT: 'published' },
  });
  const { page } = launched;
  await page.evaluate(() =>
    (globalThis as unknown as { overlook: OverlookApi }).overlook.libraries.create({ name: 'Inactive source', path: null }),
  );
  await chooseClone(page, 'Inactive source');
  await page.getByRole('button', { name: 'Choose destination…' }).click();
  await page.getByRole('button', { name: 'Clone', exact: true }).click();
  await appExited(launched);

  const [folder] = await readdir(destination);
  expect(folder).toBeDefined();
  const restarted = await launchOverlook({ userData: launched.userData, env: fixtureEnvironment });
  expect((await listLibraries(restarted.page)).libraries).toHaveLength(2);
  const directAdd = await restarted.page.evaluate(
    (path) => (globalThis as unknown as { overlook: OverlookApi }).overlook.libraries.add({ path }),
    join(destination, folder ?? ''),
  );
  expect(directAdd).toEqual({ ok: false, reason: 'not-a-library' });
  await restarted.page.getByTestId('library-trigger').click();
  await restarted.page.getByRole('button', { name: 'Interrupted clone: Copy of Inactive source' }).click();
  await restarted.page.getByRole('button', { name: 'Resume clone' }).click();
  await expect(restarted.page.getByText('Created Copy of Inactive source.')).toBeVisible();
  expect((await listLibraries(restarted.page)).libraries).toHaveLength(3);
});
