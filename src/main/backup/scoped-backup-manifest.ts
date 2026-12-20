import { backupManifestV16Schema, type BackupManifestV16 } from './backup-manifest.js';
import { blobPhotos } from './backup-manifest-coverage.js';
import { scopedManifestSchema, type BackupManifestV17 } from './backup-manifest-scoped.js';
import type { ScopedBackupRow } from '../db/scoped-metadata-repository.js';

/** Project durable ciphertext, never the process-local decrypted cache. */
export function buildScopedBackupManifest(base: BackupManifestV16, rows: readonly ScopedBackupRow[]): BackupManifestV17 {
  const photos = new Set(base.photos.map((photo) => photo.id));
  const covered = new Set(blobPhotos(base.photos).map((photo) => photo.id));
  const scopedMetadata = rows
    .filter((row) => row.kind === 'space' || photos.has(row.objectId))
    .map((row) => ({
      kind: row.kind,
      objectId: row.objectId,
      keyId: row.keyId,
      blobRef: row.blobRef,
      spaceId: row.spaceId,
      sealedMetadata: row.sealed.toString('base64'),
      ciphertext:
        row.kind === 'item' && covered.has(row.objectId) && row.ciphertextSha256 !== null && row.ciphertextBytes !== null
          ? { sha256: row.ciphertextSha256, bytes: row.ciphertextBytes }
          : null,
    }));
  return scopedManifestSchema(backupManifestV16Schema).parse({ ...base, schema: 17, scopedMetadata });
}
