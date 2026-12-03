import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PassThrough, Readable } from 'node:stream';
import { test } from 'node:test';

import { MP4_REPROBE_LIMITS, reprobeMp4Stream } from '../../src/main/import/mp4-media-reprobe.js';
import { probeIsoBmff } from '../../src/shared/library/iso-bmff.js';

const fixture = readFileSync('tests/fixtures/video/playable-vp9-opus.mp4');
const roots: Buffer[] = [];
for (let at = 0; at < fixture.length;) {
  const size = fixture.readUInt32BE(at);
  roots.push(fixture.subarray(at, at + size));
  at += size;
}
const ftyp = roots.find((box) => box.toString('ascii', 4, 8) === 'ftyp');
const moov = roots.find((box) => box.toString('ascii', 4, 8) === 'moov');
assert.ok(ftyp);
assert.ok(moov);
const signal = new AbortController().signal;

test('real VP9 and AV1 MP4 Opus sample entries are recognized without dropping unknown streams (#1532)', () => {
  for (const [file, video] of [
    ['vp9', 'VP9'],
    ['av1', 'AV1'],
  ]) {
    const bytes = readFileSync(`tests/fixtures/video/playable-${file ?? ''}-opus.mp4`);
    assert.deepEqual(
      probeIsoBmff(bytes)?.streams?.map((s) => s.codec),
      [video, 'Opus'],
    );
    const unknown = Buffer.from(bytes);
    unknown.write('zzzz', unknown.indexOf('Opus'));
    assert.deepEqual(
      probeIsoBmff(unknown)?.streams?.map((s) => s.codec),
      [video, null],
    );
  }
});

test('bounded reprobe finds head or trailing moov across split headers without retaining sample data (#1532)', async () => {
  const mdat = Buffer.alloc(8192);
  mdat.writeUInt32BE(mdat.length);
  mdat.write('mdat', 4);
  const trailing = Buffer.concat([ftyp, mdat, moov]);
  for (const bytes of [fixture, trailing]) {
    const chunks = Array.from({ length: Math.ceil(bytes.length / 7) }, (_, i) => bytes.subarray(i * 7, (i + 1) * 7));
    const stream = Readable.from(chunks);
    const info = await reprobeMp4Stream(() => stream, signal);
    assert.deepEqual(
      info?.streams?.map((s) => s.codec),
      ['VP9', 'Opus'],
    );
    assert.equal(stream.destroyed, true);
  }
  // A fast-start read must not wait for the rest of a stalled original.
  const stalled = new PassThrough();
  stalled.write(Buffer.concat([ftyp, moov]));
  assert.equal((await reprobeMp4Stream(() => stalled, signal))?.container, 'MP4');
  assert.equal(stalled.destroyed, true);
});

test('malformed, incomplete, oversized and box-count misses publish no partial facts (#1532)', async () => {
  const huge = Buffer.alloc(16);
  huge.writeUInt32BE(1);
  huge.write('mdat', 4);
  huge.writeBigUInt64BE(2n ** 60n, 8);
  const zero = Buffer.from([0, 0, 0, 0, 109, 100, 97, 116]);
  for (const bytes of [
    Buffer.from('bad'),
    ftyp,
    Buffer.concat([ftyp, moov.subarray(0, -1)]),
    Buffer.concat([ftyp, huge]),
    Buffer.concat([ftyp, zero]),
  ]) {
    assert.equal(await reprobeMp4Stream(() => Readable.from([bytes]), signal), null);
  }
  for (const patch of [{ scanBytes: 32 }, { metadataBytes: 32 }, { boxes: 1 }]) {
    assert.equal(await reprobeMp4Stream(() => Readable.from([fixture]), signal, { ...MP4_REPROBE_LIMITS, ...patch }), null);
  }
});

test('extended box size is supported, while a huge declared mdat is refused before reading its payload (#1532)', async () => {
  const extended = Buffer.alloc(16);
  extended.writeUInt32BE(1);
  extended.write('free', 4);
  extended.writeBigUInt64BE(16n, 8);
  assert.equal((await reprobeMp4Stream(() => Readable.from([ftyp, extended, moov]), signal))?.container, 'MP4');
  const huge = Buffer.alloc(8);
  huge.writeUInt32BE(MP4_REPROBE_LIMITS.scanBytes + 1);
  huge.write('mdat', 4);
  const stalled = new PassThrough();
  stalled.write(Buffer.concat([ftyp, huge]));
  assert.equal(await reprobeMp4Stream(() => stalled, signal), null);
  assert.equal(stalled.destroyed, true);
});

test('cancellation and deadline interrupt a stalled source and release it (#1532)', async () => {
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    const stalled = new PassThrough();
    const pending = reprobeMp4Stream(() => stalled, controller.signal, { ...MP4_REPROBE_LIMITS, timeoutMs: 25 });
    if (cancel) controller.abort();
    assert.equal(await pending, null);
    assert.equal(stalled.destroyed, true);
    assert.equal(stalled.write(fixture), false, 'late source completion cannot recreate a read');
  }
  const cancelled = new AbortController();
  cancelled.abort();
  assert.equal(
    await reprobeMp4Stream(() => {
      throw new Error('must not open');
    }, cancelled.signal),
    null,
  );
  assert.equal(
    await reprobeMp4Stream(() => {
      throw new Error('missing key');
    }, signal),
    null,
  );
});

function box(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(payload.length + 8);
  header.write(type, 4);
  return Buffer.concat([header, payload]);
}

test('long sample tables exceed the old 2 MiB cap but remain inside bounded recheck memory (#1532)', async () => {
  let track = 0;
  const rewrite = (bytes: Buffer, samples: number): Buffer => {
    const result: Buffer[] = [];
    for (let at = 0; at < bytes.length;) {
      const size = bytes.readUInt32BE(at);
      const type = bytes.toString('ascii', at + 4, at + 8);
      let payload = bytes.subarray(at + 8, at + size);
      if (['moov', 'trak', 'mdia', 'minf', 'stbl'].includes(type)) {
        payload = rewrite(payload, type === 'trak' ? ([648_000, 540_000][track++] ?? 0) : samples);
      } else if (type === 'stsz' || type === 'stco') {
        payload = Buffer.alloc((type === 'stsz' ? 12 : 8) + samples * 4);
        payload.writeUInt32BE(samples, type === 'stsz' ? 8 : 4);
      }
      result.push(box(type, payload));
      at += size;
    }
    return Buffer.concat(result);
  };
  // Structural sizing for 3h at 60 video frames/s + 50 Opus packets/s. These
  // are sample-table layouts, not decodable three-hour recordings.
  const large = rewrite(moov, 0);
  assert.ok(large.length > 9 * 1024 * 1024);
  assert.ok(large.length < MP4_REPROBE_LIMITS.metadataBytes);
  assert.deepEqual(
    (await reprobeMp4Stream(() => Readable.from([ftyp, large]), signal))?.streams?.map((s) => s.codec),
    ['VP9', 'Opus'],
  );
});

test('metadata allocation cap accepts its exact boundary and refuses one byte over (#1532)', async () => {
  for (const difference of [-1, 0, 1]) {
    const padding = box('free', Buffer.alloc(MP4_REPROBE_LIMITS.metadataBytes - ftyp.length - moov.length - 8 + difference));
    const candidate = box('moov', Buffer.concat([moov.subarray(8), padding]));
    const found = await reprobeMp4Stream(() => Readable.from([ftyp, candidate]), signal);
    assert.equal(found?.container ?? null, difference > 0 ? null : 'MP4');
  }
});
