import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { Page } from '@playwright/test';

import { OsCredentialAnchorStore } from '../../src/main/crypto/credential-anchor.js';
import { publishStagedFile, syncFileData } from '../../src/main/filesystem/durability.js';
import { windowsVolumeFormat } from '../../src/main/filesystem/windows-file-operations.js';
import type { OverlookApi } from '../../src/shared/ipc/api.js';
import { appExited, expect, expectRendererReload, test } from './support/app.js';
import { mkE2eTmpDir } from './support/tmp-dir.js';

const fixtureEnvironment = { OVERLOOK_E2E_CLONE: '1', OVERLOOK_APP_LOCK_TEST_ANCHOR: '1' };
const useNativeStores = process.env['OVERLOOK_CLONE_HOSTED_NATIVE'] === '1';
const diskImage = process.env['OVERLOOK_CLONE_DISK_IMAGE'];
const diskMount = process.env['OVERLOOK_CLONE_DISK_MOUNT'];
const diskFormat = process.env['OVERLOOK_CLONE_DISK_FORMAT'];
const unsupportedMount = process.env['OVERLOOK_CLONE_UNSUPPORTED_MOUNT'];
const run = promisify(execFile);

if (
  (useNativeStores || diskImage !== undefined || diskMount !== undefined || diskFormat !== undefined || unsupportedMount !== undefined) &&
  (process.env['GITHUB_ACTIONS'] !== 'true' || process.env['RUNNER_ENVIRONMENT'] !== 'github-hosted')
) {
  throw new Error('Native clone acceptance requires a disposable GitHub-hosted runner');
}
if (useNativeStores && process.platform !== 'darwin' && process.platform !== 'win32') {
  throw new Error('Native clone acceptance requires macOS or Windows');
}
if (
  (diskImage === undefined) !== (diskMount === undefined) ||
  (diskImage !== undefined && process.platform !== 'darwin' && process.platform !== 'win32')
) {
  throw new Error('The mounted image fixture requires both paths on macOS or Windows');
}

async function changeFixtureMount(operation: 'Attach' | 'Detach', image: string, mount: string): Promise<void> {
  if (process.platform === 'win32') {
    await run('powershell.exe', [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-File',
      'scripts/run-windows-clone-acceptance.ps1',
      '-Operation',
      operation,
      '-ImagePath',
      image,
      '-MountPath',
      mount,
    ]);
  } else if (operation === 'Attach') {
    await run('/usr/bin/hdiutil', ['attach', image, '-mountpoint', mount, '-nobrowse']);
  } else {
    await run('/usr/bin/hdiutil', ['detach', mount]);
  }
}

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

