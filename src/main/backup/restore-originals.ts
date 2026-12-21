import { dirname } from 'node:path';
import { addAbortSignal } from 'node:stream';
import { BlobStoreError, type BlobStore } from '../blobs/blob-store.js';
import { ScopedOriginalStore, ScopedOriginalError } from '../blobs/scoped-original-store.js';
import { assetOwnerOf } from '../../shared/library/asset-owner.js';
import type { RestoreMissingObject } from '../../shared/backup/restore-contract.js';
import { blobPhotos } from './backup-manifest-coverage.js';
import * as custody from './restore-key-custody.js';
import { ProviderError } from './provider.js';
import type { RestoreDiscovery, RestoreCandidate } from './restore-discovery.js';
import type { RestoreEngineDeps } from './restore-engine.js';
import { defaultAvailableBytes, saveCheckpoint, type RestorePaths } from './restore-staging.js';
import { RestoreError, type RestoreCheckpoint, type RestoreProgress } from './restore-types.js';

const SCRATCH_BYTES = 16 * 1024 * 1024;
type MissingObjects = RestoreMissingObject[] | null;
function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) throw new RestoreError('cancelled', 'restore cancelled');
}
function missingRemoteError(path: string): RestoreError {
  return new RestoreError('corrupt', `manifest references missing ${path}`);
}

export async function restoreBlobs(
  deps: RestoreEngineDeps,
  emit: (stage: RestoreProgress['stage'], done: number, total: number, photoId: string | null) => void,
  paths: RestorePaths,
  store: BlobStore,
  discovery: RestoreDiscovery,
  candidate: RestoreCandidate,
  checkpoint: RestoreCheckpoint,
  missing: MissingObjects,
  signal?: AbortSignal,
): Promise<RestoreCheckpoint> {
  // Excluded records (ADR-0033 §4) have nothing to download; their rows
  // are placeholders the catalog restore writes on its own.
  const carried = blobPhotos(candidate.manifest.photos);
  const scopedEntries = 'scopedMetadata' in candidate.manifest ? candidate.manifest.scopedMetadata : [];
  const scoped = new Map(scopedEntries.filter((entry) => entry.kind === 'item').map((entry) => [entry.objectId, entry]));
  const scopedStore = new ScopedOriginalStore(paths.stagingDir);
  const manifestIds = new Set(carried.map((photo) => photo.id));
  const completed = new Set(checkpoint.completedBlobIds.filter((id) => manifestIds.has(id)));
  await custody.pruneUnverifiedCompletedBlobs(
    store,
    discovery.resolveKey,
    carried.filter((photo) => !scoped.has(photo.id)),
    completed,
  );
  for (const photo of carried) {
    const entry = scoped.get(photo.id);
    if (entry === undefined || !completed.has(photo.id)) continue;
    if (entry.blobRef === null || entry.ciphertext === null || !(await scopedStore.verify(entry.blobRef, entry.ciphertext))) {
      completed.delete(photo.id);
      if (entry.blobRef !== null) await scopedStore.discard(entry.blobRef);
    }
  }
  checkpoint = { ...checkpoint, completedBlobIds: [...completed] };
  await saveCheckpoint(paths, checkpoint);
  const remote = new Map((await discovery.provider.list('blobs', signal)).map((entry) => [entry.path, entry]));
  const skipped = new Set((missing ?? []).map((item) => item.path));
  const pending = carried.filter((photo) => !completed.has(photo.id) && !skipped.has(photo.blobPath));
  // #969: list() is a size hint only. A listing miss is not NOT FOUND —
  // getStream decides presence. Manifest bytes cover omitted paths.
  // Variants share one original (#496): its bytes count once.
  let requiredBytes = SCRATCH_BYTES;
  const counted = new Set<string>();
  for (const photo of pending) {
    if (counted.has(photo.blobPath)) continue;
    counted.add(photo.blobPath);
    requiredBytes += remote.get(photo.blobPath)?.bytes ?? photo.bytes;
  }
  const available = await (deps.availableBytes ?? defaultAvailableBytes)(dirname(paths.targetDir));
  if (available < requiredBytes) {
    throw new RestoreError('disk-space', `restore needs ${String(requiredBytes)} bytes but only ${String(available)} are available`);
  }
  let done = completed.size;
  emit('downloading', done, carried.length, null);
  for (const photo of pending) {
    assertNotAborted(signal);
    try {
      const scopedEntry = scoped.get(photo.id);
      if (scopedEntry !== undefined) {
        if (scopedEntry.blobRef === null || scopedEntry.ciphertext === null)
          throw new RestoreError('corrupt', 'missing scoped ciphertext claim');
        const remoteStream = await discovery.provider.getStream(photo.blobPath, signal);
        await scopedStore.restore(
          scopedEntry.blobRef,
          signal === undefined ? remoteStream : addAbortSignal(signal, remoteStream),
          scopedEntry.ciphertext,
        );
      } else {
        // Variants share one original (#496): a sibling already restored and
        // verified this blob, so it is not downloaded twice.
        const shared =
          store.hasOriginal(photo.contentHash) &&
          (await store.verifyOriginal(photo.contentHash, discovery.resolveKey, assetOwnerOf(photo)));
        if (!shared) {
          const remoteStream = await discovery.provider.getStream(photo.blobPath, signal);
          await store.restoreOriginal(
            photo.contentHash,
            signal === undefined ? remoteStream : addAbortSignal(signal, remoteStream),
            discovery.resolveKey,
            assetOwnerOf(photo),
          );
        }
      }
    } catch (error) {
      if (
        missing !== null &&
        (error instanceof BlobStoreError ||
          error instanceof ScopedOriginalError ||
          (error instanceof ProviderError && error.kind === 'not-found'))
      ) {
        missing.push({
          path: photo.blobPath,
          kind: 'original',
          photoId: photo.id,
          reason: error instanceof BlobStoreError || error instanceof ScopedOriginalError ? 'failed-verification' : 'not-found',
        });
        if (!scoped.has(photo.id)) {
          await custody.deleteUnownedRestoredOriginal(store, discovery.resolveKey, carried, completed, photo.contentHash);
        }
        continue;
      }
      if (error instanceof BlobStoreError || error instanceof ScopedOriginalError) throw new RestoreError('corrupt', error.message);
      if (error instanceof ProviderError && error.kind === 'not-found') throw missingRemoteError(photo.blobPath);
      throw error;
    }
    completed.add(photo.id);
    done += 1;
    checkpoint = { ...checkpoint, completedBlobIds: [...completed] };
    await saveCheckpoint(paths, checkpoint);
    emit('downloading', done, carried.length, photo.id);
  }
  return checkpoint;
}
