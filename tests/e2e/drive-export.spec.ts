import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer, get, type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import type { Page } from '@playwright/test';
import { z } from 'zod';

import type { OverlookApi } from '../../src/shared/ipc/api.js';
import { expect, test } from './support/app.js';
import { referenceAge } from './support/reference-age.js';
import { mkE2eTmpDir } from './support/tmp-dir.js';

const folder = 'synthetic-shared-folder';
const password = 'Synthetic-Drive-Package_2026';
const client = 'synthetic-export.apps.googleusercontent.com';
const idField = z.object({
  id: z.string(),
  name: z.string(),
  parents: z.array(z.string()),
  mimeType: z.string(),
  appProperties: z.record(z.string(), z.string()),
});

type FileFields = z.infer<typeof idField>;

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function json(response: ServerResponse, data: unknown, status = 200): void {
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
}

class SyntheticDrive {
  readonly creates: string[] = [];
  readonly writes: { readonly id: string; readonly digest: string }[] = [];
  readonly exactReads: string[] = [];
  readonly uploaded = new Map<string, Buffer>();
  readonly metadata = new Map<string, FileFields>();
  selection = folder;
  shared = true;
  writable = true;
  dropFinal = true;
  generated = 0;
  picks = 0;
  requests = 0;

  constructor(private readonly commitDroppedUpload = true) {}

  async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    this.requests += 1;
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/oauth-picker') {
      this.picks += 1;
      const authorize = new URL(url.searchParams.get('request') ?? '');
      expect(authorize.searchParams.get('client_id')).toBe(client);
      expect(authorize.searchParams.get('allow_folder_selection')).toBe('true');
      const callback = new URL(authorize.searchParams.get('redirect_uri') ?? '');
      const port = Number(callback.port);
      if (
        callback.protocol !== 'http:' ||
        callback.hostname !== '127.0.0.1' ||
        callback.pathname !== '/' ||
        callback.username !== '' ||
        callback.password !== '' ||
        callback.search !== '' ||
        callback.hash !== '' ||
        !Number.isInteger(port) ||
        port < 1 ||
        port > 65_535
      )
        throw new Error('Expected a loopback OAuth callback');
      const query = new URLSearchParams({
        state: authorize.searchParams.get('state') ?? '',
        code: 'synthetic-code',
        picked_file_ids: this.selection,
      });
      const status = await new Promise<number | undefined>((resolve, reject) => {
        get({ hostname: '127.0.0.1', port, path: `/?${query.toString()}`, signal: AbortSignal.timeout(10_000) }, (returned) => {
          returned.resume();
          returned.once('end', () => resolve(returned.statusCode));
          returned.once('error', reject);
        }).once('error', reject);
      });
      expect(status).toBe(200);
      response.writeHead(204).end();
      return;
    }
    if (url.pathname === '/token') {
      json(response, {
        access_token: 'fixture-token',
        refresh_token: 'fixture-refresh',
        expires_in: 3600,
        scope: 'https://www.googleapis.com/auth/drive.file',
      });
      return;
    }
    if (url.pathname === '/drive/v3/about') {
      json(response, {
        user: { permissionId: 'fixture-owner', emailAddress: 'fixture@example.test' },
        storageQuota: { usage: '0', limit: '1000000000' },
      });
      return;
    }
    if (url.pathname === `/drive/v3/files/${this.selection}`) {
      expect(url.searchParams.get('supportsAllDrives')).toBe('true');
      json(response, {
        id: this.selection,
        name: 'Test folder',
        mimeType: 'application/vnd.google-apps.folder',
        trashed: false,
        ...(this.shared ? { driveId: 'synthetic-shared-drive' } : {}),
        capabilities: { canAddChildren: this.writable },
      });
      return;
    }
    if (url.pathname === '/drive/v3/files/generateIds') {
      this.generated += 1;
      json(response, { ids: [`fixture-${String(this.generated)}`] });
      return;
    }
    if (url.pathname === '/drive/v3/files') {
      if (this.shared) expect(url.searchParams.get('driveId')).toBe('synthetic-shared-drive');
      json(response, { files: [] });
      return;
    }
    if (url.pathname === '/upload/drive/v3/files') {
      await this.upload(url, request, response);
      return;
    }
    const requestedId = url.pathname.split('/').at(-1) ?? '';
    const metadata = this.metadata.get(requestedId);
    const bytes = this.uploaded.get(requestedId);
    if (metadata !== undefined && bytes !== undefined) {
      this.exactReads.push(requestedId);
      json(response, { ...metadata, trashed: false, size: String(bytes.length), sha256Checksum: sha256(bytes) });
      return;
    }
    response.writeHead(404).end();
  }

  private async upload(url: URL, request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method === 'POST') {
      const raw: unknown = JSON.parse((await buffer(request)).toString('utf8'));
      const metadata = idField.parse(raw);
      expect(metadata.parents).toEqual([this.selection]);
      this.creates.push(metadata.id);
      if (this.uploaded.has(metadata.id)) {
        response.writeHead(409).end();
        return;
      }
      this.metadata.set(metadata.id, metadata);
      response.writeHead(200, { location: `https://www.googleapis.com/upload/drive/v3/files?upload_id=${metadata.id}` }).end();
      return;
    }
    const id = url.searchParams.get('upload_id') ?? '';
    if (request.headers['content-range']?.startsWith('bytes */') === true) {
      response.writeHead(404).end();
      return;
    }
    const bytes = await buffer(request);
    this.writes.push({ id, digest: sha256(bytes) });
    if (!this.dropFinal || this.commitDroppedUpload) this.uploaded.set(id, bytes);
    if (this.dropFinal) {
      this.dropFinal = false;
      response.destroy();
      return;
    }
    json(response, { id });
  }
}

