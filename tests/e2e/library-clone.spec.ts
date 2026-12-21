import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, readdir, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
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

async function snapshotPackage(root: string): Promise<Record<string, string>> {
  const files = (await readdir(root, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
  return Object.fromEntries(
    await Promise.all(
      files.map(async (entry) => {
        const path = join(entry.parentPath, entry.name);
        const bytes = await readFile(path);
        return [path, createHash('sha256').update(bytes).digest('hex')] as const;
      }),
    ),
  );
}

async function backUpProtected(page: Page, root: string): Promise<Buffer[]> {
  await expect
    .poll(
      async () => {
        const result = await backup(page);
        return { failed: result.failed, skipped: result.skipped, exists: existsSync(root) };
      },
      { timeout: 20_000 },
    )
    .toEqual({ failed: 0, skipped: null, exists: true });
  return snapshotBackup(root);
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
  if (clone === undefined) throw new Error('Cannot locate the independent fixture clone');
  expect(clone.id).not.toBe(source?.id);
  expect(clone.open).toBe(false);
  expect(dirname(clone.path)).toBe(await realpath(destination));
  const cloneRemote = join(launched.userData, 'mock-remote', clone.id);
  expect(existsSync(cloneRemote)).toBe(false);
  await expectRendererReload(launched, () => page.getByRole('button', { name: 'Open clone' }).click());
  await expect(page.getByTestId('library-trigger')).toContainText('Independent copy');
  await expect(page.getByTestId('virtual-grid').locator('.ovl-grid__cell')).toHaveCount(3);
  expect(await backup(page)).toMatchObject({ uploaded: 3, failed: 0, skipped: null });
  expect((await snapshotBackup(cloneRemote)).length).toBeGreaterThan(0);
  expect(await snapshotBackup(sourceRemote)).toEqual(sourceBackup);
  const added = await page.evaluate(async () => {
    const api = (globalThis as unknown as { overlook: OverlookApi }).overlook;
    const { album } = await api.albums.create({ name: 'Only in the clone' });
    return album.name;
  });
  expect(added).toBe('Only in the clone');
  expect((await listLibraries(page)).libraries.find((library) => library.id === source?.id)?.path).toBe(source?.path);
  expect(await readFile(join(source?.path ?? '', 'library-id'), 'utf8')).toBe(source?.id);
  await expectRendererReload(launched, async () => {
    await page.getByTestId('library-trigger').click();
    await page.getByTestId('library-row-My Library').click();
  });
  await expect(page.getByTestId('library-trigger')).toContainText('My Library');
  const originalAlbums = await page.evaluate(() => (globalThis as unknown as { overlook: OverlookApi }).overlook.library.albums());
  expect(originalAlbums.albums.map(({ name }) => name)).not.toContain('Only in the clone');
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
  const source = (await listLibraries(page)).libraries.find(({ name }) => name === 'Inactive source');
  if (source === undefined) throw new Error('Cannot locate the inactive fixture source');
  const before = await snapshotPackage(source.path);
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
  expect(await snapshotPackage(source.path)).toEqual(before);
});

test('ACCEPTANCE: a locked source and its protected album get independent destination custody (#687)', async ({ launchOverlook }) => {
  test.setTimeout(120_000);
  const destination = mkE2eTmpDir('overlook-e2e-clone-locked-dest-');
  const recoveryFile = join(mkE2eTmpDir('overlook-e2e-clone-recovery-'), 'destination.key');
  const launched = await launchOverlook({
    prefix: 'overlook-e2e-clone-locked-',
    env: {
      ...fixtureEnvironment,
      OVERLOOK_SEED: '3',
      OVERLOOK_PICK_LIBRARY_CLONE_DIR: destination,
      OVERLOOK_PICK_CLONE_RECOVERY_KEY: recoveryFile,
    },
  });
  const { page } = launched;
  const sourcePassword = 'Fixture original app password 53!';
  const destinationPassword = 'Fixture destination app password 92!';
  const albumPassword = 'Fixture original album password 41!';
  const nextAlbumPassword = 'Fixture destination album password 76!';
  const protectedId = await page.evaluate(async (password) => {
    const api = (globalThis as unknown as { overlook: OverlookApi }).overlook;
    const { album } = await api.albums.create({ name: 'Sealed fixture album' });
    const { photos } = await api.library.page({ source: 'all', limit: 10 });
    await api.albums.addPhotos({ albumId: album.id, photoIds: [photos[0]?.id ?? 'missing'] });
    const result = await api.protectedAlbums.protect({ albumId: album.id, password });
    if (!result.ok || result.albumId === null) throw new Error('Cannot provision the fixture album');
    await api.protectedAlbums.relock({ albumId: result.albumId });
    return result.albumId;
  }, albumPassword);
  const {
    libraries: [source],
  } = await listLibraries(page);
  if (source === undefined) throw new Error('Cannot resolve the fixture source');
  const sourceRemote = join(launched.userData, 'mock-remote', source.id);
  const sourceProtectedRemote = await backUpProtected(page, join(sourceRemote, 'protected'));
  expect(sourceProtectedRemote.length).toBeGreaterThan(0);
  await expectRendererReload(
    launched,
    () =>
      page
        .evaluate(
          (password) => (globalThis as unknown as { overlook: OverlookApi }).overlook.appLock.configure({ password }),
          sourcePassword,
        )
        .catch(() => undefined),
    { readyTestId: 'lock-screen' },
  );
  await page.getByLabel('App password').fill(sourcePassword);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(page.getByTestId('virtual-grid')).toBeVisible();
  const originalLock = await readFile(join(source.path, 'master.key'));

  await chooseClone(page, 'My Library');
  await expect(page.getByText('Sealed fixture album', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Choose destination…' }).click();
  const lock = page.getByRole('group', { name: 'Library lock' });
  await lock.getByLabel('Source password').fill(sourcePassword);
  await lock.getByLabel('New clone password').fill(destinationPassword);
  await lock.getByLabel('Confirm new password').fill(destinationPassword);
  await lock.getByLabel('Recovery key password', { exact: true }).fill('Fixture independent recovery key 93!');
  await lock.getByLabel('Confirm recovery key password').fill('Fixture independent recovery key 93!');
  await lock.getByRole('button', { name: 'Choose where to save the recovery key…' }).click();
  const album = page.getByRole('group', { name: 'Protected album 1' });
  await album.getByLabel('Source password').fill(albumPassword);
  await album.getByLabel('New clone password').fill(nextAlbumPassword);
  await album.getByLabel('Confirm new password').fill(nextAlbumPassword);
  await page.getByRole('button', { name: 'Clone', exact: true }).click();
  await expect(page.getByText('Created Copy of My Library.')).toBeVisible({ timeout: 30_000 });
  const clone = (await listLibraries(page)).libraries.find(({ name }) => name === 'Copy of My Library');
  if (clone === undefined) throw new Error('Cannot resolve the fixture clone');
  expect(existsSync(recoveryFile)).toBe(true);
  expect(await readFile(join(source.path, 'master.key'))).toEqual(originalLock);
  await expectRendererReload(launched, () => page.getByRole('button', { name: 'Open clone' }).click(), { readyTestId: 'lock-screen' });
  await page.getByLabel('App password').fill(destinationPassword);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(page.getByTestId('virtual-grid').locator('.ovl-grid__cell')).toHaveCount(2);
  const authorization = await page.evaluate(
    async ({ albumId, before, after }) => {
      const api = (globalThis as unknown as { overlook: OverlookApi }).overlook;
      const locked = await api.protectedAlbums.list();
      const refused = await api.protectedAlbums.unlock({ albumId, password: before });
      const accepted = await api.protectedAlbums.unlock({ albumId, password: after });
      const summary = await api.protectedAlbums.summary({ albumId });
      await api.protectedAlbums.relock({ albumId });
      return { locked, refused, accepted, summary };
    },
    { albumId: protectedId, before: albumPassword, after: nextAlbumPassword },
  );
  expect(authorization.locked.albums).toEqual([{ id: protectedId, label: 'Protected album', locked: true }]);
  expect(authorization.refused.ok).toBe(false);
  expect(authorization.accepted.ok).toBe(true);
  expect(authorization.summary).toMatchObject({ name: 'Sealed fixture album', count: 1 });
  const cloneProtectedRemote = await backUpProtected(page, join(launched.userData, 'mock-remote', clone.id, 'protected'));
  expect(cloneProtectedRemote.length).toBe(sourceProtectedRemote.length);
  expect(cloneProtectedRemote).not.toEqual(sourceProtectedRemote);
  expect(await snapshotBackup(join(sourceRemote, 'protected'))).toEqual(sourceProtectedRemote);
  await chooseClone(page, source.name);
  await expect(page.getByText('Open and unlock the source library before cloning it.')).toBeVisible();
  await expectRendererReload(launched, () => page.getByRole('button', { name: 'Open source library' }).click(), {
    readyTestId: 'lock-screen',
  });
  await page.getByLabel('App password').fill(sourcePassword);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(page.getByTestId('virtual-grid').locator('.ovl-grid__cell')).toHaveCount(2);
  expect(
    await page.evaluate(
      ({ albumId, password }) =>
        (globalThis as unknown as { overlook: OverlookApi }).overlook.protectedAlbums.unlock({ albumId, password }),
      { albumId: protectedId, password: albumPassword },
    ),
  ).toMatchObject({ ok: true });
});

test('records foreground response latency separately from total synthetic copy time (#687)', async ({ launchOverlook }, info) => {
  test.setTimeout(90_000);
  const destination = mkE2eTmpDir('overlook-e2e-clone-measure-');
  const { page } = await launchOverlook({
    prefix: 'overlook-e2e-clone-measure-profile-',
    env: {
      ...fixtureEnvironment,
      OVERLOOK_SEED: '120',
      OVERLOOK_PICK_LIBRARY_CLONE_DIR: destination,
    },
  });
  const measured = await page.evaluate(async () => {
    const api = (globalThis as unknown as { overlook: OverlookApi }).overlook;
    const { library } = await api.libraries.current();
    const destination = await api.libraryClone.pick();
    if (destination === null) throw new Error('Fixture picker returned no destination');
    const started = performance.now();
    let finished: number | undefined;
    const work = api.libraryClone.start({ ...destination, id: library.id, name: 'Measured copy' }).finally(() => {
      finished = performance.now();
    });
    const statusDuringCloneMs: number[] = [];
    while (finished === undefined) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      const sent = performance.now();
      await api.libraryClone.status();
      const received = performance.now();
      if (finished === undefined || received <= finished) statusDuringCloneMs.push(received - sent);
    }
    return { result: await work, totalCopyMs: finished - started, statusDuringCloneMs };
  });
  expect(measured.result.ok).toBe(true);
  await info.attach('synthetic-clone-timing', { body: JSON.stringify(measured), contentType: 'application/json' });
  console.log(
    JSON.stringify({
      totalCopyMs: measured.totalCopyMs,
      sampleCount: measured.statusDuringCloneMs.length,
      maxForegroundStatusMs: Math.max(0, ...measured.statusDuringCloneMs),
    }),
  );
});
