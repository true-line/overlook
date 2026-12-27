import type { Page } from '@playwright/test';

import type { OverlookApi } from '../../src/shared/ipc/api.js';
import { expect, test } from './support/app.js';

const albumName = 'Print queue';
const tag = 'Winter print run';
const password = 'Winter print run test password!';
const firstName = 'IMG_4021.RAF';
const secondName = 'IMG_4028.JPG';
const thirdName = 'IMG_4035.JPG';
const noMatchName = 'IMG_4042.JPG';
const firstId = '01J8SEEDPHOTO0000';
const secondId = '01J8SEEDPHOTO0001';
const thirdId = '01J8SEEDPHOTO0002';

async function seed(page: Page): Promise<{ albumId: string; libraryId: string }> {
  return page.evaluate(
    async ({ albumName, tag, photoIds }) => {
      const { overlook } = globalThis as unknown as { overlook: OverlookApi };
      await overlook.settings.set({ patch: { autoBackupOnImport: false } });
      const { album } = await overlook.albums.create({ name: albumName });
      await overlook.albums.setTags({ albumId: album.id, tags: [tag] });
      await overlook.library.updateMetadata({ photoIds, addTags: [tag] });
      return { albumId: album.id, libraryId: (await overlook.libraries.current()).library.id };
    },
    { albumName, tag, photoIds: [firstId, secondId, thirdId] },
  );
}

async function openInfo(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: 'Open ' + name }).focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('i');
  await expect(page.getByTestId('inspector')).toContainText(name);
}

async function albumCount(page: Page, albumId: string): Promise<number | undefined> {
  return page.evaluate(async (id) => {
    const { overlook } = globalThis as unknown as { overlook: OverlookApi };
    return (await overlook.library.albums()).albums.find((album) => album.id === id)?.count;
  }, albumId);
}

test('Inspector explains Add, undoes only new membership, and remembers dismissal across restart', async ({ launchOverlook }) => {
  test.setTimeout(90_000);
  const first = await launchOverlook({ prefix: 'overlook-recommendations-info-', env: { OVERLOOK_SEED: '4' } });
  const { page } = first;
  const { albumId } = await seed(page);
  await openInfo(page, firstName);
  const inspector = page.getByTestId('inspector');
  await expect(inspector.getByRole('heading', { name: 'Suggested albums' })).toBeVisible();
  await expect(inspector).toContainText('This photo and album share the “Winter print run” tag.');
  const add = inspector.getByRole('button', { name: 'Add to Print queue' });
  await add.focus();
  await expect(add).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => albumCount(page, albumId)).toBe(1);
  await expect(inspector).toContainText('Added 1 photo to Print queue.');
  await inspector.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(inspector).toContainText('Album addition undone.');
  await expect.poll(() => albumCount(page, albumId)).toBe(0);

  await page.keyboard.press('ArrowRight');
  await expect(inspector).toContainText(secondName);
  await inspector.getByRole('button', { name: 'Add to Print queue' }).click();
  await expect.poll(() => albumCount(page, albumId)).toBe(1);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => albumCount(page, albumId)).toBe(0);
  await page.keyboard.press('ArrowLeft');
  await expect(inspector).toContainText(firstName);
  await page.keyboard.press('ArrowRight');
  await expect(inspector).toContainText(secondName);
  await expect(inspector.getByRole('button', { name: 'Add to Print queue' })).toHaveCount(0);
  await page.keyboard.press('ArrowRight');
  await expect(inspector).toContainText(thirdName);
  await inspector.getByRole('button', { name: 'Dismiss suggestion for Print queue' }).click();
  await expect(inspector.getByText('Suggestion dismissed.')).toBeVisible();
  await inspector.getByRole('button', { name: 'Undo dismissal' }).click();
  await expect(inspector.getByRole('button', { name: 'Add to Print queue' })).toBeVisible();
  await inspector.getByRole('button', { name: 'Dismiss suggestion for Print queue' }).click();
  await expect(inspector.getByText('Suggestion dismissed.')).toBeVisible();
  await first.close();

  const second = await launchOverlook({ userData: first.userData });
  await openInfo(second.page, thirdName);
  const reopened = second.page.getByTestId('inspector');
  await expect(reopened.getByRole('heading', { name: 'Suggested albums' })).toHaveCount(0);
  await second.page.keyboard.press('ArrowRight');
  await expect(reopened).toContainText(noMatchName);
  await expect(reopened.getByRole('heading', { name: 'Suggested albums' })).toHaveCount(0);
});