async function openDriveExport(page: Page): Promise<string> {
  await page.locator('.ovl-tile__img').first().waitFor();
  const tile = page.locator('.ovl-grid__cell').first();
  const photoId = await tile.locator('[data-quick-action-photo-id]').getAttribute('data-quick-action-photo-id');
  if (photoId === null || photoId === '') throw new Error('The selected Drive export photo has no ID');
  await tile.getByRole('button', { name: 'Select' }).click();
  await page.getByTestId('selection-pill').getByRole('button', { name: 'Export' }).click();
  await page.getByRole('radio', { name: 'Google Drive', exact: true }).click();
  return photoId;
}

async function selectOne(page: Page, protection?: 'password' | 'key' | 'hybrid', inputPassword = password): Promise<string> {
  const photoId = await openDriveExport(page);
  await page.getByRole('radio', { name: 'Original only', exact: true }).click();
  if (protection !== undefined) {
    await page.getByRole('switch', { name: 'Decrypt originals' }).click();
    await fillProtectedExport(page, protection, inputPassword);
  }
  await page.getByRole('button', { name: 'Choose Drive folder…' }).click();
  return photoId;
}

async function fillProtectedExport(page: Page, protection: 'password' | 'key' | 'hybrid', inputPassword: string): Promise<void> {
  if (protection === 'key') await page.getByRole('radio', { name: 'Generated key', exact: true }).click();
  if (protection === 'hybrid') await page.getByRole('radio', { name: 'Hybrid key', exact: true }).click();
  await page.getByLabel(protection === 'password' ? 'Package password' : 'Key file password', { exact: true }).fill(inputPassword);
  await page.getByLabel('Confirm password', { exact: true }).fill(inputPassword);
}

