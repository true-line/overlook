import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';

import type { BlobStore } from '../blobs/blob-store.js';
import type { EnvelopeKey, KeyResolver } from '../crypto/envelope.js';
import { posterCaptureCandidates } from '../db/poster-candidates.js';
import { PhotosRepository } from '../db/photos-repository.js';
import type { PhotoRecord } from '../../shared/library/types.js';
import { PosterCaptureService, type CapturedPosterFrame } from './poster-capture-service.js';
import { repairMp4MediaFacts } from './mp4-media-repair.js';
import type { ThumbnailService } from './thumbnail-service.js';

export interface PosterCaptureRuntimeOptions {
  readonly db: BetterSqlite3.Database;
  readonly blobs: BlobStore;
  readonly blobsReady: Promise<void>;
  readonly thumbnails: ThumbnailService;
  readonly currentKey: () => EnvelopeKey;
  readonly resolveKey: KeyResolver;
  readonly changed: (photoIds: readonly string[], membership: 'none' | 'library') => void;
  /** The offscreen decoder, injected by the wiring layer. Kept out of this
   * module (no static Electron import) so the runtime is unit-testable and
   * coverage-enforced; only the composition root pulls in the real capturer. */
  readonly captureFrame: (photo: PhotoRecord, signal: AbortSignal) => Promise<CapturedPosterFrame | null>;
}

export function createPosterCaptureRuntime(options: PosterCaptureRuntimeOptions): PosterCaptureService {
  const repo = new PhotosRepository(options.db);
  return new PosterCaptureService({
    candidates: (ids) => posterCaptureCandidates(options.db, ids),
    hasPoster: async (photo) => options.blobs.verifyThumbs(photo.derivativeKey, options.resolveKey, photo.id),
    preparePhoto: async (photo, signal) => {
      await options.blobsReady;
      if (await repairMp4MediaFacts(options, photo, signal)) options.changed([photo.id], 'library');
    },
    captureFrame: async (photo, signal) => {
      await options.blobsReady;
      return options.captureFrame(photo, signal);
    },
    // The captured frame is a PNG — feed it to the sharp chain as an image; the
    // stored poster lands at the same derivative path the grid already loads.
    storePoster: async (photo, frame, signal) =>
      options.thumbnails.regenerateFor({
        photoId: photo.id,
        bytes: frame,
        contentHash: photo.contentHash,
        // A duplicate's repaired derivatives land under its own key (#496);
        // omitting it would overwrite the root's tiles.
        derivativeKey: photo.derivativeKey,
        key: options.currentKey(),
        fileKind: 'png',
        signal,
      }),
    repaired: (photo, frame) => {
      const dimensions = frame.sourceDimensions;
      if (dimensions !== null) repo.repairGeneratedDimensions(photo.id, dimensions.width, dimensions.height);
      repo.setPreviewFailure(photo.id, null);
      repo.setPreviewMissing(photo.id, false);
    },
    changed: options.changed,
  });
}
