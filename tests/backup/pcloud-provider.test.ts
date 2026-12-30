import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';

import { PCloudProvider } from '../../src/main/backup/pcloud/pcloud-provider.js';
import { ProviderError } from '../../src/main/backup/provider.js';
import type { PCloudAuthRecord } from '../../src/main/backup/pcloud/token-store.js';
import { exerciseProviderAccountContract } from './provider-account-contract.js';

// #255 exit criteria: every StorageProvider method and every error-mapping
// class proven against a scripted pCloud API — no network.

const RECORD: PCloudAuthRecord = { accessToken: 'tok-1', apiHost: 'api.pcloud.com', connectedAt: '2026-07-13T00:00:00.000Z' };

interface ApiCall {
  readonly method: string;
  readonly params: Map<string, string>;
  /** Multipart entry names in wire order — pCloud reads params only when
   * they PRECEDE the file part. */
  readonly entryOrder: readonly string[];
  readonly fileBytes?: Buffer;
  readonly contentLength?: string | null;
}

type Script = Record<string, (params: Map<string, string>, call: ApiCall) => unknown>;

/** A fetch stub speaking pCloud's envelope: routes API methods through the
 * script, serves download hosts from `downloads`. */
function world(
  script: Script,
  downloads: Record<string, string | number> = {},
  spoolThresholdBytes?: number,
  spoolDir?: string,
  auth: () => PCloudAuthRecord | null = () => RECORD,
) {
  const calls: ApiCall[] = [];
  const route = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    if (url.hostname.startsWith('dl.')) {
      const body = downloads[url.pathname];
      if (body === undefined) {
        return new Response(null, { status: 404 });
      }
      return typeof body === 'number' ? new Response(null, { status: body }) : new Response(body);
    }
    const method = url.pathname.slice(1);
    const params = new Map<string, string>();
    const entryOrder: string[] = [];
    let fileBytes: Buffer | undefined;
    const headers = new Headers(init?.headers);
    const contentLength = headers.get('content-length');
    const body = init?.body;
    if (body instanceof URLSearchParams) {
      for (const [key, value] of body.entries()) {
        entryOrder.push(key);
        params.set(key, value);
      }
    } else if (body !== undefined && body !== null) {
      const form = body instanceof FormData ? body : await new Response(body, { headers }).formData();
      for (const [key, value] of form.entries()) {
        entryOrder.push(key);
        if (typeof value === 'string') {
          params.set(key, value);
        } else {
          fileBytes = Buffer.from(await value.arrayBuffer());
        }
      }
    }
    const call: ApiCall = {
      method,
      params,
      entryOrder,
      ...(fileBytes === undefined ? {} : { fileBytes }),
      contentLength,
    };
    calls.push(call);
    const handler = script[method];
    if (handler === undefined) {
      throw new Error(`unscripted pCloud method: ${method}`);
    }
    const result = handler(params, call);
    return result instanceof Response ? result : new Response(JSON.stringify(result));
  };
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => route(input, init)) as typeof fetch;
  const provider = new PCloudProvider({
    auth,
    libraryId: 'lib1',
    fetchImpl,
    ...(spoolThresholdBytes === undefined ? {} : { spoolThresholdBytes }),
    ...(spoolDir === undefined ? {} : { spoolDir }),
  });
  return { provider, calls };
}

const ok = (extra: Record<string, unknown> = {}) => ({ result: 0, ...extra });

test('a stalled pCloud account check expires and cannot hold a later check', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests: AbortSignal[] = [];
  let finishFirst: (() => void) | undefined;
  const provider = new PCloudProvider({
    auth: () => RECORD,
    libraryId: 'lib1',
    fetchImpl: (_url, init) => {
      assert.ok(init?.signal);
      requests.push(init.signal);
      if (requests.length === 1) {
        return new Promise<Response>((resolve) => {
          finishFirst = () => resolve(Response.json(ok({ userid: 41, email: 'late@pcloud.test' })));
        });
      }
      return Promise.resolve(Response.json(ok({ userid: 42, email: 'ready@pcloud.test' })));
    },
  });

  const pending = assert.rejects(provider.accountIdentity(), { name: 'ProviderError', kind: 'transient' });
  await Promise.resolve();
  assert.equal(requests.length, 1);
  t.mock.timers.tick(29_999);
  assert.equal(requests[0]?.aborted, false);
  t.mock.timers.tick(1);
  await pending;
  assert.equal(requests[0]?.aborted, true);

  assert.deepEqual(await provider.accountIdentity(), { accountId: '42', accountLabel: 'ready@pcloud.test' });
  finishFirst?.();
});

