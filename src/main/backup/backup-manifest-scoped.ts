import { z } from 'zod';

import type { BackupManifestPhotoV14 } from './backup-manifest-coverage.js';
import type { BackupManifestKeyringEntryV15 } from './backup-manifest-keyring.js';
import { sha256Schema } from './backup-manifest-photo.js';
import { parseEnvelopeHeader } from '../crypto/envelope-header.js';
import type { backupManifestV16Schema } from './backup-manifest.js';

const sealedEnvelope = z.string().refine((value) => {
  if (value.length > 6 * 1024 * 1024) return false;
  const bytes = Buffer.from(value, 'base64');
  return bytes.length >= 56 && bytes.toString('base64') === value && bytes.subarray(0, 4).equals(Buffer.from('OVLK'));
}, 'expected a bounded canonical scoped metadata envelope');

export const backupScopedMetadataSchema = z
  .strictObject({
    kind: z.enum(['item', 'space']),
    objectId: z.string().min(1).max(256),
    keyId: z.number().int().positive(),
    blobRef: sha256Schema.nullable(),
    spaceId: z.string().min(1).max(256).nullable(),
    ciphertext: z.strictObject({ sha256: sha256Schema, bytes: z.number().int().nonnegative() }).nullable(),
    sealedMetadata: sealedEnvelope,
  })
  .superRefine((entry, context) => {
    if (entry.kind === 'item' && entry.blobRef === null)
      context.addIssue({ code: 'custom', message: 'scoped item needs an opaque blob reference' });
    if (entry.kind === 'space' && (entry.blobRef !== null || entry.spaceId !== null || entry.ciphertext !== null)) {
      context.addIssue({ code: 'custom', message: 'space metadata cannot name an item blob or parent space' });
    }
  });

export type BackupScopedMetadata = z.output<typeof backupScopedMetadataSchema>;

/** Schema 17 preserves sealed scoped documents and verified opaque originals. */
export function scopedManifestSchema(previousSchema: typeof backupManifestV16Schema) {
  return z
    .strictObject({
      ...previousSchema.shape,
      schema: z.literal(17),
      scopedMetadata: z.array(backupScopedMetadataSchema).readonly(),
    })
    .superRefine((manifest, context) => {
      const { scopedMetadata: _scoped, ...previous } = manifest;
      const parsed = previousSchema.safeParse({ ...previous, schema: 16 });
      if (!parsed.success)
        context.addIssue({ code: 'custom', message: `schema-16 records are inconsistent: ${z.prettifyError(parsed.error)}` });
      checkScopedMetadataLinks(manifest, context);
      const ids = new Set(manifest.scopedMetadata.filter((entry) => entry.kind === 'item').map((entry) => entry.objectId));
      if (
        manifest.albums.some((album) => album.photoIds.some((id) => ids.has(id))) ||
        manifest.sidecars.some((sidecar) => ids.has(sidecar.photoId)) ||
        manifest.editRevisions.some((revision) => ids.has(revision.photoId)) ||
        manifest.provenance.some((record) => ids.has(record.photoId)) ||
        manifest.variantFamilies.some((family) => ids.has(family.representativeId)) ||
        manifest.boards.some((board) => board.placements.some((placement) => ids.has(placement.photoId)))
      )
        context.addIssue({ code: 'custom', message: 'scoped item associations must not appear in public manifest fields' });
    });
}

export type BackupManifestV17 = z.output<ReturnType<typeof scopedManifestSchema>>;

