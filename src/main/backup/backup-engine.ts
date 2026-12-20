import { collectCloudBackup, isCloudBackupConflict, type CloudBackupHooks } from './cloud-backup-hooks.js';
import { publishLegacyManifest } from './legacy-manifest-publication.js';
import { ManifestPublication, type ManifestPublicationJournal, type PendingManifestMutation } from './manifest-publication.js';
import type { ManifestDebtStore } from './manifest-debt.js';
import type { BackupManifestSidecarV16 } from './backup-manifest-sidecars.js';
import { sidecarOwnerOf } from '../../shared/library/sidecar-files.js';
import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { ProviderError, raceWithAbort, type StorageProvider } from './provider.js';
import type { SyncLedger } from './sync-ledger.js';
import {
  buildBackupManifestV16,
  type BackupManifestBoardV5,
  type BackupManifestSnapshot,
  type BackupManifestSnapshotV10,
  type BackupManifestSnapshotV15,
  type ProtectedBackupAlbumV3,
  type ProtectedBackupPhotoV3,
} from './backup-manifest.js';
import { blobPhotos } from './backup-manifest-coverage.js';
import type { BackupManifestEditRevisionV11 } from './backup-manifest-edit-revisions.js';
import type { BackupManifestProvenanceV12 } from './backup-manifest-provenance.js';
import type { BackupManifestVariantFamilyV13 } from './backup-manifest-variants.js';
import { DEFAULT_GALLERY_POLICY, type GalleryPolicy } from '../../shared/library/gallery-policy.js';
import type { SyncStatus } from '../../shared/library/types.js';
import type { BackupIntegritySummary } from './integrity-scrubber.js';
import type { ActivityEvent } from '../../shared/activity/types.js';
import type { RecoveryBootstrapPublication } from './recovery-bootstrap.js';

// Backup engine (#105, ADR-0007): dirty photos flow to the provider
// reliably and politely. The ledger's dirty set IS the queue and the resume
// state — a relaunch simply runs again and picks up whatever is still
// dirty. Blobs upload as local ciphertext, byte-for-byte (encrypt-once);
// each batch seals and uploads a manifest generation. Per-item transient
// failures retry with exponential backoff; auth/quota failures stop the run
// (retrying cannot help). Verification tightens the synced bit in #106.
// Publication is preflight-gated (#741): a generation never seals a
// reference to an object the selected provider does not hold.

export interface BackupSettings {
  /** 10–100, or null = unlimited (M09's slider). */
  readonly throttlePercent: number | null;
  readonly wifiOnly: boolean;
  readonly autoBackupOnImport: boolean;
}

export type NetworkKind = 'wifi' | 'other' | 'unknown';

export interface BackupItemPhoto {
  readonly id: string;
  readonly contentHash: string;
  readonly bytes: number;
  readonly fileName: string;
  readonly keyId: number;
}

export interface DirtyBackupPhoto extends BackupItemPhoto {
  /** Ledger status fetched by the dirty query itself — re-querying it per
   * item cost 2 statements × 94K rows before the first upload (the 113K-
   * import freeze). */
  readonly status: SyncStatus;
}

export interface OrdinaryRemoteClaim extends BackupItemPhoto {
  readonly status: 'synced' | 'offloaded';
  readonly deleted: boolean;
}

export interface BackupRunResult {
  readonly uploaded: number;
  readonly failed: number;
  /** False when blobs landed but the manifest generation did not — the
   * next run retries it even with nothing dirty (PR #203 review). */
  readonly manifestUploaded: boolean;
  /** 'wifi' when the gate skipped the run entirely. */
  readonly skipped: 'wifi' | 'cloud-conflict' | null;
  readonly integrity: BackupRunIntegrity;
  /** Manifest-referenced remote-only objects the selected provider does not
   * hold and no local original can supply (#741) — claims whose verified
   * copy lives on a different provider. The run fails closed: nothing
   * publishes until the objects exist here or the selection changes back. */
  readonly blockedRemoteOnly: number;
}

export { sidecarBackupDeps } from './sidecar-backup-deps.js';

export interface SidecarBackupObject {
  readonly ownerId?: string | undefined;
  readonly photoId: string;
  readonly role: 'xmp' | 'aae';
  readonly fileName: string;
  readonly contentHash: string;
  readonly bytes: number;
  readonly keyId: number;
}

export interface BackupRunIntegrity {
  readonly checked: number;
  readonly repaired: number;
  readonly unrecoverable: number;
  readonly recoveryRepaired: boolean;
  readonly failed: boolean;
}

