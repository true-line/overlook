import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { PassThrough, Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { BlobStore } from '../../src/main/blobs/blob-store.js';
import { repairMp4MediaFacts } from '../../src/main/import/mp4-media-repair.js';
import { createPhotoRepairRouter } from '../../src/main/library/photo-repair-router.js';
import { retryPhotoRepair } from '../../src/main/library/photo-repair-ipc.js';
import { probeIsoBmff } from '../../src/shared/library/iso-bmff.js';
import { needsMp4MediaRepair, photoRepairBlocker } from '../../src/shared/commands/photo-repair.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type Database from 'better-sqlite3-multiple-ciphers';

import { openLibraryDatabase } from '../../src/main/db/database.js';
import { run } from '../../src/main/db/sql.js';
import { PhotosRepository } from '../../src/main/db/photos-repository.js';
import { createPosterCaptureRuntime, type PosterCaptureRuntimeOptions } from '../../src/main/import/poster-capture-runtime.js';
import type { PhotoInsert } from '../../src/shared/library/types.js';

const DB_KEY = randomBytes(32);
const VIDEO_ID = '01J8RUNTIME00000000000001';

function videoInsert(): PhotoInsert {
  return {
    id: VIDEO_ID,
    fileName: 'clip.ts',
    fileKind: 'video',
    width: 0,
    height: 0,
    bytes: 42_000,
    contentHash: 'a'.repeat(64),
    camera: null,
    lens: null,
    iso: null,
    aperture: null,
    shutter: null,
    focalLength: null,
    takenAt: null,
    gpsLat: null,
    gpsLon: null,
    place: null,
    importedAt: '2026-07-01T00:00:00.000Z',
    importSource: 'sd-card',
    keyId: 1,
  };
}

function openDb(): Database.Database {
  const db = openLibraryDatabase({ path: join(mkdtempSync(join(tmpdir(), 'overlook-poster-rt-')), 'library.db'), dbKey: DB_KEY });
  run(db, `INSERT INTO keys (id, wrapped_key, created_at) VALUES (1, 'wrapped-test-key', '2026-07-01T00:00:00.000Z')`);
  new PhotosRepository(db).insert(videoInsert());
  return db;
}

// Minimal wiring deps: createPosterCaptureRuntime only threads these into the
// PosterCaptureService, so a partial mock cast to the option shape exercises the
// exact composition (candidates → capture → store → changed) without Electron.
function runtime(overrides: Partial<PosterCaptureRuntimeOptions>): PosterCaptureRuntimeOptions {
  return {
    db: openDb(),
    blobs: { verifyThumbs: () => Promise.resolve(false) } as unknown as PosterCaptureRuntimeOptions['blobs'],
    blobsReady: Promise.resolve(),
    thumbnails: {
      regenerateFor: () => Promise.resolve({ generated: true, width: 2048, height: 1152 }),
    } as unknown as PosterCaptureRuntimeOptions['thumbnails'],
    currentKey: () => ({}) as unknown as ReturnType<PosterCaptureRuntimeOptions['currentKey']>,
    resolveKey: (() => Promise.resolve({})) as unknown as PosterCaptureRuntimeOptions['resolveKey'],
    changed: () => undefined,
    captureFrame: () => Promise.resolve({ bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]), sourceDimensions: { width: 3840, height: 2160 } }),
    ...overrides,
  };
}

