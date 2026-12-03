import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';

import { MP4_RECHECK_VERSION, needsMp4MediaRepair, photoRepairBlocker } from '../../shared/commands/photo-repair.js';
import type { PhotoRecord } from '../../shared/library/types.js';
import { markDirty } from '../backup/sync-ledger.js';
import type { BlobStore } from '../blobs/blob-store.js';
import type { KeyResolver } from '../crypto/envelope.js';
import { PhotosRepository } from '../db/photos-repository.js';
import { mediaInfoJson } from '../db/photo-row.js';
import { run } from '../db/sql.js';
import { reprobeMp4Stream } from './mp4-media-reprobe.js';

/** Explicit repair only: no new startup scan, download, or codec inference. */
export async function repairMp4MediaFacts(
  options: { readonly db: BetterSqlite3.Database; readonly blobs: Pick<BlobStore, 'getStream'>; readonly resolveKey: KeyResolver },
  photo: PhotoRecord,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted || photoRepairBlocker(photo) !== null || !needsMp4MediaRepair(photo.mediaInfo, photo.contentHash)) return false;
  const repo = new PhotosRepository(options.db);
  const admitted = repo.get(photo.id);
  if (admitted === undefined || photoRepairBlocker(admitted) !== null || admitted.contentHash !== photo.contentHash) return false;
  const info = await reprobeMp4Stream(
    (readSignal) => options.blobs.getStream(photo.contentHash, options.resolveKey, photo.id, readSignal),
    signal,
  );
  if (info === null || signal.aborted) return false;
  // A malformed re-probe must not make an inventoried unsupported track
  // disappear and thereby authorize silent video-only playback.
  for (const type of ['video', 'audio'] as const) {
    const before = photo.mediaInfo?.streams?.filter((stream) => stream.type === type).length ?? 0;
    const after = info.streams?.filter((stream) => stream.type === type).length ?? 0;
    if (after < before || (type === 'audio' && photo.mediaInfo?.audioPresent === true && after === 0)) return false;
  }
  info.mp4Recheck = { version: MP4_RECHECK_VERSION, contentHash: photo.contentHash };
  const current = repo.get(photo.id);
  // Synchronous admission + mutation: never publish against a replaced source,
  // newer facts, revoked key, offload, deletion, or closed/cancelled library.
  if (
    photoRepairBlocker(current) !== null ||
    current === undefined ||
    current.contentHash !== photo.contentHash ||
    mediaInfoJson(current.mediaInfo) !== mediaInfoJson(photo.mediaInfo) ||
    mediaInfoJson(current.mediaInfo) === mediaInfoJson(info)
  )
    return false;
  options.db.transaction(() => {
    run(options.db, 'UPDATE photos SET media_info = ? WHERE id = ?', mediaInfoJson(info), photo.id);
    markDirty(options.db, photo.id);
  })();
  return true;
}
