import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';

import { test, expect } from './support/app.js';
import { mkE2eTmpDir } from './support/tmp-dir.js';

const PASSWORD = 'Synthetic-Portable-E2E_2026';
const SOURCE_XMP =
  '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dc="http://purl.org/dc/elements/1.1/"><rdf:Description><dc:subject><rdf:Bag><rdf:li>Portable export fixture</rdf:li></rdf:Bag></dc:subject></rdf:Description></rdf:RDF></x:xmpmeta>';
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function exportSelection(page: Page, mode: string, protection?: 'password' | 'key'): Promise<void> {
  await page.getByTestId('lightbox').getByRole('button', { name: 'Export' }).click();
  await page.getByRole('radio', { name: mode, exact: true }).click();
  if (protection !== undefined) {
    await page.getByRole('switch', { name: 'Decrypt originals' }).click();
    if (protection === 'key') await page.getByRole('radio', { name: 'Generated key' }).click();
    await page.getByLabel(protection === 'password' ? 'Package password' : 'Key file password', { exact: true }).fill(PASSWORD);
    await page.getByLabel('Confirm password', { exact: true }).fill(PASSWORD);
  }
  await page.getByRole('button', { name: /Choose folder/u }).click();
  await page.getByRole('button', { name: 'Export 1 photo', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Export', exact: true });
  await expect(
    dialog.getByText(protection === undefined ? '1 photo exported and decrypted.' : 'Encrypted package saved with 1 photo.'),
  ).toBeVisible({ timeout: 30_000 });
  await dialog.getByRole('button', { name: 'Done' }).click();
}

function newPackage(directory: string, before: ReadonlySet<string>): string {
  const candidates = readdirSync(directory).filter((name) => !before.has(name) && name.endsWith('.overlook.tar.age'));
  expect(candidates).toHaveLength(1);
  const name = candidates[0];
  if (name === undefined) throw new Error('Package did not publish');
  return path.join(directory, name);
}

function recoverWithReference(age: string, recipient: string, encrypted: string, filename: string, key?: string) {
  const output = path.join(recipient, filename + '.tar');
  const args = ['-d', '-o', output, ...(key === undefined ? [] : ['-i', key]), encrypted];
  execFileSync('python3', [path.join(import.meta.dirname, 'support/age-recovery.py'), age, ...args], {
    input: PASSWORD + '\n',
    cwd: recipient,
    env: { PATH: '/usr/bin:/bin', HOME: recipient, LC_ALL: 'C.UTF-8' },
    timeout: 40_000,
  });
  const filenames = execFileSync('tar', ['-tf', output], { cwd: recipient, encoding: 'utf8' }).trim().split('\n');
  return {
    filenames,
    read: (name: string) => execFileSync('tar', ['-xOf', output, '--', name], { cwd: recipient }),
  };
}

test('portable export recovers all three payload modes with standard age and opens from a fresh Keyring', async ({ launchOverlook }) => {
  test.setTimeout(210_000);
  const age = process.env['OVERLOOK_REFERENCE_AGE'];
  test.skip(process.platform !== 'linux', 'The independently pinned reference CLI is installed on hosted Linux');
  test.skip(
    age === undefined && process.env['GITHUB_ACTIONS'] !== 'true',
    'Set OVERLOOK_REFERENCE_AGE to run recipient interoperability locally',
  );
  if (age === undefined) throw new Error('Hosted portable export acceptance requires the pinned reference age client');

  const work = mkE2eTmpDir('overlook-portable-e2e-');
  const source = path.join(work, 'sender');
  const card = path.join(work, 'card');
  const recipient = path.join(work, 'recipient');
  const extraction = path.join(work, 'extracted');
  for (const directory of [source, card, recipient, extraction]) mkdirSync(directory);
  const input = path.join(card, 'IMG_4028.JPG');
  copyFileSync(path.join(import.meta.dirname, '../fixtures/exif/exif-stripped.jpg'), input);
  writeFileSync(path.join(card, 'IMG_4028.xmp'), SOURCE_XMP);
  const keyFile = path.join(source, 'package.key.age');
  const first = await launchOverlook({
    prefix: 'overlook-portable-sender-',
    readyTestId: null,
    env: { OVERLOOK_SEED: '0', OVERLOOK_IMPORT_SOURCE: card, OVERLOOK_EXPORT_DESTINATION: source, OVERLOOK_PORTABLE_KEY_OUTPUT: keyFile },
  });
  const { page } = first;
  await page.getByRole('button', { name: 'Start a new library' }).click();
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(page.getByText(/JPG · 1 sidecar$/u)).toBeVisible();
  await page.getByRole('button', { name: 'Import 1 photo', exact: true }).click();
  await expect(page.getByText('All 1 photo imported and encrypted.')).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Show in library' }).click();
  await page.locator('.ovl-tile__img').first().waitFor();
  await page.locator('.ovl-grid__cell').first().click();
  await expect(page.getByTestId('lightbox')).toContainText('IMG_4028.JPG');
  await expect(page.getByTestId('lightbox-viewport')).toHaveAttribute('data-load-state', 'decoded');
  await page.getByRole('button', { name: /^Rotate clockwise/u }).click();
  await expect(page.getByTestId('lightbox-viewport')).toHaveAttribute('data-orientation-turns', '1');
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.getByTestId('lightbox-viewport')).toHaveAttribute('data-edit-dirty', 'false');

  // Explicit plain controls give byte-for-byte references for both rendering paths.
  await exportSelection(page, 'Original + XMP');
  await exportSelection(page, 'Bake');
  const original = readFileSync(path.join(source, 'IMG_4028.JPG'));
  const sidecar = readFileSync(path.join(source, 'IMG_4028.xmp'));
  expect(original).toEqual(readFileSync(input));
  expect(readFileSync(path.join(source, 'IMG_4028 (1).xmp'))).toEqual(Buffer.from(SOURCE_XMP));
  const baked = readFileSync(path.join(source, 'IMG_4028.jpg'));
  const emit = async (mode: string, protection: 'password' | 'key'): Promise<string> => {
    const before = new Set(readdirSync(source));
    await exportSelection(page, mode, protection);
    return newPackage(source, before);
  };

  const originals = await emit('Original only', 'password');
  const withSidecar = await emit('Original + XMP', 'password');
  const generated = await emit('Bake', 'key');
  await first.close();

  // Only the portable files are copied into the receiving directory.
  const receivedKey = path.join(recipient, 'recovery.key.age');
  const receivedGenerated = path.join(recipient, 'baked.age');
  copyFileSync(keyFile, receivedKey);
  copyFileSync(generated, receivedGenerated);
  copyFileSync(originals, path.join(recipient, 'original.age'));
  copyFileSync(withSidecar, path.join(recipient, 'with-sidecar.age'));

  const independentOriginal = recoverWithReference(age, recipient, path.join(recipient, 'original.age'), 'original');
  expect(independentOriginal.filenames).toEqual(['files/IMG_4028.JPG', 'manifest.json']);
  expect(digest(independentOriginal.read('files/IMG_4028.JPG'))).toBe(digest(original));
  const independentSidecar = recoverWithReference(age, recipient, path.join(recipient, 'with-sidecar.age'), 'with-sidecar');
  expect(independentSidecar.filenames).toEqual(['files/IMG_4028.JPG', 'files/IMG_4028.xmp', 'files/IMG_4028 (1).xmp', 'manifest.json']);
  expect(digest(independentSidecar.read('files/IMG_4028.JPG'))).toBe(digest(original));
  expect(independentSidecar.read('files/IMG_4028.xmp')).toEqual(sidecar);
  expect(independentSidecar.read('files/IMG_4028 (1).xmp')).toEqual(Buffer.from(SOURCE_XMP));
  const manifest = JSON.parse(independentSidecar.read('manifest.json').toString('utf8')) as { members: { path: string; role: string }[] };
  expect(manifest.members).toEqual([
    expect.objectContaining({ path: 'files/IMG_4028.JPG', role: 'photo' }),
    expect.objectContaining({ path: 'files/IMG_4028.xmp', role: 'authored-xmp' }),
    expect.objectContaining({ path: 'files/IMG_4028 (1).xmp', role: 'source-companion' }),
  ]);
  expect(sidecar.toString('utf8')).toContain('tiff:Orientation="6"');
  const independentBaked = recoverWithReference(age, recipient, receivedGenerated, 'baked', receivedKey);
  expect(independentBaked.filenames).toEqual(['files/IMG_4028.jpg', 'manifest.json']);
  expect(digest(independentBaked.read('files/IMG_4028.jpg'))).toBe(digest(baked));
  expect(digest(baked)).not.toBe(digest(original));

  const second = await launchOverlook({
    prefix: 'overlook-portable-recipient-',
    env: {
      OVERLOOK_SEED: '4',
      OVERLOOK_PORTABLE_PACKAGE_INPUT: receivedGenerated,
      OVERLOOK_PORTABLE_KEY_INPUT: receivedKey,
      OVERLOOK_PORTABLE_EXTRACT_DESTINATION: extraction,
    },
  });
  const receivingPage = second.page;
  await receivingPage.getByRole('button', { name: 'Settings' }).click();
  await receivingPage.getByRole('tab', { name: 'Privacy' }).click();
  await receivingPage.getByRole('button', { name: 'Import package key…' }).click();
  await receivingPage.getByLabel('Key file password', { exact: true }).fill('wrong-test-password');
  await receivingPage.getByRole('button', { name: 'Choose key and package…' }).click();
  await expect(receivingPage.getByText('The package, credential, or destination could not be verified.')).toBeVisible();
  await receivingPage.getByLabel('Key file password', { exact: true }).fill(PASSWORD);
  await receivingPage.getByRole('button', { name: 'Choose key and package…' }).click();
  await expect(receivingPage.getByText('The verified package key was added to Keyring.')).toBeVisible();
  await receivingPage.getByRole('button', { name: 'Close', exact: true }).last().click();
  const remembered = receivingPage.getByRole('listitem').filter({ hasText: 'Portable export key' });
  await remembered.getByRole('button', { name: 'Open encrypted export…' }).click();
  await receivingPage.getByRole('button', { name: 'Extract files…' }).click();
  await expect(receivingPage.getByText('Verified files were extracted.')).toBeVisible();
  const directories = readdirSync(extraction);
  expect(directories).toHaveLength(1);
  expect(digest(readFileSync(path.join(extraction, directories[0] ?? '', 'IMG_4028.jpg')))).toBe(digest(baked));
});
