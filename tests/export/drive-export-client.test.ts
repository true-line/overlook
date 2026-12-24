import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import type { SafeStorageLike } from '../../src/main/crypto/keystore.js';
import { DriveExportClient, DriveExportError, type DriveUploadFile } from '../../src/main/export/google-drive/client.js';
import { DriveUploadJournal } from '../../src/main/export/google-drive/journal.js';

const DRIVE = 'https://www.googleapis.com';
const SESSION_URL = `${DRIVE}/upload/drive/v3/files?upload_id=session`;
const operation = '55eb4f1b-22df-4abb-a997-49216828e285';
const account = 'synthetic-account';
const folder = 'existing-shared-folder';
const generatedId = 'generated-file-id';
const media = Buffer.from('synthetic ordinary export');
const sha256 = createHash('sha256').update(media).digest('hex');
const signal = new AbortController().signal;
const mockKeychain: SafeStorageLike = {
  isEncryptionAvailable: () => true,
  encryptString: (plain) => Buffer.from(plain, 'utf8'),
  decryptString: (sealed) => sealed.toString('utf8'),
};

const file: DriveUploadFile = {
  operation,
  parent: folder,
  mimeType: 'application/octet-stream',
  bytes: media.length,
  sha256,
  name: 'fixture.jpg',
  read: (offset, length) => Promise.resolve(Uint8Array.from(media.subarray(offset, offset + length))),
};

class SyntheticDrive {
  readonly createIds: unknown[] = [];
  readonly verifiedIds: string[] = [];
  readonly stored = new Map<string, Uint8Array>([['existing-same-name', Uint8Array.of(3, 2, 1)]]);
  generated = 0;
  incorrectChecksum = false;
  checksumOmitted = false;
  sessionExpired = false;
  expiredAuth = false;
  dropFinalResponse = true;

  readonly fetch: typeof fetch = (input, init) => Promise.resolve(this.respond(input, init));

  private respond(input: Parameters<typeof fetch>[0], init?: RequestInit): Response {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, DRIVE);
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer synthetic-token');
    assert.equal(init?.redirect, 'manual');
    if (this.expiredAuth) return new Response(null, { status: 401 });
    if (url.pathname === '/drive/v3/files/generateIds') {
      this.generated += 1;
      return Response.json({ ids: [generatedId] });
    }
    if (url.pathname === '/upload/drive/v3/files' && init?.method === 'POST') {
      assert.equal(url.searchParams.get('supportsAllDrives'), 'true');
      assert.ok(typeof init.body === 'string');
      const body = JSON.parse(init.body) as { id: unknown; parents: unknown; appProperties: unknown };
      assert.deepEqual(body.parents, [folder]);
      assert.deepEqual(body.appProperties, { overlookExport: operation });
      this.createIds.push(body.id);
      if (this.stored.has(generatedId)) return new Response(null, { status: 409 });
      return new Response(null, { headers: { location: SESSION_URL } });
    }
    if (url.href === SESSION_URL && init?.method === 'PUT') {
      const contentRange = new Headers(init.headers).get('content-range');
      if (contentRange === `bytes */${String(media.length)}`) {
        assert.ok(this.sessionExpired);
        return new Response(null, { status: 404 });
      }
      assert.ok(init.body instanceof Uint8Array);
      assert.equal(contentRange, `bytes 0-${String(media.length - 1)}/${String(media.length)}`);
      this.stored.set(generatedId, init.body);
      if (this.dropFinalResponse) throw new TypeError('simulated lost final response');
      return Response.json({ id: generatedId });
    }
    if (url.pathname === `/drive/v3/files/${generatedId}`) {
      assert.equal(url.searchParams.get('supportsAllDrives'), 'true');
      this.verifiedIds.push(generatedId);
      const bytes = this.stored.get(generatedId);
      assert.ok(bytes);
      if (url.searchParams.get('alt') === 'media') return new Response(Uint8Array.from(bytes));
      return Response.json({
        id: generatedId,
        parents: [folder],
        mimeType: file.mimeType,
        size: String(bytes.byteLength),
        ...(this.checksumOmitted ? {} : { sha256Checksum: this.incorrectChecksum ? 'f'.repeat(64) : sha256 }),
        appProperties: { overlookExport: operation },
        trashed: false,
      });
    }
    assert.fail(`Unexpected synthetic request: ${url.pathname}`);
  }

  client(): DriveExportClient {
    return new DriveExportClient({ accessToken: () => Promise.resolve('synthetic-token'), fetch: this.fetch });
  }
}

