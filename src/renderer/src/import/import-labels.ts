import { defineMessages, type IntlShape } from 'react-intl';

import type { OverlookApi } from '../../../shared/ipc/api.js';
import type { MediaKindCounts } from '../../../shared/library/media-counts.js';
import type { FileKind } from '../../../shared/library/types.js';

export type ScanSummary = Awaited<ReturnType<OverlookApi['import']['scanFiles']>>;

export const importLabels = defineMessages({
  photos: { id: 'import.media.photos', defaultMessage: '{count, plural, one {# photo} other {# photos}}' },
  videos: { id: 'import.media.videos', defaultMessage: '{count, plural, one {# video} other {# videos}}' },
  audio: { id: 'import.media.audio', defaultMessage: '{count, plural, one {# audio file} other {# audio files}}' },
  files: { id: 'import.media.files', defaultMessage: '{count, plural, one {# file} other {# files}}' },
  videoFormat: { id: 'import.media.videoFormat', defaultMessage: 'Video' },
  audioFormat: { id: 'import.media.audioFormat', defaultMessage: 'Audio' },
  otherFormat: { id: 'import.media.otherFormat', defaultMessage: 'Other' },
  button: { id: 'import.media.button', defaultMessage: 'Import {media}' },
  ready: { id: 'import.media.ready', defaultMessage: '{media} ready to import' },
  selected: { id: 'import.media.selected', defaultMessage: '{count, plural, one {# file} other {# files}} selected from Google Drive' },
  complete: { id: 'import.media.complete', defaultMessage: 'Import complete: {media} imported and encrypted' },
  finished: { id: 'import.media.finished', defaultMessage: 'Import finished: {counts}' },
  imported: { id: 'import.media.imported', defaultMessage: '{media} imported' },
  moved: { id: 'import.media.moved', defaultMessage: '{count, number} moved' },
  retained: { id: 'import.media.retained', defaultMessage: '{count, number} retained' },
  duplicates: { id: 'import.media.duplicates', defaultMessage: '{count, plural, one {# duplicate} other {# duplicates}}' },
  failed: { id: 'import.media.failed', defaultMessage: '{count, number} failed' },
  cancelledCount: { id: 'import.media.cancelledCount', defaultMessage: '{count, number} cancelled' },
  toast: { id: 'import.media.toast', defaultMessage: 'Imported {media}' },
  summary: { id: 'import.media.summary', defaultMessage: '{count} new · {bytes} · {formats}' },
  sidecars: { id: 'import.media.sidecars', defaultMessage: '{count, plural, one {# sidecar} other {# sidecars}}' },
  unmatched: {
    id: 'import.media.unmatched',
    defaultMessage: '{count, plural, one {# sidecar file} other {# sidecar files}} without matching media skipped',
  },
});

/** Use only successful-result counts for completion; never reuse scan totals.
 * Unknown or incomplete inventories fall back to files instead of guessing. */
export function formatImportMedia(intl: IntlShape, kinds: MediaKindCounts, total: number): string {
  const photos = (kinds.jpeg ?? 0) + (kinds.raw ?? 0) + (kinds.png ?? 0) + (kinds.heic ?? 0) + (kinds.gif ?? 0) + (kinds.webp ?? 0);
  return formatMediaCounts(intl, { photos, videos: kinds.video ?? 0, audio: kinds.audio ?? 0, files: kinds.other ?? 0 }, total);
}

export function formatMediaCounts(
  intl: IntlShape,
  counts: Readonly<Record<'photos' | 'videos' | 'audio' | 'files', number>>,
  total: number,
): string {
  if (Object.values(counts).reduce((sum, count) => sum + count, 0) !== total || total === 0) {
    return intl.formatMessage(importLabels.files, { count: total });
  }
  return intl.formatList(
    (Object.keys(counts) as (keyof typeof counts)[])
      .filter((key) => counts[key] > 0)
      .map((key) => intl.formatMessage(importLabels[key], { count: counts[key] })),
    { type: 'conjunction' },
  );
}

const formats: Readonly<Record<FileKind, string>> = {
  raw: 'RAW',
  jpeg: 'JPG',
  png: 'PNG',
  heic: 'HEIC',
  gif: 'GIF',
  webp: 'WebP',
  video: '',
  audio: '',
  other: '',
};

export function summaryDetail(summary: ScanSummary, intl: IntlShape, formatBytes: (bytes: number) => string): string {
  const labels = (Object.keys(formats) as FileKind[]).flatMap((kind) => {
    const count = summary.newKinds[kind] ?? 0;
    if (count === 0) return [];
    const label =
      kind === 'video'
        ? intl.formatMessage(importLabels.videoFormat)
        : kind === 'audio'
          ? intl.formatMessage(importLabels.audioFormat)
          : kind === 'other'
            ? intl.formatMessage(importLabels.otherFormat)
            : formats[kind];
    return [`${intl.formatNumber(count)} ${label}`];
  });
  const base = intl.formatMessage(importLabels.summary, {
    count: intl.formatNumber(summary.newCount),
    bytes: formatBytes(summary.newBytes),
    formats: labels.join(' / ') || '—',
  });
  return summary.newSidecars > 0 ? `${base} · ${intl.formatMessage(importLabels.sidecars, { count: summary.newSidecars })}` : base;
}

export function unmatchedCompanionNote(summary: ScanSummary, intl: IntlShape): string | null {
  return summary.unmatchedCompanions === 0 ? null : intl.formatMessage(importLabels.unmatched, { count: summary.unmatchedCompanions });
}

export function formatImportToast(intl: IntlShape, result: { readonly imported: number; readonly importedKinds: MediaKindCounts }): string {
  return intl.formatMessage(importLabels.toast, { media: formatImportMedia(intl, result.importedKinds, result.imported) });
}

type ImportOutcome = Awaited<ReturnType<OverlookApi['import']['run']>>;

/** Visible and announced partial results share the same outcome inventory. */
export function formatImportOutcome(intl: IntlShape, result: ImportOutcome, moving: boolean): string {
  return [
    intl.formatMessage(importLabels.imported, { media: formatImportMedia(intl, result.importedKinds, result.imported) }),
    ...(result.sidecars > 0 ? [intl.formatMessage(importLabels.sidecars, { count: result.sidecars })] : []),
    ...(moving
      ? [
          intl.formatMessage(importLabels.moved, { count: result.moved }),
          intl.formatMessage(importLabels.retained, { count: result.retained }),
        ]
      : []),
    ...(result.duplicates > 0 ? [intl.formatMessage(importLabels.duplicates, { count: result.duplicates })] : []),
    ...(result.failed > 0 ? [intl.formatMessage(importLabels.failed, { count: result.failed })] : []),
    ...(result.cancelled > 0 ? [intl.formatMessage(importLabels.cancelledCount, { count: result.cancelled })] : []),
  ].join(' · ');
}
