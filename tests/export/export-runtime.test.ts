import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, test } from 'node:test';

import sharp from 'sharp';

import type { ActivityDraft } from '../../src/main/activity/activity-publication.js';
import { createExportRuntime } from '../../src/main/export/export-runtime.js';
import { DriveExportClient } from '../../src/main/export/google-drive/client.js';
import { compileDisclosurePlan, DEFAULT_DISCLOSURE_POLICY } from '../../src/shared/disclosure/policy.js';
import type { PhotoRecord } from '../../src/shared/library/types.js';
import type { BoardExportRequest } from '../../src/shared/moodboard/export-contract.js';

const PHOTO = {
  id: 'photo-a',
  fileName: 'photo.jpg',
  fileKind: 'jpeg',
  bytes: 1,
  contentHash: 'hash-a',
} as PhotoRecord;

const BOARD_PHOTO = { ...PHOTO, fileKind: 'png', deletedAt: null } as PhotoRecord;

function boardRequest(destination: string): BoardExportRequest {
  return {
    board: {
      id: 'board-runtime',
      title: 'Runtime board',
      notes: '',
      size: { width: 40, height: 40 },
      background: 'ink',
      placements: [
        {
          id: 'placement-a',
          photoId: BOARD_PHOTO.id,
          x: 0,
          y: 0,
          w: 40,
          h: 40,
          rotation: 0,
          crop: { x: 0, y: 0, w: 1, h: 1 },
          z: 1,
          groupId: null,
        },
      ],
    },
    availability: { 'placement-a': 'available' },
    output: { width: 40, height: 40 },
    colorSpace: 'display-p3',
    destination,
  };
}

function boardRuntime(source: Buffer) {
  return createExportRuntime({
    repo: { get: (id) => (id === BOARD_PHOTO.id ? BOARD_PHOTO : undefined), exportableIds: () => [BOARD_PHOTO.id] },
    blobs: { getStream: () => Readable.from([source]) },
    resolveKey: () => undefined,
    openOriginal: () => Promise.resolve({ stream: Readable.from([source]) }),
    progress: () => undefined,
    pickDestination: () => Promise.resolve(null),
  });
}

describe('export runtime serialization (#311 review)', () => {
  test('runs board composition through the serialized main-process export queue (#696)', async () => {
    const destination = mkdtempSync(join(tmpdir(), 'overlook-board-runtime-'));
    const source = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#336699' } })
      .png()
      .toBuffer();
    const runtime = boardRuntime(source);

    const result = await runtime.runBoard(boardRequest(destination));

    assert.equal(result.rendered, 1);
    assert.equal(result.skipped, 0);
    assert.equal(result.path, join(destination, 'Runtime board.png'));
    assert.equal(existsSync(result.path ?? ''), true);
    runtime.close();
    await runtime.drain();
  });

  test('Export All resolves the complete scope in the main-process repository (#885)', async () => {
    const destination = mkdtempSync(join(tmpdir(), 'overlook-export-runtime-all-'));
    let scopeReads = 0;
    const runtime = createExportRuntime({
      repo: {
        get: (id) => (id === PHOTO.id ? PHOTO : undefined),
        exportableIds: () => {
          scopeReads += 1;
          return [PHOTO.id];
        },
      },
      blobs: { getStream: () => Readable.from([Buffer.from([1])]) },
      resolveKey: () => undefined,
      openOriginal: () => Promise.resolve({ stream: Readable.from([Buffer.from([1])]) }),
      progress: () => undefined,
      pickDestination: () => Promise.resolve(null),
    });

    const result = await runtime.runAll(destination);
    assert.deepEqual(result, {
      exported: 1,
      failed: 0,
      cancelled: 0,
      previewTranscodes: 0,
      bakedEdits: 0,
      editSidecars: 0,
      failures: [],
    });
    assert.equal(scopeReads, 1);
  });

  test('close rejects an export already queued behind active work', async () => {
    const destination = mkdtempSync(join(tmpdir(), 'overlook-export-runtime-'));
    let entered: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let opens = 0;
    const runtime = createExportRuntime({
      repo: { get: (id) => (id === PHOTO.id ? PHOTO : undefined), exportableIds: () => [PHOTO.id] },
      blobs: { getStream: () => Readable.from([Buffer.from([1])]) },
      resolveKey: () => undefined,
      openOriginal: async () => {
        opens += 1;
        entered?.();
        await gate;
        return { stream: Readable.from([Buffer.from([1])]) };
      },
      progress: () => undefined,
      pickDestination: () => Promise.resolve(null),
    });
    const active = runtime.run([PHOTO.id], destination, 'original');
    await started;
    const queued = runtime.run([PHOTO.id], destination, 'original');

    runtime.close();
    release?.();

    await active;
    await assert.rejects(queued, /export service is closed/u);
    await runtime.drain();
    assert.equal(opens, 1);
  });
});