async function unlockLibrary(page: Page, password: string): Promise<void> {
  await page.getByLabel('App password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(page.getByTestId('virtual-grid')).toBeVisible({ timeout: 45_000 });
}

async function recoverLibrary(page: Page, recoveryPassword: string): Promise<void> {
  // Three rejected passwords exercise the actual lockout and recovery view.
  const unlock = page.getByRole('button', { name: 'Unlock', exact: true });
  for (const remaining of [2, 1, 0]) {
    await page.getByLabel('App password', { exact: true }).fill('Deliberately incorrect fixture password');
    await unlock.click();
    if (remaining > 0) {
      await expect(page.getByTestId('app-lock-attempts-remaining')).toHaveText(
        `${remaining} ${remaining === 1 ? 'attempt' : 'attempts'} remaining before recovery`,
        {
          timeout: 30_000,
        },
      );
    }
  }
  await expect(page.getByRole('heading', { name: 'Recovery required' })).toBeVisible({ timeout: 30_000 });
  const newPassword = 'Fixture after recovery 98!';
  await page.getByRole('button', { name: 'Choose recovery key…' }).click();
  await page.getByLabel('Recovery-key password').fill(recoveryPassword);
  await page.getByLabel('New app password', { exact: true }).fill(newPassword);
  await page.getByLabel('Confirm new app password').fill(newPassword);
  await page.getByRole('button', { name: 'Establish new password' }).click();
  await expect(page.getByRole('heading', { name: 'Library locked' })).toBeVisible({ timeout: 45_000 });
  await unlockLibrary(page, newPassword);
}

function testActiveClone(mounted: boolean): void {
  const medium = mounted ? 'on a mounted disk image' : 'on the local volume';
  test(`ACCEPTANCE: the library switcher clones and opens an active library ${medium} (#687)`, async ({ launchOverlook }) => {
    test.setTimeout(90_000);
    const destination =
      mounted && diskMount !== undefined ? join(diskMount, 'active-clone') : mkE2eTmpDir('overlook-e2e-clone-destination-');
    if (mounted) await mkdir(destination);
    const launched = await launchOverlook({
      prefix: 'overlook-e2e-clone-active-',
      env: { ...fixtureEnvironment, OVERLOOK_SEED: '3', OVERLOOK_PICK_LIBRARY_CLONE_DIR: destination },
    });
    const { page } = launched;
    const source = (await listLibraries(page)).libraries.find((library) => library.open);
    if (source === undefined) throw new Error('Cannot locate the active fixture source');
    if (mounted) expect((await stat(destination)).dev).not.toBe((await stat(source.path)).dev);
    const sourceRemote = join(launched.userData, 'mock-remote', source.id);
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
    expect(clone.id).not.toBe(source.id);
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
    expect((await listLibraries(page)).libraries.find((library) => library.id === source.id)?.path).toBe(source.path);
    expect(await readFile(join(source.path, 'library-id'), 'utf8')).toBe(source.id);
    await expectRendererReload(launched, async () => {
      await page.getByTestId('library-trigger').click();
      await page.getByTestId('library-row-My Library').click();
    });
    await expect(page.getByTestId('library-trigger')).toContainText('My Library');
    const originalAlbums = await page.evaluate(() => (globalThis as unknown as { overlook: OverlookApi }).overlook.library.albums());
    expect(originalAlbums.albums.map(({ name }) => name)).not.toContain('Only in the clone');
  });
}
testActiveClone(false);
if (diskImage !== undefined) testActiveClone(true);

function testCrashRecovery(mounted: boolean): void {
  const medium = mounted ? 'on a mounted disk image' : 'on the local volume';
  test(`ACCEPTANCE: after a crash an inactive clone ${medium} is hidden until explicitly resumed (#687)`, async ({ launchOverlook }) => {
    test.setTimeout(120_000);
    const destination =
      mounted && diskMount !== undefined ? join(diskMount, 'interrupted-clone') : mkE2eTmpDir('overlook-e2e-clone-interrupted-');
    if (mounted) await mkdir(destination);
    const launched = await launchOverlook({
      prefix: 'overlook-e2e-clone-inactive-',
      env: {
        ...fixtureEnvironment,
        OVERLOOK_SEED: '1',
        OVERLOOK_PICK_LIBRARY_CLONE_DIR: destination,
        OVERLOOK_E2E_CLONE_FAULT: 'published',
      },
    });
    const { page } = launched;
    const sourceName = mounted ? 'Inactive source' : 'My Library';
    if (!mounted) {
      expect(await backup(page)).toMatchObject({ failed: 0, skipped: null });
      const offload = await page.evaluate(() =>
        (globalThis as unknown as { overlook: OverlookApi }).overlook.backup.offload({ photoIds: ['01J8SEEDPHOTO0000'] }),
      );
      expect(offload.offloaded).toBe(1);
    }
    await page.evaluate(() =>
      (globalThis as unknown as { overlook: OverlookApi }).overlook.libraries.create({ name: 'Inactive source', path: null }),
    );
    if (!mounted) {
      await expectRendererReload(
        launched,
        async () => {
          await page.getByTestId('library-trigger').click();
          await page.getByTestId('library-row-Inactive source').click();
        },
        { readyTestId: 'empty-state' },
      );
    }
    const source = (await listLibraries(page)).libraries.find(({ name }) => name === sourceName);
    if (source === undefined) throw new Error('Cannot locate the inactive fixture source');
    expect(source.open).toBe(false);
    if (mounted) expect((await stat(destination)).dev).not.toBe((await stat(source.path)).dev);
    const sourceRemote = join(launched.userData, 'mock-remote', source.id);
    const remoteBefore = mounted ? null : await snapshotBackup(sourceRemote);
    const before = await snapshotPackage(source.path);
    await chooseClone(page, sourceName);
    await page.getByRole('button', { name: 'Choose destination…' }).click();
    await page.getByRole('button', { name: 'Clone', exact: true }).click();
    await appExited(launched);

    const [folder] = await readdir(destination);
    expect(folder).toBeDefined();
    if (mounted && diskImage !== undefined && diskMount !== undefined) {
      await changeFixtureMount('Detach', diskImage, diskMount);
      expect(existsSync(destination)).toBe(false);
    }
    const restarted = await launchOverlook({
      userData: launched.userData,
      env: fixtureEnvironment,
      readyTestId: mounted ? 'virtual-grid' : 'library-trigger',
    });
    expect((await listLibraries(restarted.page)).libraries).toHaveLength(2);
    await restarted.page.getByTestId('library-trigger').click();
    await restarted.page.getByRole('button', { name: `Interrupted clone: Copy of ${sourceName}` }).click();
    const resume = restarted.page.getByRole('button', { name: 'Resume clone' });
    if (mounted && diskImage !== undefined && diskMount !== undefined) {
      await resume.click();
      await expect(restarted.page.getByText('Reconnect or choose the destination again.')).toBeVisible();
      expect((await listLibraries(restarted.page)).libraries).toHaveLength(2);
      await changeFixtureMount('Attach', diskImage, diskMount);
      expect(existsSync(join(destination, folder ?? ''))).toBe(true);
    }
    const directAdd = await restarted.page.evaluate(
      (path) => (globalThis as unknown as { overlook: OverlookApi }).overlook.libraries.add({ path }),
      join(destination, folder ?? ''),
    );
    expect(directAdd).toEqual({ ok: false, reason: 'not-a-library' });
    await resume.click();
    await expect(restarted.page.getByText(`Created Copy of ${sourceName}.`)).toBeVisible();
    const { libraries } = await listLibraries(restarted.page);
    expect(libraries).toHaveLength(3);
    expect(await snapshotPackage(source.path)).toEqual(before);
    if (remoteBefore !== null) {
      expect(await snapshotBackup(sourceRemote)).toEqual(remoteBefore);
      const clone = libraries.find(({ name }) => name === `Copy of ${sourceName}`);
      if (clone === undefined) throw new Error('Cannot locate the fixture clone');
      expect(existsSync(join(launched.userData, 'mock-remote', clone.id))).toBe(false);
      const originals = await readdir(join(clone.path, 'blobs'), { recursive: true, withFileTypes: true });
      expect(originals.filter((entry) => entry.isFile())).toHaveLength(1);
    }
  });
}
testCrashRecovery(false);
if (diskImage !== undefined) testCrashRecovery(true);

if (process.platform === 'win32' && diskMount !== undefined && (diskFormat === 'exFAT' || diskFormat === 'FAT32')) {
  test('FAT atomic publication has exactly one winner and preserves the complete bytes', async () => {
    expect((await windowsVolumeFormat(diskMount)).toUpperCase()).toBe(diskFormat.toUpperCase());
    const folder = join(diskMount, 'atomic-publish');
    await mkdir(folder);
    const stages = [join(folder, 'first'), join(folder, 'second')];
    const bytes = [Buffer.alloc(8192, 0x51), Buffer.alloc(32768, 0x73)];
    await Promise.all(
      stages.map(async (stage, index) => {
        await writeFile(stage, bytes[index] ?? Buffer.alloc(0), { flag: 'wx' });
        await syncFileData(stage);
      }),
    );
    const final = join(folder, 'original');
    const results = await Promise.allSettled(stages.map((stage) => publishStagedFile(stage, final)));
    const winner = results.findIndex((result) => result.status === 'fulfilled');
    const loser = results.findIndex((result) => result.status === 'rejected');
    expect(winner).toBeGreaterThanOrEqual(0);
    expect(loser).toBeGreaterThanOrEqual(0);
    expect(results[loser]).toMatchObject({ reason: { code: 'EEXIST' } });
    expect(await readFile(final)).toEqual(bytes[winner]);
    expect(await readFile(stages[loser] ?? '')).toEqual(bytes[loser]);
  });
}

if (process.platform !== 'win32' && process.getuid?.() !== 0) {
  test('ACCEPTANCE: a read-only destination directory cannot register a clone (#687)', async ({ launchOverlook }) => {
    const destination = mkE2eTmpDir('overlook-e2e-clone-readonly-');
    const { page } = await launchOverlook({
      prefix: 'overlook-e2e-clone-permission-',
      env: { ...fixtureEnvironment, OVERLOOK_SEED: '1', OVERLOOK_PICK_LIBRARY_CLONE_DIR: destination },
    });
    const before = await listLibraries(page);
    await chmod(destination, 0o500);
    try {
      await chooseClone(page, 'My Library');
      await page.getByRole('button', { name: 'Choose destination…' }).click();
      const clone = page.getByRole('button', { name: 'Clone', exact: true });
      if (process.platform === 'darwin') await expect(clone).toBeDisabled();
      else await clone.click();
      await expect(page.getByRole('alert')).toContainText('Cloning could not finish');
      expect(await readdir(destination)).toEqual([]);
      expect(await listLibraries(page)).toEqual(before);
      await expect(page.getByTestId('virtual-grid').locator('.ovl-grid__cell')).toHaveCount(1);
    } finally {
      await chmod(destination, 0o700);
    }
  });
}

if (process.platform === 'darwin' && unsupportedMount !== undefined) {
  test('ACCEPTANCE: macOS exFAT refuses cloning before leaving any staging (#687)', async ({ launchOverlook }) => {
    const destination = join(unsupportedMount, 'refused-clone');
    await mkdir(destination);
    const { page } = await launchOverlook({
      prefix: 'overlook-e2e-clone-exfat-refusal-',
      env: { ...fixtureEnvironment, OVERLOOK_SEED: '1', OVERLOOK_PICK_LIBRARY_CLONE_DIR: destination },
    });
    const before = await listLibraries(page);
    await chooseClone(page, 'My Library');
    await page.getByRole('button', { name: 'Choose destination…' }).click();
    await expect(page.getByRole('alert')).toContainText('Choose a folder on an APFS volume.');
    await expect(page.getByRole('button', { name: 'Clone', exact: true })).toBeDisabled();
    const [source] = before.libraries;
    if (source === undefined) throw new Error('Expected the seeded source library.');
    expect(
      await page.evaluate(async (id) => {
        const { libraryClone } = (globalThis as unknown as { overlook: OverlookApi }).overlook;
        const picked = await libraryClone.pick();
        if (picked === null) throw new Error('Expected the authorized destination.');
        return libraryClone.start({ id, ...picked, name: 'Refused clone' });
      }, source.id),
    ).toEqual({ ok: false, reason: 'destination-macos-filesystem' });
    expect(await readdir(destination)).toEqual([]);
    expect(await page.evaluate(() => (globalThis as unknown as { overlook: OverlookApi }).overlook.libraryClone.status())).toMatchObject({
      pending: [],
    });
    expect(await listLibraries(page)).toEqual(before);
    await expect(page.getByTestId('virtual-grid').locator('.ovl-grid__cell')).toHaveCount(1);
  });
}

const companionPhoto = 'clone-protected-companion.jpg';
const ALL_PROTECTED_KINDS = ['mid', 'original', 'sidecar', 'thumb'];

async function createCompanionSource(): Promise<string> {
  const directory = mkE2eTmpDir('overlook-e2e-clone-companion-');
  await copyFile(join(import.meta.dirname, '../fixtures/exif/exif-full.jpg'), join(directory, companionPhoto));
  await writeFile(
    join(directory, 'clone-protected-companion.xmp'),
    '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dc="http://purl.org/dc/elements/1.1/"><rdf:Description><dc:subject><rdf:Bag><rdf:li>Clone companion fixture</rdf:li></rdf:Bag></dc:subject></rdf:Description></rdf:RDF></x:xmpmeta>',
  );
  return directory;
}

async function importCompanionFixture(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(page.getByText(/JPG · 1 sidecar$/u)).toBeVisible();
  await page.getByRole('button', { name: 'Import 1 photo', exact: true }).click();
  await expect(page.getByText('All 1 photo imported and encrypted.')).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Show in library' }).click();
}

async function protectedKinds(libraryPath: string): Promise<string[]> {
  const files = await readdir(join(libraryPath, 'protected-blobs'), { recursive: true, withFileTypes: true });
  return files
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name.split('.')[1] ?? '')
    .sort();
}

