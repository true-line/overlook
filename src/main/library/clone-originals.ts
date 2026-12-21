import { addAbortSignal, pipeline, type Readable } from 'node:stream';

import type { BlobStore } from '../blobs/blob-store.js';
import { manifestBlobPath } from '../backup/backup-manifest-coverage.js';
import type { CustodyAuthority } from '../backup/custody-authority-repository.js';
import { CustodyHandleResolver, custodyRemoteRoot } from '../backup/custody-handle.js';
import type { StorageProvider } from '../backup/provider.js';
import { createDecryptStream, type EnvelopeKey, type KeyResolver } from '../crypto/envelope.js';

export interface CloneOriginal {
  readonly photoId: string;
  readonly ownerId: string;
  readonly contentHash: string;
  readonly bytes: number;
  readonly authority: CustodyAuthority | undefined;
}

export interface CloneOriginalSource {
  readonly blobs: Pick<BlobStore, 'hasOriginal' | 'getStream'>;
  readonly resolveKey: KeyResolver;
  readonly libraryId: string;
  readonly provider: (providerId: string) => StorageProvider | undefined;
}

export interface CloneOriginalStage {
  readonly blobs: Pick<BlobStore, 'putOriginal' | 'verifyOriginal'>;
  readonly writeKey: EnvelopeKey;
  readonly resolveKey: KeyResolver;
}

export class CloneOriginalError extends Error {
  override readonly name = 'CloneOriginalError';
}

function decryptRemote(ciphertext: Readable, resolveKey: KeyResolver, original: CloneOriginal, signal?: AbortSignal): Readable {
  if (signal !== undefined) addAbortSignal(signal, ciphertext);
  return pipeline(ciphertext, createDecryptStream(resolveKey, { photoId: original.ownerId }), () => undefined);
}

/** Reads only already-bound source custody. In particular, clone acquisition
 * must not run the normal reconnect-proof coordinator or populate the
 * source's ephemeral store. Destination storage owns every staged write. */
export async function stageCloneOriginals(
  originals: readonly CloneOriginal[],
  source: CloneOriginalSource,
  clone: CloneOriginalStage,
  signal?: AbortSignal,
  progress?: (copied: number, total: number) => void,
): Promise<void> {
  const assets = new Map<string, CloneOriginal>();
  const authorities = new Map<string, CustodyAuthority>();
  for (const original of originals) {
    if (original.authority !== undefined) authorities.set(original.photoId, original.authority);
    const prior = assets.get(original.contentHash);
    if (prior !== undefined && (prior.ownerId !== original.ownerId || prior.bytes !== original.bytes)) {
      throw new CloneOriginalError('Shared original has inconsistent ownership or size.');
    }
    // A sibling can still carry the recorded remote binding when another
    // reference to the same envelope has no remote binding of its own.
    if (prior === undefined || (prior.authority === undefined && original.authority !== undefined)) {
      assets.set(original.contentHash, original);
    }
  }
  const custody = new CustodyHandleResolver({
    authorityForPhoto: (id) => authorities.get(id),
    provider: (id) => source.provider(id)?.forLibrary(source.libraryId),
    remoteRoot: () => custodyRemoteRoot(source.libraryId),
    timeoutSignal: (milliseconds) => {
      const timeout = AbortSignal.timeout(milliseconds);
      return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    },
  });
  let copied = 0;
  progress?.(copied, assets.size);
  for (const original of assets.values()) {
    signal?.throwIfAborted();

    let stream: Readable;
    if (source.blobs.hasOriginal(original.contentHash, original.ownerId)) {
      stream = source.blobs.getStream(original.contentHash, source.resolveKey, original.ownerId, signal);
    } else {
      if (original.authority === undefined) {
        throw new CloneOriginalError(`Original ${original.photoId} has no readable local or recorded remote custody.`);
      }
      const { provider } = await custody.resolve(original.photoId);
      signal?.throwIfAborted();
      if (provider.libraryId !== undefined && provider.libraryId !== source.libraryId) {
        throw new CloneOriginalError('The provider is not scoped to the source library.');
      }
      const ciphertext = await provider.getStream(manifestBlobPath(original.contentHash), signal);
      stream = decryptRemote(ciphertext, source.resolveKey, original, signal);
    }

    const result = await clone.blobs.putOriginal(stream, clone.writeKey, original.ownerId, original.contentHash, signal);
    if (
      result.bytes !== original.bytes ||
      result.keyId !== clone.writeKey.id ||
      !(await clone.blobs.verifyOriginal(original.contentHash, clone.resolveKey, original.ownerId, signal))
    ) {
      signal?.throwIfAborted();
      throw new CloneOriginalError('An original could not be verified in the clone.');
    }
    copied += 1;
    progress?.(copied, assets.size);
  }
}
