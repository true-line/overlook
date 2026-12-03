import { useSyncExternalStore } from 'react';

import { derivePlayability, type DeviceMediaCapabilities } from '../../../shared/library/playability.js';
import type { PhotoRecord } from '../../../shared/library/types.js';

// Per-device media capability probe (ADR-0026 §3). Playability is derived here
// at runtime from Chromium's decoders — never read from a stored flag. Probed
// per codec string and cached. Early negatives are revalidated after decoder
// discovery and on viewer subscription (#1529); they must not freeze startup
// state for the session. Nothing crosses into durable library data.

/** canPlayType probe strings per (container family, codec label). MP4 and
 * QuickTime share Chromium's BMFF demuxer and are served as video/mp4;
 * WebM probes as WebM. Codecs with NO entry (ProRes, MPEG-1/2, MPEG-4
 * Part 2, legacy AVI families) deliberately answer false — preserved-only
 * by derivation, not by a stored flag. A WebM verdict never vouches for the
 * same codec in MP4 or vice versa (PR #856 review). */
const AVC_MIME = 'video/mp4; codecs="avc1.42E01E"';
const BMFF_MIME: Readonly<Record<string, string>> = {
  'H.264': AVC_MIME,
  'H.265': 'video/mp4; codecs="hvc1.1.6.L93.B0"',
  AV1: 'video/mp4; codecs="av01.0.04M.08"',
  VP9: 'video/mp4; codecs="vp09.00.10.08"',
  AAC: 'audio/mp4; codecs="mp4a.40.2"',
  ALAC: 'audio/mp4; codecs="alac"',
  'AC-3': 'audio/mp4; codecs="ac-3"',
  'E-AC-3': 'audio/mp4; codecs="ec-3"',
  MP3: 'audio/mpeg',
  PCM: 'audio/wav; codecs="1"',
};

const WEBM_MIME: Readonly<Record<string, string>> = {
  VP8: 'video/webm; codecs="vp8"',
  VP9: 'video/webm; codecs="vp09.00.10.08"',
  AV1: 'video/webm; codecs="av01.0.04M.08"',
  Vorbis: 'audio/webm; codecs="vorbis"',
  Opus: 'audio/webm; codecs="opus"',
};

/** Remux-transport codecs (MPEG-TS → fMP4, #548) probe as BMFF. Containers
 * with no serving path never reach the codec probe — derivePlayability
 * refuses them first. */
function mimeFor(codec: string, container: string | undefined): string | undefined {
  if (container === 'WebM') return WEBM_MIME[codec];
  if (codec === 'Opus') return container === 'MP4' ? 'audio/mp4; codecs="opus"' : undefined;
  return BMFF_MIME[codec];
}

/** One bounded device-discovery request, not one request per tile. Chromium
 * can reject optional HEVC before its supplemental decoder cache is filled.
 * Asking about HEVC itself can short-circuit on that empty cache; the builtin
 * H.264 query reaches asynchronous GPU capability discovery instead. Its answer
 * NEVER authorizes another codec: every negative is subsequently re-probed. */
function settleDeviceDecoders(): Promise<unknown> {
  if (typeof navigator === 'undefined' || navigator.mediaCapabilities?.decodingInfo === undefined) return Promise.resolve();
  return navigator.mediaCapabilities.decodingInfo({
    type: 'file',
    video: { contentType: AVC_MIME, width: 64, height: 64, bitrate: 100_000, framerate: 30 },
  });
}

function probeMime(mime: string): boolean {
  if (typeof document === 'undefined') return false;
  const el = document.createElement('video');
  if (typeof el.canPlayType !== 'function') return false;
  const verdict = el.canPlayType(mime);
  return verdict === 'probably' || verdict === 'maybe';
}

/** Injectable browser seams keep delayed-device regressions deterministic.
 * Cache keys are the actual MIME+codec string, so WebM never vouches for MP4.
 * Unknown labels do no work. There are only the finite strings above, one
 * in-flight discovery promise, and no retry timer or per-photo probe queue. */
