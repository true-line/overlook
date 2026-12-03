import type { MediaInfo } from '../library/media-info.js';
import type { PhotoRecord } from '../library/types.js';
import { photoCommandAvailability } from './photo-availability.js';

export type RepairablePhoto = Pick<
  PhotoRecord,
  'id' | 'deletedAt' | 'locked' | 'syncState' | 'fileKind' | 'previewFailure' | 'dimensionStatus'
> & { readonly mediaInfo?: MediaInfo | null; readonly contentHash?: string };

/** Old MP4 imports may have lost an unrecognized sample-entry label. Re-read
 * facts, never infer a codec from the missing label or a filename. */
export const MP4_RECHECK_VERSION = 1;

export function hasUnknownMp4MediaFacts(info: MediaInfo | null | undefined): boolean {
  return info?.container === 'MP4' && (info.probeIncomplete === true || info.streams?.some((stream) => stream.codec === null) === true);
}

export function needsMp4MediaRepair(info: MediaInfo | null | undefined, contentHash?: string): boolean {
  return (
    hasUnknownMp4MediaFacts(info) &&
    (info?.mp4Recheck === undefined || info.mp4Recheck.version < MP4_RECHECK_VERSION || info.mp4Recheck.contentHash !== contentHash)
  );
}

export function needsPhotoRepair(photo: RepairablePhoto): boolean {
  return (
    photo.previewFailure !== null ||
    photo.dimensionStatus === 'unavailable' ||
    (photo.fileKind === 'video' && needsMp4MediaRepair(photo.mediaInfo, photo.contentHash))
  );
}

/** Shared presentation and main-side admission for the image and video repair queues. */
export function photoRepairBlocker(
  photo: RepairablePhoto | undefined,
): 'missing' | 'deleted' | 'locked' | 'offloaded' | 'unsupported' | 'healthy' | null {
  if (photo === undefined) return 'missing';
  if (photo.deletedAt !== null) return 'deleted';
  if (!photoCommandAvailability('photo.repair', photo.locked).enabled) return 'locked';
  if (photo.syncState === 'offloaded') return 'offloaded';
  if (!['jpeg', 'png', 'raw', 'heic', 'gif', 'webp', 'video'].includes(photo.fileKind)) return 'unsupported';
  return needsPhotoRepair(photo) ? null : 'healthy';
}
