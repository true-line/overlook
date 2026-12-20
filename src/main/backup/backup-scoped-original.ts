import type { OrdinaryRemoteClaim } from './backup-engine.js';
import type { BackupManifestSnapshot, BackupManifestSnapshotV15 } from './backup-manifest.js';
import type { ScopedBackupRow } from '../db/scoped-metadata-repository.js';

/** Opaque addressing keeps plaintext content hashes out of scoped backups. */
export interface ScopedBackupOriginals {
  readonly blobRef: (photoId: string) => string | undefined;
  readonly recordVerified: (photoId: string, blobRef: string, ciphertext: { readonly sha256: string; readonly bytes: number }) => void;
  readonly claimsForRefs?: ((refs: readonly string[]) => readonly (OrdinaryRemoteClaim & { readonly blobRef: string })[]) | undefined;
  readonly snapshot?:
    | (() =>
        | {
            readonly base: BackupManifestSnapshot & Pick<BackupManifestSnapshotV15, 'keyring'>;
            readonly scopedRows: readonly ScopedBackupRow[];
          }
        | undefined)
    | undefined;
}

export function blobPath(contentHash: string): string {
  if (!/^[0-9a-f]{64}$/u.test(contentHash)) throw new Error('invalid blob reference');
  return `blobs/${contentHash.slice(0, 2)}/${contentHash}`;
}

export function sidecarPath(photoId: string, contentHash: string): string {
  return `sidecars/${photoId}/${contentHash}`;
}