function hasFault(fault: DriveExportError['fault']): (error: unknown) => boolean {
  return (error) => error instanceof DriveExportError && error.fault === fault;
}

const scope = { library: 'library-a', account, admit: () => undefined };

test('retries the durable Drive ID after a lost final response and expired session, then verifies the exact object', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'overlook-drive-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const drive = new SyntheticDrive();
  const progress: number[] = [];
  const report = (offset: number): void => {
    progress.push(offset);
  };
  await assert.rejects(
    new DriveUploadJournal(directory, mockKeychain).deliver(drive.client(), scope, file, report, signal),
    hasFault('offline'),
  );
  assert.deepEqual(drive.createIds, [generatedId]);
  assert.deepEqual(drive.verifiedIds, []);
  assert.deepEqual(drive.stored.get(generatedId), Uint8Array.from(media));

  drive.sessionExpired = true;
  const restarted = new DriveUploadJournal(directory, mockKeychain);
  drive.expiredAuth = true;
  await assert.rejects(restarted.deliver(drive.client(), scope, file, report, signal), hasFault('authorization'));
  assert.deepEqual(drive.createIds, [generatedId]);
  drive.expiredAuth = false;
  drive.incorrectChecksum = true;
  await assert.rejects(restarted.deliver(drive.client(), scope, file, report, signal), hasFault('verification'));
  assert.deepEqual(drive.createIds, [generatedId, generatedId]);
  assert.deepEqual(drive.verifiedIds, [generatedId]);
  assert.ok(!progress.includes(media.length));
  await assert.rejects(
    restarted.deliver(drive.client(), { ...scope, account: 'other-account' }, file, report, signal),
    /different export/u,
  );

  drive.checksumOmitted = true;
  assert.equal(await restarted.deliver(drive.client(), scope, file, report, signal), generatedId);
  assert.deepEqual(drive.createIds, [generatedId, generatedId, generatedId]);
  assert.deepEqual(drive.verifiedIds, [generatedId, generatedId, generatedId]);
  assert.ok(progress.includes(media.length));
  assert.equal(await restarted.deliver(drive.client(), scope, file, report, signal), generatedId);
  assert.equal(drive.generated, 1);
  assert.equal(drive.stored.size, 2);
  assert.deepEqual(drive.stored.get('existing-same-name'), Uint8Array.of(3, 2, 1));
  await restarted.discard(operation);
});

test('resumes a live Drive session at the server-acknowledged offset without creating a new file', async () => {
  const received = 2 * 1024 ** 2;
  const input = Buffer.alloc(received + media.length, 19);
  input.set(media, received);
  const large: DriveUploadFile = {
    ...file,
    bytes: input.length,
    sha256: createHash('sha256').update(input).digest('hex'),
    read: (offset, length) => {
      assert.equal(offset, received);
      return Promise.resolve(Uint8Array.from(input.subarray(offset, offset + length)));
    },
  };
  const methods: string[] = [];
  const client = new DriveExportClient({
    accessToken: () => Promise.resolve('synthetic'),
    fetch: (request, init) => {
      const url = new URL(request instanceof Request ? request.url : request);
      const method = init?.method ?? 'GET';
      methods.push(method);
      if (method === 'GET') {
        assert.equal(url.pathname, `/drive/v3/files/${generatedId}`);
        return Promise.resolve(
          Response.json({
            id: generatedId,
            size: String(large.bytes),
            mimeType: large.mimeType,
            sha256Checksum: large.sha256,
            parents: [large.parent],
            appProperties: { overlookExport: large.operation },
            trashed: false,
          }),
        );
      }
      assert.equal(method, 'PUT');
      assert.equal(url.href, SESSION_URL);
      const range = new Headers(init?.headers).get('content-range');
      if (methods.length === 1) {
        assert.equal(range, `bytes */${String(large.bytes)}`);
        return Promise.resolve(new Response(null, { status: 308, headers: { range: `bytes=0-${String(received - 1)}` } }));
      }
      assert.equal(range, `bytes ${String(received)}-${String(large.bytes - 1)}/${String(large.bytes)}`);
      assert.deepEqual(init?.body, Uint8Array.from(media));
      return Promise.resolve(new Response(null));
    },
  });
  const checkpointLog: { offset: number; verified: boolean }[] = [];
  await client.upload(
    large,
    { id: generatedId, session: SESSION_URL, acknowledged: 0 },
    (checkpoint, verified) => {
      checkpointLog.push({ offset: checkpoint.acknowledged, verified });
      return Promise.resolve();
    },
    signal,
  );
  assert.deepEqual(methods, ['PUT', 'PUT', 'GET']);
  assert.deepEqual(checkpointLog, [
    { offset: received, verified: false },
    { offset: large.bytes, verified: true },
  ]);
});