export interface BackupEngineDeps {
  /** pCloud's immutable multi-writer protocol. Other providers keep their
   * existing publication path; no adapter gains a pretend CAS primitive. */
  readonly cloudSync?: CloudBackupHooks;
  readonly provider: StorageProvider;
  readonly ledger: SyncLedger;
  /** SQL-selected eligible rows; excludes absent original/companion keys. */
  readonly dirtyPhotos: () => readonly DirtyBackupPhoto[];
  readonly lockedDirtySnapshot?: (() => { readonly photoIds: readonly string[]; readonly keyIds: readonly number[] }) | undefined;
  /** Device-local key custody; absent only for older/test compositions. */
  readonly unavailableKeyIdsForPhoto?: ((photoId: string) => readonly number[]) | undefined;
  /** RAW ciphertext for `contentHash` — uploaded as-is. */
  readonly encryptedStream: (contentHash: string) => Readable;
  /** Seals the manifest JSON (envelope, current key) → ciphertext bytes. */
  readonly sealManifest: (json: string) => Promise<Buffer>;
  /** Seals wrapped key records for fresh-machine recovery under the master. */
  readonly sealRecoveryBootstrap: (publication: RecoveryBootstrapPublication) => Buffer;
  readonly libraryId: () => string;
  /** One consistent DB snapshot: photos, metadata, albums, membership and
   * the keyring registry (#517). */
  readonly manifestSnapshot: () => BackupManifestSnapshot & Pick<BackupManifestSnapshotV15, 'keyring'>;
  readonly activitySnapshot?: (() => readonly ActivityEvent[]) | undefined;
  readonly boardsSnapshot?: (() => readonly BackupManifestBoardV5[]) | undefined;
  /** All Photos inclusion rules (#512) — library data carried by the manifest. */
  readonly galleryPolicySnapshot?: (() => GalleryPolicy) | undefined;
  /** Albums hidden from All Photos (#494) — library data carried by the manifest. */
  readonly hiddenAlbumIdsSnapshot?: (() => readonly string[]) | undefined;
  /** Folder tree and organizational tags (#505) — library data carried by
   * the manifest. Absent = every album is top level with no tags. */
  readonly albumTreeSnapshot?: (() => Pick<BackupManifestSnapshotV10, 'folders' | 'albumTree' | 'smartAlbums'>) | undefined;
  /** Edit revisions (#493, ADR-0031 §7) for the carried photos, head flagged.
   * Absent = no revisions (tests, pre-#493 callers). */
  readonly editRevisionsSnapshot?: ((photoIds: ReadonlySet<string>) => readonly BackupManifestEditRevisionV11[]) | undefined;
  /** Provenance evidence of the carried photos (schema 12, #495). */
  readonly provenanceSnapshot?: ((photoIds: ReadonlySet<string>) => readonly BackupManifestProvenanceV12[]) | undefined;
  /** Promoted variant representatives (schema 13, #496). */
  readonly variantFamiliesSnapshot?: (() => readonly BackupManifestVariantFamilyV13[]) | undefined;
  /** Encrypted sidecar custody (#484): every companion row (for the manifest
   * + per-photo upload) and its RAW ciphertext stream. Absent = no sidecar
   * support (tests, pre-#484 callers) — manifests carry an empty list. */
  readonly sidecarsForPhoto?: ((photoId: string) => readonly SidecarBackupObject[]) | undefined;
  readonly allSidecars?: (() => readonly SidecarBackupObject[]) | undefined;
  readonly encryptedSidecarStream?: ((photoId: string, contentHash: string) => Readable) | undefined;
  readonly settings: () => BackupSettings;
  readonly network: () => NetworkKind;
  readonly events: {
    progress(done: number, total: number, photoId: string | null): void;
  };
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly pendingCountChanged: (count: number) => void;
  /** Authoritative dirty count (one count(*) — never a materialized set).
   * Reconciles the run's incremental count with rows dirtied concurrently
   * (PR #831 review); absent, the engine falls back to dirtyPhotos().length
   * once per run. */
  readonly pendingCount?: (() => number) | undefined;
  /** Status changes patch loaded tiles without invalidating the gallery. */
  readonly syncStateChanged: (updates: readonly { readonly id: string; readonly syncState: SyncStatus }[]) => void;
  /** Verify results append to M11's audit trail (#106). */
  readonly audit: (line: string) => void;
  readonly integrityScrub: () => Promise<BackupIntegritySummary>;
  readonly recoveryGenerationHealthy: () => Promise<boolean>;
  /** Maps a preflight's missing blob hashes back to the rows that promise
   * them (#741) so locally available originals re-queue and upload. */
  readonly claimsForContentHashes?: ((hashes: readonly string[]) => readonly OrdinaryRemoteClaim[]) | undefined;
  readonly hasLocalOriginal?: ((contentHash: string) => boolean) | undefined;
  /** ADR-0033 §2: removes the provider copies of rows excluded from backup,
   * called only once the remote's latest generation records the exclusion. */
  readonly purgeCleanup?:
    | {
        readonly hasManifestDebt: () => boolean;
        readonly snapshot: () => Promise<readonly number[]>;
        readonly settleManifest: (ids: readonly number[], retainedPaths: readonly string[]) => void;
        readonly retry: (signal?: AbortSignal) => Promise<unknown>;
      }
    | undefined;
  readonly settleExclusions?: (() => Promise<unknown>) | undefined;
  /** Durable manifest debt (#741): survives restart so an owed generation is
   * never forgotten between runs. */
  readonly manifestDebt?: ManifestDebtStore | undefined;
  readonly publicationTimeoutSignal?: ((milliseconds: number) => AbortSignal) | undefined;
  readonly protectedBackup?: {
    readonly run: (signal?: AbortSignal) => Promise<{ readonly uploaded: number; readonly failed: number }>;
    readonly scrub: () => Promise<BackupIntegritySummary>;
    readonly hasManifestDebt: () => boolean;
    /** Preflight reconciliation for missing protected paths (#741): local
     * ciphertext re-queues; remote-only objects are blocked. */
    readonly reconcileMissing?: ((paths: readonly string[]) => { readonly requeued: number; readonly blocked: number }) | undefined;
    readonly snapshot: () => {
      readonly protectedAlbums: readonly ProtectedBackupAlbumV3[];
      readonly protectedPhotos: readonly ProtectedBackupPhotoV3[];
    };
    readonly settleManifest: (snapshot: {
      readonly protectedAlbums: readonly ProtectedBackupAlbumV3[];
      readonly protectedPhotos: readonly ProtectedBackupPhotoV3[];
    }) => void;
  };
}

/** Publication preflight failed (#741): the manifest references objects the
 * selected provider does not hold. Never a transport error — the generation
 * simply must not exist. */
export class ManifestIncompleteError extends Error {
  override readonly name = 'ManifestIncompleteError';

  constructor(readonly missing: readonly string[]) {
    super(`manifest references ${String(missing.length)} objects missing from the selected provider`);
  }
}

const MAX_ATTEMPTS = 3;
const BACKOFF_BASE_MS = 500;
/** Circuit breaker: this many consecutive PROVIDER-scoped transient item
 * failures means the network (or provider) is down for everyone — abort the
 * sweep instead of burning 3 attempts + backoff + a ledger error write on
 * every remaining dirty row (~94K at the 113K-import freeze). Object-scoped
 * transients (one bad path, a per-object conflict) never advance the streak
 * (PR #831 review). Dirty rows resume next run. */
const TRANSIENT_FAILURE_BREAK = 10;
const EMPTY_INTEGRITY: BackupRunIntegrity = {
  checked: 0,
  repaired: 0,
  unrecoverable: 0,
  recoveryRepaired: false,
  failed: false,
};