describe('createPosterCaptureRuntime (#548, ADR-0026 §6)', () => {
  test('explicit successful capture repairs dimensions and Unavailable membership for only its row', async () => {
    const options = runtime({});
    const repo = new PhotosRepository(options.db);
    repo.insert({ ...videoInsert(), id: 'sibling', derivativeKey: 'sibling-derivative', variantSourceId: VIDEO_ID });
    for (const id of [VIDEO_ID, 'sibling']) {
      repo.setDimensionStatus(id, 'unavailable');
      repo.setPreviewMissing(id, true);
    }
    const events: string[] = [];
    const service = createPosterCaptureRuntime({ ...options, changed: (_ids, membership) => events.push(membership) });
    try {
      await service.capturePhoto(VIDEO_ID);
      assert.equal(repo.get(VIDEO_ID)?.dimensionStatus, 'verified');
      assert.equal(repo.get(VIDEO_ID)?.width, 3840);
      assert.equal(repo.get(VIDEO_ID)?.height, 2160);
      assert.equal(repo.get(VIDEO_ID)?.previewFailure, null);
      assert.equal(repo.get('sibling')?.dimensionStatus, 'unavailable');
      assert.equal(repo.get('sibling')?.previewFailure, 'deferred-original');
      assert.deepEqual(events, ['library']);
    } finally {
      service.close();
      options.db.close();
    }
  });

  test('a capped poster preserves known 4K metadata and missing decoder dimensions cannot repair evidence', async () => {
    for (const sourceDimensions of [{ width: 3840, height: 2160 }, null]) {
      const options = runtime({ captureFrame: () => Promise.resolve({ bytes: Buffer.from([1]), sourceDimensions }) });
      const repo = new PhotosRepository(options.db);
      repo.repairGeneratedDimensions(VIDEO_ID, 3840, 2160);
      if (sourceDimensions === null) repo.setDimensionStatus(VIDEO_ID, 'unavailable');
      const service = createPosterCaptureRuntime(options);
      try {
        await service.capturePhoto(VIDEO_ID);
        assert.equal(repo.get(VIDEO_ID)?.width, 3840);
        assert.equal(repo.get(VIDEO_ID)?.height, 2160);
        assert.equal(repo.get(VIDEO_ID)?.dimensionStatus, sourceDimensions === null ? 'unavailable' : 'verified');
      } finally {
        service.close();
        options.db.close();
      }
    }
  });

  test('captures the injected frame and stores it as a PNG poster for a local video row', async () => {
    const stored: Array<{ photoId: string; derivativeKey: string; fileKind: string; bytes: Buffer }> = [];
    const changed: string[][] = [];
    let captureCalls = 0;
    const frame = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

    const service = createPosterCaptureRuntime(
      runtime({
        thumbnails: {
          regenerateFor: (opts: { photoId: string; derivativeKey: string; fileKind: string; bytes: Buffer }) => {
            stored.push({ photoId: opts.photoId, derivativeKey: opts.derivativeKey, fileKind: opts.fileKind, bytes: opts.bytes });
            return Promise.resolve({ generated: true, width: 1, height: 1 });
          },
        } as unknown as PosterCaptureRuntimeOptions['thumbnails'],
        changed: (ids) => changed.push([...ids]),
        captureFrame: () => {
          captureCalls += 1;
          return Promise.resolve({ bytes: frame, sourceDimensions: { width: 3840, height: 2160 } });
        },
      }),
    );

    assert.deepEqual(await service.capture(), { scanned: 1, captured: 1, failed: 0, skipped: 0 });
    assert.equal(captureCalls, 1);
    // The captured frame is stored through the sharp chain AS A PNG (§6),
    // under the row's own derivative key (#496).
    assert.deepEqual(stored, [{ photoId: VIDEO_ID, derivativeKey: 'a'.repeat(64), fileKind: 'png', bytes: frame }]);
    assert.deepEqual(changed, [[VIDEO_ID]]);
  });

  test('a row that already has a poster is skipped — the offscreen decoder is never invoked', async () => {
    let captureCalls = 0;
    const service = createPosterCaptureRuntime(
      runtime({
        blobs: { verifyThumbs: () => Promise.resolve(true) } as unknown as PosterCaptureRuntimeOptions['blobs'],
        captureFrame: () => {
          captureCalls += 1;
          return Promise.resolve({ bytes: Buffer.from([1]), sourceDimensions: { width: 3840, height: 2160 } });
        },
      }),
    );

    assert.deepEqual(await service.capture(), { scanned: 1, captured: 0, failed: 0, skipped: 1 });
    assert.equal(captureCalls, 0);
  });
});

function staleMp4(options: PosterCaptureRuntimeOptions): NonNullable<ReturnType<PhotosRepository['get']>> {
  const mediaInfo = probeIsoBmff(readFileSync('tests/fixtures/video/playable-vp9-opus.mp4'));
  assert.ok(mediaInfo);
  mediaInfo.streams = mediaInfo.streams?.map((stream) => (stream.type === 'audio' ? { ...stream, codec: null } : stream)) ?? [];
  run(options.db, 'UPDATE photos SET media_info = ?, user_title = ? WHERE id = ?', JSON.stringify(mediaInfo), 'Keep this title', VIDEO_ID);
  const photo = new PhotosRepository(options.db).get(VIDEO_ID);
  assert.ok(photo);
  return photo;
}

