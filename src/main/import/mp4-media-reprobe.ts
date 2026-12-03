import { addAbortSignal, type Readable } from 'node:stream';

import { detectIsoBmff, probeIsoBmff } from '../../shared/library/iso-bmff.js';
import type { MediaInfo } from '../../shared/library/media-info.js';

export const MP4_REPROBE_LIMITS = { scanBytes: 512 * 1024 * 1024, metadataBytes: 32 * 1024 * 1024, boxes: 512, timeoutMs: 10_000 } as const;

/** Sequential encrypted custody has no plaintext range API. Skip sample bytes
 * without retaining them, collecting only ftyp + moov. Fast-start files finish
 * at moov; trailing moov work is capped. This inspects authenticated envelope
 * chunks, not a whole-original integrity scrub. Never writes a media copy. */
export async function reprobeMp4Stream(
  open: (signal: AbortSignal) => Readable,
  signal: AbortSignal,
  limits: {
    readonly scanBytes: number;
    readonly metadataBytes: number;
    readonly boxes: number;
    readonly timeoutMs: number;
  } = MP4_REPROBE_LIMITS,
): Promise<MediaInfo | null> {
  const controller = new AbortController();
  const cancel = (): void => controller.abort();
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  const deadline = Date.now() + limits.timeoutMs;
  const checkDeadline = (): void => {
    if (Date.now() >= deadline) cancel();
    controller.signal.throwIfAborted();
  };
  const timer = setTimeout(cancel, limits.timeoutMs);
  let stream: Readable | undefined;
  try {
    checkDeadline();
    stream = addAbortSignal(controller.signal, open(controller.signal));
    const iterator = stream[Symbol.asyncIterator]();
    let chunk: Buffer = Buffer.alloc(0);
    let offset = 0;
    let consumed = 0;
    const read = async (length: number, retain = true): Promise<Buffer> => {
      if (!Number.isSafeInteger(length) || length < 0 || length > limits.scanBytes - consumed) throw new Error('MP4 scan budget');
      const result = retain ? Buffer.alloc(length) : Buffer.alloc(0);
      let copied = 0;
      while (copied < length) {
        checkDeadline();
        if (offset === chunk.length) {
          const next = await iterator.next();
          if (next.done === true) throw new Error('Truncated MP4 box');
          chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value as Uint8Array);
          offset = 0;
        }
        const take = Math.min(length - copied, chunk.length - offset);
        if (retain) chunk.copy(result, copied, offset, offset + take);
        offset += take;
        copied += take;
        consumed += take;
      }
      return result;
    };
    let ftyp: Buffer | undefined;
    let metadataBytes = 0;
    for (let count = 0; count < limits.boxes; count += 1) {
      let header = await read(8);
      let size = header.readUInt32BE();
      const type = header.toString('latin1', 4, 8);
      if (size === 1) {
        const extended = await read(8);
        const large = extended.readBigUInt64BE();
        if (large > BigInt(Number.MAX_SAFE_INTEGER)) return null;
        size = Number(large);
        header = Buffer.concat([header, extended]);
      }
      // A zero-size root consumes EOF: no later moov can exist. Refuse rather
      // than guessing an unbounded extent or accepting a torn metadata box.
      if (size < header.length) return null;
      const keep = type === 'ftyp' || type === 'moov';
      if (keep) {
        metadataBytes += size;
        if (metadataBytes > limits.metadataBytes) return null;
      }
      const payload = await read(size - header.length, keep);
      if (type === 'ftyp') {
        if (ftyp !== undefined || count !== 0) return null;
        ftyp = Buffer.concat([header, payload]);
        if (detectIsoBmff(ftyp) !== 'MP4') return null;
      } else if (type === 'moov') {
        if (ftyp === undefined) return null;
        const info = probeIsoBmff(Buffer.concat([ftyp, header, payload]));
        checkDeadline();
        return info === null || info.probeIncomplete === true || !info.streams?.some((s) => s.type === 'video') ? null : info;
      } else if (count === 0) return null;
    }
    return null;
  } catch {
    // Missing keys, corrupt envelopes, malformed boxes and budget/cancel misses
    // retain the existing facts and refusal; no guessed or partial publication.
    return null;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    stream?.destroy();
  }
}
