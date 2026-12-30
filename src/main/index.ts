import { claimCloudBeforeOffload, createCloudLibrarySync } from './backup/cloud-sync-factory.js';
import type { CloudSyncRuntime } from './backup/cloud-sync-runtime.js';
import { createManifestSyncTrigger, createTrackedBackupRunner } from './backup/backup-run-lifecycle.js';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { app, dialog, session } from 'electron';

import { events } from '../shared/ipc/channels.js';
import { createActivityFacade } from './activity/activity-publication.js';
import { createHistoryService } from './history/history-runtime.js';
import { createEmitter } from '../shared/ipc/registry.js';
import { BlobStoreError } from './blobs/blob-store.js';
import { openLibraryBlobStore } from './library/library-blob-store.js';
import { pendingCountEvents } from './library/pending-count-events.js';
import { broadcast, registerWindowAllClosedQuit, reloadContentWindowsForLock, relaunchLocked } from './app-window.js';
import { createAppLockRuntime, registerAppLockIpc } from './crypto/app-lock-runtime.js';
import { heldKeyAdmission } from './crypto/held-key-admission.js';
import { AuthorizedLibraryActivation } from './crypto/authorized-library-activation.js';
import { drainWithCancellationFence } from './crypto/library-shutdown.js';
import { fixtureAppLockAnchor } from './crypto/test-credential-anchor.js';
import { RecoveryExportReceipt } from './crypto/recovery-export-receipt.js';
import { pickSafeStorage } from './crypto/safe-storage-runtime.js';
import { createIntegrityAvailabilityNotifications, createOriginalRecoveryNotification } from './db/original-availability.js';
import { openLibraryDatabase } from './db/database.js';
import { PhotosRepository, verifyInAllPhotosAsync, verifySearchIndexAsync } from './db/photos-repository.js';
import type { FullService } from './fullres/full-service.js';
import { createFullRuntime } from './fullres/full-runtime.js';
import type { ImportRuntime, ImportService } from './import/import-runtime.js';
import { createImportApplicationRuntime } from './import/import-application-runtime.js';
import { buildMaintenanceServices, maintenanceEnvironment, type MaintenanceServices } from './import/maintenance-runtime.js';
import { ulid } from './import/ulid.js';
import { createAutoBackupScheduler } from './backup/auto-backup.js';
import { BackupEngine, sidecarBackupDeps, type BackupRunResult } from './backup/backup-engine.js';
import { libraryDataBackupDeps } from './backup/library-data-backup-deps.js';
import { createBackupAuditLogger } from './backup/backup-audit.js';
import { createBackupIntegrityRuntime } from './backup/integrity-runtime.js';
import { sealManifestJson } from './backup/manifest-sealer.js';
import { createRecoveryHealthCheck } from './backup/recovery-health.js';
import type { OffloadService } from './backup/offload.js';
import type { EphemeralOriginalService } from './backup/ephemeral-originals.js';
import { createOriginalCustodyRuntime } from './backup/original-custody-runtime.js';
import { createCustodyRoutingRuntime, refreshCustodyHints } from './backup/custody-routing-runtime.js';
import type { ProviderRuntime } from './backup/provider-runtime.js';
import { createProviderRuntime } from './backup/provider-runtime-factory.js';
import type { RestoreRuntime } from './backup/restore-runtime.js';
import { createRestoreRuntime } from './backup/restore-runtime-factory.js';
import { createRecoveryBootstrapSealer } from './backup/recovery-bootstrap.js';
import type { ConsistencyChecker } from './library/consistency.js';
import { createConsistencyChecker } from './library/consistency-factory.js';
import type { PurgeService } from './library/purge-service.js';
import { createPurgeService, createRoutedPurgeCleanup } from './library/purge-factory.js';
import type { CoverageService } from './backup/coverage-service.js';
import { createCoverageService, requireCoverageService } from './backup/coverage-factory.js';
import { createPurgeRuntime, type DrainablePurgeFacade } from './library/purge-runtime.js';
import { StartupMaintenance } from './library/startup-maintenance.js';
import { SyncLedger } from './backup/sync-ledger.js';
import { createBackupClaimDeps } from './db/backup-claims.js';
import { pickRecoveryKeyPath } from './crypto/recovery-key-picker.js';
import { createKeyringService, requireKeyringService, type LibraryKeyringService } from './crypto/keyring-factory.js';
import { pickExportDestination } from './export/export-destination.js';
import { registerIpcHandlers, registerRelocationHandlers } from './ipc.js';
import { activateSettingsLibrary, configureSettingsLibrary, getSettingsStore } from './settings/settings-runtime.js';
import { backupSettingsOf } from '../shared/settings/settings.js';
import { LibraryService } from './library/library-service.js';
import { LibraryRegistryRuntime } from './library/library-registry-runtime.js';
import { clearLibraryCustodyBlock, takeLibraryKeyStore } from './library/library-custody.js';
import { LibraryLockSlot } from './library/library-lock-slot.js';
import { acquireLibraryLock, readLockHolder } from './library/library-lock.js';
import { createLibraryLifecycle } from './library/library-lifecycle-wiring.js';
import { pickLibraryCreateLocation, pickLibraryDirectory } from './library/library-picker.js';
import { AppLockHost } from './crypto/app-lock-host.js';
import { registerQuitTeardown } from './app-bootstrap.js';
import { ProtectedRuntime, protectedLibraryAuthority } from './library/protected-runtime.js';
import { registerAppServices } from './register-app-services.js';
import { devSeedAccess, runDevSeeds } from './library/dev-seed.js';
import { ThumbService } from './thumbs/thumb-service.js';
import { configureReleaseImportSmoke, exitForReleaseSmokeIfRequested } from './release-smoke.js';
import { configureStartupProfile, registerStartupIntake } from './early-runtime.js';
import { installApplicationMenu, refreshApplicationMenu } from './application-menu.js';
import { interopRuntimeBusy, lockInteropRuntime } from './interop/runtime.js';
import { closeProductionInboundMoveLibrary } from './interop/inbound-move-production.js';
import { createProductionInteropAppRuntime } from './interop/production-app-runtime.js';
import { WorkTracker } from './work-tracker.js';
import type { LibraryParts } from './library/library-parts.js';
import type { EmbeddingRuntime } from './embedding/embedding-runtime.js';
import { createEmbeddingApplicationRuntime } from './embedding/embedding-application-runtime.js';
import { EgressRuntime } from './egress-runtime.js';
import { runNativeDragInitiationProbe } from './native-drag/native-drag-initiation-probe.js';
import { applicationEvents } from './application-events.js';
import { installThemeRuntime } from './theme/theme-runtime.js';
import { registerDiagnosticsLifecycle } from './diagnostics/diagnostics-runtime.js';
// Test/dev steering hooks (#72/#129) are unpackaged-only; runtime tuning stays outside this gate.
const harnessEnv = (name: string): string | undefined => (app.isPackaged ? undefined : process.env[name]);