test('the pCloud account deadline also bounds reading the response body', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests: AbortSignal[] = [];
  let startedReading = (): void => undefined;
  const reading = new Promise<void>((resolve) => {
    startedReading = resolve;
  });
  let closeBody = (): void => undefined;
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        closeBody = () => controller.close();
      },
      pull() {
        startedReading();
      },
    },
    { highWaterMark: 0 },
  );
  const provider = new PCloudProvider({
    auth: () => RECORD,
    libraryId: 'lib1',
    fetchImpl: (_url, init) => {
      assert.ok(init?.signal);
      requests.push(init.signal);
      return Promise.resolve(requests.length === 1 ? new Response(body) : Response.json(ok({ userid: 42, email: 'ready@pcloud.test' })));
    },
  });

  const pending = assert.rejects(provider.accountIdentity(), { name: 'ProviderError', kind: 'transient' });
  try {
    await reading;
    t.mock.timers.tick(29_999);
    assert.equal(requests[0]?.aborted, false);
    t.mock.timers.tick(1);
    assert.equal(requests[0]?.aborted, true);
    await pending;
    assert.deepEqual(await provider.accountIdentity(), { accountId: '42', accountLabel: 'ready@pcloud.test' });
  } finally {
    closeBody();
  }
});

test('caller cancellation aborts a pCloud account check before its deadline', async () => {
  const caller = new AbortController();
  const requests: AbortSignal[] = [];
  const provider = new PCloudProvider({
    auth: () => RECORD,
    libraryId: 'lib1',
    fetchImpl: (_url, init) => {
      assert.ok(init?.signal);
      requests.push(init.signal);
      return new Promise<Response>(() => undefined);
    },
  });

  const pending = assert.rejects(provider.accountIdentity(caller.signal), { name: 'AbortError' });
  await Promise.resolve();
  assert.equal(requests.length, 1);
  caller.abort();
  await pending;
  assert.equal(requests[0]?.aborted, true);
  await assert.rejects(provider.accountIdentity(caller.signal), { name: 'AbortError' });
  assert.equal(requests.length, 1, 'an already-cancelled operation must not contact pCloud');
});

for (const seam of ['checksum', 'download'] as const) {
  test(`pCloud verification forwards cancellation into the active ${seam} request`, async () => {
    const controller = new AbortController();
    let entered = (): void => undefined;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      if (seam === 'download' && url.pathname === '/checksumfile') return new Response(JSON.stringify(ok({ metadata: { size: 3 } })));
      if (url.pathname === '/getfilelink') return new Response(JSON.stringify(ok({ hosts: ['dl.test'], path: '/original' })));
      entered();
      assert.equal(init?.signal, controller.signal);
      return new Promise<never>((_resolve, reject) =>
        controller.signal.addEventListener('abort', () => reject(new DOMException('canceled', 'AbortError')), { once: true }),
      );
    };
    const provider = new PCloudProvider({ auth: () => RECORD, libraryId: 'lib1', fetchImpl });
    const pending = assert.rejects(provider.verify('blobs/ab/h1', controller.signal), { name: 'AbortError' });
    await started;
    controller.abort();
    await pending;
  });
}

/** A private spool dir per test. Leak checks read only this dir: the shared OS
 * temp dir also holds other test files' dirs, created concurrently because
 * node --test runs files in parallel, so diffing it is racy. */
async function withSpoolDir(run: (spoolDir: string) => Promise<void>): Promise<void> {
  const spoolDir = mkdtempSync(join(tmpdir(), 'overlook-pcloud-spool-test-'));
  try {
    await run(spoolDir);
  } finally {
    rmSync(spoolDir, { recursive: true, force: true, maxRetries: 5 });
  }
}

