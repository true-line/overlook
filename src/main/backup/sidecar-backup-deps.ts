import { SidecarRepository } from '../db/sidecar-repository.js';
import type { Readable } from 'node:stream';
import type { BackupEngineDeps } from './backup-engine.js';

/** Composition-root helper (#484): the three sidecar deps in one spread —
 * index.ts sits at its file-size budget. */
export function sidecarBackupDeps(
  db: ConstructorParameters<typeof SidecarRepository>[0],
  blobs: { getEncryptedSidecarStream(photoId: string, contentHash: string): Readable },
): Pick<BackupEngineDeps, 'sidecarsForPhoto' | 'allSidecars' | 'encryptedSidecarStream'> {
  // One repository for the whole engine lifetime — sidecarsForPhoto sits in
  // the per-photo upload loop (PR #849 review).
  const sidecars = new SidecarRepository(db);
  return {
    sidecarsForPhoto: (photoId) => sidecars.listForPhoto(photoId),
    allSidecars: () => sidecars.allRows(),
    encryptedSidecarStream: (photoId, hash) => blobs.getEncryptedSidecarStream(photoId, hash),
  };
}