// Configure the stable profile identity before the first userData lookup.
const { userDataOverride, nativeDragProbe } = configureStartupProfile();
const productionInterop = createProductionInteropAppRuntime({
  harnessEnv,
  library: () => requireParts('inbound Move'),
  imports: () => getImportService() && importRuntime,
  imported: () => scheduleAutoBackup(),
});
const startupMode = nativeDragProbe !== undefined ? 'drag-probe' : productionInterop.headlessRequested ? 'headless' : 'desktop';
const externalOpen = registerStartupIntake(startupMode, userDataOverride);

// Lazy bootstrap: no keychain or database access before the renderer's first library call.
let libraryService: LibraryService | undefined;
const registryRuntime = new LibraryRegistryRuntime({
  userDataDir: () => app.getPath('userData'),
  lockHolder: (dir) => readLockHolder(dir, instanceId),
});
const libraryDataDir = configureSettingsLibrary(() => registryRuntime.dataDir());

const instanceId = ulid();
const libraryLock = new LibraryLockSlot(libraryDataDir, instanceId);
let resetAppearance: () => void, libraryParts: LibraryParts | undefined;
const masterSlot = new AuthorizedLibraryActivation(productionInterop.unlockDesktop, () => egressRuntime.activateLibrary(getLibraryService));

function getLibraryService(): LibraryService {
  heldKeyAdmission.content(libraryDataDir());
  getRelocationRuntime().requireContentAccess();
  if (libraryService === undefined) {
    const { path: dataDir } = registryRuntime.healActiveId();
    activateSettingsLibrary();
    const opened = takeLibraryKeyStore(dataDir, instanceId, pickSafeStorage(), masterSlot.key, libraryLock.release, acquireLibraryLock);
    libraryLock.release = opened.release;
    const keyStore = opened.keyStore;
    // The DB key is KEY #1: stable across rotation (rotation only moves the
    // blob WRITE key), wrapped by the master key per ADR-0004. A dedicated
    // db-key slot can arrive later via migration if ever needed.
    const dbKey = keyStore.resolver()(1);
    if (dbKey === undefined) throw new Error('library key #1 is missing; cannot key the database');
    const existingDatabase = registryRuntime.hasDatabase(dataDir);
    const db = openLibraryDatabase({ path: path.join(dataDir, 'library.db'), dbKey });
    registryRuntime.markOpened();
    refreshCustodyHints(db, registryRuntime);
    const { store, ready: blobStoreReady } = openLibraryBlobStore(db, dataDir);
    const libraryId = getProviderRuntime().libraryId();
    keyringService = createKeyringService({
      ...{ db, keyStore, libraryId, blobStore: store, harnessEnv, libraryChanged: applicationEvents.libraryChanged },
      scopedRecovery: { dataDir, ready: blobStoreReady },
      invalidate: (id) => [thumbService, fullService].forEach((service) => service?.invalidate(id)),
      pendingCountChanged: pendingCountEvents(emitPendingCount, scheduleAutoBackup),
      schedulePreviewRepair: (hashes) => ensureMaintenanceServices().rawRepair.schedule(hashes),
    });
    const protectedRuntime = new ProtectedRuntime({
      dataDir,
      db,
      libraryId,
      ordinaryBlobs: store,
      ...protectedLibraryAuthority(keyStore),
      oweManifest: () => {
        getBackupEngine();
        manifestSyncTrigger?.();
      },
      revokeOrdinary: (photoIds) => {
        for (const photoId of photoIds) {
          thumbService?.invalidate(photoId);
          fullService?.invalidate(photoId);
        }
      },
      progress: (done, total) => applicationEvents.exportProgress({ done, total }),
      pickDestination: () => pickExportDestination(harnessEnv),
      failure: () => console.error('[overlook] protected export failed'),
      repairFailure: () => console.error('[overlook] protected migration repair failed'),
      workflowProgress: (progress) => broadcast((win) => win.webContents.send(events.protectedWorkflowProgress.name, progress)),
      workflowChanged: () => broadcast((win) => win.webContents.send(events.protectedAlbumsChanged.name, {})),
      ordinaryChanged: (photoIds) => {
        applicationEvents.libraryChanged({ photoIds: [...photoIds], membership: 'library' });
        notifyEmbeddingEligibilityChanged(photoIds);
      },
    });
    libraryParts = {
      scoped: keyringService.scopedCloud,
      db,
      blobStore: store,
      blobStoreReady,
      keyStore,
      protected: protectedRuntime,
    };
    libraryService = new LibraryService(
      db,
      {
        photosRestored: (hashes) => ensureMaintenanceServices().rawRepair.schedule(hashes),
        libraryChanged: (photoIds, membership, albumIds) => {
          applicationEvents.libraryChanged({
            photoIds: [...photoIds],
            membership,
            ...(albumIds === undefined ? {} : { albumIds: [...albumIds] }),
          });
          notifyEmbeddingEligibilityChanged(photoIds);
        },
        originalClassificationChanged: (photoIds) => {
          broadcast((win) => win.webContents.send(events.originalClassificationChanged.name, { photoIds: [...photoIds] }));
          maintenance?.duplicates.service.notifyClassificationChanged(photoIds);
        },
        pendingCountChanged: pendingCountEvents(emitPendingCount, scheduleAutoBackup),
      },
      keyringService.scoped,
    );
    registryRuntime.followDocumentSummary(() => new PhotosRepository(db).stats().photos, applicationEvents.onLibraryChanged);
    startupMaintenance.schedule(() => {
      // Startup maintenance has bound the provider to this library. A
      // finished import has no journal to replay if its backup stopped.
      if (!existingDatabase || !getSettingsStore().get().autoBackupOnImport || getProviderRuntime().activeId() === null) return;
      if ((libraryService?.pendingCount() ?? 0) > 0) scheduleAutoBackup();
    });
    if (getSettingsStore().get().semanticSearchEnabled) getEmbeddingService();
  }
  return libraryService;
}

