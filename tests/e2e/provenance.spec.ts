import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { C2PA_VALIDATOR_VERSION } from '../../src/shared/library/provenance-validator.js';

import { test, expect } from './support/app.js';
import { mkE2eTmpDir } from './support/tmp-dir.js';

// Real local C2PA checks use an explicitly enabled unpackaged fixture policy.
// Production trust never includes this synthetic signing authority.

const FIXTURES = join(import.meta.dirname, '../fixtures/provenance');
const CARD_FILES = ['declared-generator.jpg', 'signed-valid.jpg', 'signed-tampered.jpg', 'credential-stub.jpg', 'unknown.jpg'] as const;

function makeCard(): string {
  const card = join(mkE2eTmpDir('overlook-e2e-provenance-'), 'PROVENANCE-FIXTURES');
  mkdirSync(card);
  for (const name of CARD_FILES) copyFileSync(join(FIXTURES, name), join(card, name));
  return card;
}

test('AI provenance: signed-valid, tampered, unverifiable and unknown — honest Inspector states', async ({ launchOverlook }) => {
  test.setTimeout(90_000);
  const { page } = await launchOverlook({
    prefix: 'overlook-e2e-provenance-',
    readyTestId: null,
    env: { OVERLOOK_IMPORT_SOURCE: makeCard(), OVERLOOK_C2PA_FIXTURE_TRUST: '1' },
  });
  await page.getByRole('button', { name: 'Start a new library' }).click();
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(page.getByText('PROVENANCE-FIXTURES', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Import 5 photos' }).click();
  await expect(page.getByText('All 5 photos imported and encrypted.')).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Show in library' }).click();
  await expect(page.getByTestId('virtual-grid').locator('.ovl-grid__cell')).toHaveCount(5);

  const inspector = page.getByRole('complementary', { name: 'Inspector' });
  const section = inspector.getByTestId('inspector-provenance');
  const tier = inspector.getByTestId('inspector-provenance-tier');
  // Grid order is the library page order; map file names to tile indexes.
  const order = await page.evaluate<string[]>(
    `window.overlook.library.page({ source: 'all', limit: 10 }).then((r) => r.photos.map((p) => p.fileName))`,
  );
  expect([...order].sort()).toEqual([...CARD_FILES].sort());

  const open = async (fileName: string): Promise<void> => {
    await page.locator('.ovl-grid__cell').nth(order.indexOf(fileName)).click();
    await expect(page.getByTestId('lightbox')).toContainText(fileName);
    await page.keyboard.press('i');
    await expect(section).toHaveAttribute('data-status', 'evaluated');
  };
  const close = async (): Promise<void> => {
    await page.keyboard.press('i');
    await page.keyboard.press('Escape');
  };

  await open('declared-generator.jpg');
  await expect(section).toHaveAttribute('data-tier', 'declared');
  await expect(tier).toHaveText('Declared');
  await expect(section).toContainText('AI-generated — declared by metadata, not verified');
  await expect(section).toContainText('Adobe Firefly 3.0');
  await expect(section).toContainText('trainedAlgorithmicMedia');
  await expect(section).toContainText('not proof');
  await expect(section).toContainText('no network');
  await close();

  await open('signed-valid.jpg');
  await expect(section).toHaveAttribute('data-tier', 'verified');
  await expect(tier).toHaveText('Verified provenance');
  await expect(section).toContainText('Content Credentials valid for these bytes');
  await expect(section).toContainText(C2PA_VALIDATOR_VERSION);
  await expect(section).toContainText('no network');
  await inspector.getByRole('button', { name: 'Re-check' }).click();
  await expect(inspector.getByRole('button', { name: 'Re-check', exact: true })).toBeEnabled();
  await expect(section).toHaveAttribute('data-status', 'evaluated');
  await expect(section).toHaveAttribute('data-stale', 'false');
  await expect(tier).toHaveText('Verified provenance');
  await close();

  await open('signed-tampered.jpg');
  await expect(section).toHaveAttribute('data-tier', 'declared');
  await expect(section).toContainText('Content Credentials invalid for these bytes');
  await expect(section).not.toContainText('Verified provenance');
  await close();

  await open('credential-stub.jpg');
  await expect(section).toHaveAttribute('data-tier', 'declared');
  await expect(section).toContainText('Content Credentials present — not verifiable locally');
  await expect(section).toContainText('unverifiable');
  await expect(section).not.toContainText('Verified provenance');
  await close();

  await open('unknown.jpg');
  await expect(section).toHaveAttribute('data-tier', 'unknown');
  await expect(tier).toHaveText('Unknown');
  await expect(section).toContainText('No supported evidence');
  await expect(section).toContainText('Unknown is not a claim that a person made this image.');
  // Re-check re-evaluates locally and lands on the same honest answer.
  await inspector.getByRole('button', { name: 'Re-check' }).click();
  await expect(inspector.getByRole('button', { name: 'Re-check', exact: true })).toBeEnabled();
  await expect(section).toHaveAttribute('data-status', 'evaluated');
  await expect(section).toHaveAttribute('data-tier', 'unknown');
  await expect(section).toHaveAttribute('data-stale', 'false');
});
