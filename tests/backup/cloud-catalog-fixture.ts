import { buildBackupManifestV16 } from '../../src/main/backup/backup-manifest.js';
import { DEFAULT_GALLERY_POLICY } from '../../src/shared/library/gallery-policy.js';
import type { CloudBundle } from '../../src/main/backup/cloud-sync-format.js';
export const ID = `01J${'0'.repeat(23)}`;
export const hash = 'ab'.repeat(32);
export const keyRef = '12'.repeat(16);
export const now = '2026-12-05T12:00:00.000Z';
export function manifest() {
  return buildBackupManifestV16({
    libraryId: ID,
    generatedAt: now,
    snapshot: {
      databaseSchema: 55,
      keyIds: [1],
      keyring: [{ keyId: 1, keyRef, version: 1, kind: 'library', origin: 'local', label: null, fingerprint: null }],
      photos: [
        {
          id: 'p',
          fileName: 'synthetic.jpg',
          fileKind: 'jpeg',
          width: 10,
          height: 20,
          bytes: 42,
          contentHash: hash,
          blobPath: `blobs/ab/${hash}`,
          camera: null,
          lens: null,
          iso: null,
          aperture: null,
          shutter: null,
          focalLength: null,
          takenAt: null,
          gpsLat: null,
          gpsLon: null,
          place: null,
          importedAt: now,
          importSource: 'synthetic',
          favorite: false,
          keyId: 1,
          deletedAt: null,
        },
      ],
      albums: [],
      totals: { photos: 1, bytes: 42, albums: 0 },
      protectedAlbums: [],
      protectedPhotos: [],
      activity: [],
      boards: [],
      sidecars: [],
      galleryPolicy: DEFAULT_GALLERY_POLICY,
      hiddenAlbumIds: [],
      folders: [],
      albumTree: [],
      smartAlbums: [],
      editRevisions: [],
      provenance: [],
      variantFamilies: [],
    },
  });
}
export const objects: CloudBundle['objects'] = {
  [`blobs/ab/${hash}`]: {
    path: `cloud-sync/objects/${'34'.repeat(16)}`,
    sha256: '56'.repeat(32),
    bytes: 100,
    ownerId: 'canonical-owner',
    keyRef,
    keyVersion: 1,
  },
};
