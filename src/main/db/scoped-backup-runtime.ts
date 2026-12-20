import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';

import type { OrdinaryRemoteClaim } from '../backup/backup-engine.js';
import type { ScopedBackupOriginals } from '../backup/backup-scoped-original.js';
import { queryAll, queryGet } from './sql.js';
import { ScopedMetadataRepository } from './scoped-metadata-repository.js';
import { PhotosRepository } from './photos-repository.js';

/** Read opaque addresses without persisting a decrypted photo projection. */
export function scopedBackupOriginals(db: BetterSqlite3.Database): ScopedBackupOriginals {
  const metadata = new ScopedMetadataRepository(db);
  return {
    snapshot: () =>
      db.transaction(() => {
        const scopedRows = metadata.backupRows();
        return scopedRows.length === 0 ? undefined : { base: new PhotosRepository(db).scopedManifestSnapshot(), scopedRows };
      })(),
    blobRef: (photoId) =>
      queryGet<{ blobRef: string }>(db, "SELECT blob_ref AS blobRef FROM scoped_metadata WHERE kind = 'item' AND object_id = ?", photoId)
        ?.blobRef,
    recordVerified: (photoId, blobRef, claim) => metadata.recordVerifiedBlob(photoId, blobRef, claim.sha256, claim.bytes),
    claimsForRefs: (refs) => {
      const result: (OrdinaryRemoteClaim & { readonly blobRef: string })[] = [];
      const unique = [...new Set(refs)];
      for (let start = 0; start < unique.length; start += 500) {
        const chunk = unique.slice(start, start + 500);
        const params = Object.fromEntries(chunk.map((ref, index) => [`r${String(index)}`, ref]));
        const rows = queryAll<Omit<OrdinaryRemoteClaim, 'deleted'> & { blobRef: string; deleted: number }>(
          db,
          `SELECT p.id, p.content_hash AS contentHash, p.bytes, p.file_name AS fileName, p.key_id AS keyId,
           l.status, (p.deleted_at IS NOT NULL) AS deleted, s.blob_ref AS blobRef
           FROM scoped_metadata s JOIN ordinary_visible_photos p ON p.id = s.object_id
           JOIN sync_ledger l ON l.photo_id = p.id
           WHERE s.kind = 'item' AND l.status IN ('synced', 'offloaded')
             AND s.blob_ref IN (${chunk.map((_, index) => `@r${String(index)}`).join(', ')})`,
          params,
        );
        result.push(...rows.map((row) => ({ ...row, deleted: row.deleted === 1 })));
      }
      return result;
    },
  };
}