test('pCloud distinguishes folder preparation refusal from an issued upload', async () => {
  for (const result of [2094, 2008]) {
    let fail = true;
    const state = world({
      createfolderifnotexists: () => (fail ? { result, error: 'setup refused' } : ok()),
      uploadfile: () => ok({ metadata: [{ size: 3 }] }),
    });
    await assert.rejects(
      state.provider.put('recovery/bootstrap.ovrb', Readable.from(['abc'])),
      (error: unknown) => error instanceof ProviderError && error.mutationNotStarted && error.kind === (result === 2008 ? 'quota' : 'auth'),
    );
    assert.equal(
      state.calls.some((call) => call.method === 'uploadfile'),
      false,
    );
    fail = false;
    assert.deepEqual(await state.provider.put('recovery/bootstrap.ovrb', Readable.from(['abc'])), { bytes: 3 });
  }
  const issued = world({
    createfolderifnotexists: () => ok(),
    uploadfile: () => {
      throw new Error('lost response');
    },
  });
  await assert.rejects(
    issued.provider.put('recovery/bootstrap.ovrb', Readable.from(['abc'])),
    (error: unknown) => error instanceof ProviderError && !error.mutationNotStarted,
  );
  assert.equal(
    issued.calls.some((call) => call.method === 'uploadfile'),
    true,
  );
});

