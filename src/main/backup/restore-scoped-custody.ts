import { createHash } from 'node:crypto';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import type { ScopedOriginalStore } from '../blobs/scoped-original-store.js';
import { createDecryptStream, type KeyResolver } from '../crypto/envelope.js';
import { keyResolverForId } from '../crypto/envelope-key-resolver.js';
import { openScopedMetadata } from '../crypto/scoped-metadata.js';
import type { BackupManifestV17 } from './backup-manifest-scoped.js';
import { RestoreError } from './restore-types.js';

/** Missing keys retain ciphertext. Available keys must prove the original's
 * authenticated domain, size, and binding to its sealed item document. */
export async function verifyRestoredScopedCustody(
  store: ScopedOriginalStore,
  resolve: KeyResolver,
  manifest: Pick<BackupManifestV17, 'photos' | 'scopedMetadata' | 'libraryId'>,
  skip: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<void> {
  const photos = new Map(manifest.photos.map((photo) => [photo.id, photo]));
  for (const entry of manifest.scopedMetadata) {
    signal?.throwIfAborted();
    if (entry.kind !== 'item' || entry.ciphertext === null || skip.has(entry.objectId)) continue;
    if (entry.blobRef === null || !(await store.verify(entry.blobRef, entry.ciphertext, signal)))
      throw new RestoreError('corrupt', 'final scoped ciphertext verification failed');
    const photo = photos.get(entry.objectId);
    if (photo === undefined) throw new RestoreError('corrupt', 'scoped original has no item');
    if (resolve(photo.keyId) === undefined) continue;
    try {
      const hash = createHash('sha256');
      let bytes = 0;
      await pipeline(
        store.encryptedStream(entry.blobRef, signal),
        createDecryptStream(keyResolverForId(resolve, photo.keyId), { photoId: photo.id }),
        new Writable({
          write(chunk: Buffer, _encoding, done) {
            bytes += chunk.length;
            hash.update(chunk);
            done();
          },
        }),
        { signal },
      );
      const actualHash = hash.digest('hex');
      if (bytes !== photo.bytes) throw new Error('scoped original size differs from its item');
      if (resolve(entry.keyId) !== undefined) {
        const document = await openScopedMetadata(
          keyResolverForId(resolve, entry.keyId),
          { libraryId: manifest.libraryId, kind: 'item', objectId: entry.objectId },
          Buffer.from(entry.sealedMetadata, 'base64'),
        );
        const facts = z
          .object({
            id: z.literal(photo.id),
            contentHash: z.literal(actualHash),
            bytes: z.literal(bytes).optional(),
            derivativeKey: z.literal(entry.blobRef).optional(),
          })
          .safeParse(document);
        if (!facts.success) throw new Error('scoped original differs from its sealed metadata');
      }
      signal?.throwIfAborted();
    } catch (error) {
      signal?.throwIfAborted();
      throw new RestoreError('corrupt', `scoped original/metadata verification failed: ${error instanceof Error ? error.name : 'invalid'}`);
    }
  }
}
