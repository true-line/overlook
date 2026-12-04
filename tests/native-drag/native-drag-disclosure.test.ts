import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, test, type TestContext } from 'node:test';
import sharp from 'sharp';

import { openLibraryDatabase } from '../../src/main/db/database.js';
import { PhotosRepository } from '../../src/main/db/photos-repository.js';
import type { EditRevisionView } from '../../src/main/db/edit-revision-repository.js';
import { run } from '../../src/main/db/sql.js';
import { createActivityFacade } from '../../src/main/activity/activity-publication.js';
import { DisclosureService } from '../../src/main/disclosure/disclosure-service.js';
import { NativeDragOutService, type NativeDragOutDeps } from '../../src/main/native-drag/native-drag-service.js';
import { nativeDragChannels, type NativeDragSessionEvent } from '../../src/shared/ipc/native-drag-channels.js';
import { BOUNDARY_FIELDS, type DisclosureField } from '../../src/shared/disclosure/policy.js';
import { IDENTITY_TRANSFORM, type EditTransform } from '../../src/shared/library/edit-revision.js';
import { FakeBridge, photo } from './native-drag-fixture.js';

function world(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'overlook-drag-policy-'));
  const db = openLibraryDatabase({ path: join(directory, 'library.db'), dbKey: randomBytes(32) });
  run(db, "INSERT INTO keys (id, wrapped_key, created_at) VALUES (1, 'test', '2026-09-02T00:00:00Z')");
  const rows = new Map([
    ['P1', { ...photo('P1'), gpsLat: 52.37, gpsLon: 4.9 }],
    ['P2', photo('P2')],
  ]);
  const repo = new PhotosRepository(db);
  for (const row of rows.values()) repo.insert(row);
  const disclosure = new DisclosureService({
    db,
    getPhoto: (id) => rows.get(id),
    exportableIds: () => [...rows.keys()],
    audit: () => undefined,
  });
  const activity = createActivityFacade(db, () => undefined);
  for (const field of BOUNDARY_FIELDS.export) if (field !== 'location') disclosure.setField(field, 'public');
  const bridge = new FakeBridge();
  const heads = new Map<string, EditRevisionView>();
  let opens = 0;
  let releases = 0;
  let admitted = true;
  const migrating = new Set<string>();
  let open: NativeDragOutDeps['openOriginal'] = () =>
    Promise.resolve({
      stream: Readable.from(['original bytes']),
      release: () => {
        releases++;
        return Promise.resolve();
      },
    });
  const service = new NativeDragOutService({
    bridge,
    disclosure,
    activity: () => activity,
    getPhoto: (id) => rows.get(id),
    editHead: (id) => heads.get(id) ?? null,
    isMigrating: (id) => migrating.has(id),
    openOriginal: (row, signal) => {
      opens++;
      return open(row, signal);
    },
    admit: () => admitted,
  });
  t.after(async () => {
    service.close();
    await service.drain();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const events: NativeDragSessionEvent[] = [];
  const start = (ids = ['P1']) =>
    service.start(Buffer.alloc(8), { photoIds: ids, sourceAlbumId: 'internal-album' }, { emit: (event) => events.push(event) });
  const output = join(directory, 'receiver.JPG');
  const outputFor = (index: number) => (index === 0 ? output : join(directory, `receiver-${String(index)}.JPG`));
  const materialize = (index = 0) => {
    const input = bridge.input;
    const item = input?.items[index];
    assert.ok(input && item);
    return input.materialize({
      token: item.token,
      destinationPath: outputFor(index),
    });
  };
  return {
    rows,
    disclosure,
    activity,
    bridge,
    service,
    start,
    events,
    materialize,
    output,
    outputFor,
    heads,
    migrating,
    opens: () => opens,
    releases: () => releases,
    setOpen: (next: typeof open) => {
      open = next;
    },
    lock: () => {
      admitted = false;
      service.cancel();
    },
  };
}

function revision(id: string, transform: EditTransform = IDENTITY_TRANSFORM, unsupported: string | null = null): EditRevisionView {
  return { id, parentId: null, createdAt: '2026-12-04T00:00:00Z', operations: [], transform, unsupported };
}

function smallPng() {
  return sharp({ create: { width: 4, height: 2, channels: 3, background: 'red' } })
    .png()
    .toBuffer();
}

describe('native drag disclosure and Baked materialization (#1137)', () => {
  test('private GPS selects Baked lazily and the receiver gets a JPEG without source metadata', async (t) => {
    const f = world(t);
    const source = readFileSync(join(process.cwd(), 'tests/fixtures/exif/exif-full.jpg'));
    assert.ok((await sharp(source).metadata()).exif);
    let released = false;
    f.setOpen(() =>
      Promise.resolve({
        stream: Readable.from([source]),
        release: () => {
          released = true;
          return Promise.resolve();
        },
      }),
    );
    const row = f.rows.get('P1');
    assert.ok(row);
    f.rows.set('P1', { ...row, fileName: 'private.jpeg' });
    assert.deepEqual(f.start(), { started: true, reason: null });
    assert.equal(f.bridge.input?.items[0]?.fileName, 'private.jpg');
    assert.equal(f.bridge.input?.items[0]?.fileType, 'public.jpeg');
    assert.equal(f.opens(), 0);
    assert.equal(f.activity.page(10).events.length, 0);
    assert.deepEqual(f.events, []);
    await f.materialize();
    const output = await sharp(f.output).metadata();
    assert.equal(output.format, 'jpeg');
    assert.equal(output.exif, undefined);
    assert.equal(output.iptc, undefined);
    assert.equal(output.xmp, undefined);
    assert.deepEqual(readFileSync(f.output).equals(source), false);
    assert.equal(released, true);
    assert.equal(f.activity.page(10).events[0]?.payload['format'], 'jpeg');
    assert.equal(f.activity.page(10).events[0]?.payload['disclosurePublic'], '');
    assert.deepEqual(f.events, [{ phase: 'baked-exported', fields: ['location'] }]);
  });

  test('a mixed selection keeps safe originals and fixes Baked names before advertising promises', (t) => {
    const f = world(t);
    f.rows.set('P1', { ...photo('P1', 'same.png'), fileKind: 'png' });
    f.rows.set('P2', photo('P2', 'same.jpg'));
    f.disclosure.setOverride('photo', 'P2', 'location', 'public');
    assert.deepEqual(f.start(['P2', 'P1']), { started: true, reason: null });
    assert.deepEqual(
      f.bridge.input?.items.map(({ fileName, fileType }) => [fileName, fileType]),
      [
        ['same.jpg', 'public.jpeg'],
        ['same (2).jpg', 'public.jpeg'],
      ],
    );
    assert.equal(f.opens(), 0);
  });

  test('a permitted PNG stays byte-exact alongside a privacy-blocked photo rendered to JPEG', async (t) => {
    const f = world(t);
    const png = await smallPng();
    const jpeg = readFileSync(join(process.cwd(), 'tests/fixtures/exif/exif-full.jpg'));
    f.rows.set('P2', { ...photo('P2', 'public.png'), fileKind: 'png' });
    f.disclosure.setOverride('photo', 'P2', 'location', 'public');
    f.setOpen((row) => Promise.resolve({ stream: Readable.from([row.id === 'P2' ? png : jpeg]) }));
    assert.equal(f.start(['P2', 'P1']).started, true);
    assert.deepEqual(
      f.bridge.input?.items.map((item) => item.fileType),
      ['public.png', 'public.jpeg'],
    );
    await Promise.all([f.materialize(0), f.materialize(1)]);
    assert.deepEqual(readFileSync(f.output), png);
    const baked = await sharp(f.outputFor(1)).metadata();
    assert.equal(baked.format, 'jpeg');
    assert.equal(baked.exif, undefined);
  });

  test('Baked renders the current edit revision into the receiver pixels', async (t) => {
    const f = world(t);
    const png = await smallPng();
    f.rows.set('P1', { ...photo('P1', 'private.png'), fileKind: 'png' });
    f.heads.set('P1', revision('rotated', { ...IDENTITY_TRANSFORM, quarterTurns: 1 }));
    f.setOpen(() => Promise.resolve({ stream: Readable.from([png]) }));
    assert.equal(f.start().started, true);
    await f.materialize();
    const baked = await sharp(f.output).metadata();
    assert.deepEqual([baked.width, baked.height], [2, 4]);
  });

  test('an unsupported edit is refused at preparation and rechecked before AppKit claims the gesture', (t) => {
    const f = world(t);
    const unsupported = revision('unsupported', IDENTITY_TRANSFORM, 'future edit');
    f.heads.set('P1', unsupported);
    assert.deepEqual(f.start(), { started: false, reason: 'disclosure-withheld', withheld: ['location'] });
    f.heads.set('P1', revision('supported'));
    const selection = { photoIds: ['P1'], sourceAlbumId: null };
    const gesture = { screenX: 10, screenY: 20, time: 1000 };
    assert.equal(f.service.start(Buffer.alloc(8), selection, { gesture, emit: () => undefined }).started, true);
    const pointer = f.bridge.input?.pointer;
    assert.ok(pointer);
    assert.equal(pointer.mayBegin(), true);
    f.heads.set('P1', unsupported);
    assert.equal(pointer.mayBegin(), false);
    assert.equal(f.opens(), 0);
  });

  test('changing the edit revision while buffering prevents receiver output', async (t) => {
    const f = world(t);
    f.heads.set('P1', revision('old'));
    f.setOpen(() =>
      Promise.resolve({
        stream: Readable.from(
          (function* () {
            yield Buffer.from('source');
            f.heads.set('P1', revision('new'));
            yield Buffer.from('rest of source');
          })(),
        ),
      }),
    );
    assert.equal(f.start().started, true);
    await assert.rejects(f.materialize(), /drag edit revision changed/u);
    assert.equal(existsSync(f.output), false);
    assert.deepEqual(f.events, []);
  });

  test('Baked RAW preparation uses the supported RAF format', (t) => {
    const f = world(t);
    f.rows.set('P1', { ...photo('P1', 'private.dng'), fileKind: 'raw' });
    assert.deepEqual(f.start(), { started: false, reason: 'disclosure-withheld', withheld: ['location'] });
    f.rows.set('P1', { ...photo('P1', 'private.RAF'), fileKind: 'raw' });
    assert.equal(f.start().started, true);
    assert.equal(f.bridge.input?.items[0]?.fileName, 'private.jpg');
    assert.equal(f.opens(), 0);
  });

  test('Baked validates filenames before changing the extension', (t) => {
    const f = world(t);
    for (const name of ['', '.', '..']) {
      f.rows.set('P1', photo('P1', name));
      assert.deepEqual(f.start(), { started: false, reason: 'content-unavailable' });
    }
    assert.equal(f.bridge.input, null);
  });

  test('the notice accumulates privacy settings from the Baked copies that were actually delivered', async (t) => {
    const f = world(t);
    const source = readFileSync(join(process.cwd(), 'tests/fixtures/exif/exif-full.jpg'));
    f.setOpen(() => Promise.resolve({ stream: Readable.from([source]) }));
    f.disclosure.setOverride('photo', 'P2', 'location', 'public');
    f.disclosure.setOverride('photo', 'P2', 'camera', 'private');
    assert.equal(f.start(['P1', 'P2']).started, true);
    assert.deepEqual(f.events, []);
    await f.materialize(0);
    assert.deepEqual(f.events, [{ phase: 'baked-exported', fields: ['location'] }]);
    await f.materialize(1);
    assert.deepEqual(f.events, [
      { phase: 'baked-exported', fields: ['location'] },
      { phase: 'baked-exported', fields: ['camera', 'location'] },
    ]);
  });

  test('a privacy-blocked video refuses the selection because Baked cannot render it', (t) => {
    const f = world(t);
    f.rows.set('P2', { ...photo('P2', 'video.mp4'), fileKind: 'video' });
    assert.deepEqual(f.start(['P1', 'P2']), { started: false, reason: 'disclosure-withheld', withheld: ['location'] });
    assert.equal(f.bridge.input, null);
    assert.equal(f.opens(), 0);
  });

  test('locking while buffering a Baked source releases custody without writing a receiver file', async (t) => {
    const f = world(t);
    let released = false;
    f.setOpen(() =>
      Promise.resolve({
        stream: Readable.from(
          (async function* () {
            yield Buffer.from('source');
            await Promise.resolve();
            f.lock();
            yield Buffer.from('metadata');
          })(),
        ),
        release: () => {
          released = true;
          return Promise.resolve();
        },
      }),
    );
    assert.equal(f.start().started, true);
    await assert.rejects(f.materialize(), /cancelled/u);
    await f.service.drain();
    assert.equal(released, true);
    assert.equal(existsSync(f.output), false);
    assert.equal(f.activity.page(10).events.length, 0);
    assert.deepEqual(f.events, []);
  });

  test('custody refusal takes precedence over accumulated metadata fields', (t) => {
    const f = world(t);
    const row = f.rows.get('P2');
    assert.ok(row);
    f.rows.set('P2', { ...row, locked: true });
    assert.deepEqual(f.start(['P1', 'P2']), { started: false, reason: 'content-unavailable' });
    assert.equal(f.bridge.input, null);
    assert.equal(f.opens(), 0);
  });

  for (const field of ['captureTime', 'camera', 'lens'] as const)
    test(`a withheld embedded ${field} uses the same export policy`, (t) => {
      const f = world(t);
      const row = f.rows.get('P1');
      assert.ok(row);
      f.rows.set('P1', { ...row, gpsLat: null, gpsLon: null, takenAt: '2026-01-01', camera: 'PRIVATE CAMERA', lens: 'PRIVATE LENS' });
      f.disclosure.setField('location', 'public');
      f.disclosure.setField(field, 'private');
      assert.equal(f.start().started, true);
      assert.equal(f.bridge.input?.items[0]?.fileName, 'P1.jpg');
      assert.equal(f.opens(), 0);
    });

  test('allowed bytes stay lazy and exact; Activity contains field names and approved classes only', async (t) => {
    const f = world(t);
    f.disclosure.setOverride('photo', 'P1', 'location', 'public');
    const row = f.rows.get('P1');
    assert.ok(row);
    f.rows.set('P1', { ...row, camera: 'PRIVATE CAMERA VALUE' });
    f.disclosure.setField('camera', 'public');
    assert.equal(f.start().started, true);
    assert.equal(f.opens(), 0);
    assert.match(f.bridge.input?.internalPayload ?? '', /internal-album/u);
    await f.materialize();
    assert.equal(readFileSync(f.output, 'utf8'), 'original bytes');
    assert.equal(f.releases(), 1);
    const event = f.activity.page(10).events[0];
    assert.ok(event);
    assert.equal(event.eventType, 'photo.exported');
    assert.deepEqual(event.payload, {
      scope: 'native-drag',
      format: 'original',
      disclosureClass: 'public',
      disclosureWidened: '',
      disclosureNarrowed: '',
      disclosurePublic: BOUNDARY_FIELDS.export.join(','),
    });
    const recorded = JSON.stringify(event.payload);
    for (const value of ['52.37', '4.9', 'PRIVATE CAMERA VALUE', row.contentHash, f.output, 'original bytes'])
      assert.ok(!recorded.includes(value));
  });

  test('policy narrowed after advertisement refuses before opening receiver content', async (t) => {
    const f = world(t);
    f.disclosure.setField('location', 'public');
    assert.equal(f.start().started, true);
    f.disclosure.setField('location', 'private');
    await assert.rejects(f.materialize(), /withheld location/u);
    assert.equal(f.opens(), 0);
    assert.equal(existsSync(f.output), false);
  });

  test('all-null extraction cannot authorize potentially private original metadata', (t) => {
    const f = world(t);
    assert.equal(f.start(['P2']).started, true);
    assert.equal(f.bridge.input?.items[0]?.fileName, 'P2.jpg');
    assert.equal(f.opens(), 0);
  });

  test('a shared photo override cannot authorize an unidentified public receiver', (t) => {
    const f = world(t);
    f.disclosure.setOverride('photo', 'P1', 'location', 'shared');
    assert.equal(f.start().started, true);
    assert.equal(f.bridge.input?.items[0]?.fileName, 'P1.jpg');
    assert.equal(f.opens(), 0);
  });

  test('policy narrowed while awaiting offloaded custody releases it without writing', async (t) => {
    const f = world(t);
    const row = f.rows.get('P1');
    assert.ok(row);
    f.rows.set('P1', { ...row, syncState: 'offloaded' });
    f.disclosure.setField('location', 'public');
    let released = false;
    f.setOpen(() => {
      f.disclosure.setField('location', 'private');
      return Promise.resolve({
        stream: Readable.from(['private GPS']),
        release: () => {
          released = true;
          return Promise.resolve();
        },
      });
    });
    assert.equal(f.start().started, true);
    await assert.rejects(f.materialize(), /withheld location/u);
    assert.equal(released, true);
    assert.equal(existsSync(f.output), false);
    assert.equal(f.activity.page(10).events.length, 0);
  });

  test('policy changes during streaming remove the partial receiver file and release custody', async (t) => {
    const f = world(t);
    f.disclosure.setField('location', 'public');
    f.setOpen(() =>
      Promise.resolve({
        stream: Readable.from(
          (async function* () {
            yield Buffer.from('first');
            await Promise.resolve();
            f.disclosure.setField('location', 'private');
            yield Buffer.from('GPS');
          })(),
        ),
        release: () => Promise.resolve(),
      }),
    );
    assert.equal(f.start().started, true);
    await assert.rejects(f.materialize(), /withheld location/u);
    assert.equal(existsSync(f.output), false);
    assert.equal(f.activity.page(10).events.length, 0);
  });

  for (const state of ['locked', 'deleted', 'migrating', 'replaced'] as const)
    test(`${state} custody after advertisement cannot materialize a stale photo record`, async (t) => {
      const f = world(t);
      f.disclosure.setField('location', 'public');
      assert.equal(f.start().started, true);
      const row = f.rows.get('P1');
      assert.ok(row);
      if (state === 'migrating') f.migrating.add('P1');
      else
        f.rows.set('P1', {
          ...row,
          locked: state === 'locked',
          deletedAt: state === 'deleted' ? '2026-01-01' : null,
          contentHash: state === 'replaced' ? 'f'.repeat(64) : row.contentHash,
        });
      await assert.rejects(f.materialize(), /content unavailable/u);
      assert.equal(f.opens(), 0);
    });

  test('the renderer cannot select a broader recipient, an output format, or widening', () => {
    for (const extra of [
      { mode: 'baked' },
      { destination: 'shared' },
      { operation: { narrow: [], widen: ['location'] satisfies DisclosureField[] } },
    ])
      assert.equal(
        nativeDragChannels.nativeDragStart.request.safeParse({ photoIds: ['P1'], sourceAlbumId: null, ...extra }).success,
        false,
      );
  });
});