describe('pCloud provider adapter (#255)', () => {
  test('declares the conservative capability contract used by generic UI', () => {
    const { provider } = world({});
    assert.deepEqual(provider.capabilities, {
      quota: 'known',
      verification: 'download-hash',
      resumableUpload: false,
      platforms: ['darwin', 'win32', 'linux'],
      interactiveAuth: true,
      reconnectRequired: true,
      accountIdentity: 'stable-subject',
    });
  });

  test('captures a stable account subject and rejects anonymous identity', async () => {
    const current = world({ userinfo: () => ok({ userid: 4242, email: 'owner@pcloud.test' }) });
    await exerciseProviderAccountContract(current.provider, { accountId: '4242', accountLabel: 'owner@pcloud.test' });

    const changed = world({ userinfo: () => ok({ userid: 5252, email: 'replacement@pcloud.test' }) });
    assert.deepEqual(await changed.provider.accountIdentity(), { accountId: '5252', accountLabel: 'replacement@pcloud.test' });

    const anonymous = world({ userinfo: () => ok({ userid: 4242 }) });
    await assert.rejects(
      anonymous.provider.accountIdentity(),
      (error: unknown) => error instanceof ProviderError && error.kind === 'transient',
    );
  });

  test('discovers only completed recovery homes; ignores in-progress backups and empty scratch folders (#291)', async () => {
    const { provider, calls } = world({
      listfolder: (params) => {
        const path = params.get('path');
        if (path === '/Overlook') {
          return ok({
            metadata: {
              name: 'Overlook',
              isfolder: true,
              contents: [
                { name: '01JSAFE', isfolder: true },
                { name: '01JUPLOADING', isfolder: true },
                { name: 'contract-scratch-01JEMPTY', isfolder: true },
                { name: '../escape', isfolder: true },
                { name: 'file.txt', isfolder: false, size: 2 },
              ],
            },
          });
        }
        if (path === '/Overlook/01JSAFE/recovery') {
          return ok({
            metadata: {
              name: 'recovery',
              isfolder: true,
              contents: [{ name: 'bootstrap.ovrb', isfolder: false, size: 123 }],
            },
          });
        }
        return { result: 2005, error: 'Directory does not exist.' };
      },
    });
    assert.deepEqual(await provider.listLibraries(), ['01JSAFE']);
    assert.equal(calls[0]?.params.get('path'), '/Overlook');
    assert.equal(calls[0]?.params.has('recursive'), false, 'the root listing never enumerates every backup object');
    assert.deepEqual(
      calls.slice(1).map((call) => call.params.get('path')),
      ['/Overlook/01JSAFE/recovery', '/Overlook/01JUPLOADING/recovery', '/Overlook/contract-scratch-01JEMPTY/recovery'],
    );
    assert.equal(provider.forLibrary('01JSAFE').id, 'pcloud');
    assert.throws(
      () => provider.forLibrary('../escape'),
      (error: unknown) => error instanceof ProviderError && error.kind === 'corrupt',
    );
  });

  test('EXIT CRITERIA: put ensures ancestors once, uploads under /Overlook/<libraryId>/, reports recorded size', async () => {
    const { provider, calls } = world({
      createfolderifnotexists: () => ok(),
      uploadfile: () => ok({ metadata: [{ name: 'h1', isfolder: false, size: 7 }] }),
    });
    assert.deepEqual(await provider.put('blobs/ab/h1', Readable.from([Buffer.from('payload')])), { bytes: 7 });

    const folders = calls.filter((c) => c.method === 'createfolderifnotexists').map((c) => c.params.get('path'));
    assert.deepEqual(folders, ['/Overlook', '/Overlook/lib1', '/Overlook/lib1/blobs', '/Overlook/lib1/blobs/ab']);
    const upload = calls.find((c) => c.method === 'uploadfile');
    assert.equal(upload?.params.get('path'), '/Overlook/lib1/blobs/ab');
    assert.equal(upload?.params.get('filename'), 'h1');
    assert.equal(upload?.params.get('access_token'), 'tok-1');
    assert.equal(upload?.params.get('nopartial'), '1');
    // pCloud reads POST params only when they precede the file part
    // (Codex P1 on PR #259): the file must be the LAST multipart entry.
    assert.equal(upload?.entryOrder.at(-1), 'file');
    assert.ok((upload?.entryOrder.indexOf('access_token') ?? -1) < (upload?.entryOrder.indexOf('file') ?? -1));

    // Second put in the same fan-out folder: the ancestor cache pays zero
    // extra createfolder round-trips.
    await provider.put('blobs/ab/h2', Readable.from([Buffer.from('x')]));
    assert.equal(calls.filter((c) => c.method === 'createfolderifnotexists').length, 4);
  });

  test('unsafe remote paths are rejected outright, before any network', async () => {
    const { provider, calls } = world({});
    for (const bad of ['/abs', 'a/../b', '', 'a//b', 'a\\..\\outside', 'C:/evil']) {
      await assert.rejects(
        provider.put(bad, Readable.from([Buffer.from('x')])),
        (error: unknown) => error instanceof ProviderError && error.kind === 'corrupt',
      );
    }
    assert.equal(calls.length, 0);
  });

  test('without custody every data call is kind=auth and authState says not-connected', async () => {
    const provider = new PCloudProvider({ auth: () => null, libraryId: 'lib1', fetchImpl: fetch });
    assert.equal(await provider.authState(), 'not-connected');
    await assert.rejects(provider.quota(), (error: unknown) => error instanceof ProviderError && error.kind === 'auth');
  });

  test('error mapping: token codes → auth, 2008 → quota, 2009 → not-found, network/HTTP-5xx → transient', async () => {
    const kinds = async (script: Script, run: (p: PCloudProvider) => Promise<unknown>) => {
      const { provider } = world(script);
      try {
        await run(provider);
        return null;
      } catch (error) {
        return error instanceof ProviderError ? error.kind : 'not-provider-error';
      }
    };
    assert.equal(await kinds({ userinfo: () => ({ result: 2094, error: 'Invalid access_token provided.' }) }, (p) => p.quota()), 'auth');
    assert.equal(
      await kinds({ createfolderifnotexists: () => ok(), uploadfile: () => ({ result: 2008, error: 'over quota' }) }, (p) =>
        p.put('blobs/ab/h1', Readable.from([Buffer.from('x')])),
      ),
      'quota',
    );
    assert.equal(
      await kinds({ getfilelink: () => ({ result: 2009, error: 'File not found.' }) }, (p) => p.getStream('blobs/ab/h1')),
      'not-found',
    );
    // 2002 = a component of the parent path does not exist — not-found, so
    // delete stays idempotent and reads surface honestly (Codex P2).
    assert.equal(
      await kinds({ getfilelink: () => ({ result: 2002, error: 'No parent directory.' }) }, (p) => p.getStream('blobs/ab/h1')),
      'not-found',
    );
    assert.equal(
      await kinds(
        {
          userinfo: () => {
            throw new Error('socket hang up');
          },
        },
        (p) => p.quota(),
      ),
      'transient',
    );
    assert.equal(await kinds({ userinfo: () => new Response(null, { status: 503 }) }, (p) => p.quota()), 'transient');
  });

  test('probe: uses checksumfile size and never fetches the download host', async () => {
    const { provider, calls } = world({
      checksumfile: () => ok({ metadata: { name: 'h1', isfolder: false, size: 12 } }),
    });
    assert.deepEqual(await provider.probe('blobs/ab/h1'), { bytes: 12 });
    assert.equal(
      calls.some((call) => call.method === 'getfilelink'),
      false,
    );
  });

  test('probe: missing checksumfile size is transient, not zero bytes', async () => {
    const { provider, calls } = world({
      checksumfile: () => ok({ metadata: { name: 'h1', isfolder: false } }),
    });
    await assert.rejects(provider.probe('blobs/ab/h1'), (error: unknown) => error instanceof ProviderError && error.kind === 'transient');
    assert.equal(
      calls.some((call) => call.method === 'getfilelink'),
      false,
    );
  });

  test('getStream: follows the download host and streams the bytes', async () => {
    const { provider } = world({ getfilelink: () => ok({ hosts: ['dl.pcloud.com'], path: '/x/h1.bin' }) }, { '/x/h1.bin': 'DATA' });
    assert.deepEqual(await buffer(await provider.getStream('blobs/ab/h1')), Buffer.from('DATA'));
  });

  test('list: flattens the recursive tree into provider-relative entries; missing prefix lists empty', async () => {
    const tree = {
      metadata: {
        name: 'blobs',
        isfolder: true,
        contents: [
          { name: 'ab', isfolder: true, contents: [{ name: 'h1', isfolder: false, size: 3 }] },
          { name: 'manifest.bin', isfolder: false, size: 5 },
        ],
      },
    };
    const { provider, calls } = world({ listfolder: () => ok(tree) });
    assert.deepEqual(await provider.list('blobs'), [
      { path: 'blobs/ab/h1', bytes: 3 },
      { path: 'blobs/manifest.bin', bytes: 5 },
    ]);
    assert.equal(calls[0]?.params.get('recursive'), '1');

    const empty = world({ listfolder: () => ({ result: 2005, error: 'Directory does not exist.' }) });
    assert.deepEqual(await empty.provider.list('blobs'), []);
  });

  test('delete: idempotent — deleting a missing entry resolves like the mock', async () => {
    const { provider } = world({ deletefile: () => ({ result: 2009, error: 'File not found.' }) });
    await provider.delete('blobs/ab/gone');
  });

  test('quota maps userinfo fields', async () => {
    const { provider } = world({ userinfo: () => ok({ usedquota: 380, quota: 500 }) });
    assert.deepEqual(await provider.quota(), { usedBytes: 380, totalBytes: 500 });
  });

  test('verify: uses the API sha256 when the region provides it', async () => {
    const { provider } = world({ checksumfile: () => ok({ sha256: 'abc123', metadata: { name: 'h1', isfolder: false, size: 9 } }) });
    assert.deepEqual(await provider.verify('blobs/ab/h1'), { sha256: 'abc123', bytes: 9 });
  });

  test('verify: US region (no sha256) falls back to download-and-hash — never skips', async () => {
    const { provider } = world(
      {
        checksumfile: () => ok({ sha1: 'ignored', metadata: { name: 'h1', isfolder: false, size: 4 } }),
        getfilelink: () => ok({ hosts: ['dl.pcloud.com'], path: '/x/h1.bin' }),
      },
      { '/x/h1.bin': 'DATA' },
    );
    assert.deepEqual(await provider.verify('blobs/ab/h1'), {
      sha256: createHash('sha256').update('DATA').digest('hex'),
      bytes: 4,
    });
  });

  test('#1438: large streams spill above spoolThresholdBytes with exact Content-Length, param-first wire order, and temp cleanup', async () => {
    await withSpoolDir(async (spoolDir) => {
      const payload = Buffer.alloc(64 * 1024, 0x5a);
      let spooledDuringUpload: string[] = [];
      const { provider, calls } = world(
        {
          createfolderifnotexists: () => ok(),
          uploadfile: (_params, call) => {
            spooledDuringUpload = readdirSync(spoolDir);
            return ok({ metadata: [{ name: 'big.ovlk', isfolder: false, size: call.fileBytes?.length ?? 0 }] });
          },
        },
        {},
        4096,
        spoolDir,
      );
      assert.deepEqual(await provider.put('blobs/ab/big.ovlk', Readable.from([payload.subarray(0, 8192), payload.subarray(8192)])), {
        bytes: payload.length,
      });
      const upload = calls.find((call) => call.method === 'uploadfile');
      assert.ok(upload !== undefined);
      assert.equal(upload.entryOrder.at(-1), 'file');
      assert.ok(Number(upload.contentLength) > payload.length);
      assert.deepEqual(upload.fileBytes, payload);
      assert.equal(spooledDuringUpload.length, 1, 'the payload spilled to one spool file');
      assert.deepEqual(readdirSync(spoolDir), [], 'the spool file is removed after upload');
    });
  });

  test('#1438: closes the temporary spool writer before unlinking when an upload stream fails mid-spill', async () => {
    await withSpoolDir(async (spoolDir) => {
      const { provider } = world({ createfolderifnotexists: () => ok() }, {}, 1024, spoolDir);
      async function* failingBytes(): AsyncGenerator<Buffer> {
        yield Buffer.alloc(2048, 0x33);
        await Promise.resolve();
        throw new Error('source stream failed');
      }
      await assert.rejects(() => provider.put('blobs/ab/broken.ovlk', Readable.from(failingBytes())), ProviderError);
      assert.deepEqual(readdirSync(spoolDir), []);
    });
  });
});