function testLockedClone(native: boolean): void {
  const storage = native ? 'native credential storage' : 'fixture credential storage';
  test(`ACCEPTANCE: a locked source and its protected album get independent destination custody with ${storage} (#687)`, async ({
    launchOverlook,
  }) => {
    test.setTimeout(native ? 240_000 : 120_000);
    const mounted = native && diskMount !== undefined;
    const destination = mounted ? join(diskMount, 'locked-clone') : mkE2eTmpDir('overlook-e2e-clone-locked-dest-');
    if (mounted) await mkdir(destination);
    const withCompanion = mounted && process.platform === 'win32' && (diskFormat === 'FAT32' || diskFormat === 'exFAT');
    const companionSource = withCompanion ? await createCompanionSource() : undefined;
    const recoveryFile = join(mkE2eTmpDir('overlook-e2e-clone-recovery-'), 'destination.key');
    const recoveryPassword = 'Fixture independent recovery key 93!';
    const env = {
      ...fixtureEnvironment,
      ...(native ? { OVERLOOK_APP_LOCK_TEST_ANCHOR: '0', OVERLOOK_INSECURE_KEYSTORE: '0' } : {}),
      OVERLOOK_PICK_LIBRARY_CLONE_DIR: destination,
      OVERLOOK_PICK_CLONE_RECOVERY_KEY: recoveryFile,
      OVERLOOK_KEY_IMPORT_SOURCE: recoveryFile,
      ...(companionSource === undefined ? {} : { OVERLOOK_IMPORT_SOURCE: companionSource }),
    };
    let launched = await launchOverlook({
      prefix: 'overlook-e2e-clone-locked-',
      env: { ...env, OVERLOOK_SEED: withCompanion ? '2' : '3' },
    });
    let { page } = launched;
    if (native) expect(await launched.app.evaluate(({ safeStorage }) => safeStorage.isEncryptionAvailable())).toBe(true);
    if (process.platform === 'win32' || process.platform === 'darwin') {
      // Browser automation does not reset desktop idle time on native runners.
      // The desktop can be past the default limit before the fixture even starts.
      const idleSeconds = await launched.app.evaluate(({ powerMonitor }) => powerMonitor.getSystemIdleTime());
      console.log(`${process.platform} fixture desktop had been idle for ${idleSeconds} seconds before enrollment`);
      const settings = await page.evaluate(async () => {
        const api = (globalThis as unknown as { overlook: OverlookApi }).overlook;
        return (await api.settings.set({ patch: { appLockIdle: '30' } })).settings;
      });
      expect(settings.appLockIdle).toBe('30');
    }
    const sourcePassword = 'Fixture original app password 53!';
    const destinationPassword = 'Fixture destination app password 92!';
    const albumPassword = 'Fixture original album password 41!';
    const nextAlbumPassword = 'Fixture destination album password 76!';
    if (withCompanion) await importCompanionFixture(page);
    const fixture = await page.evaluate(
      async ({ password, fileName }) => {
        const api = (globalThis as unknown as { overlook: OverlookApi }).overlook;
        const { album } = await api.albums.create({ name: 'Sealed fixture album' });
        const { photos } = await api.library.page({ source: 'all', limit: 10 });
        const photo = fileName === null ? photos[0] : photos.find((entry) => entry.fileName === fileName);
        if (photos.length !== 3 || photo === undefined) throw new Error('Expected the fixture original among three photos');
        const { added } = await api.albums.addPhotos({ albumId: album.id, photoIds: [photo.id] });
        if (added !== 1) throw new Error('Could not add the selected original to the protected album');
        const result = await api.protectedAlbums.protect({ albumId: album.id, password });
        if (!result.ok || result.albumId === null) throw new Error('Cannot provision the fixture album');
        const authorized = await api.protectedAlbums.unlock({ albumId: result.albumId, password });
        if (!authorized.ok) throw new Error('Cannot verify the protected source membership');
        const { photos: sealed } = await api.protectedAlbums.page({ albumId: result.albumId, limit: 10 });
        await api.protectedAlbums.relock({ albumId: result.albumId });
        return { albumId: result.albumId, expected: photo.id, sealed: sealed.map(({ id }) => id) };
      },
      { password: albumPassword, fileName: withCompanion ? companionPhoto : null },
    );
    expect(fixture.sealed).toEqual([fixture.expected]);
    const protectedId = fixture.albumId;
    const {
      libraries: [source],
    } = await listLibraries(page);
    if (source === undefined) throw new Error('Cannot resolve the fixture source');
    if (withCompanion) expect(await protectedKinds(source.path)).toEqual(ALL_PROTECTED_KINDS);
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
    await unlockLibrary(page, sourcePassword);
    const originalLock = await readFile(join(source.path, 'master.key'));

    await chooseClone(page, 'My Library');
    await expect(page.getByText('Sealed fixture album', { exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Choose destination…' }).click();
    const lock = page.getByRole('group', { name: 'Library lock' });
    await lock.getByLabel('Source password').fill(sourcePassword);
    await lock.getByLabel('New clone password').fill(destinationPassword);
    await lock.getByLabel('Confirm new password').fill(destinationPassword);
    await lock.getByLabel('Recovery key password', { exact: true }).fill(recoveryPassword);
    await lock.getByLabel('Confirm recovery key password').fill(recoveryPassword);
    await lock.getByRole('button', { name: 'Choose where to save the recovery key…' }).click();
    const album = page.getByRole('group', { name: 'Protected album 1' });
    await album.getByLabel('Source password').fill(albumPassword);
    await album.getByLabel('New clone password').fill(nextAlbumPassword);
    await album.getByLabel('Confirm new password').fill(nextAlbumPassword);
    await page.getByRole('button', { name: 'Clone', exact: true }).click();
    await expect(page.getByText('Created Copy of My Library.')).toBeVisible({ timeout: native ? 90_000 : 30_000 });
    const clone = (await listLibraries(page)).libraries.find(({ name }) => name === 'Copy of My Library');
    if (clone === undefined) throw new Error('Cannot resolve the fixture clone');
    if (mounted) expect((await stat(clone.path)).dev).not.toBe((await stat(source.path)).dev);
    if (withCompanion) expect(await protectedKinds(clone.path)).toEqual(ALL_PROTECTED_KINDS);
    expect(existsSync(recoveryFile)).toBe(true);
    expect(await readFile(join(source.path, 'master.key'))).toEqual(originalLock);
    if (native) {
      const sourceAnchor = new OsCredentialAnchorStore({ account: source.id, dataDir: source.path });
      const cloneAnchor = new OsCredentialAnchorStore({ account: clone.id, dataDir: clone.path });
      expect(sourceAnchor.read()?.libraryId).toBe(source.id);
      expect(cloneAnchor.read()?.libraryId).toBe(clone.id);
    }
    await expectRendererReload(launched, () => page.getByRole('button', { name: 'Open clone' }).click(), { readyTestId: 'lock-screen' });
    await unlockLibrary(page, destinationPassword);
    await expect(page.getByTestId('virtual-grid').locator('.ovl-grid__cell')).toHaveCount(2);
    const authorization = await page.evaluate(
      async ({ albumId, before, after }) => {
        const api = (globalThis as unknown as { overlook: OverlookApi }).overlook;
        const locked = await api.protectedAlbums.list();
        const refused = await api.protectedAlbums.unlock({ albumId, password: before });
        const accepted = await api.protectedAlbums.unlock({ albumId, password: after });
        const summary = await api.protectedAlbums.summary({ albumId });
        const { photos } = await api.protectedAlbums.page({ albumId, limit: 10 });
        await api.protectedAlbums.relock({ albumId });
        return { locked, refused, accepted, summary, sealed: photos.map(({ id }) => id) };
      },
      { albumId: protectedId, before: albumPassword, after: nextAlbumPassword },
    );
    expect(authorization.locked.albums).toEqual([{ id: protectedId, label: 'Protected album', locked: true }]);
    expect(authorization.refused.ok).toBe(false);
    expect(authorization.accepted.ok).toBe(true);
    expect(authorization.summary).toMatchObject({ name: 'Sealed fixture album', count: 1 });
    expect(authorization.sealed).toEqual(fixture.sealed);
    const cloneProtectedRemote = await backUpProtected(page, join(launched.userData, 'mock-remote', clone.id, 'protected'));
    expect(cloneProtectedRemote.length).toBe(sourceProtectedRemote.length);
    expect(cloneProtectedRemote).not.toEqual(sourceProtectedRemote);
    expect(await snapshotBackup(join(sourceRemote, 'protected'))).toEqual(sourceProtectedRemote);
    await launched.close();
    launched = await launchOverlook({ userData: launched.userData, env, readyTestId: 'lock-screen' });
    page = launched.page;
    await recoverLibrary(page, recoveryPassword);
    await expect(page.getByTestId('virtual-grid').locator('.ovl-grid__cell')).toHaveCount(2);
    await chooseClone(page, source.name);
    await expect(page.getByText('Open and unlock the source library before cloning it.')).toBeVisible();
    await expectRendererReload(launched, () => page.getByRole('button', { name: 'Open source library' }).click(), {
      readyTestId: 'lock-screen',
    });
    await unlockLibrary(page, sourcePassword);
    await expect(page.getByTestId('virtual-grid').locator('.ovl-grid__cell')).toHaveCount(2);
    expect(
      await page.evaluate(
        ({ albumId, password }) =>
          (globalThis as unknown as { overlook: OverlookApi }).overlook.protectedAlbums.unlock({ albumId, password }),
        { albumId: protectedId, password: albumPassword },
      ),
    ).toMatchObject({ ok: true });
  });
}
testLockedClone(false);
if (useNativeStores) testLockedClone(true);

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