async function startSyntheticDrive(drive: SyntheticDrive) {
  const failures: unknown[] = [];
  const server = createServer((request, response) => {
    void drive.handle(request, response).catch((error: unknown) => {
      failures.push(error);
      response.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Synthetic Drive server did not start');
  return {
    failures,
    env: {
      OVERLOOK_SEED: '4',
      OVERLOOK_E2E: '1',
      OVERLOOK_GOOGLE_DRIVE_EXPORT_CLIENT_ID: client,
      OVERLOOK_DRIVE_EXPORT_TEST_ORIGIN: `http://127.0.0.1:${String(address.port)}`,
    },
    close() {
      server.closeAllConnections();
      return new Promise<void>((resolve, reject) => server.close((error) => (error === undefined ? resolve() : reject(error))));
    },
  };
}

test('Drive export from selection verifies the persisted file ID after a lost final response and restart', async ({ launchOverlook }) => {
  test.setTimeout(200_000);
  const drive = new SyntheticDrive();
  const fixture = await startSyntheticDrive(drive);
  const { env } = fixture;
  try {
    const first = await launchOverlook({ prefix: 'overlook-drive-export-', env });
    await selectOne(first.page);
    await expect(first.page.getByText('fixture@example.test', { exact: true })).toBeVisible();
    await first.page.getByRole('button', { name: 'Export 1 photo', exact: true }).click();
    await expect(first.page.getByRole('button', { name: 'Retry Drive export' })).toBeVisible({ timeout: 30_000 });
    expect(drive.creates).toEqual(['fixture-1']);
    expect(drive.exactReads).toEqual([]);
    await first.close();

    const second = await launchOverlook({ userData: first.userData, env });
    await selectOne(second.page);
    await second.page.getByRole('button', { name: 'Export 1 photo', exact: true }).click();
    await expect(second.page.getByText('1 photo exported to Google Drive.')).toBeVisible({ timeout: 30_000 });
    expect(drive.creates).toEqual(['fixture-1', 'fixture-1']);
    expect(drive.exactReads).toEqual(['fixture-1']);
    expect(drive.uploaded.size).toBe(1);
    const remote = drive.uploaded.get('fixture-1');
    if (remote === undefined) throw new Error('Original upload missing');
    const matches = await second.page.evaluate<boolean>(
      `window.overlook.library.page({ source: 'all', limit: 10 }).then((result) => result.photos.some((photo) => photo.contentHash === '${sha256(remote)}'))`,
    );
    expect(matches).toBe(true);
    await second.close();
    const requestsAfterVerification = drive.requests;
    drive.writable = false;
    const receipt = await launchOverlook({ userData: first.userData, env });
    await openDriveExport(receipt.page);
    await receipt.page.getByRole('button', { name: 'View completed Drive export' }).click();
    await expect(receipt.page.getByText('1 photo exported to Google Drive.')).toBeVisible({ timeout: 30_000 });
    expect(drive.creates).toEqual(['fixture-1', 'fixture-1']);
    expect(drive.exactReads).toEqual(['fixture-1']);
    expect(drive.picks).toBe(2);
    await receipt.page.getByRole('button', { name: 'Done' }).click();
    await expect
      .poll(() => receipt.page.evaluate<unknown>("window.overlook.export.driveStatus({}).catch(() => ({ phase: 'busy' }))"))
      .toEqual({ phase: 'idle' });
    expect(drive.requests).toBe(requestsAfterVerification);
    const driveActivity = await receipt.page.evaluate<number>(
      "window.overlook.activity.page({ limit: 100 }).then(({events}) => events.filter((event) => event.eventType === 'photo.exported' && event.payload.scope === 'drive').length)",
    );
    expect(driveActivity).toBe(1);
    await receipt.close();

    drive.selection = 'synthetic-private-folder';
    drive.shared = false;
    drive.writable = true;
    drive.dropFinal = true;
    const third = await launchOverlook({ prefix: 'overlook-drive-protected-export-', env });
    await selectOne(third.page, 'password');
    await third.page.getByRole('button', { name: 'Export 1 photo', exact: true }).click();
    await expect(third.page.getByRole('button', { name: 'Retry Drive export' })).toBeVisible({ timeout: 40_000 });
    await third.close();
    const protectedRetry = await launchOverlook({ userData: third.userData, env });
    await selectOne(protectedRetry.page, 'password', 'Different-Synthetic-Password_2026');
    await protectedRetry.page.getByRole('button', { name: 'Export 1 photo', exact: true }).click();
    await expect(protectedRetry.page.getByRole('button', { name: 'Retry Drive export' })).toBeVisible({ timeout: 30_000 });
    expect(drive.creates).toEqual(['fixture-1', 'fixture-1', 'fixture-2']);
    await protectedRetry.page.getByRole('button', { name: 'Retry Drive export' }).click();
    await expect(protectedRetry.page.getByText('The existing encrypted package keeps its original password or key file.')).toBeVisible();
    await expect(protectedRetry.page.getByLabel('Package password', { exact: true })).toHaveCount(0);
    await protectedRetry.page.getByRole('button', { name: 'Choose Drive folder…' }).click();
    await protectedRetry.page.getByRole('button', { name: 'Resume encrypted package', exact: true }).click();
    await expect(protectedRetry.page.getByText('1 photo exported to Google Drive.')).toBeVisible({ timeout: 30_000 });
    expect(drive.creates).toEqual(['fixture-1', 'fixture-1', 'fixture-2', 'fixture-2']);
    expect(drive.uploaded.get('fixture-2')?.subarray(0, 21).toString('ascii')).toBe('age-encryption.org/v1');
    expect(drive.metadata.get('fixture-2')?.name).toMatch(/\.overlook\.tar\.age$/u);
    expect(drive.exactReads).toEqual(['fixture-1', 'fixture-2']);
    await protectedRetry.close();

    drive.dropFinal = true;
    const discard = await launchOverlook({ prefix: 'overlook-drive-discard-package-', env });
    await selectOne(discard.page, 'password');
    const exportButton = discard.page.getByRole('button', { name: 'Export 1 photo', exact: true });
    await exportButton.click();
    await discard.page.getByRole('button', { name: 'Retry Drive export' }).click({ timeout: 40_000 });
    const chooseFolder = discard.page.getByRole('button', { name: 'Choose Drive folder…' });
    await chooseFolder.click();
    await expect(discard.page.getByRole('button', { name: 'Test folder', exact: true })).toBeVisible();
    const discardButton = discard.page.getByRole('button', { name: 'Discard pending Drive export' });
    await discardButton.click();
    await discardButton.click();
    await expect(discardButton).toHaveCount(0);
    await expect(chooseFolder).toBeVisible();
    const replacement = 'Replacement-Synthetic-Password_2026';
    await discard.page.getByLabel('Package password', { exact: true }).fill(replacement);
    await discard.page.getByLabel('Confirm password', { exact: true }).fill(replacement);
    await expect(exportButton).toBeDisabled();
    await chooseFolder.click();
    await exportButton.click();
    await expect(discard.page.getByText('1 photo exported to Google Drive.')).toBeVisible({ timeout: 40_000 });
    expect(drive.creates).toEqual(['fixture-1', 'fixture-1', 'fixture-2', 'fixture-2', 'fixture-3', 'fixture-4']);
    expect(drive.exactReads).toEqual(['fixture-1', 'fixture-2', 'fixture-4']);
    await discard.close();
    expect(fixture.failures).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test('Drive retries an opt-in hybrid package with the same file ID, ciphertext and sealed key after restart', async ({
  launchOverlook,
}) => {
  test.setTimeout(160_000);
  const reference = process.env['OVERLOOK_REFERENCE_AGE'];
  test.skip(process.platform !== 'linux', 'The pinned recipient CLI is installed on hosted Linux');
  test.skip(reference === undefined && process.env['GITHUB_ACTIONS'] !== 'true', 'Set the reference age client locally');
  if (reference === undefined) throw new Error('Drive hybrid recovery requires the pinned reference age client');
  const work = mkE2eTmpDir('overlook-hybrid-drive-');
  const keyFile = path.join(work, 'retained.key.age');
  const drive = new SyntheticDrive(false);
  const fixture = await startSyntheticDrive(drive);
  const env = { ...fixture.env, OVERLOOK_PORTABLE_KEY_OUTPUT: keyFile };
  try {
    const sender = await launchOverlook({ prefix: 'overlook-hybrid-drive-sender-', env });
    const photoId = await selectOne(sender.page, 'hybrid');
    const expectedSourceHash = await sender.page.evaluate(async (selectedId) => {
      const api = (globalThis as unknown as { overlook: OverlookApi }).overlook;
      const { photos } = await api.library.page({ source: 'all', limit: 10 });
      return photos.find((photo) => photo.id === selectedId)?.contentHash;
    }, photoId);
    expect(expectedSourceHash).toMatch(/^[a-f0-9]{64}$/u);
    await sender.page.getByRole('button', { name: 'Export 1 photo', exact: true }).click();
    await expect(sender.page.getByRole('button', { name: 'Retry Drive export' })).toBeVisible({ timeout: 40_000 });
    expect(drive.writes).toHaveLength(1);
    expect(drive.uploaded.size).toBe(0);
    const firstWrite = drive.writes[0];
    if (firstWrite === undefined) throw new Error('The first hybrid upload attempt is missing');
    const sealed = readFileSync(keyFile);
    await sender.close();

    const restarted = await launchOverlook({ userData: sender.userData, env });
    const page = restarted.page;
    expect(await selectOne(page, 'key')).toBe(photoId);
    await page.getByRole('button', { name: 'Export 1 photo', exact: true }).click();
    await page.getByText('View item failures', { exact: true }).click();
    await expect(page.getByText(/A different Google Drive export is pending/u)).toBeVisible();
    expect(drive.writes).toEqual([firstWrite]);
    expect(readFileSync(keyFile)).toEqual(sealed);

    await page.getByRole('button', { name: 'Retry Drive export' }).click();
    await fillProtectedExport(page, 'hybrid', 'Different-Synthetic-Password_2026');
    await page.getByRole('button', { name: 'Choose Drive folder…' }).click();
    await page.getByRole('button', { name: 'Export 1 photo', exact: true }).click();
    await page.getByRole('button', { name: 'Retry Drive export' }).click();
    await expect(page.getByText('The existing encrypted package keeps its original password or key file.')).toBeVisible();
    await expect(page.getByLabel('Key file password', { exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Choose Drive folder…' }).click();
    await page.getByRole('button', { name: 'Resume encrypted package', exact: true }).click();
    await expect(page.getByText('1 photo exported to Google Drive.')).toBeVisible({ timeout: 30_000 });
    expect(drive.creates).toEqual([firstWrite.id, firstWrite.id]);
    expect(drive.writes).toEqual([firstWrite, firstWrite]);
    expect(drive.generated).toBe(1);
    expect(readFileSync(keyFile)).toEqual(sealed);

    const remote = drive.uploaded.get(firstWrite.id);
    if (remote === undefined) throw new Error('The resumed hybrid package is missing');
    expect(remote.subarray(0, 140).toString('latin1')).toContain('\n-> mlkem768x25519 ');
    writeFileSync(path.join(work, 'retried.overlook.tar.age'), remote);
    referenceAge(reference, work, password, [
      '--decrypt',
      '--identity',
      'retained.key.age',
      '--output',
      'recovered.tar',
      'retried.overlook.tar.age',
    ]);
    const members = execFileSync('tar', ['-tf', 'recovered.tar'], { cwd: work, encoding: 'utf8' }).trim().split('\n');
    expect(members).toHaveLength(2);
    const member = members[0];
    if (member === undefined || !member.startsWith('files/')) throw new Error('The recovered media member is missing');
    expect(members[1]).toBe('manifest.json');
    const bytes = execFileSync('tar', ['-xOf', 'recovered.tar', '--', member], { cwd: work });
    expect(sha256(bytes)).toBe(expectedSourceHash);
    expect(fixture.failures).toEqual([]);
  } finally {
    await fixture.close();
  }
});