for (const result of [0, 2004]) {
  test(`pCloud conditional copy uses server noover and maps result ${String(result)} without replacement (#1561)`, async () => {
    const { provider, calls } = world({
      createfolderifnotexists: () => ok(),
      copyfile: (params) => {
        assert.equal(params.get('path'), '/Overlook/lib1/cloud-sync/pending/prepared');
        assert.equal(params.get('topath'), '/Overlook/lib1/cloud-sync/slots/2');
        assert.equal(params.get('noover'), '1');
        return { result };
      },
    });
    assert.equal(await provider.copyIfAbsent('cloud-sync/pending/prepared', 'cloud-sync/slots/2'), result === 0);
    assert.equal(calls.filter((call) => call.method === 'copyfile').length, 1);
    assert.equal(
      calls.some((call) => call.method === 'uploadfile' || call.method === 'deletefile'),
      false,
    );
  });
}

test('pCloud conditional copy validates both paths and sends no request after cancellation (#1561)', async () => {
  const { provider, calls } = world({});
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(provider.copyIfAbsent('pending/source', 'slots/2', controller.signal), { name: 'AbortError' });
  await assert.rejects(provider.copyIfAbsent('../other/source', 'slots/2'), ProviderError);
  await assert.rejects(provider.copyIfAbsent('pending/source', '../other/2'), ProviderError);
  assert.equal(calls.length, 0);
});