export function createCodecCapabilityStore(
  probe: (mime: string) => boolean = probeMime,
  settle: () => Promise<unknown> = settleDeviceDecoders,
) {
  const cache = new Map<string, boolean>();
  const listeners = new Set<() => void>();
  let revision = 0;
  let discovering = false;
  let discoverySettled = true;
  const refreshNegatives = (notifySettlement = false): void => {
    let changed = false;
    for (const [mime, supported] of cache) {
      if (!supported && probe(mime)) {
        cache.set(mime, true);
        changed = true;
      }
    }
    if (!changed && !notifySettlement) return;
    revision += 1;
    for (const listener of listeners) listener();
  };
  return {
    canDecodeCodec: (codec: string, container?: string): boolean => {
      const mime = mimeFor(codec, container);
      if (mime === undefined) return false;
      const cached = cache.get(mime);
      if (cached !== undefined) return cached;
      const supported = probe(mime);
      cache.set(mime, supported);
      if (!supported && !discovering) {
        discovering = true;
        discoverySettled = false;
        // Start outside render, consume API rejection, then re-probe rather
        // than trusting the warm-up query's support/performance answer.
        void Promise.resolve()
          .then(settle)
          .catch(() => undefined)
          .then(() => {
            discoverySettled = true;
            refreshNegatives(true);
          });
      }
      return supported;
    },
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      // A newly opened viewer must not inherit a negative from an earlier
      // grid render, even if discovery was unavailable or failed then.
      refreshNegatives();
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: (): number => revision,
    isSettled: (): boolean => discoverySettled,
  };
}

const deviceCodecs = createCodecCapabilityStore();

/**
 * True when this device can run the MPEG-TS → fragmented-MP4 remux path (§5):
 * MediaSource plus fMP4 decode for the v1 H.264 + AAC matrix. Kept import-light
 * (no mpegts.js import here) so the grid's tile derivation stays cheap; the
 * concrete adapter (ts-remux.ts) guards again before it attaches. The answer is
 * derived per device at runtime, never stored.
 */
export function transportStreamRemuxAvailable(): boolean {
  if (typeof window === 'undefined' || typeof window.MediaSource === 'undefined') return false;
  return window.MediaSource.isTypeSupported('video/mp4; codecs="avc1.42E01E,mp4a.40.2"');
}

export function deviceMediaCapabilities(store = deviceCodecs): DeviceMediaCapabilities {
  return {
    canDecodeCodec: store.canDecodeCodec,
    transportStreamRemuxAvailable: transportStreamRemuxAvailable(),
  };
}

/** One subscription per grid/viewer, never one per tile. */
export interface LiveDeviceMediaCapabilities extends DeviceMediaCapabilities {
  readonly discovery?: { readonly revision: number; readonly settled: () => boolean };
}

export function useDeviceMediaCapabilities(store = deviceCodecs): LiveDeviceMediaCapabilities {
  const revision = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  return { ...deviceMediaCapabilities(store), discovery: { revision, settled: store.isSettled } };
}

export interface VideoTileProps {
  readonly duration: number | null;
  readonly preserved: boolean;
  readonly placeholder: 'video' | 'audio' | 'probing';
}

/**
 * Grid-tile media props for a record, or null for stills. Video with an
 * incomplete probe shows the "probing" placeholder; audio shows the waveform
 * placeholder; otherwise the film placeholder plus a duration pill (poster
 * capture, when it lands, replaces the placeholder with the frame — the pill
 * and preserved wording are unchanged).
 */
export function videoTileProps(photo: PhotoRecord, caps: DeviceMediaCapabilities = deviceMediaCapabilities()): VideoTileProps | null {
  if (photo.fileKind === 'audio') return { duration: null, preserved: false, placeholder: 'audio' };
  if (photo.fileKind !== 'video') return null;
  const info = photo.mediaInfo;
  if (info === null || info.probeIncomplete === true) return { duration: null, preserved: false, placeholder: 'probing' };
  const preserved = derivePlayability('video', info, caps) === 'preserved-only';
  return { duration: info.durationSeconds ?? null, preserved, placeholder: 'video' };
}