/** Triggers the lazy bootstrap and asserts the parts exist — the shared
 * guard for every service accessor below. */
function requireParts(what: string): LibraryParts {
  getLibraryService();
  if (libraryParts === undefined) throw new Error(`library bootstrap failed; ${what} unavailable`);
  return libraryParts;
}

let importRuntime: ImportRuntime | undefined, maintenance: MaintenanceServices | undefined;
function backUpImportedPhotos(): void {
  getBackupEngine();
  autoBackupTrigger?.();
  embeddingRuntime?.service.notifyWorkAvailable();
}
function getImportService(): ImportService {
  if (importRuntime === undefined) {
    const parts = requireParts('import service');
    importRuntime = createImportApplicationRuntime({
      dataDir: libraryDataDir(),
      parts,
      harnessEnv,
      broadcast: (name, payload) => broadcast((win) => win.webContents.send(name, payload)),
      imported: (photoIds) => {
        applicationEvents.libraryChanged({ photoIds: [...photoIds], membership: 'library' });
        ensureMaintenanceServices();
        void maintenance?.posterCapture.capture().catch(() => undefined);
        embeddingRuntime?.service.notifyWorkAvailable();
      },
      resumed: backUpImportedPhotos,
    });
  }
  return importRuntime.service;
}

// RAW/HEIC preview repair and video poster capture (ADR-0026 §6) are both
// post-import background passes over the same library parts; they share one
// bootstrap so the runtime factories stay thin.
function ensureMaintenanceServices(): MaintenanceServices {
  if (maintenance !== undefined) return maintenance;
  getImportService();
  const parts = libraryParts;
  const runtime = importRuntime;
  if (parts === undefined || runtime === undefined) throw new Error('library bootstrap failed; background maintenance unavailable');
  maintenance = buildMaintenanceServices({
    parts,
    runtime,
    ...maintenanceEnvironment(app, harnessEnv),
    invalidateThumb: (id) => thumbService?.invalidate(id),
    invalidateFull: (id) => fullService?.invalidate(id),
    emitChanged: (photoIds, membership = 'none') => applicationEvents.libraryChanged({ photoIds: [...photoIds], membership }),
    emitCreated: (photoIds) => applicationEvents.libraryChanged({ photoIds: [...photoIds], membership: 'library' }),
    emitThumbsChanged: (photoIds) => applicationEvents.libraryChanged({ photoIds: [...photoIds], derivativeOnly: true }),
    emitPending: (count) => emitPendingCount({ count }),
    scheduleAutoBackup,
    embeddingEligible: notifyEmbeddingEligibilityChanged,
    emitDuplicatesChanged: (status) => broadcast((win) => win.webContents.send(events.duplicatesChanged.name, status)),
    libraryEvents: applicationEvents,
  });
  return maintenance;
}

let thumbService: ThumbService | undefined, fullService: FullService | undefined;

function getThumbService(): ThumbService {
  if (thumbService === undefined) {
    const parts = requireParts('thumb service');
    const repo = new PhotosRepository(parts.db);
    thumbService = new ThumbService({
      admit: (photoId) => repo.get(photoId)?.locked === false,
      loadThumb: async (photoId, size) => {
        const photo = repo.get(photoId);
        if (photo === undefined) return null;
        try {
          const stream = parts.blobStore.getThumbStream(photo.derivativeKey, size, parts.keyStore.resolver(), photoId);
          return { bytes: await buffer(stream), contentHash: photo.derivativeKey };
        } catch (error) {
          if (error instanceof BlobStoreError) {
            return null; // No thumb in the store yet — M05 backfills.
          }
          throw error;
        }
      },
    });
  }
  return thumbService;
}

function getFullService(): FullService {
  if (fullService === undefined) {
    const parts = requireParts('full-res service');
    const repo = new PhotosRepository(parts.db);
    fullService = createFullRuntime({
      repo,
      blobs: parts.blobStore,
      resolveKey: parts.keyStore.resolver(),
      ephemeral: getEphemeralOriginalService,
      cacheMb: process.env['OVERLOOK_FULL_CACHE_MB'],
    });
  }
  return fullService;
}

const getProtectedRuntime = (): ProtectedRuntime => requireParts('protected runtime').protected;

let cloudSyncRuntime: CloudSyncRuntime | undefined;
let backupEngine: BackupEngine | undefined, custodyRoutingLifecycle: ReturnType<typeof createCustodyRoutingRuntime> | undefined;
let offloadService: OffloadService | undefined, ephemeralOriginalService: EphemeralOriginalService | undefined;
const activeBackupControllers = new Set<AbortController>(),
  activeBackupRuns = new Set<Promise<BackupRunResult>>();