test('Drive refuses the staged original when a metadata repair reveals newly withheld embedded GPS', async (t) => {
  const profile = mkdtempSync(join(tmpdir(), 'overlook-drive-metadata-repair-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const plain = Buffer.from('same original');
  let photo: PhotoRecord = {
    ...PHOTO,
    fileKind: 'raw',
    bytes: plain.byteLength,
    contentHash: createHash('sha256').update(plain).digest('hex'),
    camera: null,
    lens: null,
    takenAt: null,
    gpsLat: null,
    gpsLon: null,
  };
  const target = { folder: { id: 'folder', name: 'Destination' }, account: { id: 'account', label: 'test@example.test' } };
  let calls = 0;
  const client = new DriveExportClient({
    accessToken: () => Promise.resolve('synthetic'),
    fetch: (input) => {
      calls += 1;
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === '/drive/v3/files') return Promise.resolve(Response.json({ files: [] }));
      if (url.pathname === '/drive/v3/about') return Promise.resolve(Response.json({ storageQuota: { usage: '0', limit: '1000' } }));
      if (url.pathname === '/drive/v3/files/generateIds') return Promise.resolve(Response.json({ ids: ['drive-id'] }));
      return Promise.reject(new TypeError('simulated disconnect'));
    },
  });
  const runtime = createExportRuntime({
    repo: { get: () => photo, exportableIds: () => [photo.id] },
    blobs: { getStream: () => Readable.from([plain]) },
    resolveKey: () => undefined,
    openOriginal: () => Promise.resolve({ stream: Readable.from([plain]) }),
    progress: () => undefined,
    pickDestination: () => Promise.resolve(null),
    disclosure: (_id, intent) =>
      compileDisclosurePlan({
        boundary: 'export',
        destination: intent.destination,
        operation: intent.operation,
        chain: { library: DEFAULT_DISCLOSURE_POLICY, collections: [], photo: [] },
      }),
    drive: {
      profile,
      library: 'library',
      allowed: () => true,
      recordVerified: () => undefined,
      authority: { client, pick: () => Promise.resolve(target), revalidate: () => Promise.resolve(target), close: () => undefined },
      storage: {
        isEncryptionAvailable: () => true,
        encryptString: (value) => Buffer.from(value),
        decryptString: (value) => value.toString(),
      },
    },
  });
  const run = () =>
    runtime.run(
      [photo.id],
      '',
      'original',
      'none',
      { mode: 'original' },
      { destination: 'shared', operation: { narrow: [], widen: [] } },
      undefined,
      { destination: target, signal: new AbortController().signal },
    );
  const original = await run();
  assert.equal(original.drivePending, true);
  assert.equal(calls, 4);
  photo = { ...photo, gpsLat: 42.0, gpsLon: 3.0 };
  const repaired = await run();
  assert.equal(repaired.exported, 0);
  assert.equal(repaired.drivePending, true);
  assert.match(repaired.failures[0]?.reason ?? '', /different Google Drive export is pending/u);
  assert.equal(calls, 4);
  runtime.close();
  await runtime.drain();
});

test('Drive keeps one durable Activity entry for a verified photo when the later photo fails and its batch is discarded', async (t) => {
  const profile = mkdtempSync(join(tmpdir(), 'overlook-drive-partial-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const media = Buffer.from('synthetic original');
  const hash = createHash('sha256').update(media).digest('hex');
  const first = { ...PHOTO, bytes: media.length, contentHash: hash };
  const second = { ...first, id: 'photo-b', fileName: 'second.jpg' };
  const photos = new Map([first, second].map((photo) => [photo.id, photo]));
  const target = {
    folder: { id: 'folder', name: 'Destination', sharedDriveId: 'shared' },
    account: { id: 'account', label: 'test@example.test' },
  };
  const events = new Map<string, ActivityDraft>();
  let requests = 0;
  let generated = 0;
  let metadata: { id: string; parents: string[]; mimeType: string; appProperties: Record<string, string> } | undefined;
  const client = new DriveExportClient({
    accessToken: () => Promise.resolve('synthetic'),
    fetch: (input, request) => {
      requests += 1;
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === '/drive/v3/files') return Promise.resolve(Response.json({ files: [] }));
      if (url.pathname === '/drive/v3/files/generateIds') return Promise.resolve(Response.json({ ids: [`photo-${String(++generated)}`] }));
      if (request?.method === 'POST') {
        assert.ok(typeof request.body === 'string');
        const candidate = JSON.parse(request.body) as NonNullable<typeof metadata>;
        if (candidate.id === 'photo-2') return Promise.resolve(new Response(null, { status: 503 }));
        metadata = candidate;
        return Promise.resolve(
          new Response(null, { headers: { location: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=photo-1' } }),
        );
      }
      if (request?.method === 'PUT') return Promise.resolve(new Response(null));
      assert.equal(url.pathname, '/drive/v3/files/photo-1');
      assert.ok(metadata);
      return Promise.resolve(Response.json({ ...metadata, size: String(media.length), sha256Checksum: hash, trashed: false }));
    },
  });
  let decryptable = true;
  const makeRuntime = () =>
    createExportRuntime({
      repo: { get: (id) => photos.get(id), exportableIds: () => [...photos.keys()] },
      blobs: { getStream: () => Readable.from([media]) },
      resolveKey: () => undefined,
      openOriginal: () => Promise.resolve({ stream: Readable.from([media]) }),
      progress: () => undefined,
      pickDestination: () => Promise.resolve(null),
      drive: {
        profile,
        library: 'library',
        allowed: () => true,
        authority: { client, pick: () => Promise.resolve(target), revalidate: () => Promise.resolve(target), close: () => undefined },
        recordVerified: (event) => {
          assert.ok(event.identity);
          const previous = events.get(event.identity.eventId);
          if (previous !== undefined) assert.deepEqual(previous, event);
          events.set(event.identity.eventId, event);
        },
        storage: {
          isEncryptionAvailable: () => true,
          encryptString: (value) => Buffer.from(value),
          decryptString: (value) => {
            if (!decryptable) throw new Error('Synthetic keychain could not decrypt');
            return value.toString();
          },
        },
      },
    });
  const runtime = makeRuntime();
  const result = await runtime.run(
    [...photos.keys()],
    '',
    'original',
    'none',
    { mode: 'original' },
    { destination: 'shared', operation: { narrow: [], widen: [] } },
    undefined,
    { destination: target, signal: new AbortController().signal },
  );
  assert.equal(result.exported, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.drivePending, true);
  assert.deepEqual(
    [...events.values()].map((event) => event.entityIds),
    [[first.id]],
  );
  const afterUpload = requests;
  runtime.close();
  await runtime.drain();

  const restarted = makeRuntime();
  assert.deepEqual(await restarted.driveStatus?.(), { phase: 'pending' });
  decryptable = false;
  assert.deepEqual(await restarted.driveStatus?.(), { phase: 'unreadable' });
  decryptable = true;
  await restarted.discardDrive?.();
  assert.deepEqual(await restarted.driveStatus?.(), { phase: 'idle' });
  assert.equal(requests, afterUpload);
  assert.deepEqual(
    [...events.values()].map((event) => event.entityIds),
    [[first.id]],
  );
  restarted.close();
  await restarted.drain();
});