/** Verify that a public manifest has only placeholder facts for scoped items. */
export function checkScopedMetadataLinks(
  manifest: {
    readonly keyring: readonly BackupManifestKeyringEntryV15[];
    readonly photos: readonly BackupManifestPhotoV14[];
    readonly scopedMetadata: readonly BackupScopedMetadata[];
  },
  context: z.RefinementCtx,
): void {
  const keys = new Map(manifest.keyring.map((key) => [key.keyId, key]));
  const photos = new Map(manifest.photos.map((photo) => [photo.id, photo]));
  const entries = new Set<string>();
  const blobRefs = new Set<string>();
  const ordinaryHashes = new Set(
    manifest.photos.filter((photo) => keys.get(photo.keyId)?.kind !== 'item').map((photo) => photo.contentHash),
  );
  const spaces = new Set(manifest.scopedMetadata.filter((entry) => entry.kind === 'space').map((entry) => entry.objectId));
  for (const [index, entry] of manifest.scopedMetadata.entries()) {
    const identity = JSON.stringify([entry.kind, entry.objectId]);
    if (entries.has(identity)) context.addIssue({ code: 'custom', path: ['scopedMetadata', index], message: 'duplicate scoped object' });
    entries.add(identity);
    if (keys.get(entry.keyId)?.kind !== entry.kind) {
      context.addIssue({ code: 'custom', path: ['scopedMetadata', index, 'keyId'], message: 'scoped object key kind does not match' });
    }
    try {
      const header = parseEnvelopeHeader(Buffer.from(entry.sealedMetadata, 'base64'));
      const key = keys.get(entry.keyId);
      if (header?.format !== 2 || key === undefined || header.reference.keyRef !== key.keyRef || header.reference.version !== key.version) {
        context.addIssue({
          code: 'custom',
          path: ['scopedMetadata', index, 'sealedMetadata'],
          message: 'scoped envelope identity does not match its key',
        });
      }
    } catch {
      context.addIssue({ code: 'custom', path: ['scopedMetadata', index, 'sealedMetadata'], message: 'scoped envelope header is invalid' });
    }
    if (entry.kind !== 'item') continue;
    if (entry.blobRef !== null) {
      if (blobRefs.has(entry.blobRef))
        context.addIssue({ code: 'custom', path: ['scopedMetadata', index, 'blobRef'], message: 'scoped blob reference is duplicated' });
      if (ordinaryHashes.has(entry.blobRef))
        context.addIssue({
          code: 'custom',
          path: ['scopedMetadata', index, 'blobRef'],
          message: 'scoped blob reference overlaps an ordinary original',
        });
      blobRefs.add(entry.blobRef);
    }
    if (entry.spaceId !== null && !spaces.has(entry.spaceId)) {
      context.addIssue({ code: 'custom', path: ['scopedMetadata', index, 'spaceId'], message: 'scoped item names an absent space' });
    }
    const photo = photos.get(entry.objectId);
    if (
      photo === undefined ||
      keys.get(photo.keyId)?.kind !== 'item' ||
      photo.contentHash !== entry.blobRef ||
      !isScopedPlaceholder(photo)
    ) {
      context.addIssue({ code: 'custom', path: ['scopedMetadata', index], message: 'scoped item must have a redacted photo placeholder' });
    } else if ('blobPath' in photo !== (entry.ciphertext !== null)) {
      context.addIssue({
        code: 'custom',
        path: ['scopedMetadata', index, 'ciphertext'],
        message: 'scoped original ciphertext claim does not match coverage',
      });
    }
  }
  for (const [index, photo] of manifest.photos.entries()) {
    if (keys.get(photo.keyId)?.kind === 'item' && !entries.has(JSON.stringify(['item', photo.id]))) {
      context.addIssue({ code: 'custom', path: ['photos', index], message: 'item key photo has no sealed metadata' });
    }
  }
}

function isScopedPlaceholder(photo: BackupManifestPhotoV14): boolean {
  return (
    photo.fileName === '[locked]' &&
    photo.fileKind === 'other' &&
    photo.width === 0 &&
    photo.height === 0 &&
    photo.camera === null &&
    photo.lens === null &&
    photo.iso === null &&
    photo.aperture === null &&
    photo.shutter === null &&
    photo.focalLength === null &&
    photo.takenAt === null &&
    photo.gpsLat === null &&
    photo.gpsLon === null &&
    photo.place === null &&
    photo.importSource === 'scoped' &&
    !photo.favorite &&
    photo.isOriginal !== true &&
    (photo.mediaInfo === undefined || photo.mediaInfo === null) &&
    (photo.title === undefined || photo.title === null) &&
    (photo.description === undefined || photo.description === null) &&
    (photo.userTags?.length ?? 0) === 0 &&
    (photo.importedKeywords?.length ?? 0) === 0 &&
    (photo.suppressedKeywords?.length ?? 0) === 0 &&
    (photo.variantSourceId === undefined || photo.variantSourceId === null) &&
    (photo.assetOwnerId === undefined || photo.assetOwnerId === null) &&
    (photo.derivativeKey === undefined || photo.derivativeKey === photo.contentHash)
  );
}