let providerRuntime: ProviderRuntime | undefined, embeddingRuntime: EmbeddingRuntime | undefined;
const providerWork = new WorkTracker(refreshApplicationMenu);

const custodyWorkActive = (): boolean => providerWork.busy() || interopRuntimeBusy();
const changeProviderWork = (delta: 1 | -1): void => {
  providerWork.change(delta);
  embeddingRuntime?.service.notifyWorkAvailable();
};

const send = (name: string, payload: unknown): void => broadcast((win) => win.webContents.send(name, payload));
const emitPendingCount = createEmitter(events.pendingCountChanged, send);
const notifyEmbeddingEligibilityChanged = (ids: readonly string[]): void => embeddingRuntime?.service.notifyEligibilityChanged(ids);

function getEmbeddingService() {
  embeddingRuntime ??= createEmbeddingApplicationRuntime({
    parts: requireParts('embedding service'),
    importBusy: () => importRuntime?.service.busy() === true,
    custodyBusy: custodyWorkActive,
    broadcast: (name, payload) => broadcast((win) => win.webContents.send(name, payload)),
  });
  return embeddingRuntime.service;
}

function getProviderRuntime(): ProviderRuntime {
  providerRuntime ??= createProviderRuntime({
    dataDir: () => libraryDataDir(),
    isWorkActive: () => providerWork.busy(),
    harnessEnv,
    // Fail-closed switch activation (#741): see provider-switch-guard.ts.
    // Only an ALREADY-OPEN library's parts — never requireParts, which would
    // bootstrap an empty library into a fresh onboarding-restore profile.
    guardParts: () => libraryParts ?? null,
    libraryRegistry: registryRuntime,
    pauseCustodyReconnectProofs: () => custodyRoutingLifecycle?.pauseReconnectProofs() ?? Promise.resolve(() => undefined),
  });
  return providerRuntime;
}

/** Fresh-profile onboarding must enumerate/connect providers without
 * bootstrapping an empty local library first. The browser scope is never
 * used for backup writes; discovered homes are re-scoped before restore. */
function ensureRestoreProviderRegistry(): ProviderRuntime {
  const runtime = getProviderRuntime();
  // iCloud Drive is present in every registry; optional providers cannot be
  // initialization sentinels because a disabled feature stays absent.
  if (runtime.provider('icloud-drive') === undefined) {
    runtime.buildProvider({
      mockRootDir: path.join(app.getPath('userData'), 'mock-remote'),
      fault: harnessEnv('OVERLOOK_BACKUP_FAULT'),
      libraryId: 'restore-browser',
    });
  }
  return runtime;
}
let autoBackupTrigger: (() => void) | undefined, manifestSyncTrigger: (() => void) | undefined;

/** Dirtying EDITS auto-backup like imports do (#267) — before this, an
 * album add or favorite left the provider progress standing until a
 * manual run. Trailing debounce; convergence lives in autoBackupTrigger. */
const scheduleAutoBackup = createAutoBackupScheduler(() => {
  getBackupEngine();
  autoBackupTrigger?.();
});
function markManifestDebt(): void {
  getBackupEngine();
  manifestSyncTrigger?.();
}
let coverageService: CoverageService | undefined, keyringService: LibraryKeyringService | undefined;
let purgeService: PurgeService | undefined,
  purgeRuntime: DrainablePurgeFacade | undefined,
  consistencyChecker: ConsistencyChecker | undefined;
const startupMaintenance = new StartupMaintenance({
  purge: () => getPurgeService().purgeExpired(),
  repair: () => consistencyChecker?.repair(),
  rawRepair: () => ensureMaintenanceServices().rawRepair.repair(),
  posterCapture: () => ensureMaintenanceServices().posterCapture.capture(),
  verifySearchIndex: () => libraryParts && verifySearchIndexAsync(libraryParts.db),
  verifyAllPhotosFlag: () => libraryParts && verifyInAllPhotosAsync(libraryParts.db),
});

function cancelScheduledLibraryWork(): void {
  scheduleAutoBackup.cancel();
  startupMaintenance.cancel();
}

// The backup cluster is built as one unit by getBackupEngine(); these
// accessors trigger it and assert the member exists.
function builtByBackupEngine<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`backup bootstrap failed; ${what} unavailable`);
  return value;
}
const getPurgeService = (): PurgeService => {
  getBackupEngine();
  return builtByBackupEngine(purgeService, 'purge');
};
const getPurgeRuntime = (): DrainablePurgeFacade => {
  getPurgeService();
  return builtByBackupEngine(purgeRuntime, 'purge runtime');
};
const getOffloadService = (): OffloadService => {
  getBackupEngine();
  return builtByBackupEngine(offloadService, 'offload');
};
const getEphemeralOriginalService = (): EphemeralOriginalService => {
  getBackupEngine();
  return builtByBackupEngine(ephemeralOriginalService, 'ephemeral originals');
};

