import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';

import { test, expect } from './support/app.js';
import { referenceAge } from './support/reference-age.js';
import { mkE2eTmpDir } from './support/tmp-dir.js';

const PASSWORD = 'Synthetic-Portable-E2E_2026';
const SOURCE_XMP =
  '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dc="http://purl.org/dc/elements/1.1/"><rdf:Description><dc:subject><rdf:Bag><rdf:li>Portable export fixture</rdf:li></rdf:Bag></dc:subject></rdf:Description></rdf:RDF></x:xmpmeta>';
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function exportSelection(page: Page, mode: string, protection?: 'password' | 'key' | 'hybrid'): Promise<void> {
  const lightbox = page.getByTestId('lightbox');
  await lightbox.hover({ position: { x: 24, y: 120 } });
  await lightbox.hover({ position: { x: 44, y: 140 } });
  await expect(lightbox).toHaveAttribute('data-chrome', 'on');
  await lightbox.getByRole('button', { name: 'Export' }).click();
  await page.getByRole('radio', { name: mode, exact: true }).click();
  if (protection !== undefined) {
    await page.getByRole('switch', { name: 'Decrypt originals' }).click();
    await expect(page.getByRole('radio', { name: 'Password', exact: true })).toHaveAttribute('aria-checked', 'true');
    if (protection === 'key') await page.getByRole('radio', { name: 'Generated key' }).click();
    if (protection === 'hybrid') {
      await page.getByRole('radio', { name: 'Hybrid key', exact: true }).click();
      await expect(
        page.getByText('Recipients need a version of Overlook with hybrid recovery support or age v1.3.0 or later.'),
      ).toBeVisible();
    }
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

function recoverWithReference(age: string, recipient: string, encrypted: string, filename: string, key?: string, password = PASSWORD) {
  const output = path.join(recipient, filename + '.tar');
  const args = ['-d', '-o', output, ...(key === undefined ? [] : ['-i', key]), encrypted];
  referenceAge(age, recipient, password, args);
  const filenames = execFileSync('tar', ['-tf', output], { cwd: recipient, encoding: 'utf8' }).trim().split('\n');
  return {
    filenames,
    read: (name: string) => execFileSync('tar', ['-xOf', output, '--', name], { cwd: recipient }),
  };
}

function makeSenderFiles(work: string) {
  const source = path.join(work, 'sender');
  const card = path.join(work, 'card');
  mkdirSync(source);
  mkdirSync(card);
  const input = path.join(card, 'IMG_4028.JPG');
  copyFileSync(path.join(import.meta.dirname, '../fixtures/exif/exif-stripped.jpg'), input);
  writeFileSync(path.join(card, 'IMG_4028.xmp'), SOURCE_XMP);
  const keyFile = path.join(source, 'package.key.age');
  return {
    source,
    input,
    keyFile,
    env: { OVERLOOK_SEED: '0', OVERLOOK_IMPORT_SOURCE: card, OVERLOOK_EXPORT_DESTINATION: source, OVERLOOK_PORTABLE_KEY_OUTPUT: keyFile },
  };
}

async function openEditedFixture(page: Page): Promise<void> {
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
  const { source, input, keyFile, env } = makeSenderFiles(work);
  const recipient = path.join(work, 'recipient');
  const extraction = path.join(work, 'extracted');
  for (const directory of [recipient, extraction]) mkdirSync(directory);
  const first = await launchOverlook({
    prefix: 'overlook-portable-sender-',
    readyTestId: null,
    env,
  });
  const { page } = first;
  await openEditedFixture(page);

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
  expect(readFileSync(generated).subarray(0, 150).toString('latin1')).toContain('\n-> X25519 ');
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
  await expect(
    receivingPage.getByText('The package or credential could not be verified. Check the files and password and try again.'),
  ).toBeVisible();
  await receivingPage.getByLabel('Key file password', { exact: true }).fill(PASSWORD);
  await receivingPage.getByRole('button', { name: 'Choose key and package…' }).click();
  await expect(receivingPage.getByText('The verified package key is available in Keyring.')).toBeVisible();
  await receivingPage.getByRole('button', { name: 'Close', exact: true }).last().click();
  const remembered = receivingPage.getByRole('listitem').filter({ hasText: 'Portable export key' });
  await remembered.getByRole('button', { name: 'Open encrypted export…' }).click();
  await receivingPage.getByRole('button', { name: 'Extract files…' }).click();
  await expect(receivingPage.getByText('Verified files were extracted.')).toBeVisible();
  const directories = readdirSync(extraction);
  expect(directories).toHaveLength(1);
  expect(digest(readFileSync(path.join(extraction, directories[0] ?? '', 'IMG_4028.jpg')))).toBe(digest(baked));
});

function frozenPortableFixture<T>(name: string): T {
  return JSON.parse(readFileSync(path.join(import.meta.dirname, '../fixtures/portable-export', name), 'utf8')) as T;
}

interface KeyedFixture {
  readonly password: string;
  readonly member: string;
  readonly contents: string;
  readonly identityFile: string;
}

async function privacyPanel(page: Page) {
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('tab', { name: 'Privacy' }).click();
  return page.locator('section.ovl-keyring').filter({ hasText: 'Encrypted photo exports' });
}

async function verifyToSettings(page: Page, password?: string) {
  const dialog = page.getByRole('dialog', { name: 'Open encrypted export', exact: true });
  if (password !== undefined) {
    await dialog.getByRole('radio', { name: 'Key file', exact: true }).click();
    await dialog.getByLabel('Key file password', { exact: true }).fill(password);
  }
  await dialog.getByRole('button', { name: 'Verify package' }).click();
  await expect(dialog.getByText('The encrypted package and its contents verified successfully.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
}

async function importToSettings(page: Page, password: string, expected = 'The verified package key is available in Keyring.') {
  await page.getByRole('button', { name: 'Import package key…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Import package key', exact: true });
  await dialog.getByLabel('Key file password', { exact: true }).fill(password);
  await dialog.getByRole('button', { name: 'Choose key and package…' }).click();
  await expect(dialog.getByText(expected)).toBeVisible();
  await dialog
    .getByRole('button', { name: expected.startsWith('The verified') ? 'Close' : 'Cancel', exact: true })
    .last()
    .click();
}

async function extractFromSettings(page: Page, directory: string, member: string, password?: string): Promise<Buffer> {
  const prior = new Set(readdirSync(directory));
  const dialog = page.getByRole('dialog', { name: 'Open encrypted export', exact: true });
  if (password !== undefined) {
    await dialog.getByRole('radio', { name: 'Key file', exact: true }).click();
    await dialog.getByLabel('Key file password', { exact: true }).fill(password);
  }
  await dialog.getByRole('button', { name: 'Extract files…' }).click();
  await expect(dialog.getByText('Verified files were extracted.')).toBeVisible();
  const created = readdirSync(directory).filter((entry) => !prior.has(entry));
  expect(created).toHaveLength(1);
  await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
  return readFileSync(path.join(directory, created[0] ?? '', member));
}

function assertHybridArchive(
  age: string,
  recipient: string,
  encrypted: string,
  savedKey: string,
  mode: string,
  members: readonly { readonly name: string; readonly role: string; readonly bytes: Buffer }[],
): void {
  mkdirSync(recipient);
  copyFileSync(encrypted, path.join(recipient, 'photos.overlook.tar.age'));
  copyFileSync(savedKey, path.join(recipient, 'identity.key.age'));
  const unpacked = recoverWithReference(age, recipient, 'photos.overlook.tar.age', 'recovered', 'identity.key.age');
  expect(unpacked.filenames).toEqual([...members.map(({ name }) => 'files/' + name), 'manifest.json']);
  const manifest = JSON.parse(unpacked.read('manifest.json').toString('utf8')) as { mode: string; members: unknown[] };
  expect(manifest.mode).toBe(mode);
  expect(manifest.members).toEqual(
    members.map(({ name, role, bytes }) => expect.objectContaining({ path: 'files/' + name, role, sha256: digest(bytes) })),
  );
  for (const member of members) expect(unpacked.read('files/' + member.name)).toEqual(member.bytes);
}

test('opt-in hybrid writer recovers all three export modes with both reference clients and a fresh Keyring', async ({ launchOverlook }) => {
  test.setTimeout(240_000);
  const minimum = process.env['OVERLOOK_MINIMUM_HYBRID_AGE'];
  const reference = process.env['OVERLOOK_REFERENCE_AGE'];
  test.skip(process.platform !== 'linux', 'The pinned reference CLI versions are installed on hosted Linux');
  test.skip(
    (minimum === undefined || reference === undefined) && process.env['GITHUB_ACTIONS'] !== 'true',
    'Set both reference age clients locally',
  );
  if (minimum === undefined || reference === undefined) throw new Error('Hybrid writer acceptance requires both pinned reference clients');

  const work = mkE2eTmpDir('overlook-hybrid-writer-');
  const { source, input, keyFile, env } = makeSenderFiles(work);
  const sender = await launchOverlook({ prefix: 'overlook-hybrid-sender-', readyTestId: null, env });
  await openEditedFixture(sender.page);
  await exportSelection(sender.page, 'Original + XMP');
  await exportSelection(sender.page, 'Bake');
  const original = readFileSync(input);
  const authored = readFileSync(path.join(source, 'IMG_4028.xmp'));
  const baked = readFileSync(path.join(source, 'IMG_4028.jpg'));
  expect(authored.toString()).toContain('tiff:Orientation="6"');
  expect(baked).not.toEqual(original);
  const cases = [
    { label: 'Original only', mode: 'original', members: [{ name: 'IMG_4028.JPG', bytes: original, role: 'photo' }] },
    {
      label: 'Original + XMP',
      mode: 'original-sidecars',
      members: [
        { name: 'IMG_4028.JPG', bytes: original, role: 'photo' },
        { name: 'IMG_4028.xmp', bytes: authored, role: 'authored-xmp' },
        { name: 'IMG_4028 (1).xmp', bytes: Buffer.from(SOURCE_XMP), role: 'source-companion' },
      ],
    },
    { label: 'Bake', mode: 'baked', members: [{ name: 'IMG_4028.jpg', bytes: baked, role: 'photo' }] },
  ] as const;
  const priorKeys: string[] = [];
  let bakedPair: { readonly key: string; readonly package: string } | undefined;
  for (const entry of cases) {
    const before = new Set(readdirSync(source));
    await exportSelection(sender.page, entry.label, 'hybrid');
    const encrypted = newPackage(source, before);
    expect(readFileSync(encrypted).subarray(0, 140).toString('latin1')).toContain('\n-> mlkem768x25519 ');
    const savedKey = path.join(work, entry.mode + '.key.age');
    renameSync(keyFile, savedKey);
    for (const [name, age] of [
      ['minimum', minimum],
      ['reference', reference],
    ] as const) {
      const recipient = path.join(work, entry.mode + '-' + name);
      assertHybridArchive(age, recipient, encrypted, savedKey, entry.mode, entry.members);
    }
    for (const [index, previous] of priorKeys.entries()) {
      expect(() =>
        referenceAge(minimum, work, PASSWORD, ['-d', '-i', previous, '-o', `${entry.mode}-wrong-${index}.tar`, encrypted]),
      ).toThrow('Reference age found no matching identity');
    }
    priorKeys.push(savedKey);
    if (entry.mode === 'baked') bakedPair = { key: savedKey, package: encrypted };
  }
  await sender.close();
  if (bakedPair === undefined) throw new Error('The baked hybrid package did not publish');

  const extraction = path.join(work, 'extracted');
  mkdirSync(extraction);
  const recipientEnv = {
    OVERLOOK_SEED: '4',
    OVERLOOK_PORTABLE_PACKAGE_INPUT: bakedPair.package,
    OVERLOOK_PORTABLE_KEY_INPUT: bakedPair.key,
    OVERLOOK_PORTABLE_EXTRACT_DESTINATION: extraction,
  };
  const first = await launchOverlook({ prefix: 'overlook-hybrid-recipient-', env: recipientEnv });
  const firstPrivacy = await privacyPanel(first.page);
  await firstPrivacy.getByRole('button', { name: 'Open encrypted export…' }).click();
  expect(await extractFromSettings(first.page, extraction, 'IMG_4028.jpg', PASSWORD)).toEqual(baked);
  await importToSettings(first.page, PASSWORD);
  await first.close();
  const restarted = await launchOverlook({ userData: first.userData, env: recipientEnv });
  const restartedPrivacy = await privacyPanel(restarted.page);
  await restartedPrivacy
    .getByRole('listitem')
    .filter({ hasText: 'Portable export key' })
    .getByRole('button', { name: 'Open encrypted export…' })
    .click();
  expect(await extractFromSettings(restarted.page, extraction, 'IMG_4028.jpg')).toEqual(baked);
});

async function confirmNativeForget(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = (options: unknown) => {
      if (
        typeof options !== 'object' ||
        options === null ||
        !('message' in options) ||
        options.message !== 'Forget this portable export key?'
      ) {
        return Promise.reject(new Error('Unexpected portable Keyring confirmation'));
      }
      return Promise.resolve({ response: 1, checkboxChecked: false });
    };
  });
}

test('frozen hybrid recipient recovery and Keyring upgrade, downgrade and re-upgrade', async ({ launchOverlook }) => {
  test.setTimeout(240_000);
  const cli = process.env['OVERLOOK_REFERENCE_AGE'];
  const minimum = process.env['OVERLOOK_MINIMUM_HYBRID_AGE'];
  const legacyApp = process.env['OVERLOOK_PORTABLE_V1_APP'];
  test.skip(process.platform !== 'linux', 'Pinned CLI versions and the V1 baseline build run on hosted Linux');
  test.skip(
    (cli === undefined || minimum === undefined || legacyApp === undefined) && process.env['GITHUB_ACTIONS'] !== 'true',
    'Set the reference clients and V1 app to run locally',
  );
  if (cli === undefined || minimum === undefined || legacyApp === undefined)
    throw new Error('Hybrid acceptance requires both pinned clients and the V1 app');

  const hybrid = frozenPortableFixture<KeyedFixture & { hybridPackage: string; archiveSha256: string }>('hybrid.json');
  const v1 = frozenPortableFixture<KeyedFixture & { identityPackage: string }>('v1.json');
  const work = mkE2eTmpDir('portable-hybrid-recovery-');
  const extraction = path.join(work, 'extracted');
  mkdirSync(extraction);
  const source = path.join(work, 'input.age');
  const key = path.join(work, 'input.key.age');
  const hybridBytes = Buffer.from(hybrid.hybridPackage, 'base64');
  const hybridKey = Buffer.from(hybrid.identityFile, 'base64');
  for (const [index, executable] of [minimum, cli].entries()) {
    const recipient = path.join(work, 'recipient-' + index);
    mkdirSync(recipient);
    const identityName = path.join(recipient, 'identity.key.age');
    const packageName = path.join(recipient, 'package.overlook.tar.age');
    writeFileSync(identityName, hybridKey);
    writeFileSync(packageName, hybridBytes);
    const archive = recoverWithReference(executable, recipient, packageName, 'recovered', identityName, hybrid.password);
    expect(archive.filenames).toEqual(['files/' + hybrid.member, 'manifest.json']);
    expect(archive.read('files/' + hybrid.member)).toEqual(Buffer.from(hybrid.contents));
    expect(digest(readFileSync(path.join(recipient, 'recovered.tar')))).toBe(hybrid.archiveSha256);
  }

  const env = {
    OVERLOOK_SEED: '4',
    OVERLOOK_PORTABLE_PACKAGE_INPUT: source,
    OVERLOOK_PORTABLE_KEY_INPUT: key,
    OVERLOOK_PORTABLE_EXTRACT_DESTINATION: extraction,
  };
  const first = await launchOverlook({ prefix: 'overlook-portable-hybrid-', env });
  const privacy = await privacyPanel(first.page);
  const open = privacy.getByRole('button', { name: 'Open encrypted export…' }).first();
  const invalid = 'The package or credential could not be verified. Check the files and password and try again.';
  const mismatch = 'Choose a password or key file that matches this package.';
  const unsupported = 'This package or key uses an unsupported encryption profile. Check which Overlook version supports it.';
  const verifyProblem = async (expected: string, keyFilePassword?: string) => {
    await open.click();
    const dialog = first.page.getByRole('dialog', { name: 'Open encrypted export', exact: true });
    if (keyFilePassword === undefined) {
      await dialog.getByLabel('Package password', { exact: true }).and(dialog.locator('input')).fill(hybrid.password);
    } else {
      await dialog.getByRole('radio', { name: 'Key file', exact: true }).click();
      await dialog.getByLabel('Key file password', { exact: true }).fill(keyFilePassword);
    }
    await dialog.getByRole('button', { name: 'Verify package' }).click();
    await expect(dialog.getByRole('alert')).toHaveText(expected);
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  };
  writeFileSync(source, Buffer.from(hybridBytes.toString('latin1').replace('mlkem768x25519', 'future-profile'), 'latin1'));
  await verifyProblem(unsupported);
  await importToSettings(first.page, hybrid.password, unsupported);
  writeFileSync(source, hybridBytes);
  writeFileSync(key, Buffer.from(v1.identityFile, 'base64'));
  await verifyProblem(mismatch);
  await importToSettings(first.page, v1.password, mismatch);
  writeFileSync(key, hybridKey);
  await verifyProblem(invalid, 'wrong-identity-passphrase');
  await importToSettings(first.page, 'wrong-identity-passphrase', invalid);
  await open.click();
  const openDialog = first.page.getByRole('dialog', { name: 'Open encrypted export', exact: true });
  await openDialog.getByRole('radio', { name: 'Key file', exact: true }).click();
  await openDialog.getByLabel('Key file password', { exact: true }).fill(hybrid.password);
  await openDialog.getByRole('button', { name: 'Extract files…' }).click();
  await expect(openDialog.getByText('Verified files were extracted.')).toBeVisible();
  expect(readFileSync(path.join(extraction, readdirSync(extraction)[0] ?? '', hybrid.member), 'utf8')).toBe(hybrid.contents);
  await openDialog.getByRole('button', { name: 'Close', exact: true }).last().click();
  await importToSettings(first.page, hybrid.password);

  const records = path.join(first.userData, 'portable-keys');
  const hybridDirectory = path.join(records, 'hybrid');
  const hybridRecord = readdirSync(hybridDirectory)[0] ?? '';
  const hybridRecordPath = path.join(hybridDirectory, hybridRecord);
  const rememberedBytes = readFileSync(hybridRecordPath);
  writeFileSync(source, Buffer.from(v1.identityPackage, 'base64'));
  writeFileSync(key, Buffer.from(v1.identityFile, 'base64'));
  await importToSettings(first.page, v1.password);
  const legacyRecord = readdirSync(records).find((name) => name.endsWith('.json')) ?? '';
  await first.close();

  const old = await launchOverlook({ userData: first.userData, appDir: legacyApp, env });
  const oldPrivacy = await privacyPanel(old.page);
  await expect(oldPrivacy.getByText(hybridRecord.slice(0, 12))).toHaveCount(0);
  const oldRefusal = async (password: string) => {
    await oldPrivacy.getByRole('button', { name: 'Open encrypted export…' }).first().click();
    const dialog = old.page.getByRole('dialog', { name: 'Open encrypted export', exact: true });
    await dialog.getByRole('radio', { name: 'Key file', exact: true }).click();
    await dialog.getByLabel('Key file password', { exact: true }).fill(password);
    await dialog.getByRole('button', { name: 'Verify package' }).click();
    await expect(dialog.getByText('The package, credential, or destination could not be verified.')).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  };
  writeFileSync(source, hybridBytes);
  await oldRefusal(v1.password);
  writeFileSync(source, Buffer.from(v1.identityPackage, 'base64'));
  writeFileSync(key, hybridKey);
  await oldRefusal(hybrid.password);
  writeFileSync(key, Buffer.from(v1.identityFile, 'base64'));
  const legacyRow = oldPrivacy.getByRole('listitem').filter({ hasText: legacyRecord.slice(0, 12) });
  await legacyRow.getByRole('button', { name: 'Open encrypted export…' }).click();
  await verifyToSettings(old.page);
  await confirmNativeForget(old.app);
  await legacyRow.getByRole('button', { name: 'Forget…' }).click();
  await expect(legacyRow).toHaveCount(0);
  await old.close();
  expect(readFileSync(hybridRecordPath)).toEqual(rememberedBytes);

  writeFileSync(source, hybridBytes);
  writeFileSync(key, hybridKey);
  const futureRecordPath = path.join(hybridDirectory, 'a'.repeat(64) + '.json');
  writeFileSync(futureRecordPath, JSON.stringify({ version: 99, label: 'private future label' }));
  const upgraded = await launchOverlook({ userData: first.userData, env });
  const upgradedPrivacy = await privacyPanel(upgraded.page);
  const hybridRow = upgradedPrivacy.getByRole('listitem').filter({ hasText: hybridRecord.slice(0, 12) });
  await hybridRow.getByRole('button', { name: 'Open encrypted export…' }).click();
  const rememberedDialog = upgraded.page.getByRole('dialog', { name: 'Open encrypted export', exact: true });
  const priorExtracts = new Set(readdirSync(extraction));
  await rememberedDialog.getByRole('button', { name: 'Extract files…' }).click();
  await expect(rememberedDialog.getByText('Verified files were extracted.')).toBeVisible();
  const addedExtracts = readdirSync(extraction).filter((name) => !priorExtracts.has(name));
  expect(addedExtracts).toHaveLength(1);
  expect(readFileSync(path.join(extraction, addedExtracts[0] ?? '', hybrid.member), 'utf8')).toBe(hybrid.contents);
  await rememberedDialog.getByRole('button', { name: 'Close', exact: true }).last().click();
  await confirmNativeForget(upgraded.app);
  const unsupportedRow = upgradedPrivacy.getByRole('listitem').filter({ hasText: 'Unsupported portable key' });
  await expect(unsupportedRow.getByRole('button', { name: 'Open encrypted export…' })).toHaveCount(0);
  await expect(unsupportedRow.getByText('private future label')).toHaveCount(0);
  await unsupportedRow.getByRole('button', { name: 'Forget…' }).click();
  await expect(unsupportedRow).toHaveCount(0);
  await hybridRow.getByRole('button', { name: 'Forget…' }).click();
  await expect(hybridRow).toHaveCount(0);
  await upgradedPrivacy.getByRole('button', { name: 'Open encrypted export…' }).click();
  await verifyToSettings(upgraded.page, hybrid.password);
});

for (const [name, fixtureName, packageField, directoryName] of [
  ['X25519', 'v1.json', 'identityPackage', ''],
  ['hybrid', 'hybrid.json', 'hybridPackage', 'hybrid'],
] as const) {
  test(`Settings rejects an unusable remembered ${name} key and permits explicit recovery`, async ({ launchOverlook }) => {
    test.setTimeout(120_000);
    const fixture = frozenPortableFixture<KeyedFixture & Record<typeof packageField, string>>(fixtureName);
    const otherFixture =
      name === 'hybrid'
        ? { name: 'v1.json', field: 'identityPackage', directory: '' }
        : { name: 'hybrid.json', field: 'hybridPackage', directory: 'hybrid' };
    const other = frozenPortableFixture<KeyedFixture & Record<string, string>>(otherFixture.name);
    const root = mkE2eTmpDir('overlook-portable-custody-');
    const source = path.join(root, 'input.age');
    const key = path.join(root, 'input.key.age');
    const extraction = path.join(root, 'output');
    mkdirSync(extraction);
    const stageFixture = (encoded: string, identityFile: string): void => {
      writeFileSync(source, Buffer.from(encoded, 'base64'));
      writeFileSync(key, Buffer.from(identityFile, 'base64'));
    };
    stageFixture(fixture[packageField], fixture.identityFile);
    const env = {
      OVERLOOK_SEED: '4',
      OVERLOOK_PORTABLE_PACKAGE_INPUT: source,
      OVERLOOK_PORTABLE_KEY_INPUT: key,
      OVERLOOK_PORTABLE_EXTRACT_DESTINATION: extraction,
    };
    const first = await launchOverlook({
      prefix: 'overlook-portable-before-reset-',
      env: { ...env, OVERLOOK_E2E_PORTABLE_KEYSTORE_EPOCH: '1' },
    });
    await privacyPanel(first.page);
    await importToSettings(first.page, fixture.password);
    const keyDirectory = path.join(first.userData, 'portable-keys', directoryName);
    const record = readdirSync(keyDirectory).find((name) => name.endsWith('.json'));
    if (record === undefined) throw new Error('Remembering the fixture did not publish a key');
    const recordPath = path.join(keyDirectory, record);
    const original = readFileSync(recordPath);
    await importToSettings(first.page, fixture.password);
    expect(readFileSync(recordPath)).toEqual(original);
    stageFixture(other[otherFixture.field] ?? '', other.identityFile);
    await importToSettings(first.page, other.password);
    stageFixture(fixture[packageField], fixture.identityFile);
    const otherDirectory = path.join(first.userData, 'portable-keys', otherFixture.directory);
    const otherRecord = readdirSync(otherDirectory).find((entry) => entry.endsWith('.json'));
    if (otherRecord === undefined) throw new Error('The second key was not recorded');
    const otherPath = path.join(otherDirectory, otherRecord);
    const otherBytes = readFileSync(otherPath);
    await first.close();

    const reset = await launchOverlook({ userData: first.userData, env: { ...env, OVERLOOK_E2E_PORTABLE_KEYSTORE_EPOCH: '2' } });
    await privacyPanel(reset.page);
    await importToSettings(reset.page, fixture.password, 'Unlock the key store and retry');
    expect(readFileSync(recordPath)).toEqual(original);
    await reset.close();

    const entry = JSON.parse(original.toString('utf8')) as { sealed: string };
    const swapped = JSON.parse(otherBytes.toString('utf8')) as { sealed: string };
    const misplaced = JSON.stringify({ ...entry, sealed: swapped.sealed });
    writeFileSync(recordPath, misplaced);
    const recovered = await launchOverlook({ userData: first.userData, env: { ...env, OVERLOOK_E2E_PORTABLE_KEYSTORE_EPOCH: '1' } });
    const privacy = await privacyPanel(recovered.page);
    const shortId = record.slice(0, 12);
    await importToSettings(recovered.page, fixture.password, `Remembered key ${shortId} is invalid.`);
    const row = privacy.getByRole('listitem').filter({ hasText: record.slice(0, 12) });
    await row.getByRole('button', { name: 'Open encrypted export…' }).click();
    const dialog = recovered.page.getByRole('dialog', { name: 'Open encrypted export', exact: true });
    await dialog.getByRole('button', { name: 'Extract files…' }).click();
    await expect(dialog.getByRole('alert')).toContainText(`choose Forget for key ${shortId}, then import it again.`);
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect(readdirSync(extraction)).toEqual([]);
    expect(readdirSync(keyDirectory).filter((entry) => entry.endsWith('.json'))).toEqual([record]);
    expect(readFileSync(recordPath, 'utf8')).toBe(misplaced);

    await privacy.getByRole('button', { name: 'Open encrypted export…' }).first().click();
    await verifyToSettings(recovered.page, fixture.password);
    await confirmNativeForget(recovered.app);
    await row.getByRole('button', { name: 'Forget…' }).click();
    await expect(row).toHaveCount(0);
    await importToSettings(recovered.page, fixture.password);
    await row.getByRole('button', { name: 'Open encrypted export…' }).click();
    await verifyToSettings(recovered.page);
    expect(readFileSync(otherPath)).toEqual(otherBytes);
  });
}