test('explicit repair re-probes an encrypted existing MP4 without changing source/user metadata; poster failure does not hide facts (#1532)', async () => {
  const key = { id: 1, key: randomBytes(32) };
  const blobs = new BlobStore({ dataDir: mkdtempSync(join(tmpdir(), 'overlook-mp4-repair-')) });
  await blobs.init();
  const bytes = readFileSync('tests/fixtures/video/playable-vp9-opus.mp4');
  const original = await blobs.putOriginal(Readable.from([bytes]), key, VIDEO_ID);
  const options = runtime({ blobs, resolveKey: () => key.key, captureFrame: () => Promise.resolve(null) });
  run(options.db, 'UPDATE photos SET content_hash = ? WHERE id = ?', original.contentHash, VIDEO_ID);
  const before = staleMp4(options);
  const changed: string[] = [];
  const service = createPosterCaptureRuntime({ ...options, changed: (ids) => changed.push(...ids) });
  try {
    assert.equal(photoRepairBlocker(before), null);
    await service.capturePhoto(VIDEO_ID);
    const after = new PhotosRepository(options.db).get(VIDEO_ID);
    assert.ok(after);
    assert.deepEqual(
      after.mediaInfo?.streams?.map((s) => s.codec),
      ['VP9', 'Opus'],
    );
    assert.equal(after.title, before.title);
    assert.equal(after.contentHash, before.contentHash);
    assert.equal(after.coverage, before.coverage);
    assert.equal(after.derivativeKey, before.derivativeKey);
    assert.deepEqual(await buffer(blobs.getStream(original.contentHash, () => key.key, VIDEO_ID)), bytes);
    assert.deepEqual(changed, [VIDEO_ID]);
  } finally {
    service.close();
    options.db.close();
  }
});

for (const transition of ['lock', 'offload', 'delete', 'replace', 'newer-facts', 'cancel'] as const) {
  test(`MP4 repair cannot publish after ${transition} during IO (#1532)`, async () => {
    const options = runtime({});
    const before = staleMp4(options);
    const controller = new AbortController();
    const stream = new PassThrough();
    const pending = repairMp4MediaFacts({ ...options, blobs: { getStream: () => stream } }, before, controller.signal);
    if (transition === 'lock') run(options.db, 'UPDATE keys SET material_present = 0');
    if (transition === 'offload') run(options.db, "UPDATE sync_ledger SET status = 'offloaded' WHERE photo_id = ?", VIDEO_ID);
    if (transition === 'delete') run(options.db, "UPDATE photos SET deleted_at = '2026-12-01' WHERE id = ?", VIDEO_ID);
    if (transition === 'replace') run(options.db, "UPDATE photos SET content_hash = 'replacement' WHERE id = ?", VIDEO_ID);
    if (transition === 'newer-facts') run(options.db, 'UPDATE photos SET media_info = NULL WHERE id = ?', VIDEO_ID);
    if (transition === 'cancel') controller.abort();
    stream.end(readFileSync('tests/fixtures/video/playable-vp9-opus.mp4'));
    try {
      assert.equal(await pending, false);
      assert.equal(stream.destroyed, true);
      const after = new PhotosRepository(options.db).get(VIDEO_ID);
      assert.deepEqual(after?.mediaInfo, transition === 'newer-facts' ? null : before.mediaInfo);
    } finally {
      options.db.close();
    }
  });
}

test('healthy, locked and offloaded rows never open a re-probe; startup with a poster adds no scan (#1532)', async () => {
  const options = runtime({});
  const before = staleMp4(options);
  let reads = 0;
  const blobs = {
    getStream: () => {
      reads += 1;
      return Readable.from([]);
    },
    verifyThumbs: () => Promise.resolve(true),
  };
  const controller = new AbortController();
  try {
    for (const patch of [
      { locked: true },
      { syncState: 'offloaded' as const },
      { deletedAt: 'deleted' },
      { mediaInfo: probeIsoBmff(readFileSync('tests/fixtures/video/playable-vp9-opus.mp4')) },
    ]) {
      assert.equal(await repairMp4MediaFacts({ ...options, blobs }, { ...before, ...patch }, controller.signal), false);
    }
    const service = createPosterCaptureRuntime({ ...options, blobs: blobs as unknown as BlobStore });
    await service.capture();
    service.close();
    assert.equal(reads, 0);
  } finally {
    options.db.close();
  }
});

