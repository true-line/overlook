import { sidecarOwnerOf } from '../../shared/library/sidecar-files.js';
import { sidecarPath } from './backup-scoped-original.js';
import type { BackupEngineDeps, BackupItemPhoto, SidecarBackupObject } from './backup-engine.js';

export interface ReconcileOutcome {
  readonly uploadNow: readonly BackupItemPhoto[];
  readonly sidecarUploadNow: readonly SidecarBackupObject[];
  readonly protectedRequeued: number;
  readonly blocked: number;
}

/** Maps preflight-missing paths back to their claims (#741). Locally
 * available synced originals re-queue (live rows dirty for crash-resume
 * truth, deleted-but-retained rows upload directly this run); everything
 * else is a remote-only claim that fails the publication closed. */
export function reconcileMissing(
  deps: BackupEngineDeps,
  canBackUp: (item: { readonly id: string; readonly keyId: number }) => boolean,
  missing: readonly string[],
): ReconcileOutcome {
  const blobHashes = missing
    .filter((path) => path.startsWith('blobs/'))
    .map((path) => path.split('/')[2])
    .filter((hash): hash is string => hash !== undefined);
  const scopedClaims = deps.scopedOriginals?.claimsForRefs?.(blobHashes) ?? [];
  const scopedRefs = new Set(scopedClaims.map((claim) => claim.blobRef));
  const claims = [...(deps.claimsForContentHashes?.(blobHashes.filter((hash) => !scopedRefs.has(hash))) ?? []), ...scopedClaims];
  const claimedHashes = new Set(claims.map((claim) => claim.contentHash));
  const uploadNow: BackupItemPhoto[] = [];
  let blocked = 0;
  for (const claim of claims) {
    if (canBackUp(claim) && claim.status === 'synced' && deps.hasLocalOriginal?.(claim.contentHash, claim.id) === true) {
      if (!claim.deleted && !deps.ledger.isDirty(claim.id)) deps.ledger.markDirty(claim.id);
      uploadNow.push({ id: claim.id, contentHash: claim.contentHash, bytes: claim.bytes, fileName: claim.fileName, keyId: claim.keyId });
    } else {
      blocked += 1;
    }
  }
  // Missing blobs with no synced/offloaded claim: with a local original
  // they belong to rows still in the dirty queue (local/error) — the
  // ordinary retry loop owns them, not this reconciliation. Without one,
  // NOTHING can produce the referenced blob, so the publication must
  // count them as blocked rather than retry forever.
  for (const hash of blobHashes) {
    if (
      !scopedRefs.has(hash) &&
      !claimedHashes.has(hash) &&
      deps.hasLocalOriginal?.(hash) !== true &&
      deps.claimsForContentHashes !== undefined
    ) {
      blocked += 1;
    }
  }
  const protectedMissing = missing.filter((path) => path.startsWith('protected/'));
  let protectedRequeued = 0;
  if (protectedMissing.length > 0) {
    const outcome = deps.protectedBackup?.reconcileMissing?.(protectedMissing) ?? { requeued: 0, blocked: protectedMissing.length };
    protectedRequeued = outcome.requeued;
    blocked += outcome.blocked;
  }
  // Missing sidecar objects re-upload from local encrypted custody: the
  // owning photo may be clean synced (nothing dirties it), so without this
  // path a provider switch would owe a manifest forever (PR #849 review).
  const sidecarUploadNow: SidecarBackupObject[] = [];
  const sidecarMissing = missing.filter((path) => path.startsWith('sidecars/'));
  if (sidecarMissing.length > 0) {
    const rows = new Map((deps.allSidecars?.() ?? []).map((row) => [sidecarPath(sidecarOwnerOf(row), row.contentHash), row]));
    for (const path of sidecarMissing) {
      const row = rows.get(path);
      if (row === undefined || !canBackUp({ id: row.photoId, keyId: row.keyId })) blocked += 1;
      else sidecarUploadNow.push(row);
    }
  }
  return { uploadNow, sidecarUploadNow, protectedRequeued, blocked };
}