test('selection review groups photos, supports opt-out and rejects stale scope after lock and switch', async ({ launchOverlook }) => {
  test.setTimeout(90_000);
  const { app, page } = await launchOverlook({
    prefix: 'overlook-recommendations-review-',
    env: { OVERLOOK_SEED: '4', OVERLOOK_APP_LOCK_TEST_ANCHOR: '1' },
  });
  const fixture = await seed(page);
  for (const name of [firstName, secondName]) {
    const cell = page.locator('.ovl-grid__cell').filter({ has: page.getByRole('button', { name: 'Open ' + name }) });
    await cell.hover();
    await cell.locator('.ovl-tile__select').click();
  }
  await page.getByRole('button', { name: 'Add to album' }).click();
  await page.getByRole('menuitem', { name: /Print queue/u }).waitFor();
  await page.getByRole('button', { name: 'Review album suggestions…' }).click();
  const review = page.getByRole('dialog', { name: 'Review album suggestions' });
  await expect(review.getByRole('button', { name: 'Add 2 to Print queue' })).toBeVisible();
  const includeSecond = review.getByRole('checkbox', { name: 'Include ' + secondName + ' in Print queue' });
  await includeSecond.focus();
  await page.keyboard.press('ControlOrMeta+k');
  await expect(includeSecond).toBeFocused();
  await includeSecond.uncheck();
  await review.getByRole('button', { name: 'Add 1 to Print queue' }).click();
  await expect(review.getByText('Added 1 photo to Print queue.')).toBeVisible();
  await expect.poll(() => albumCount(page, fixture.albumId)).toBe(1);
  await review.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.poll(() => albumCount(page, fixture.albumId)).toBe(0);
  await review.getByRole('button', { name: 'Close review' }).click();
  await expect(page.getByTestId('selection-pill')).toContainText('2 selected');
  await page.keyboard.press('ControlOrMeta+k');
  await expect(page.getByRole('searchbox', { name: 'Search library' })).toBeFocused();

  const before = await page.evaluate(
    async ({ libraryId, photoId }) => {
      const { overlook } = globalThis as unknown as { overlook: OverlookApi };
      return overlook.albums.recommendations({ libraryId, photoIds: [photoId] });
    },
    { libraryId: fixture.libraryId, photoId: secondId },
  );
  expect(before.results[0]?.matches[0]?.albumId).toBe(fixture.albumId);
  const scope = before.scope;
  if (scope === null) throw new Error('fixture requires an unlocked recommendation scope');
  await page
    .evaluate(async (value) => {
      const { overlook } = globalThis as unknown as { overlook: OverlookApi };
      await overlook.appLock.configure({ password: value });
    }, password)
    .catch((error: unknown) => {
      if (!/context|destroyed|navigation|Target/iu.test(String(error))) throw error;
    });
  await expect(page.getByTestId('lock-screen')).toBeVisible();
  const stale = { scope, mode: 'inspector' as const, albumId: fixture.albumId, name: albumName, photoIds: [secondId] };
  const tryStale = (target: Page) =>
    target.evaluate(async (request) => {
      const { overlook } = globalThis as unknown as { overlook: OverlookApi };
      try {
        return (await overlook.albums.addRecommendation(request)).added;
      } catch {
        return 0;
      }
    }, stale);
  expect(await tryStale(page)).toBe(0);
  await page.getByLabel('App password').fill(password);
  await page.getByRole('button', { name: 'Unlock' }).click();
  await page.getByTestId('virtual-grid').waitFor();
  expect(await tryStale(page)).toBe(0);

  await page
    .evaluate(async (value) => {
      const { overlook } = globalThis as unknown as { overlook: OverlookApi };
      await overlook.appLock.remove({ password: value });
    }, password)
    .catch((error: unknown) => {
      if (!/context|destroyed|navigation|Target/iu.test(String(error))) throw error;
    });
  await page.getByTestId('virtual-grid').waitFor();
  const secondLibraryId = await page.evaluate(async () => {
    const { overlook } = globalThis as unknown as { overlook: OverlookApi };
    return (await overlook.libraries.create({ name: 'Other library', path: null })).library.id;
  });
  await page
    .evaluate(async (id) => {
      const { overlook } = globalThis as unknown as { overlook: OverlookApi };
      await overlook.libraries.open({ id });
    }, secondLibraryId)
    .catch((error: unknown) => {
      if (!/context|destroyed|navigation|Target/iu.test(String(error))) throw error;
    });
  const switched = await app.firstWindow();
  await switched.getByTestId('empty-state').waitFor();
  await expect
    .poll(() =>
      switched.evaluate(async () => {
        const { overlook } = globalThis as unknown as { overlook: OverlookApi };
        return (await overlook.libraries.current()).library.id;
      }),
    )
    .toBe(secondLibraryId);
  expect(await tryStale(switched)).toBe(0);
  await expect(switched.getByRole('heading', { name: 'Suggested albums' })).toHaveCount(0);
});

test('detached Inspector shows and accepts recommendations for its focused photo', async ({ launchOverlook }) => {
  test.setTimeout(60_000);
  const { app, page } = await launchOverlook({ prefix: 'overlook-recommendations-detached-', env: { OVERLOOK_SEED: '4' } });
  const fixture = await seed(page);
  await page.locator('.ovl-grid__cell').first().click();
  const next = app.waitForEvent('window');
  await page.keyboard.press('ControlOrMeta+Shift+i');
  const detached = await next;
  const info = detached.getByTestId('inspector');
  await expect(info).toContainText(firstName);
  const add = info.getByRole('button', { name: 'Add to Print queue' });
  await expect(add).toBeVisible();
  const invalid = await detached.evaluate(
    async ({ libraryId, photoId }) => {
      const { overlook } = globalThis as unknown as { overlook: OverlookApi };
      return overlook.albums.recommendations({ libraryId, photoIds: [photoId] });
    },
    { libraryId: fixture.libraryId, photoId: secondId },
  );
  expect(invalid).toEqual({ scope: null, results: [] });
  await add.click();
  await expect(info).toContainText('Added 1 photo to Print queue.');
  await info.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(info).toContainText('Album addition undone.');
});