function sidecarPath(photoId: string, contentHash: string): string {
  return `sidecars/${photoId}/${contentHash}`;
}

function blobPath(contentHash: string): string {
  return `blobs/${contentHash.slice(0, 2)}/${contentHash}`;
}

/** Remote presence knowledge for the publication preflight (#741): one
 * listing per provider per prefix per engine lifetime, extended by this
 * process's own verified uploads. Continuous remote-loss detection stays the
 * integrity scrub's job (ADR-0012) — this cache answers only "did the
 * SELECTED provider ever hold this object", which a provider switch resets. */
interface RemotePresence {
  providerId: string;
  readonly listed: Map<string, Set<string>>;
  readonly verified: Set<string>;
}

interface ReconcileOutcome {
  readonly uploadNow: readonly BackupItemPhoto[];
  /** Locally held companion objects the selected provider is missing —
   * re-uploaded directly during reconciliation (PR #849 review). */
  readonly sidecarUploadNow: readonly SidecarBackupObject[];
  readonly protectedRequeued: number;
  readonly blocked: number;
}

class LockedBackupPhotoError extends Error {}

export class BackupEngine {
  private current: Promise<BackupRunResult> | null = null;
  /** A failed manifest upload owes the remote a generation. */
  private manifestOwed = false;
  private manifestRevision = 0;
  private presence: RemotePresence | null = null;
  private readonly lockedPhotoIds = new Set<string>();
  private readonly lockedKeys = new Set<number>();

  private readonly publicationJournal: ManifestPublicationJournal;

  constructor(private readonly deps: BackupEngineDeps) {
    // Legacy/test compositions without a database still retain uncertainty for
    // the engine lifetime. Production uses createManifestDebtStore's journal.
    let pending: PendingManifestMutation | null = null;
    this.publicationJournal = deps.manifestDebt?.publicationJournal ?? {
      load: () => pending,
      save: (value) => {
        pending = value;
        this.setManifestOwed(true);
      },
    };
  }

  /** Single-flight: a trigger during a run joins it (the dirty set is the
   * queue — anything newly dirtied is the NEXT run's work). */
  run(signal?: AbortSignal, interactive = true): Promise<BackupRunResult> {
    this.current ??= this.execute(signal, interactive).finally(() => {
      this.current = null;
      const skips = this.lockedPhotoIds.size;
      const keys = [...this.lockedKeys].sort((a, b) => a - b).join(',');
      this.lockedPhotoIds.clear();
      this.lockedKeys.clear();
      if (skips > 0) this.deps.audit(`BACKUP-SKIP-LOCKED skips=${String(skips)} key=${keys}`);
    });
    return this.current;
  }

  /** The auto-backup-on-import subscription (#105): runs only when M09's
   * setting says so; failures are the run's own to report. */
  maybeAutoRun(): void {
    if (this.deps.settings().autoBackupOnImport) {
      void this.run().catch(() => undefined);
    }
  }

  /** The remote is owed a fresh manifest generation even with nothing
   * dirty (#120): soft-deleting an already-SYNCED photo changes
   * manifestSnapshot() without touching pendingCount, and a restore-from-backup
   * against the stale manifest would resurrect the deleted photo. */
  oweManifest(): void {
    this.manifestRevision += 1;
    this.setManifestOwed(true);
  }

  hasManifestDebt(): boolean {
    return this.manifestOwed;
  }

  private setManifestOwed(owed: boolean): void {
    this.manifestOwed = owed;
    this.deps.manifestDebt?.save(owed);
  }