test('prepared pCloud writes keep their original credential when a connection changes mid-preparation', async () => {
  for (const operation of ['upload', 'copy']) {
    let record = RECORD;
    let expected = RECORD.accessToken;
    const w = world(
      {
        createfolderifnotexists: (params) => {
          assert.equal(params.get('access_token'), expected);
          record = { ...RECORD, accessToken: 'synthetic-second-account' };
          return { result: 0 };
        },
        uploadfile: (params, call) => {
          assert.equal(params.get('access_token'), expected);
          return { result: 0, metadata: [{ size: call.fileBytes?.length ?? 0 }] };
        },
        copyfile: (params) => {
          assert.equal(params.get('access_token'), expected);
          return { result: 0 };
        },
      },
      {},
      undefined,
      undefined,
      () => record,
    );
    if (operation === 'upload') await w.provider.put('cloud-sync/prepared', Readable.from(['synthetic ciphertext']));
    else assert.equal(await w.provider.copyIfAbsent('cloud-sync/source', 'cloud-sync/target'), true);
    const first = w.calls.length;
    expected = record.accessToken;
    await w.provider.put('cloud-sync/second', Readable.from(['another ciphertext']));
    assert.ok(w.calls.slice(first).some((call) => call.method === 'createfolderifnotexists'));
  }
});