test('rechecks disclosure after token acquisition before sending pending payload bytes', async () => {
  const requests: string[] = [];
  let allowed = true;
  const client = new DriveExportClient({
    accessToken: async () => {
      await Promise.resolve();
      if (requests.length > 0) allowed = false;
      return 'synthetic';
    },
    fetch: (_request, init) => {
      requests.push(init?.method ?? 'GET');
      return Promise.resolve(new Response(null, { headers: { location: SESSION_URL } }));
    },
  });
  await assert.rejects(
    client.upload(
      {
        ...file,
        admit: () => {
          if (!allowed) throw new Error('Disclosure changed.');
        },
      },
      { id: generatedId, session: null, acknowledged: 0 },
      () => Promise.resolve(),
      signal,
    ),
    /Disclosure changed/u,
  );
  assert.deepEqual(requests, ['POST']);
});

test('uses shared drive requests without applying personal quota or mutating permissions', async () => {
  const paths: string[] = [];
  const client = new DriveExportClient({
    accessToken: () => Promise.resolve('synthetic-token'),
    fetch: (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      paths.push(url.pathname);
      if (url.pathname === `/drive/v3/files/${folder}`)
        return Promise.resolve(
          Response.json({
            id: folder,
            name: 'Shared test folder',
            mimeType: 'application/vnd.google-apps.folder',
            driveId: 'shared-drive',
            capabilities: { canAddChildren: true },
            trashed: false,
          }),
        );
      assert.equal(url.searchParams.get('corpora'), 'drive');
      assert.equal(url.searchParams.get('driveId'), 'shared-drive');
      assert.equal(url.searchParams.get('supportsAllDrives'), 'true');
      assert.equal(url.searchParams.get('includeItemsFromAllDrives'), 'true');
      return Promise.resolve(Response.json({ files: [{ id: 'existing-same-name' }] }));
    },
  });
  const destination = await client.folder(folder, signal);
  assert.equal(await client.quota(destination, signal), undefined);
  assert.equal(await client.nameExists(destination, file.name, signal), true);
  assert.deepEqual(paths, [`/drive/v3/files/${folder}`, '/drive/v3/files']);
});

test('distinguishes a read-only folder, storage quota and a shared-drive item limit', async () => {
  const folderRecord = {
    id: folder,
    name: 'Read-only folder',
    mimeType: 'application/vnd.google-apps.folder',
    trashed: false,
    capabilities: { canAddChildren: false },
  };
  const provider = (response: Response): DriveExportClient =>
    new DriveExportClient({
      accessToken: () => Promise.resolve('synthetic-token'),
      fetch: () => Promise.resolve(response),
    });
  await assert.rejects(provider(Response.json(folderRecord)).folder(folder, signal), hasFault('read-only'));
  for (const [reason, fault] of [
    ['storageQuotaExceeded', 'quota'],
    ['teamDriveFileLimitExceeded', 'item-limit'],
  ] as const) {
    const failed = Response.json({ error: { errors: [{ reason }] } }, { status: 403 });
    await assert.rejects(provider(failed).reserve(signal), hasFault(fault));
  }
});
