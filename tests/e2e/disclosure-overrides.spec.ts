import { test, expect } from './support/app.js';

// #1139: real main/renderer scope settings, not a renderer-only class preview.
test('album narrowing and explicit photo widening reach Export without changing a sibling', async ({ launchOverlook }) => {
  const { page } = await launchOverlook({ prefix: 'overlook-e2e-disclosure-overrides-', env: { OVERLOOK_SEED: '3' } });
  await page.getByTestId('virtual-grid').waitFor();
  await page.evaluate(`(async () => {
    const ids = ['01J8SEEDPHOTO0000', '01J8SEEDPHOTO0001'];
    const { album } = await window.overlook.albums.create({ name: 'Scoped album' });
    await window.overlook.albums.addPhotos({ albumId: album.id, photoIds: ids });
    await window.overlook.library.updateMetadata({ photoIds: ids, title: 'Scoped title' });
  })()`);
  const album = page.locator('.ovl-sidebar__albumrow', { hasText: 'Scoped album' });
  await album.hover();
  await page.getByRole('button', { name: 'Actions for Scoped album', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Disclosure…', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'Album disclosure', exact: true });
  const albumTitle = sheet.getByTestId('disclosure-override-title');
  await expect(albumTitle).toHaveAttribute('data-class', 'shared');
  await albumTitle.getByRole('radio', { name: 'Private', exact: true }).click();
  await expect(albumTitle).toHaveAttribute('data-class', 'private');
  await sheet.locator('.ovl-dialog__footer').getByRole('button', { name: 'Close', exact: true }).click();
  await expect(sheet).toHaveCount(0);

  await page.getByRole('button', { name: /^Select IMG_4021\.RAF(?:,|$)/u }).click();
  await page.keyboard.press('i');
  const inspector = page.getByRole('complementary', { name: 'Inspector' });
  await inspector.locator('summary', { hasText: 'Photo disclosure' }).click();
  const photoTitle = inspector.getByTestId('disclosure-override-title');
  await expect(photoTitle).toHaveText(/Inherited: Private.*Resolved: Private/u);
  await photoTitle.getByRole('radio', { name: 'Shared', exact: true }).click();
  await expect(photoTitle).toHaveAttribute('data-class', 'private');
  await photoTitle.getByRole('button', { name: 'Confirm widening', exact: true }).click();
  await expect(photoTitle).toHaveAttribute('data-class', 'shared');
  await page.getByTestId('selection-pill').getByRole('button', { name: 'Export', exact: true }).click();
  await expect(page.getByTestId('disclosure-row-title')).toHaveAttribute('data-disclosed', '1');
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: /^Select IMG_4028\.JPG(?:,|$)/u }).click();
  await page.getByRole('button', { name: /^Deselect IMG_4021\.RAF(?:,|$)/u }).click();
  await inspector.locator('summary', { hasText: 'Photo disclosure' }).click();
  await expect(inspector.getByTestId('disclosure-override-title')).toHaveAttribute('data-class', 'private');
  await page.getByTestId('selection-pill').getByRole('button', { name: 'Export', exact: true }).click();
  await expect(page.getByTestId('disclosure-row-title')).toHaveAttribute('data-disclosed', '0');
  await page.keyboard.press('Escape');
});