function getBackupEngine(): BackupEngine {
  if (backupEngine === undefined) {
    const parts = requireParts('backup');
    const repo = new PhotosRepository(parts.db);
    const ledger = new SyncLedger(parts.db);
    const emitProgress = createEmitter(events.backupProgress, send);
    const emitCompleted = createEmitter(events.backupCompleted, send);
    // libraryChanged reuses the module-level emitter — one truth, no shadow.
    const audit = createBackupAuditLogger(path.join(libraryDataDir(), 'backup-audit.log'));
    cloudSyncRuntime = createCloudLibrarySync({
      parts,
      dataDir: libraryDataDir(),
      libraryId: getProviderRuntime().libraryId(),
      accountId: () => getProviderRuntime().tokenStore().load()?.accountId ?? null,
      epoch: () => getAppLockController().authorizationEpoch(),
      admit: () => {
        getAppLockController().requireContentAccess();
        if (libraryParts !== parts) throw new Error('Library changed during cloud sync.');
      },
      progress: (done, total) => emitProgress({ done, total, photoId: null }),
      changed: (ids, hashes, disclosurePolicyChanged) => {
        applicationEvents.libraryChanged({ photoIds: [...ids], membership: 'library', disclosurePolicyChanged });
        ensureMaintenanceServices().rawRepair.schedule(hashes);
      },
    });
    const cloudSync = cloudSyncRuntime;
    const provider = getProviderRuntime().buildProvider({
      mockRootDir: path.join(app.getPath('userData'), 'mock-remote'),
      fault: harnessEnv('OVERLOOK_BACKUP_FAULT'),
      wrapPCloud: (raw) => cloudSync.wrap(raw),
    });
    const custodyRouting = createCustodyRoutingRuntime({
      db: parts.db,
      backupTarget: provider,
      libraryId: () => getProviderRuntime().libraryId(),
      provider: (providerId) => getProviderRuntime().provider(providerId),
      backupTargetConnected: () => getProviderRuntime().activeId() !== null,
      status: (photoId) => ledger.status(photoId),
      now: () => new Date().toISOString(),
      masterKey: () => parts.keyStore.masterKeyBytes(),
      persistAccountIdentity: (providerId, identity) => getProviderRuntime().refreshAccountIdentity(providerId, identity),
      writeCustodyHints: (hints) => {
        registryRuntime.getRegistry().updateCustodyHints(registryRuntime.resolveActive().id, hints);
      },
      audit,
    });
    custodyRoutingLifecycle = custodyRouting;
    const purgeCleanup = createRoutedPurgeCleanup(parts.db, custodyRouting, audit);
    const emitSyncStateChanged = createEmitter(events.photoSyncStateChanged, send);
    const integrityScrubber = createBackupIntegrityRuntime({
      db: parts.db,
      provider,
      ...custodyRouting.integrity,
      repo,
      blobs: parts.blobStore,
      resolveKey: parts.keyStore.resolver(),
      ...createIntegrityAvailabilityNotifications(
        parts.db,
        applicationEvents.libraryChanged,
        (id, syncState) => emitSyncStateChanged({ updates: [{ id, syncState }] }),
        custodyRouting.integrity.bindLegacyPhoto,
      ),
      audit,
    });
    backupEngine = new BackupEngine({
      cloudSync: cloudSync.hooks(() => getProviderRuntime().activeId() ?? ''),
      provider,
      ledger,
      dirtyPhotos: () => repo.dirtyPhotos(),
      encryptedStream: (hash, id) => parts.blobStore.getEncryptedStream(hash, id),
      sealManifest: (json) => sealManifestJson(json, parts.keyStore.currentKey()),
      sealRecoveryBootstrap: createRecoveryBootstrapSealer(parts.keyStore, () => getProviderRuntime().libraryId()),
      libraryId: () => getProviderRuntime().libraryId(),
      manifestSnapshot: () => repo.manifestSnapshot(),
      ...libraryDataBackupDeps(parts.db, repo),
      ...sidecarBackupDeps(parts.db, parts.blobStore),
      // Live reads (#111): every run and every maybeAutoRun sees the
      // store's current values — no restart needed after a settings change.
      settings: () => backupSettingsOf(getSettingsStore().get(), getProviderRuntime().activeId() !== null),
      network: () => 'unknown',
      events: { progress: (done, total, photoId) => emitProgress({ done, total, photoId }) },
      now: () => Date.now(),
      sleep: async (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      pendingCountChanged: (count) => emitPendingCount({ count }),
      pendingCount: () => repo.pendingCount(),
      syncStateChanged: (updates) => emitSyncStateChanged({ updates: [...updates] }),
      audit,
      integrityScrub: () => integrityScrubber.scrub(),
      recoveryGenerationHealthy: createRecoveryHealthCheck(provider, () => getProviderRuntime().libraryId(), parts.keyStore),
      ...createBackupClaimDeps(parts.db, parts.blobStore),
      protectedBackup: parts.protected.backupBinding(provider, audit),
      purgeCleanup,
      settleExclusions: () => coverageService?.settlePending() ?? Promise.resolve(undefined),
    });
    const custody = createOriginalCustodyRuntime({
      beforeOffload: () => claimCloudBeforeOffload(getProviderRuntime().activeId(), getBackupEngine()),
      provider,
      connected: () => getProviderRuntime().activeId() !== null,
      offloadAuthority: custodyRouting.offloadAuthority,
      ...{ custody: custodyRouting.resolver, custodyStatus: custodyRouting.custodyStatus },
      custodyChanged: custodyRouting.custodyChanged,
      ledger,
      repo,
      blobs: parts.blobStore,
      blobsReady: parts.blobStoreReady,
      resolveKey: parts.keyStore.resolver(),
      reOffloadAfterViewing: () => getSettingsStore().get().reOffloadAfterViewing,
      workChanged: changeProviderWork,
      syncStateChanged: (updates) => emitSyncStateChanged({ updates: [...updates] }),
      storageChanged: () => broadcast((win) => win.webContents.send(events.storageChanged.name, {})),
      originalVerified: createOriginalRecoveryNotification(parts.db, applicationEvents.libraryChanged),
      originalsRestored: (hashes) => ensureMaintenanceServices().rawRepair.schedule(hashes),
      stateChanged: createEmitter(events.ephemeralOriginalState, send),
      invalidateFull: (photoId) => fullService?.invalidate(photoId),
      audit,
    });
    offloadService = custody.offload;
    ephemeralOriginalService = custody.ephemeral;
    // Backup coverage (#506, ADR-0033): the provider delete rides the
    // engine's post-manifest settle hook above; everything else is local.
    coverageService = createCoverageService(parts.db, getProviderRuntime, {
      ledger,
      restoreOriginals: (photoIds) => custody.offload.restoreOriginals(photoIds),
      hasLocalOriginal: (hash, id) => parts.blobStore.hasOriginal(hash, id),
      remoteProvider: custodyRouting.remoteProvider,
      oweManifest: () => backupEngine?.oweManifest(),
      runBackup: () => getBackupEngine().run(),
      syncStateChanged: (updates) => emitSyncStateChanged({ updates: [...updates] }),
      libraryChanged: (photoIds) => applicationEvents.libraryChanged({ photoIds: [...photoIds], membership: 'none' }),
      storageChanged: () => send(events.storageChanged.name, {}),
      audit,
    });
    purgeService = createPurgeService({
      cleanup: purgeCleanup,
      db: parts.db,
      repo,
      blobStore: parts.blobStore,
      remoteProvider: custodyRouting.remoteProvider,
      custodyChanged: custodyRouting.custodyChanged,
      // Purging changes manifestSnapshot() — same owed-generation rule (and
      // quiet push) as soft delete (PR #218 review).
      oweManifest: () => manifestSyncTrigger?.(),
      libraryChanged: (photoIds) => applicationEvents.libraryChanged({ photoIds: [...photoIds], membership: 'library' }),
      audit,
      retention: () => getSettingsStore().get().trashRetention,
    });
    purgeRuntime = createPurgeRuntime(purgeService, changeProviderWork);
    consistencyChecker = createConsistencyChecker({
      db: parts.db,
      repo,
      blobStore: parts.blobStore,
      provider,
      libraryChanged: (photoIds) => applicationEvents.libraryChanged({ photoIds: [...photoIds], membership: 'library' }),
      audit,
    });
    // Completion events drive the toasts (#106) and the card's bar clear
    // (#108). `auto` rides along so the renderer keeps automatic successes
    // QUIET — an auto-backup's green toast was racing (and replacing) the
    // import-complete toast (#116); failures stay loud for every trigger.
    const engine = backupEngine;
    const runAndReport = createTrackedBackupRunner({
      engine,
      controllers: activeBackupControllers,
      runs: activeBackupRuns,
      workChanged: changeProviderWork,
      completed: emitCompleted,
    });
    engine.run = (signal?: AbortSignal) => runAndReport(false, signal);
    // The auto-backup trigger (#105/#111): same single-flight run, marked
    // auto for the quiet-success rule above.
    autoBackupTrigger = () => {
      const current = getSettingsStore().get();
      if (current.autoBackupOnImport && getProviderRuntime().activeId() !== null) {
        void runAndReport(true)
          .then((result) => {
            // An edit landing MID-RUN joins the in-flight run without
            // uploading (the dirty set is the next run's queue) — re-arm
            // until clean so edits converge to zero (#267). A failing run
            // stops the loop: its rows sit in 'error' with the red toast,
            // and retry stays a user decision.
            if (result.skipped === null && result.failed === 0 && repo.pendingCount() > 0) {
              scheduleAutoBackup();
            }
          })
          .catch(() => undefined);
      }
    };
    // Not gated on autoBackupOnImport: this is manifest CORRECTNESS, not a
    // convenience upload. Push immediately only when the debt is PURE
    // (pending 0 — the toolbar is disabled, so nothing else would settle
    // it); with dirty rows the user's next backup carries the manifest,
    // and we never upload blobs they didn't ask for. Disconnected keeps
    // the debt for the next run.
    manifestSyncTrigger = createManifestSyncTrigger({
      engine,
      active: () => backupEngine === engine && getProviderRuntime().activeId() !== null,
      pendingCount: () => repo.pendingCount(),
      run: () => runAndReport(true),
    });
  }
  return backupEngine;
}

const egressRuntime = new EgressRuntime({
  parts: () => requireParts('egress'),
  ephemeral: getEphemeralOriginalService,
  imports: getImportService,
  dataDir: libraryDataDir,
  harnessEnv,
  unlocked: () => ['unconfigured-unlocked', 'unlocked'].includes(appLockHost?.snapshot().state ?? ''),
  library: () => registryRuntime.resolveActive(),
  activity: () => createActivityFacade(requireParts('activity').db, () => manifestSyncTrigger?.()),
});

async function closeLibraryResources(mode: 'restore' | 'lock' | 'switch'): Promise<void> {
  await getCloneRuntime().cancelAndDrain();
  cancelCloudLibrarySync?.();
  registryRuntime.closeDocumentSummary();
  [autoBackupTrigger, manifestSyncTrigger] = [undefined, undefined];
  importRuntime?.service.close();
  egressRuntime.close();
  libraryParts?.protected.cancel();
  purgeRuntime?.close();
  for (const controller of activeBackupControllers) controller.abort();
  await drainWithCancellationFence(cancelScheduledLibraryWork, [
    heldKeyAdmission.close(mode),
    Promise.all([productionInterop.lockDesktop(), closeProductionInboundMoveLibrary()]),
    importRuntime?.service.drain() ?? Promise.resolve(),
    egressRuntime.drain(),
    cloudSyncRuntime?.close() ?? Promise.resolve(),
    maintenance?.close() ?? Promise.resolve(),
    libraryParts?.protected.drain() ?? Promise.resolve(),
    purgeRuntime?.drain() ?? Promise.resolve(),
    embeddingRuntime?.close() ?? Promise.resolve(),
    Promise.all([startupMaintenance.drain(), keyringService?.close() ?? Promise.resolve()]),
    custodyRoutingLifecycle?.close() ?? Promise.resolve(),
    Promise.allSettled([
      ...activeBackupRuns,
      providerRuntime?.drainICloudDriveOperations(),
      providerRuntime?.drainReconnectVerifications(),
    ]),
    mode !== 'restore' ? (restoreRuntime?.close() ?? Promise.resolve()) : Promise.resolve(),
    mode !== 'restore' ? providerWork.idle() : Promise.resolve(),
    Promise.all([thumbService?.close() ?? Promise.resolve(), fullService?.close() ?? Promise.resolve()]),
    importRuntime?.pool.close() ?? Promise.resolve(),
    ...(mode !== 'restore' ? [session.defaultSession.clearCache()] : []),
    ...(mode === 'lock' ? [reloadContentWindowsForLock()] : []),
  ]);
  lockInteropRuntime();
  libraryParts?.protected.close();
  if (libraryParts !== undefined) {
    try {
      libraryParts.db.pragma('wal_checkpoint(TRUNCATE)');
    } catch {
      // Checkpoint failure never blocks close — SQLite replays on next open.
    }
    libraryParts.db.close();
    libraryParts.keyStore.close();
  }
  providerRuntime?.renewReconnectVerificationLifecycle();
  [libraryService, libraryParts, importRuntime] = [undefined, undefined, undefined];
  [maintenance, thumbService, fullService] = [undefined, undefined, undefined];
  [backupEngine, offloadService, custodyRoutingLifecycle] = [undefined, undefined, undefined];
  ephemeralOriginalService = undefined;
  cloudSyncRuntime = undefined;
  [purgeService, purgeRuntime, keyringService] = [undefined, undefined, undefined];
  [consistencyChecker, embeddingRuntime] = [undefined, undefined];
  egressRuntime.reset();
  if (mode !== 'restore') restoreRuntime = undefined;
}

async function closeLibrary(mode: 'restore' | 'lock' | 'switch'): Promise<void> {
  await libraryLock.close(() => closeLibraryResources(mode));
}

configureReleaseImportSmoke(getImportService, requireParts, () => libraryService && closeLibrary('lock'));

const { switchLibrary, getRelocationRuntime, getCloneRuntime, settleRelocationJournals, reportStartupFailures } = createLibraryLifecycle({
  registryRuntime,
  instanceId,
  safeStorage: pickSafeStorage,
  activeId: () => registryRuntime.resolveActive().id,
  openLibraryParts: () => (libraryService === undefined ? undefined : libraryParts),
  lockState: () => appLockHost?.snapshot().state,
  providerBusy: custodyWorkActive,
  closeLibrary: () => closeLibrary('switch'),
  activateSettings: () => {
    lockInteropRuntime();
    activateSettingsLibrary();
  },
  providerRuntime: getProviderRuntime,
  appLockHost: () => appLockHost,
  buildAppLockController,
  reloadWindows: reloadContentWindowsForLock,
  harnessEnv,
  cloneBusy: (busy) => changeProviderWork(busy ? 1 : -1),
});
let appLockHost: AppLockHost | undefined, restoreRuntime: RestoreRuntime | undefined;
let cancelCloudLibrarySync: (() => void) | undefined;
const recoveryExportReceipt = new RecoveryExportReceipt();
function buildAppLockController(): ReturnType<typeof createAppLockRuntime> {
  return createAppLockRuntime({
    dataDir: libraryDataDir(),
    library: libraryLock.forAppLock(registryRuntime.resolveActive().id),
    safeStorage: pickSafeStorage(),
    ...fixtureAppLockAnchor(harnessEnv, app.getPath('userData'), libraryDataDir()),
    openAuthorized: masterSlot.open,
    closeAuthorized: () => closeLibrary('lock'),
    failClosed: relaunchLocked,
  });
}

function getAppLockController(): AppLockHost {
  appLockHost ??= new AppLockHost(buildAppLockController());
  return appLockHost;
}

function getRestoreRuntime(): RestoreRuntime {
  restoreRuntime ??= createRestoreRuntime({
    targetDir: libraryDataDir(),
    safeStorage: pickSafeStorage,
    // "Use this Mac's saved key" (#741 follow-up): an open library's own
    // keystore restores its cloud backups without the exported key file.
    localMasterKey: () => requireParts('restore key').keyStore.masterKeyBytes(),
    sources: (providerId) => ensureRestoreProviderRegistry().restoreSources(providerId),
    sessionId: ulid,
    progress: createEmitter(events.restoreProgress, (name, payload) => broadcast((win) => win.webContents.send(name, payload))),
    statusChanged: createEmitter(events.restoreStatusChanged, (name, payload) => broadcast((win) => win.webContents.send(name, payload))),
    beforeActivate: () => closeLibrary('restore'),
    harnessEnv,
    workChanged: changeProviderWork,
  });
  return restoreRuntime;
}

void externalOpen.whenReady().then(async () => {
  egressRuntime.recoverPortableStages();
  if (nativeDragProbe !== undefined) return runNativeDragInitiationProbe(nativeDragProbe);
  if (await productionInterop.runHeadless()) return;
  if (await exitForReleaseSmokeIfRequested(app)) return;
  await productionInterop.startDesktop();
  // Settle relocation journals FIRST (ADR-0022 §2): recovery may re-point the
  // registry (roll a commit forward), so it must run before resolveActive()
  // caches an entry and before anything opens or classifies libraries. A
  // corrupt registry falls through to resolveFailure()'s loud dialog below.
  await settleRelocationJournals();
  await externalOpen.handleLibraryDocuments(
    registryRuntime.documentHandler(switchLibrary, (message) => dialog.showErrorBox('Unable to open library', message)),
  );
  if (!(await reportStartupFailures((title, message) => dialog.showErrorBox(title, message)))) {
    app.exit(1);
    return;
  }
  resetAppearance = installThemeRuntime();
  registerDiagnosticsLifecycle();
  const lock = getAppLockController();
  await lock.initialize();
  installApplicationMenu(lock, custodyWorkActive, resetAppearance);
  externalOpen.followAuthorization(lock);
  registerIpcHandlers(() => getSettingsStore().get().language);
  registerRelocationHandlers(getRelocationRuntime, () => pickLibraryDirectory(harnessEnv('OVERLOOK_PICK_LIBRARY_DIR')));
  registerAppLockIpc({
    controller: lock,
    currentMaster: () => requireParts('master key').keyStore.masterKeyBytes(),
    libraryId: () => getProviderRuntime().libraryId(),
    dataDir: () => libraryDataDir(),
    pickRecovery: () => pickRecoveryKeyPath(harnessEnv('OVERLOOK_KEY_IMPORT_SOURCE')),
    recoveryExportReceipt: (consume) => recoveryExportReceipt.use(registryRuntime.resolveActive().id, consume),
    send: (name, payload) => broadcast((win) => win.webContents.send(name, payload)),
    settings: () => getSettingsStore().get(),
  });
  cancelCloudLibrarySync = registerAppServices({
    getHeldKeyParts: () => requireParts('key migration'),
    quiesceForKeyMigration: () => closeLibraryResources('restore'),
    reopenAfterKeyMigration: masterSlot.open,
    dataDir: () => libraryDataDir(),
    harnessEnv,
    libraryOpen: () => libraryService !== undefined,
    requireContentAccess: () => lock.requireContentAccess(),
    allowKeyImport: () => lock.snapshot().state === 'unconfigured-unlocked',
    onRecoveryKeyExported: () => recoveryExportReceipt.mark(registryRuntime.resolveActive().id),
    onRecoveryKeyImported: clearLibraryCustodyBlock,
    getLibrary: getLibraryService,
    getActivity: () => createActivityFacade(requireParts('activity').db, () => manifestSyncTrigger?.()),
    getHistory: () =>
      createHistoryService(requireParts('history'), getLibraryService(), markManifestDebt, (boardId) =>
        applicationEvents.boardsReload({ boardId }),
      ),
    libraries: {
      ...registryRuntime.facade({
        openLibraryId: () => (libraryService === undefined ? null : registryRuntime.resolveActive().id),
        safeStorage: pickSafeStorage,
        pickDirectory: () => pickLibraryDirectory(harnessEnv('OVERLOOK_PICK_LIBRARY_DIR')),
        pickCreateLocation: () => pickLibraryCreateLocation(harnessEnv('OVERLOOK_PICK_LIBRARY_CREATE_LOCATION')),
      }),
      open: switchLibrary,
    },
    libraryRegistry: () => registryRuntime.getRegistry(),
    getProtected: getProtectedRuntime,
    getThumbs: getThumbService,
    ...{ getEdits: () => ensureMaintenanceServices().photoEdits, getProvenance: () => ensureMaintenanceServices().provenance },
    ...{ getVariants: () => ensureMaintenanceServices().variants, getPhotoRepair: () => ensureMaintenanceServices().photoRepair },
    getHistogram: () => ensureMaintenanceServices().histogram.service,
    getDuplicates: () => ensureMaintenanceServices().duplicates.service,
    getOriginalRecovery: () => ensureMaintenanceServices().originalRecovery,
    getCoverage: () => requireCoverageService(getBackupEngine, () => coverageService),
    getKeyring: () => requireKeyringService(getLibraryService, () => keyringService),
    getFull: getFullService,
    getImport: getImportService,
    getEmbedding: getEmbeddingService,
    getExport: () => egressRuntime.exports(),
    getPortablePackages: () => egressRuntime.portablePackages(),
    ...{ getNativeDrag: () => egressRuntime.nativeDrag(), getDisclosure: () => egressRuntime.disclosure() },
    ...{ getPhotoKit: () => egressRuntime.photoKit(), getFileProvider: () => egressRuntime.fileProvider() },
    getKeyStore: () => requireParts('key store').keyStore,
    getRestore: getRestoreRuntime,
    getPurge: getPurgeRuntime,
    activeLibraryId: () => registryRuntime.resolveActive().id,
    authorizationEpoch: () => lock.authorizationEpoch(),
    lockState: () => lock.snapshot().state,
    authorizePassword: (password) => lock.authorize(password),
    safeStorage: pickSafeStorage,
    providerBusy: custodyWorkActive,
    waitForProviderIdle: () => providerWork.idle(),
    ...{ pcloudEnabled: productionInterop.pcloud.enabled, liveLocalEnabled: productionInterop.liveLocalEnabled },
    onManifestChanged: markManifestDebt,
    onImported: backUpImportedPhotos,
    onImportRendererReady: externalOpen.rendererReady,
    broadcast: (name, payload) => broadcast((win) => win.webContents.send(name, payload)),
    backup: {
      runtime: ensureRestoreProviderRegistry,
      run: () => getBackupEngine().run(),
      offloadService: getOffloadService,
      ephemeralOriginalService: getEphemeralOriginalService,
      workChanged: changeProviderWork,
    },
  });
  await runDevSeeds({
    contentAvailable: lock.snapshot().state === 'unconfigured-unlocked' || lock.snapshot().state === 'unlocked',
    harnessEnv,
    open: () => devSeedAccess(getLibraryService(), libraryParts, () => keyringService?.reconcile()),
  });
  externalOpen.finishBootstrap();
});

if (startupMode === 'desktop') {
  registerWindowAllClosedQuit();
  registerQuitTeardown({
    isLibraryOpen: () => libraryService !== undefined,
    lockState: () => appLockHost?.snapshot().state,
    ...{ close: () => closeLibrary('lock'), shutdown: () => productionInterop.closeDesktop() },
  });
}

app.on('will-quit', () => {
  lockInteropRuntime();
  externalOpen.close();
  restoreRuntime?.dispose();
  void importRuntime?.pool.close();
});