  private async execute(signal?: AbortSignal, interactive = true): Promise<BackupRunResult> {
    const settings = this.deps.settings();
    if (settings.wifiOnly && this.deps.network() === 'other') {
      // The Wi-Fi gate. 'unknown' (platform can't tell) deliberately does
      // NOT block — the unmetered heuristic recorded by ADR-0007/#105.
      return { uploaded: 0, failed: 0, manifestUploaded: true, skipped: 'wifi', integrity: EMPTY_INTEGRITY, blockedRemoteOnly: 0 };
    }
    if (this.deps.cloudSync?.active() === true) {
      const result = await this.deps.cloudSync.beforeRun(interactive, signal);
      if (result === 'conflict')
        return {
          uploaded: 0,
          failed: 0,
          manifestUploaded: false,
          skipped: 'cloud-conflict',
          integrity: EMPTY_INTEGRITY,
          blockedRemoteOnly: 0,
        };
      // Incoming remote metadata may be a pure manifest change. Always claim
      // our admitted frontier before offload or acknowledging synchronization.
      this.setManifestOwed(true);
      this.presence = null;
    }
    if (this.deps.manifestDebt?.load() === true) {
      this.manifestOwed = true;
    }

    let publication: ManifestPublication | undefined;
    const publicationScope = (): ManifestPublication => {
      if (publication === undefined) {
        const deadline = this.deps.publicationTimeoutSignal?.(120_000) ?? AbortSignal.timeout(120_000);
        publication = new ManifestPublication(
          this.deps.provider,
          this.deps.libraryId(),
          this.publicationJournal,
          signal === undefined ? deadline : AbortSignal.any([signal, deadline]),
        );
      }
      return publication;
    };
    const publicationFailure = (): void => publication?.reportFailure(this.deps.audit, signal);
    if (this.deps.cloudSync?.active() !== true && this.publicationJournal.load() !== null) {
      this.setManifestOwed(true);
      try {
        await publicationScope().reconcile();
      } catch {
        publicationFailure();
        return { uploaded: 0, failed: 0, manifestUploaded: false, skipped: null, integrity: EMPTY_INTEGRITY, blockedRemoteOnly: 0 };
      }
    }

    // OFFLOADED rows can dirty too (album/favorite edits in the Offloaded
    // view) — their blob is already remote and the machine rightly forbids
    // offloaded → syncing, so they are manifest-only debt: excluded from
    // the upload loop, settled after the manifest generation lands
    // (PR #274 review — before this they crashed the whole run).
    const dirty = this.deps.dirtyPhotos();
    const locked = this.deps.lockedDirtySnapshot?.();
    for (const id of locked?.photoIds ?? []) this.lockedPhotoIds.add(id);
    for (const keyId of locked?.keyIds ?? []) this.lockedKeys.add(keyId);
    const manifestOnly = dirty.filter((item) => item.status === 'offloaded');
    if (manifestOnly.length > 0) {
      this.setManifestOwed(true);
    }
    const items = dirty.filter((item) => item.status !== 'offloaded');
    const total = items.length;
    let uploaded = 0;
    let failed = 0;
    this.deps.events.progress(0, total, null);

    // The pending count is tracked incrementally: re-materializing the whole
    // dirty set per item made the sweep O(N²) (the 113K-import freeze). Only
    // a verified upload clears a row's dirt; failures leave it pending.
    // Rows dirtied concurrently emit their own count at the markDirty sites.
    let pending = dirty.length;
    let done = 0;
    let transientStreak = 0;
    for (const item of items) {
      if (signal?.aborted === true) {
        break; // dirty rows remain dirty — the next run resumes
      }
      // Custody can change while an earlier upload awaits the provider.
      if (!this.canBackUp(item)) {
        pending = Math.max(0, pending - 1);
        done += 1;
        this.deps.events.progress(done, total, item.id);
        this.deps.pendingCountChanged(pending);
        continue;
      }
      const outcome = await this.uploadItem(item, settings, signal, (result) => {
        done += 1;
        if (result === 'uploaded' || result === 'skipped') pending = Math.max(0, pending - 1);
        this.deps.events.progress(done, total, item.id);
        this.deps.pendingCountChanged(pending);
      });
      if (outcome === 'uploaded') uploaded += 1;
      else if (outcome !== 'skipped') failed += 1;
      if (outcome === 'stop') break;
      if (outcome === 'failed-transient') {
        transientStreak += 1;
        if (transientStreak >= TRANSIENT_FAILURE_BREAK) {
          this.deps.audit(`BACKUP-CIRCUIT-BREAKER consecutive=${String(transientStreak)} remaining=${String(total - done)}`);
          console.error(
            `[overlook] backup aborted after ${String(transientStreak)} consecutive transient failures — dirty rows resume next run`,
          );
          break;
        }
      } else {
        transientStreak = 0;
      }
    }

    if (this.deps.purgeCleanup?.hasManifestDebt() === true) this.setManifestOwed(true);
    if (signal?.aborted !== true && this.deps.protectedBackup !== undefined) {
      if (this.deps.protectedBackup.hasManifestDebt()) this.setManifestOwed(true);
      const protectedResult = await this.deps.protectedBackup.run(signal);
      uploaded += protectedResult.uploaded;
      failed += protectedResult.failed;
      if (protectedResult.uploaded > 0) {
        // Protected uploads bypass this engine's verified-path notes, so a
        // cached protected listing from an earlier publish is stale now.
        this.invalidateListing('protected');
        this.setManifestOwed(true);
      }
    }

    // The fresh generation carries the offloaded rows' edits — their dirt
    // settles now, with no status change and no backup stamp. Idempotent:
    // a second publication in the same run must not settle (or decrement
    // the pending count) twice.
    let manifestOnlySettled = false;
    const settleManifestOnly = (): void => {
      if (manifestOnly.length === 0 || manifestOnlySettled) return;
      manifestOnlySettled = true;
      const available = manifestOnly.filter((item) => this.canBackUp(item));
      for (const item of available) this.deps.ledger.settleManifestOnly(item.id);
      pending = Math.max(0, pending - available.length);
      this.deps.pendingCountChanged(pending);
    };

    let manifestUploaded = true;
    let publishBlocked = false;
    let cloudConflict = false;
    let blockedRemoteOnly = 0;
    if (uploaded > 0 || this.manifestOwed) {
      for (let attempt = 0; ; attempt += 1) {
        try {
          const revision = this.manifestRevision;
          await this.uploadManifest(publicationScope());
          this.setManifestOwed(revision !== this.manifestRevision);
          manifestUploaded = true;
          publishBlocked = false;
          settleManifestOnly();
          break;
        } catch (error) {
          cloudConflict ||= isCloudBackupConflict(error);
          // Blobs landed and their rows are TRUTHFULLY synced — but the
          // remote is owed a manifest generation. The debt survives durably
          // and the result says so; the next run (manual or auto) retries
          // even with nothing dirty (PR #203 review).
          this.setManifestOwed(true);
          manifestUploaded = false;
          publicationFailure();
          if (!(error instanceof ManifestIncompleteError)) {
            console.error(`[overlook] manifest upload failed: ${error instanceof Error ? error.message : String(error)}`);
            break;
          }
          publishBlocked = true;
          this.deps.audit(`MANIFEST-INCOMPLETE count=${String(error.missing.length)} first=${error.missing[0] ?? ''}`);
          // Signal state changes across awaits; a closure keeps each check live.
          const aborted = (): boolean => signal?.aborted === true;
          if (attempt > 0 || aborted()) break;
          // Reconcile once (#741): a claim the selected provider is missing
          // re-uploads from the local original right now; remote-only
          // claims (their verified copy lives on another provider) fail
          // the publication closed.
          const reconciled = this.reconcileMissing(error.missing);
          blockedRemoteOnly = reconciled.blocked;
          if (reconciled.blocked > 0) {
            this.deps.audit(`BACKUP-BLOCKED-REMOTE-ONLY provider=${this.deps.provider.id} count=${String(reconciled.blocked)}`);
          }
          let requeueFailed = 0;
          for (const item of reconciled.uploadNow) {
            if (aborted()) break;
            if (!this.canBackUp(item)) continue;
            const outcome = await this.uploadItem(item, settings, signal, () => undefined);
            if (outcome === 'uploaded') uploaded += 1;
            else if (outcome !== 'skipped') {
              failed += 1;
              requeueFailed += 1;
            }
            if (outcome === 'stop') break;
          }
          if (reconciled.protectedRequeued > 0 && !aborted() && this.deps.protectedBackup !== undefined) {
            const again = await this.deps.protectedBackup.run(signal);
            uploaded += again.uploaded;
            failed += again.failed;
            requeueFailed += again.failed;
            this.invalidateListing('protected');
          }
          for (const sidecar of reconciled.sidecarUploadNow) {
            if (aborted()) break;
            if (!this.canBackUp({ id: sidecar.photoId, keyId: sidecar.keyId })) continue;
            try {
              const remotePath = sidecarPath(sidecarOwnerOf(sidecar), sidecar.contentHash);
              const owner = { id: sidecar.photoId, keyId: sidecar.keyId };
              await this.uploadWithRetry(
                remotePath,
                () => {
                  if (!this.canBackUp(owner)) throw new LockedBackupPhotoError();
                  return this.encryptedSidecar(sidecar);
                },
                signal,
              );
              if (!this.canBackUp(owner)) continue;
              const local = await this.hashStream(this.encryptedSidecar(sidecar));
              if (!this.canBackUp(owner)) continue;
              const remote = await this.deps.provider.verify(remotePath, signal);
              if (!this.canBackUp(owner)) continue;
              if (remote.sha256 !== local.sha256 || remote.bytes !== local.bytes) {
                throw new ProviderError(`verify mismatch for ${sidecar.fileName}`, 'corrupt');
              }
              this.notePresent(remotePath);
              this.invalidateListing('sidecars');
            } catch (error) {
              if (signal?.aborted === true) break;
              if (error instanceof LockedBackupPhotoError) continue;
              requeueFailed += 1;
              console.error(
                `[overlook] sidecar reconcile failed for ${sidecar.fileName}: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }
          const nothingRecovered =
            reconciled.uploadNow.length === 0 && reconciled.sidecarUploadNow.length === 0 && reconciled.protectedRequeued === 0;
          if (reconciled.blocked > 0 || nothingRecovered || requeueFailed > 0 || aborted()) break;
        }
      }
    }
    // ADR-0033 §2/§6: provider copies of excluded rows go only after the
    // generation that records the exclusion has landed — i.e. with no
    // manifest debt outstanding. A removal that fails stays pending and is
    // retried by later runs, dirty or not.
    if (signal?.aborted !== true && !this.manifestOwed) await collectCloudBackup(this.deps.cloudSync, this.deps.audit, signal);
    if (signal?.aborted !== true && !this.manifestOwed && this.deps.settleExclusions !== undefined) {
      await this.deps.settleExclusions();
    }
    if (signal?.aborted !== true && !this.manifestOwed) await this.deps.purgeCleanup?.retry(signal);
    let integrity = EMPTY_INTEGRITY;
    // publishBlocked is an integrity condition, not a transport failure —
    // the scrub still runs so remaining local-backed claims heal (bounded
    // pages, ADR-0012) instead of deadlocking behind the failed publish.
    // EXCEPT when remote-only claims belong to another provider
    // (blockedRemoteOnly): auditing those against the selected provider
    // would flip healthy offloaded rows to 'error' — the exact trap that
    // stranded the #741 library. No scrub until the claims are provable here.
    if (failed === 0 && blockedRemoteOnly === 0 && (manifestUploaded || publishBlocked)) {
      try {
        const ordinary = await this.deps.integrityScrub();
        const protectedSummary =
          this.deps.protectedBackup === undefined
            ? { checked: 0, repaired: 0, unrecoverable: 0, cycleComplete: true }
            : await this.deps.protectedBackup.scrub();
        const summary = {
          checked: ordinary.checked + protectedSummary.checked,
          repaired: ordinary.repaired + protectedSummary.repaired,
          unrecoverable: ordinary.unrecoverable + protectedSummary.unrecoverable,
        };
        const recoveryRepaired = !(await this.deps.recoveryGenerationHealthy());
        if (summary.repaired > 0) {
          // Scrub repairs put blobs behind the presence cache's back.
          this.invalidateListing('blobs');
          this.invalidateListing('protected');
        }
        if (summary.unrecoverable > 0) {
          // Confirmed remote-only loss (#741): fail truthfully. The last
          // valid retained generations stay untouched — publishing here
          // would seal a manifest promising blobs the provider just proved
          // it does not hold. The durable debt keeps the retry alive.
          this.setManifestOwed(true);
          manifestUploaded = false;
          this.deps.audit(`INTEGRITY-PUBLISH-BLOCKED unrecoverable=${String(summary.unrecoverable)}`);
        } else if (blockedRemoteOnly === 0 && (recoveryRepaired || (publishBlocked && summary.repaired > 0))) {
          // A repaired recovery index rides a fresh generation, and a scrub
          // that just re-uploaded missing blobs may satisfy the preflight
          // that blocked earlier in this run.
          this.setManifestOwed(true);
          try {
            const revision = this.manifestRevision;
            await this.uploadManifest(publicationScope());
            this.setManifestOwed(revision !== this.manifestRevision);
            manifestUploaded = true;
            settleManifestOnly();
            if (recoveryRepaired) {
              this.deps.audit('INTEGRITY-RECOVERY-REPAIRED');
            }
          } catch (error) {
            publicationFailure();
            manifestUploaded = false;
            if (error instanceof ManifestIncompleteError) {
              this.deps.audit(`MANIFEST-INCOMPLETE count=${String(error.missing.length)} first=${error.missing[0] ?? ''}`);
            } else {
              throw error;
            }
          }
        }
        integrity = {
          checked: summary.checked,
          repaired: summary.repaired,
          unrecoverable: summary.unrecoverable,
          recoveryRepaired,
          failed: false,
        };
      } catch (error) {
        integrity = { ...EMPTY_INTEGRITY, failed: true };
        const reason = error instanceof Error ? error.message : String(error);
        this.deps.audit(`INTEGRITY-CHECK-FAILED reason=${reason}`);
        console.error(`[overlook] integrity check failed: ${reason}`);
      }
    }
    // Rows dirtied while the sweep ran emitted their own live counts, but a
    // later per-item emission overwrites them with this run's snapshot-
    // derived value (PR #831 review). One authoritative count — a count(*),
    // never a materialized set — reconciles at run end.
    const livePending = this.deps.pendingCount?.() ?? this.deps.dirtyPhotos().length;
    if (livePending !== pending) {
      this.deps.pendingCountChanged(livePending);
    }
    return { uploaded, failed, manifestUploaded, skipped: cloudConflict ? 'cloud-conflict' : null, integrity, blockedRemoteOnly };
  }

  private canBackUp(item: { readonly id: string; readonly keyId: number }): boolean {
    const missing = this.deps.unavailableKeyIdsForPhoto?.(item.id) ?? [];
    if (missing.length === 0) return true;
    this.lockedPhotoIds.add(item.id);
    for (const keyId of missing) this.lockedKeys.add(keyId);
    return false;
  }

  /** One verified item upload (#105/#106 semantics, extracted for the
   * preflight reconciliation path): syncing → put+retry → verify → synced.
   * 'stop' = auth/quota failure that ends the whole run; 'failed-transient'
   * (provider-scoped only) feeds the sweep's circuit breaker. */
  private async uploadItem(
    item: BackupItemPhoto,
    settings: BackupSettings,
    signal: AbortSignal | undefined,
    progressed: (result: 'uploaded' | 'failed' | 'skipped') => void,
  ): Promise<'uploaded' | 'failed' | 'failed-transient' | 'stop' | 'skipped'> {
    const started = this.deps.now();
    const originalState = this.deps.ledger.status(item.id) ?? 'local';
    const requireCustody = (): void => {
      signal?.throwIfAborted();
      if (!this.canBackUp(item)) throw new LockedBackupPhotoError();
    };
    let syncState: SyncStatus = 'synced';
    let outcome: 'uploaded' | 'failed' | 'failed-transient' | 'stop' | 'skipped' = 'uploaded';
    try {
      // A row killed mid-upload resumes: it is already 'syncing' and the
      // machine (rightly) rejects syncing → syncing (PR #203 review).
      if (this.deps.ledger.status(item.id) !== 'syncing') {
        this.deps.ledger.setStatus(item.id, 'syncing');
      }
      const remotePath = blobPath(item.contentHash);
      await this.uploadWithRetry(
        remotePath,
        () => {
          requireCustody();
          return this.deps.encryptedStream(item.contentHash);
        },
        signal,
      );
      requireCustody();
      // Verify-after-upload (#106, ADR-0007): "backed up" is never a lie.
      // The LOCAL ciphertext hash is the truth the remote must match
      // before the row may go synced.
      const local = await this.hashLocalCiphertext(item.contentHash);
      requireCustody();
      const remote = await this.deps.provider.verify(remotePath, signal);
      requireCustody();
      if (remote.sha256 !== local.sha256 || remote.bytes !== local.bytes) {
        this.deps.audit(
          `VERIFY-MISMATCH photo=${item.id} local=${local.sha256}/${String(local.bytes)} remote=${remote.sha256}/${String(remote.bytes)}`,
        );
        throw new ProviderError(`verify mismatch for ${item.fileName}`, 'corrupt');
      }
      this.deps.audit(`VERIFY-OK photo=${item.id} sha256=${local.sha256} bytes=${String(local.bytes)}`);
      // Companion objects ride the owning photo's upload (#484): put +
      // ciphertext-verify each sidecar before the row may go synced — a
      // photo is not backed up while its companions are not.
      for (const sidecar of this.deps.sidecarsForPhoto?.(item.id) ?? []) {
        const sidecarRemote = sidecarPath(sidecarOwnerOf(sidecar), sidecar.contentHash);
        const verifiedHere = this.presenceFor().verified.has(sidecarRemote);
        requireCustody();
        if (!verifiedHere) {
          const localSidecar = await this.hashStream(this.encryptedSidecar(sidecar));
          requireCustody();
          const listed = (await this.listedPaths('sidecars')).has(sidecarRemote);
          let existing = listed ? await this.deps.provider.verify(sidecarRemote, signal) : null;
          requireCustody();
          // A logical path can still name the previous sealing generation.
          // Reuse only matching ciphertext, otherwise stage/verify the new
          // bytes through the provider's existing immutable publication map.
          if (existing === null || existing.sha256 !== localSidecar.sha256 || existing.bytes !== localSidecar.bytes) {
            await this.uploadWithRetry(
              sidecarRemote,
              () => {
                requireCustody();
                return this.encryptedSidecar(sidecar);
              },
              signal,
            );
            requireCustody();
            existing = await this.deps.provider.verify(sidecarRemote, signal);
          }
          requireCustody();
          if (existing.sha256 !== localSidecar.sha256 || existing.bytes !== localSidecar.bytes) {
            this.deps.audit(`VERIFY-MISMATCH sidecar=${sidecarRemote}`);
            throw new ProviderError(`verify mismatch for ${sidecar.fileName}`, 'corrupt');
          }
          this.notePresent(sidecarRemote);
        }
      }
      requireCustody();
      this.deps.ledger.markBackedUp(item.id, new Date(this.deps.now()).toISOString());
      this.notePresent(remotePath);
    } catch (error) {
      if (signal?.aborted === true || error instanceof LockedBackupPhotoError || !this.canBackUp(item)) {
        outcome = 'skipped';
        syncState = originalState;
        if (this.deps.ledger.status(item.id) !== originalState) this.deps.ledger.setStatus(item.id, originalState);
      } else {
        outcome =
          error instanceof ProviderError && error.kind === 'transient' && error.scope === 'provider' ? 'failed-transient' : 'failed';
        this.deps.ledger.markError(item.id);
        syncState = 'error';
        console.error(`[overlook] backup failed for ${item.fileName}: ${error instanceof Error ? error.message : String(error)}`);
        if (error instanceof ProviderError && (error.kind === 'auth' || error.kind === 'quota')) {
          this.deps.syncStateChanged([{ id: item.id, syncState }]);
          return 'stop'; // retrying the rest cannot help — surface and stop
        }
      }
    }
    progressed(outcome === 'skipped' ? 'skipped' : outcome === 'uploaded' ? 'uploaded' : 'failed');
    this.deps.syncStateChanged([{ id: item.id, syncState }]);
    await this.throttle(settings, this.deps.now() - started, signal);
    return outcome;
  }

  /** Maps preflight-missing paths back to their claims (#741). Locally
   * available synced originals re-queue (live rows dirty for crash-resume
   * truth, deleted-but-retained rows upload directly this run); everything
   * else is a remote-only claim that fails the publication closed. */
  private reconcileMissing(missing: readonly string[]): ReconcileOutcome {
    const blobHashes = missing
      .filter((path) => path.startsWith('blobs/'))
      .map((path) => path.split('/')[2])
      .filter((hash): hash is string => hash !== undefined);
    const claims = this.deps.claimsForContentHashes?.(blobHashes) ?? [];
    const claimedHashes = new Set(claims.map((claim) => claim.contentHash));
    const uploadNow: BackupItemPhoto[] = [];
    let blocked = 0;
    for (const claim of claims) {
      if (this.canBackUp(claim) && claim.status === 'synced' && this.deps.hasLocalOriginal?.(claim.contentHash) === true) {
        if (!claim.deleted && !this.deps.ledger.isDirty(claim.id)) this.deps.ledger.markDirty(claim.id);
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
      if (!claimedHashes.has(hash) && this.deps.hasLocalOriginal?.(hash) !== true && this.deps.claimsForContentHashes !== undefined) {
        blocked += 1;
      }
    }
    const protectedMissing = missing.filter((path) => path.startsWith('protected/'));
    let protectedRequeued = 0;
    if (protectedMissing.length > 0) {
      const outcome = this.deps.protectedBackup?.reconcileMissing?.(protectedMissing) ?? { requeued: 0, blocked: protectedMissing.length };
      protectedRequeued = outcome.requeued;
      blocked += outcome.blocked;
    }
    // Missing sidecar objects re-upload from local encrypted custody: the
    // owning photo may be clean synced (nothing dirties it), so without this
    // path a provider switch would owe a manifest forever (PR #849 review).
    const sidecarUploadNow: SidecarBackupObject[] = [];
    const sidecarMissing = missing.filter((path) => path.startsWith('sidecars/'));
    if (sidecarMissing.length > 0) {
      const rows = new Map((this.deps.allSidecars?.() ?? []).map((row) => [sidecarPath(sidecarOwnerOf(row), row.contentHash), row]));
      for (const path of sidecarMissing) {
        const row = rows.get(path);
        if (row === undefined || !this.canBackUp({ id: row.photoId, keyId: row.keyId })) blocked += 1;
        else sidecarUploadNow.push(row);
      }
    }
    return { uploadNow, sidecarUploadNow, protectedRequeued, blocked };
  }

  /** Politeness (#105): at p percent, rest (100-p)/p of each item's upload
   * time — 50% alternates work and rest; unlimited never sleeps. */
  private async throttle(settings: BackupSettings, elapsedMs: number, signal?: AbortSignal): Promise<void> {
    const percent = settings.throttlePercent;
    const aborted = (): boolean => signal?.aborted === true;
    if (aborted() || percent === null || percent >= 100 || percent < 10) {
      return;
    }
    try {
      await raceWithAbort(this.deps.sleep(Math.round((elapsedMs * (100 - percent)) / percent)), signal);
    } catch (error) {
      if (!aborted()) throw error;
    }
  }

  private async uploadWithRetry(path: string, open: () => Readable, signal?: AbortSignal): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await this.deps.provider.put(path, open(), signal);
        return;
      } catch (error) {
        const transient = error instanceof ProviderError && error.kind === 'transient';
        if (!transient || attempt >= MAX_ATTEMPTS || signal?.aborted === true) {
          throw error;
        }
        await this.deps.sleep(BACKOFF_BASE_MS * 2 ** (attempt - 1));
      }
    }
  }

  private async hashLocalCiphertext(contentHash: string): Promise<{ sha256: string; bytes: number }> {
    return this.hashStream(this.deps.encryptedStream(contentHash));
  }

  private encryptedSidecar(sidecar: SidecarBackupObject): Readable {
    const open = this.deps.encryptedSidecarStream;
    if (open === undefined) throw new ProviderError('sidecar ciphertext source is not wired', 'corrupt');
    return open(sidecarOwnerOf(sidecar), sidecar.contentHash);
  }

  private async hashStream(stream: Readable, signal?: AbortSignal): Promise<{ sha256: string; bytes: number }> {
    const hasher = createHash('sha256');
    let bytes = 0;
    stream.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
    });
    await pipeline(stream, hasher, { signal });
    return { sha256: hasher.digest('hex'), bytes };
  }

  private presenceFor(): RemotePresence {
    const providerId = this.deps.provider.id;
    if (this.presence?.providerId !== providerId) {
      this.presence = { providerId, listed: new Map(), verified: new Set() };
    }
    return this.presence;
  }

  private notePresent(path: string): void {
    this.presenceFor().verified.add(path);
  }

  private invalidateListing(prefix: string): void {
    this.presenceFor().listed.delete(prefix);
  }

  private async listedPaths(prefix: string, publication?: ManifestPublication): Promise<ReadonlySet<string>> {
    const presence = this.presenceFor();
    let paths = presence.listed.get(prefix);
    if (paths === undefined) {
      const entries =
        publication === undefined
          ? await this.deps.provider.list(prefix)
          : await publication.execute(() => this.deps.provider.list(prefix, publication.signal));
      paths = new Set(entries.map((entry) => entry.path));
      presence.listed.set(prefix, paths);
    }
    return paths;
  }

  /** Publication preflight (#741): every ordinary and protected object the
   * manifest references must exist on the SELECTED provider. A switch, a
   * restore under a different selection, or a partial run can otherwise
   * seal a generation that promises blobs this remote never held. */
  private async assertManifestComplete(
    photos: readonly { readonly blobPath: string }[],
    protectedPaths: readonly string[],
    sidecarPaths: readonly string[],
    publication: ManifestPublication,
  ): Promise<void> {
    const missing: string[] = [];
    const verified = this.presenceFor().verified;
    if (photos.length > 0) {
      const present = await this.listedPaths('blobs', publication);
      for (const photo of photos) {
        if (!present.has(photo.blobPath) && !verified.has(photo.blobPath)) missing.push(photo.blobPath);
      }
    }
    if (protectedPaths.length > 0) {
      const present = await this.listedPaths('protected', publication);
      for (const path of protectedPaths) {
        if (!present.has(path) && !verified.has(path)) missing.push(path);
      }
    }
    if (sidecarPaths.length > 0) {
      const present = await this.listedPaths('sidecars', publication);
      for (const path of sidecarPaths) {
        if (!present.has(path) && !verified.has(path)) missing.push(path);
      }
    }
    if (missing.length > 0) {
      throw new ManifestIncompleteError(missing);
    }
  }

  /** The snapshot photos' companion rows as manifest objects (#484):
   * ciphertext digest computed locally so restore can verify the download
   * byte-for-byte before it publishes. Rows whose photo the snapshot omits
   * (soft-deleted, never backed up) stay out — schema 6 rejects a sidecar
   * referencing a photo absent from the manifest (PR #849 review). */
  private async sidecarManifestObjects(photoIds: ReadonlySet<string>, signal: AbortSignal): Promise<readonly BackupManifestSidecarV16[]> {
    const rows = (this.deps.allSidecars?.() ?? []).filter((row) => photoIds.has(row.photoId));
    const objects: BackupManifestSidecarV16[] = [];
    for (const row of rows) {
      signal.throwIfAborted();
      const ciphertext = await this.hashStream(this.encryptedSidecar(row), signal);
      objects.push({
        photoId: row.photoId,
        ownerId: sidecarOwnerOf(row),
        role: row.role,
        fileName: row.fileName,
        hash: row.contentHash,
        bytes: row.bytes,
        keyId: row.keyId,
        blobPath: sidecarPath(sidecarOwnerOf(row), row.contentHash),
        ciphertext,
      });
    }
    return objects;
  }

  /** Seals and uploads the next manifest generation; prunes past N=2. */
  private async uploadManifest(publication: ManifestPublication): Promise<void> {
    if (this.deps.cloudSync?.active() !== true) await publication.reconcile();
    const generatedAt = new Date(this.deps.now()).toISOString();
    const cleanup = this.deps.purgeCleanup;
    const purgeSnapshot = cleanup === undefined ? undefined : await publication.execute(() => cleanup.snapshot());
    const protectedSnapshot = this.deps.protectedBackup?.snapshot();
    const snapshot = this.deps.manifestSnapshot();
    const carriedPhotoIds = new Set(snapshot.photos.map((photo) => photo.id));
    // ADR-0033 §4: an excluded record is carried for its metadata only —
    // its companions leave the provider with the original once this
    // generation lands, so the generation must not point at them
    // (PR #1124 review).
    const blobPhotoIds = new Set(blobPhotos(snapshot.photos).map((photo) => photo.id));
    const manifest = buildBackupManifestV16({
      libraryId: this.deps.libraryId(),
      generatedAt,
      snapshot: {
        ...snapshot,
        protectedAlbums: protectedSnapshot?.protectedAlbums ?? [],
        protectedPhotos: protectedSnapshot?.protectedPhotos ?? [],
        activity: this.deps.activitySnapshot?.() ?? [],
        boards: this.deps.boardsSnapshot?.() ?? [],
        sidecars: await publication.execute(() => this.sidecarManifestObjects(blobPhotoIds, publication.signal)),
        galleryPolicy: this.deps.galleryPolicySnapshot?.() ?? DEFAULT_GALLERY_POLICY,
        hiddenAlbumIds: this.deps.hiddenAlbumIdsSnapshot?.() ?? [],
        ...(this.deps.albumTreeSnapshot?.() ?? {
          folders: [],
          albumTree: snapshot.albums.map((album) => ({ albumId: album.id, parentId: null, inheritsVisibility: false, tags: [] })),
          smartAlbums: [],
        }),
        editRevisions: this.deps.editRevisionsSnapshot?.(carriedPhotoIds) ?? [],
        provenance: this.deps.provenanceSnapshot?.(carriedPhotoIds) ?? [],
        variantFamilies: this.deps.variantFamiliesSnapshot?.() ?? [],
      } satisfies BackupManifestSnapshotV15,
    });
    // Preflight before ANY remote write of this publication — a blocked
    // generation must not upload, prune, or even refresh the bootstrap.
    // Ledger-'error' rows are blocked by status, not just path presence
    // (#915 / PR #916 review): a partial restore's failed-verification
    // original leaves a LISTED remote object whose ciphertext already
    // failed decrypt/content-address, and the ordinary scrub never walks
    // 'error' rows — presence alone would seal a generation promising a
    // blob the provider provably corrupted. Recovery or deleting the row
    // releases the claim; local-backed 'error' rows heal through the
    // reconcile pass below like any other missing claim.
    // Excluded records (ADR-0033) claim no blob, so their placeholder
    // 'error' rows never block a publication.
    const carried = blobPhotos(manifest.photos);
    const unprovable = carried.filter((photo) => this.deps.ledger.status(photo.id) === 'error').map((photo) => photo.blobPath);
    if (unprovable.length > 0) throw new ManifestIncompleteError(unprovable);
    await this.assertManifestComplete(
      carried,
      manifest.protectedPhotos.flatMap((photo) => photo.objects.map((object) => object.path)),
      manifest.sidecars.map((sidecar) => sidecar.blobPath),
      publication,
    );
    if (this.deps.cloudSync?.active() === true) {
      await this.deps.cloudSync.publish(manifest, publication.signal);
    } else {
      await publishLegacyManifest(this.deps, manifest, publication);
    }
    publication.signal.throwIfAborted();
    if (protectedSnapshot !== undefined) this.deps.protectedBackup?.settleManifest(protectedSnapshot);
    if (purgeSnapshot !== undefined)
      this.deps.purgeCleanup?.settleManifest(purgeSnapshot, [
        ...blobPhotos(manifest.photos).map((photo) => photo.blobPath),
        ...manifest.sidecars.map((sidecar) => sidecar.blobPath),
      ]);
  }
}
