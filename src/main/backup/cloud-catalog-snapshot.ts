import { disclosureBackupSnapshot } from '../disclosure/disclosure-backup.js';
import { retainDisclosureOverrides } from '../../shared/disclosure/configuration.js';
import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';
import { ScopedMetadataRepository } from '../db/scoped-metadata-repository.js';
import { activityBackupSnapshot } from '../activity/activity-publication.js';
import { albumTreeSnapshot } from '../db/album-tree-repository.js';
import { boardsSnapshot } from '../db/board-repository.js';
import { EditRevisionRepository } from '../db/edit-revision-repository.js';
import { PhotosRepository } from '../db/photos-repository.js';
import { ProvenanceRepository } from '../db/provenance-repository.js';
import { VariantRepository } from '../db/variant-repository.js';
import { SidecarRepository } from '../db/sidecar-repository.js';
import { ProtectedRecoveryRepository } from '../db/protected-recovery-repository.js';
import { sidecarOwnerOf } from '../../shared/library/sidecar-files.js';
import { coverageTotals } from './backup-manifest-coverage.js';
import { projectCloudCatalog } from './cloud-catalog.js';
import type { CloudValue } from '../../shared/backup/cloud-sync-merge.js';

/** A synchronous catalog snapshot for review. Hashes of ciphertext are
 * absent here; the publication compiles them from verified object staging. */
export function snapshotCloudCatalog(db: BetterSqlite3.Database, libraryId: string): CloudValue {
  return db.transaction(() => {
    const repo = new PhotosRepository(db);
    const scoped = new ScopedMetadataRepository(db).backupRows();
    const base = scoped.length === 0 ? repo.manifestSnapshot() : repo.scopedManifestSnapshot();
    const ids = new Set(base.photos.map((photo) => photo.id));
    const included = new Set(base.photos.filter((photo) => !('coverage' in photo)).map((photo) => photo.id));
    const references = { ...base, ...albumTreeSnapshot(db), ...new ProtectedRecoveryRepository(db).snapshot(), scopedMetadata: scoped };
    return projectCloudCatalog({
      ...retainDisclosureOverrides(disclosureBackupSnapshot(db), references),
      ...base,
      schema: 18,
      scopedMetadata: scoped
        .filter((entry) => entry.kind === 'space' || ids.has(entry.objectId))
        .map((entry) => ({
          kind: entry.kind,
          objectId: entry.objectId,
          keyId: entry.keyId,
          blobRef: entry.blobRef,
          spaceId: entry.spaceId,
          sealedMetadata: entry.sealed.toString('base64'),
          ciphertext: null,
        })),
      libraryId,
      generatedAt: new Date().toISOString(),
      coverage: coverageTotals(base.photos),
      ...new ProtectedRecoveryRepository(db).snapshot(),
      activity: activityBackupSnapshot(db),
      boards: boardsSnapshot(db),
      galleryPolicy: repo.galleryPolicy(),
      hiddenAlbumIds: repo.hiddenAlbumIds(),
      ...albumTreeSnapshot(db),
      editRevisions: new EditRevisionRepository(db).snapshot(ids),
      provenance: new ProvenanceRepository(db).snapshot(ids),
      variantFamilies: new VariantRepository(db).familiesSnapshot(),
      sidecars: new SidecarRepository(db)
        .allRows()
        .filter((row) => included.has(row.photoId))
        .map((row) => ({
          photoId: row.photoId,
          ownerId: sidecarOwnerOf(row),
          role: row.role,
          fileName: row.fileName,
          hash: row.contentHash,
          bytes: row.bytes,
          keyId: row.keyId,
        })),
    });
  })();
}