test('a malformed re-probe cannot drop the inventoried audio track to enable video-only playback (#1532)', async () => {
  const options = runtime({});
  const before = staleMp4(options);
  const bytes = Buffer.from(readFileSync('tests/fixtures/video/playable-vp9-opus.mp4'));
  bytes.write('zzzz', bytes.indexOf('soun'));
  try {
    assert.equal(
      await repairMp4MediaFacts({ ...options, blobs: { getStream: () => Readable.from([bytes]) } }, before, new AbortController().signal),
      false,
    );
    assert.deepEqual(new PhotosRepository(options.db).get(VIDEO_ID)?.mediaInfo, before.mediaInfo);
  } finally {
    options.db.close();
  }
});

for (const outcome of ['stale-opus', 'unknown', 'old-incomplete', 'poster-miss', 'malformed'] as const) {
  test(`router/IPC reports ${outcome} truthfully after exact-photo recheck (#1532)`, async () => {
    const source = Buffer.from(readFileSync('tests/fixtures/video/playable-vp9-opus.mp4'));
    if (outcome === 'unknown') source.write('zzzz', source.indexOf('Opus'));
    let reads = 0;
    const options = runtime({
      blobs: {
        verifyThumbs: () => Promise.resolve(true),
        getStream: () => {
          reads += 1;
          return Readable.from([outcome === 'malformed' ? source.subarray(0, 40) : source]);
        },
      } as unknown as BlobStore,
      captureFrame: () =>
        Promise.resolve(
          outcome === 'poster-miss' || outcome === 'unknown' || outcome === 'malformed'
            ? null
            : { bytes: Buffer.from([1]), sourceDimensions: null },
        ),
    });
    const before = staleMp4(options);
    const repo = new PhotosRepository(options.db);
    repo.repairGeneratedDimensions(VIDEO_ID, 96, 64);
    if (outcome === 'old-incomplete')
      run(
        options.db,
        'UPDATE photos SET media_info = ? WHERE id = ?',
        JSON.stringify({ ...before.mediaInfo, probeIncomplete: true }),
        VIDEO_ID,
      );
    const service = createPosterCaptureRuntime(options);
    const router = createPhotoRepairRouter({
      getPhoto: (id) => repo.get(id),
      repairImage: () => {
        throw new Error('wrong queue');
      },
      captureVideo: (id) => service.capturePhoto(id),
    });
    const ipc = { ...router, getPhoto: (id: string) => repo.get(id), isCurrent: () => true };
    try {
      assert.deepEqual(await retryPhotoRepair(ipc, VIDEO_ID), {
        status: outcome === 'unknown' ? 'unchanged' : outcome === 'malformed' ? 'failed' : 'repaired',
      });
      const after = repo.get(VIDEO_ID);
      assert.ok(after);
      assert.equal(needsMp4MediaRepair(after.mediaInfo, after.contentHash), outcome === 'malformed');
      assert.equal(after.contentHash, before.contentHash);
      if (outcome !== 'malformed') {
        assert.deepEqual(after.mediaInfo?.mp4Recheck, { version: 1, contentHash: after.contentHash });
        assert.deepEqual(await retryPhotoRepair(ipc, VIDEO_ID), { status: 'unchanged' });
        assert.equal(reads, 1, 'a completed inspection is terminal for its source/revision');
      }
      if (outcome === 'unknown') {
        assert.equal(needsMp4MediaRepair(after.mediaInfo, 'b'.repeat(64)), true, 'source replacement invalidates provenance');
        assert.equal(
          needsMp4MediaRepair(
            {
              ...after.mediaInfo,
              animated: false,
              frameCount: null,
              loopCount: null,
              mp4Recheck: { version: 0, contentHash: after.contentHash },
            },
            after.contentHash,
          ),
          true,
          'a newer recheck revision can retry',
        );
      }
    } finally {
      service.close();
      options.db.close();
    }
  });
}
