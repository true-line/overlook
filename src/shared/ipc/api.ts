import type { z } from 'zod';

import type { channels, events, FocusChangedPayload, PingRequest, PingResponse } from './channels.js';
import type { llmChannels } from './llm-channels.js';
import type { themeChannels } from './theme-channels.js';

type Req<C extends { request: z.ZodType }> = z.input<C['request']>;
type Res<C extends { response: z.ZodType }> = z.output<C['response']>;

// The complete surface preload exposes as `window.overlook`. The renderer
// consumes this as a type only — the implementation lives in src/preload.
export interface OverlookApi {
  readonly libraryClone: {
    readonly status: () => Promise<Res<typeof channels.libraryCloneStatus>>;
    readonly requirements: (
      request: Req<typeof channels.libraryCloneRequirements>,
    ) => Promise<Res<typeof channels.libraryCloneRequirements>>;
    readonly pickRecovery: () => Promise<Res<typeof channels.libraryClonePickRecovery>>;
    readonly pick: () => Promise<Res<typeof channels.libraryClonePick>>;
    readonly probe: (request: Req<typeof channels.libraryCloneProbe>) => Promise<Res<typeof channels.libraryCloneProbe>>;
    readonly start: (request: Req<typeof channels.libraryCloneStart>) => Promise<Res<typeof channels.libraryCloneStart>>;
    readonly cancel: (request: Req<typeof channels.libraryCloneCancel>) => Promise<Res<typeof channels.libraryCloneCancel>>;
    readonly resume: (request: Req<typeof channels.libraryCloneResume>) => Promise<Res<typeof channels.libraryCloneResume>>;
    readonly discard: (request: Req<typeof channels.libraryCloneDiscard>) => Promise<Res<typeof channels.libraryCloneDiscard>>;
  };
  readonly ping: (request: PingRequest) => Promise<PingResponse>;
  readonly onFocusChanged: (listener: (payload: FocusChangedPayload) => void) => () => void;
  readonly commands: {
    readonly ready: (context: Req<typeof channels.commandRendererReady>) => Promise<void>;
    readonly updateContext: (context: Req<typeof channels.commandContextUpdate>) => Promise<void>;
    readonly onInvoked: (listener: (payload: z.output<typeof events.commandInvoked.payload>) => void) => () => void;
  };
  /** Opens the project help externally (the Windows/Linux titlebar Help menu's
   * `help.open` path; macOS dispatches the same command from its native menu). */
  readonly help: {
    readonly open: () => Promise<void>;
  };
  readonly getPlatform: () => Promise<string>;
  /** Active UI locale resolved in main (setting → OS → en; ADR-0020 §2). */
  readonly getLocale: () => Promise<string>;
  readonly clipboard: {
    readonly writeText: (text: string) => Promise<void>;
  };
  readonly minimizeWindow: () => Promise<void>;
  readonly toggleMaximizeWindow: () => Promise<boolean>;
  readonly closeWindow: () => Promise<void>;
  readonly inspectorWindow: {
    readonly open: (request: Req<typeof channels.inspectorWindowOpen>) => Promise<void>;
    readonly update: (request: Req<typeof channels.inspectorWindowUpdate>) => Promise<void>;
    readonly close: () => Promise<void>;
    readonly step: (delta: 1 | -1) => Promise<void>;
    readonly snapshot: () => Promise<Res<typeof channels.inspectorWindowSnapshot>>;
    readonly onChanged: (listener: (payload: z.output<typeof events.inspectorWindowChanged.payload>) => void) => () => void;
    readonly onClosed: (listener: () => void) => () => void;
    readonly onStepRequested: (listener: (delta: 1 | -1) => void) => () => void;
  };
  readonly appLock: {
    readonly status: () => Promise<Res<typeof channels.appLockStatus>>;
    readonly unlock: (request: Req<typeof channels.appLockUnlock>) => Promise<Res<typeof channels.appLockUnlock>>;
    readonly configure: (request: Req<typeof channels.appLockConfigure>) => Promise<Res<typeof channels.appLockConfigure>>;
    readonly lockNow: () => Promise<Res<typeof channels.appLockNow>>;
    readonly changePassword: (request: Req<typeof channels.appLockChangePassword>) => Promise<Res<typeof channels.appLockChangePassword>>;
    readonly anchorPolicyStatus: () => Promise<Res<typeof channels.appLockAnchorPolicyStatus>>;
    readonly setAnchorPolicy: (
      request: Req<typeof channels.appLockSetAnchorPolicy>,
    ) => Promise<Res<typeof channels.appLockSetAnchorPolicy>>;
    readonly remove: (request: Req<typeof channels.appLockRemove>) => Promise<Res<typeof channels.appLockRemove>>;
    readonly pickRecovery: () => Promise<Res<typeof channels.appLockPickRecovery>>;
    readonly recover: (request: Req<typeof channels.appLockRecover>) => Promise<Res<typeof channels.appLockRecover>>;
    readonly touchIdStatus: () => Promise<Res<typeof channels.appLockTouchIdStatus>>;
    readonly touchIdEnable: (request: Req<typeof channels.appLockTouchIdEnable>) => Promise<Res<typeof channels.appLockTouchIdEnable>>;
    readonly touchIdDisable: () => Promise<Res<typeof channels.appLockTouchIdDisable>>;
    readonly touchIdUnlock: () => Promise<Res<typeof channels.appLockTouchIdUnlock>>;
    readonly onChanged: (listener: (payload: z.output<typeof events.appLockStateChanged.payload>) => void) => () => void;
    readonly onTouchIdChanged: (listener: (payload: z.output<typeof events.appLockTouchIdChanged.payload>) => void) => () => void;
  };
  readonly interop: {
    readonly status: () => Promise<Res<typeof channels.interopStatus>>;
    readonly localStatus: () => Promise<Res<typeof channels.interopLocalStatus>>;
    readonly connectProvider: (
      request: Req<typeof channels.interopProviderConnect>,
    ) => Promise<Res<typeof channels.interopProviderConnect>>;
    readonly disconnectProvider: (
      request: Req<typeof channels.interopProviderDisconnect>,
    ) => Promise<Res<typeof channels.interopProviderDisconnect>>;
    readonly selectPairing: () => Promise<Res<typeof channels.interopPairingSelect>>;
    readonly unlockPairing: (request: Req<typeof channels.interopPairingUnlock>) => Promise<Res<typeof channels.interopPairingUnlock>>;
    readonly refresh: () => Promise<Res<typeof channels.interopRefresh>>;
    readonly start: (request: Req<typeof channels.interopStart>) => Promise<Res<typeof channels.interopStart>>;
    readonly pause: () => Promise<Res<typeof channels.interopPause>>;
    readonly resume: () => Promise<Res<typeof channels.interopResume>>;
    readonly cancel: () => Promise<Res<typeof channels.interopCancel>>;
    readonly retry: () => Promise<Res<typeof channels.interopRetry>>;
    readonly onChanged: (listener: (payload: z.output<typeof events.interopStatusChanged.payload>) => void) => () => void;
    readonly onLocalChanged: (listener: (payload: z.output<typeof events.interopLocalStatusChanged.payload>) => void) => () => void;
  };
  readonly library: {
    readonly repairPhoto: (request: Req<typeof channels.photoRepair>) => Promise<Res<typeof channels.photoRepair>>;
    readonly recoverOriginal: (request: Req<typeof channels.photoRecoverOriginal>) => Promise<Res<typeof channels.photoRecoverOriginal>>;
    readonly page: (request: Req<typeof channels.libraryPage>) => Promise<Res<typeof channels.libraryPage>>;
    readonly photoKeySelection: (
      request: Req<typeof channels.libraryPhotoKeySelection>,
    ) => Promise<Res<typeof channels.libraryPhotoKeySelection>>;
    readonly selectAll: (request: Req<typeof channels.librarySelectAll>) => Promise<Res<typeof channels.librarySelectAll>>;
    readonly selectionRange: (request: Req<typeof channels.librarySelectionRange>) => Promise<Res<typeof channels.librarySelectionRange>>;
    readonly get: (request: Req<typeof channels.libraryGet>) => Promise<Res<typeof channels.libraryGet>>;
    readonly updateMetadata: (request: Req<typeof channels.libraryMetadataUpdate>) => Promise<Res<typeof channels.libraryMetadataUpdate>>;
    readonly metadataSummary: (
      request: Req<typeof channels.libraryMetadataSummary>,
    ) => Promise<Res<typeof channels.libraryMetadataSummary>>;
    readonly manageTag: (request: Req<typeof channels.libraryTagManage>) => Promise<Res<typeof channels.libraryTagManage>>;
    readonly tagSuggestions: (request: Req<typeof channels.libraryTagSuggestions>) => Promise<Res<typeof channels.libraryTagSuggestions>>;
    readonly repairDimensions: (
      request: Req<typeof channels.libraryRepairDimensions>,
    ) => Promise<Res<typeof channels.libraryRepairDimensions>>;
    readonly toggleFavorite: (request: Req<typeof channels.libraryToggleFavorite>) => Promise<Res<typeof channels.libraryToggleFavorite>>;
    readonly toggleFavorites: (
      request: Req<typeof channels.libraryToggleFavorites>,
    ) => Promise<Res<typeof channels.libraryToggleFavorites>>;
    readonly setOriginal: (request: Req<typeof channels.librarySetOriginal>) => Promise<Res<typeof channels.librarySetOriginal>>;
    readonly counts: (request: Req<typeof channels.libraryCounts>) => Promise<Res<typeof channels.libraryCounts>>;
    readonly galleryPolicy: () => Promise<Res<typeof channels.libraryGalleryPolicy>>;
    readonly setGalleryPolicy: (
      request: Req<typeof channels.librarySetGalleryPolicy>,
    ) => Promise<Res<typeof channels.librarySetGalleryPolicy>>;
    readonly stats: () => Promise<Res<typeof channels.libraryStats>>;
    readonly custody: () => Promise<Res<typeof channels.libraryCustody>>;
    readonly albums: () => Promise<Res<typeof channels.libraryAlbums>>;
    readonly facetValues: (request: Req<typeof channels.libraryFacetValues>) => Promise<Res<typeof channels.libraryFacetValues>>;
    readonly delete: (request: Req<typeof channels.libraryDelete>) => Promise<Res<typeof channels.libraryDelete>>;
    readonly restore: (request: Req<typeof channels.libraryRestore>) => Promise<Res<typeof channels.libraryRestore>>;
    readonly purge: (request: Req<typeof channels.libraryPurge>) => Promise<Res<typeof channels.libraryPurge>>;
    readonly originalDeletePreflight: (
      request: Req<typeof channels.libraryOriginalDeletePreflight>,
    ) => Promise<Res<typeof channels.libraryOriginalDeletePreflight>>;
    readonly originalDeleteAuthorize: (
      request: Req<typeof channels.libraryOriginalDeleteAuthorize>,
    ) => Promise<Res<typeof channels.libraryOriginalDeleteAuthorize>>;
    readonly originalDeleteCommit: (
      request: Req<typeof channels.libraryOriginalDeleteCommit>,
    ) => Promise<Res<typeof channels.libraryOriginalDeleteCommit>>;
    readonly originalDeleteCancel: (request: Req<typeof channels.libraryOriginalDeleteCancel>) => Promise<void>;
    readonly onChanged: (listener: (payload: z.output<typeof events.libraryChanged.payload>) => void) => () => void;
    readonly onOriginalClassificationChanged: (listener: (payload: { photoIds: string[] }) => void) => () => void;
    readonly onSyncStateChanged: (
      listener: (payload: { updates: { id: string; syncState: 'local' | 'syncing' | 'synced' | 'offloaded' | 'error' }[] }) => void,
    ) => () => void;
    readonly onStorageChanged: (listener: () => void) => () => void;
    readonly onPendingCountChanged: (listener: (payload: { count: number }) => void) => () => void;
  };
  readonly nativeDrag: {
    readonly status: () => Promise<Res<typeof channels.nativeDragStatus>>;
    readonly start: (request: Req<typeof channels.nativeDragStart>) => Promise<Res<typeof channels.nativeDragStart>>;
    readonly onSession: (listener: (payload: z.output<typeof events.nativeDragSession.payload>) => void) => () => void;
  };
  readonly photoKit: {
    readonly status: () => Promise<Res<typeof channels.photoKitStatus>>;
    readonly reviewImport: () => Promise<Res<typeof channels.photoKitImportReview>>;
    readonly import: (request: Req<typeof channels.photoKitImportRun>) => Promise<Res<typeof channels.photoKitImportRun>>;
    readonly export: (request: Req<typeof channels.photoKitExportRun>) => Promise<Res<typeof channels.photoKitExportRun>>;
    readonly cancel: () => Promise<void>;
    readonly onProgress: (listener: (payload: z.output<typeof events.photoKitProgress.payload>) => void) => () => void;
  };
  readonly fileProvider: {
    readonly status: () => Promise<Res<typeof channels.fileProviderStatus>>;
    readonly enable: (request: Req<typeof channels.fileProviderEnable>) => Promise<Res<typeof channels.fileProviderEnable>>;
    readonly disable: () => Promise<Res<typeof channels.fileProviderDisable>>;
  };
  readonly activity: {
    readonly page: (request: Req<typeof channels.activityPage>) => Promise<Res<typeof channels.activityPage>>;
  };
  readonly history: {
    readonly status: () => Promise<Res<typeof channels.historyStatus>>;
    readonly undo: (request: Req<typeof channels.historyUndo>) => Promise<Res<typeof channels.historyUndo>>;
    readonly redo: (request: Req<typeof channels.historyRedo>) => Promise<Res<typeof channels.historyRedo>>;
  };
  readonly albums: {
    readonly recommendations: (request: Req<typeof channels.albumRecommendations>) => Promise<Res<typeof channels.albumRecommendations>>;
    readonly addRecommendation: (
      request: Req<typeof channels.albumRecommendationAdd>,
    ) => Promise<Res<typeof channels.albumRecommendationAdd>>;
    readonly dismissRecommendation: (
      request: Req<typeof channels.albumRecommendationDismiss>,
    ) => Promise<Res<typeof channels.albumRecommendationDismiss>>;
    readonly undoRecommendation: (
      request: Req<typeof channels.albumRecommendationUndo>,
    ) => Promise<Res<typeof channels.albumRecommendationUndo>>;
    readonly create: (request: Req<typeof channels.albumCreate>) => Promise<Res<typeof channels.albumCreate>>;
    readonly rename: (request: Req<typeof channels.albumRename>) => Promise<Res<typeof channels.albumRename>>;
    readonly delete: (request: Req<typeof channels.albumDelete>) => Promise<Res<typeof channels.albumDelete>>;
    readonly addPhotos: (request: Req<typeof channels.albumAddPhotos>) => Promise<Res<typeof channels.albumAddPhotos>>;
    readonly removePhotos: (request: Req<typeof channels.albumRemovePhotos>) => Promise<Res<typeof channels.albumRemovePhotos>>;
    readonly movePhotos: (request: Req<typeof channels.albumMovePhotos>) => Promise<Res<typeof channels.albumMovePhotos>>;
    readonly reorder: (request: Req<typeof channels.albumReorder>) => Promise<Res<typeof channels.albumReorder>>;
    readonly setVisibility: (request: Req<typeof channels.albumSetVisibility>) => Promise<Res<typeof channels.albumSetVisibility>>;
    readonly move: (request: Req<typeof channels.albumMove>) => Promise<Res<typeof channels.albumMove>>;
    readonly setTags: (request: Req<typeof channels.albumSetTags>) => Promise<Res<typeof channels.albumSetTags>>;
    readonly setPredicate: (request: Req<typeof channels.albumSetPredicate>) => Promise<Res<typeof channels.albumSetPredicate>>;
    readonly duplicate: (request: Req<typeof channels.albumDuplicate>) => Promise<Res<typeof channels.albumDuplicate>>;
  };
  readonly edits: {
    readonly head: (request: Req<typeof channels.photoEditHead>) => Promise<Res<typeof channels.photoEditHead>>;
    readonly save: (request: Req<typeof channels.photoEditSave>) => Promise<Res<typeof channels.photoEditSave>>;
    readonly reset: (request: Req<typeof channels.photoEditReset>) => Promise<Res<typeof channels.photoEditReset>>;
    readonly revert: (request: Req<typeof channels.photoEditRevert>) => Promise<Res<typeof channels.photoEditRevert>>;
  };
  readonly provenance: {
    readonly get: (request: Req<typeof channels.photoProvenance>) => Promise<Res<typeof channels.photoProvenance>>;
    readonly refresh: (request: Req<typeof channels.photoProvenanceRefresh>) => Promise<Res<typeof channels.photoProvenanceRefresh>>;
  };
  /** Variants over one original asset (#496, ADR-0031 §1 + §3). */
  readonly variants: {
    readonly duplicate: (request: Req<typeof channels.photoDuplicate>) => Promise<Res<typeof channels.photoDuplicate>>;
    readonly family: (request: Req<typeof channels.photoVariants>) => Promise<Res<typeof channels.photoVariants>>;
    readonly promote: (request: Req<typeof channels.photoPromoteVariant>) => Promise<Res<typeof channels.photoPromoteVariant>>;
  };
  /** Inspector histogram (#498): bins over the photo's own mid derivative. */
  readonly histogram: {
    readonly get: (request: Req<typeof channels.photoHistogram>) => Promise<Res<typeof channels.photoHistogram>>;
  };
  /** Perceptual duplicate review (#650): suggestions over the photos' own previews. */
  readonly duplicates: {
    readonly review: () => Promise<Res<typeof channels.duplicatesReview>>;
    readonly rescan: () => Promise<Res<typeof channels.duplicatesRescan>>;
    readonly onChanged: (listener: (payload: z.output<typeof events.duplicatesChanged.payload>) => void) => () => void;
  };
  readonly boards: {
    readonly list: () => Promise<Res<typeof channels.boardList>>;
    readonly get: (request: Req<typeof channels.boardGet>) => Promise<Res<typeof channels.boardGet>>;
    readonly save: (request: Req<typeof channels.boardSave>) => Promise<Res<typeof channels.boardSave>>;
    readonly delete: (request: Req<typeof channels.boardDelete>) => Promise<Res<typeof channels.boardDelete>>;
    readonly onReload: (listener: (payload: z.output<typeof events.boardsReload.payload>) => void) => () => void;
  };
  readonly protectedAlbums: {
    readonly list: () => Promise<Res<typeof channels.protectedAlbumsList>>;
    readonly protect: (request: Req<typeof channels.protectedAlbumProtect>) => Promise<Res<typeof channels.protectedAlbumProtect>>;
    readonly unprotect: (request: Req<typeof channels.protectedAlbumUnprotect>) => Promise<Res<typeof channels.protectedAlbumUnprotect>>;
    readonly changePassword: (
      request: Req<typeof channels.protectedAlbumChangePassword>,
    ) => Promise<Res<typeof channels.protectedAlbumChangePassword>>;
    readonly pickRecovery: () => Promise<Res<typeof channels.protectedAlbumPickRecovery>>;
    readonly recover: (request: Req<typeof channels.protectedAlbumRecover>) => Promise<Res<typeof channels.protectedAlbumRecover>>;
    readonly cancelWorkflow: () => Promise<Res<typeof channels.protectedAlbumCancelWorkflow>>;
    readonly unlock: (request: Req<typeof channels.protectedAlbumUnlock>) => Promise<Res<typeof channels.protectedAlbumUnlock>>;
    readonly relock: (request: Req<typeof channels.protectedAlbumRelock>) => Promise<Res<typeof channels.protectedAlbumRelock>>;
    readonly summary: (request: Req<typeof channels.protectedAlbumSummary>) => Promise<Res<typeof channels.protectedAlbumSummary>>;
    readonly page: (request: Req<typeof channels.protectedAlbumPage>) => Promise<Res<typeof channels.protectedAlbumPage>>;
    readonly get: (request: Req<typeof channels.protectedAlbumGet>) => Promise<Res<typeof channels.protectedAlbumGet>>;
    readonly toggleFavorite: (
      request: Req<typeof channels.protectedAlbumToggleFavorite>,
    ) => Promise<Res<typeof channels.protectedAlbumToggleFavorite>>;
    readonly delete: (request: Req<typeof channels.protectedAlbumDelete>) => Promise<Res<typeof channels.protectedAlbumDelete>>;
    readonly restore: (request: Req<typeof channels.protectedAlbumRestore>) => Promise<Res<typeof channels.protectedAlbumRestore>>;
    readonly pickExportDestination: (
      request: Req<typeof channels.protectedAlbumExportPickDestination>,
    ) => Promise<Res<typeof channels.protectedAlbumExportPickDestination>>;
    readonly revokeExportDestination: (
      request: Req<typeof channels.protectedAlbumExportRevokeDestination>,
    ) => Promise<Res<typeof channels.protectedAlbumExportRevokeDestination>>;
    readonly export: (request: Req<typeof channels.protectedAlbumExportRun>) => Promise<Res<typeof channels.protectedAlbumExportRun>>;
    readonly cancelExport: () => Promise<Res<typeof channels.protectedAlbumExportCancel>>;
    readonly onChanged: (listener: () => void) => () => void;
    readonly onProgress: (listener: (payload: z.output<typeof events.protectedWorkflowProgress.payload>) => void) => () => void;
  };
  /** Backup coverage (#506, ADR-0033): keep on this device only / back up again. */
  readonly coverage: {
    readonly preflight: (request: Req<typeof channels.coveragePreflight>) => Promise<Res<typeof channels.coveragePreflight>>;
    readonly exclude: (request: Req<typeof channels.coverageExclude>) => Promise<Res<typeof channels.coverageExclude>>;
    readonly include: (request: Req<typeof channels.coverageInclude>) => Promise<Res<typeof channels.coverageInclude>>;
  };
  readonly backup: {
    readonly run: (request: Req<typeof channels.backupRun>) => Promise<Res<typeof channels.backupRun>>;
    readonly onProgress: (listener: (payload: z.output<typeof events.backupProgress.payload>) => void) => () => void;
    readonly onCompleted: (listener: (payload: z.output<typeof events.backupCompleted.payload>) => void) => () => void;
    readonly offloadPreflight: (
      request: Req<typeof channels.backupOffloadPreflight>,
    ) => Promise<Res<typeof channels.backupOffloadPreflight>>;
    readonly offload: (request: Req<typeof channels.backupOffload>) => Promise<Res<typeof channels.backupOffload>>;
    readonly rehydrate: (request: Req<typeof channels.backupRehydrate>) => Promise<Res<typeof channels.backupRehydrate>>;
    readonly keepDownloaded: (request: Req<typeof channels.backupKeepDownloaded>) => Promise<Res<typeof channels.backupKeepDownloaded>>;
    readonly releaseEphemeral: (
      request: Req<typeof channels.backupReleaseEphemeral>,
    ) => Promise<Res<typeof channels.backupReleaseEphemeral>>;
    readonly ephemeralStatus: (request: Req<typeof channels.backupEphemeralStatus>) => Promise<Res<typeof channels.backupEphemeralStatus>>;
    readonly photoCustodyStatus: (
      request: Req<typeof channels.backupPhotoCustodyStatus>,
    ) => Promise<Res<typeof channels.backupPhotoCustodyStatus>>;
    readonly prepareEphemeral: (
      request: Req<typeof channels.backupPrepareEphemeral>,
    ) => Promise<Res<typeof channels.backupPrepareEphemeral>>;
    readonly onEphemeralState: (listener: (payload: z.output<typeof events.ephemeralOriginalState.payload>) => void) => () => void;
    readonly restoreOriginals: (
      request: Req<typeof channels.backupRestoreOriginals>,
    ) => Promise<Res<typeof channels.backupRestoreOriginals>>;
    readonly providers: () => Promise<Res<typeof channels.backupProviders>>;
    readonly providerStatus: (request: Req<typeof channels.backupProviderStatus>) => Promise<Res<typeof channels.backupProviderStatus>>;
    readonly providerStorage: (request: Req<typeof channels.backupProviderStorage>) => Promise<Res<typeof channels.backupProviderStorage>>;
    readonly connect: (request: Req<typeof channels.backupConnect>) => Promise<Res<typeof channels.backupConnect>>;
    readonly disconnectPreflight: (
      request: Req<typeof channels.backupDisconnectPreflight>,
    ) => Promise<Res<typeof channels.backupDisconnectPreflight>>;
    readonly disconnect: (request: Req<typeof channels.backupDisconnect>) => Promise<Res<typeof channels.backupDisconnect>>;
    readonly removeAuthorizationAnyway: (
      request: Req<typeof channels.backupRemoveAuthorizationAnyway>,
    ) => Promise<Res<typeof channels.backupRemoveAuthorizationAnyway>>;
    readonly openCapacitySettings: (
      request: Req<typeof channels.backupOpenCapacitySettings>,
    ) => Promise<Res<typeof channels.backupOpenCapacitySettings>>;
  };
  readonly export: {
    readonly pickDestination: (request: Req<typeof channels.exportPickDestination>) => Promise<Res<typeof channels.exportPickDestination>>;
    readonly cancelDrivePicker: (
      request: Req<typeof channels.exportCancelDrivePicker>,
    ) => Promise<Res<typeof channels.exportCancelDrivePicker>>;
    readonly acknowledgeDrive: (
      request: Req<typeof channels.exportAcknowledgeDrive>,
    ) => Promise<Res<typeof channels.exportAcknowledgeDrive>>;
    readonly discardDrive: (request: Req<typeof channels.exportDiscardDrive>) => Promise<Res<typeof channels.exportDiscardDrive>>;
    readonly driveStatus: (request: Req<typeof channels.exportDriveStatus>) => Promise<Res<typeof channels.exportDriveStatus>>;
    readonly revokeDestination: (
      request: Req<typeof channels.exportRevokeDestination>,
    ) => Promise<Res<typeof channels.exportRevokeDestination>>;
    readonly run: (request: Req<typeof channels.exportRun>) => Promise<Res<typeof channels.exportRun>>;
    readonly runAll: (request: Req<typeof channels.exportRunAll>) => Promise<Res<typeof channels.exportRunAll>>;
    readonly runBoard: (request: Req<typeof channels.exportRunBoard>) => Promise<Res<typeof channels.exportRunBoard>>;
    readonly cancel: (request: Req<typeof channels.exportCancel>) => Promise<Res<typeof channels.exportCancel>>;
    readonly preflight: (request: Req<typeof channels.exportPreflight>) => Promise<Res<typeof channels.exportPreflight>>;
    readonly onProgress: (listener: (payload: z.output<typeof events.exportProgress.payload>) => void) => () => void;
  };
  readonly portable: {
    readonly keys: () => Promise<Res<typeof channels.portableKeys>>;
    readonly remember: (request: Req<typeof channels.portableRemember>) => Promise<Res<typeof channels.portableRemember>>;
    readonly forget: (request: Req<typeof channels.portableForget>) => Promise<Res<typeof channels.portableForget>>;
    readonly open: (request: Req<typeof channels.portableOpen>) => Promise<Res<typeof channels.portableOpen>>;
    readonly cancel: () => Promise<Res<typeof channels.portableCancel>>;
  };
  readonly keys: {
    readonly status: () => Promise<Res<typeof channels.keysStatus>>;
    readonly export: (request: Req<typeof channels.keysExport>) => Promise<Res<typeof channels.keysExport>>;
    readonly pickFile: () => Promise<Res<typeof channels.keysPickFile>>;
    readonly import: (request: Req<typeof channels.keysImport>) => Promise<Res<typeof channels.keysImport>>;
  };
  /** The keyring registry (#517, ADR-0032 §2). */
  readonly keyMigration: {
    readonly preflight: (
      request: Req<typeof channels.heldKeyMigrationPreflight>,
    ) => Promise<Res<typeof channels.heldKeyMigrationPreflight>>;
    readonly start: (request: Req<typeof channels.heldKeyMigrationStart>) => Promise<Res<typeof channels.heldKeyMigrationStart>>;
    readonly status: () => Promise<Res<typeof channels.heldKeyMigrationStatus>>;
    readonly cancel: () => Promise<Res<typeof channels.heldKeyMigrationCancel>>;
    readonly onProgress: (listener: (payload: z.output<typeof events.heldKeyMigrationProgress.payload>) => void) => () => void;
  };
  readonly keyring: {
    readonly list: () => Promise<Res<typeof channels.keyringList>>;
    readonly export: (request: Req<typeof channels.keyringExport>) => Promise<Res<typeof channels.keyringExport>>;
    readonly pickFile: () => Promise<Res<typeof channels.keyringPickFile>>;
    readonly import: (request: Req<typeof channels.keyringImport>) => Promise<Res<typeof channels.keyringImport>>;
    readonly removePreflight: (
      request: Req<typeof channels.keyringRemovePreflight>,
    ) => Promise<Res<typeof channels.keyringRemovePreflight>>;
    readonly remove: (request: Req<typeof channels.keyringRemove>) => Promise<Res<typeof channels.keyringRemove>>;
    readonly setLabel: (request: Req<typeof channels.keyringSetLabel>) => Promise<Res<typeof channels.keyringSetLabel>>;
  };
  /** Disclosure classes (#509, ADR-0032 §6). */
  readonly disclosure: {
    readonly policy: () => Promise<Res<typeof channels.disclosurePolicy>>;
    readonly setField: (request: Req<typeof channels.disclosureSetField>) => Promise<Res<typeof channels.disclosureSetField>>;
    readonly overrides: (request: Req<typeof channels.disclosureOverrides>) => Promise<Res<typeof channels.disclosureOverrides>>;
    readonly setOverride: (request: Req<typeof channels.disclosureSetOverride>) => Promise<Res<typeof channels.disclosureSetOverride>>;
    readonly preview: (request: Req<typeof channels.disclosurePreview>) => Promise<Res<typeof channels.disclosurePreview>>;
  };
  readonly restore: {
    readonly profileStatus: () => Promise<Res<typeof channels.restoreProfileStatus>>;
    readonly pickKey: () => Promise<Res<typeof channels.restorePickKey>>;
    readonly discover: (request: Req<typeof channels.restoreDiscover>) => Promise<Res<typeof channels.restoreDiscover>>;
    readonly run: (request: Req<typeof channels.restoreRun>) => Promise<Res<typeof channels.restoreRun>>;
    readonly verify: (request: Req<typeof channels.restoreVerify>) => Promise<Res<typeof channels.restoreVerify>>;
    readonly trash: (request: Req<typeof channels.restoreTrash>) => Promise<Res<typeof channels.restoreTrash>>;
    readonly exportCsv: (request: Req<typeof channels.restoreExportCsv>) => Promise<Res<typeof channels.restoreExportCsv>>;
    readonly exportCorrupt: (request: Req<typeof channels.restoreExportCorrupt>) => Promise<Res<typeof channels.restoreExportCorrupt>>;
    readonly cancel: (request: Req<typeof channels.restoreCancel>) => Promise<Res<typeof channels.restoreCancel>>;
    readonly status: () => Promise<Res<typeof channels.restoreStatus>>;
    readonly onProgress: (listener: (payload: z.output<typeof events.restoreProgress.payload>) => void) => () => void;
    readonly onStatusChanged: (listener: (payload: z.output<typeof events.restoreStatusChanged.payload>) => void) => () => void;
  };
  readonly settings: {
    readonly get: () => Promise<Res<typeof channels.settingsGet>>;
    readonly set: (request: Req<typeof channels.settingsSet>) => Promise<Res<typeof channels.settingsSet>>;
    readonly onChanged: (listener: (payload: z.output<typeof events.settingsChanged.payload>) => void) => () => void;
  };
  readonly themes: {
    readonly list: () => Promise<Res<typeof themeChannels.themeList>>;
    readonly pickImport: () => Promise<Res<typeof themeChannels.themePickImport>>;
    readonly importPath: (request: Req<typeof themeChannels.themeImportPath>) => Promise<Res<typeof themeChannels.themeImportPath>>;
    readonly exportTemplate: (
      request: Req<typeof themeChannels.themeExportTemplate>,
    ) => Promise<Res<typeof themeChannels.themeExportTemplate>>;
    readonly active: () => Promise<Res<typeof themeChannels.themeActive>>;
    readonly preview: (request: Req<typeof themeChannels.themePreview>) => Promise<Res<typeof themeChannels.themePreview>>;
    readonly previewHealthy: (
      request: Req<typeof themeChannels.themePreviewHealthy>,
    ) => Promise<Res<typeof themeChannels.themePreviewHealthy>>;
    readonly confirm: (request: Req<typeof themeChannels.themeConfirm>) => Promise<Res<typeof themeChannels.themeConfirm>>;
    readonly cancel: (request: Req<typeof themeChannels.themeCancel>) => Promise<Res<typeof themeChannels.themeCancel>>;
    readonly remove: (request: Req<typeof themeChannels.themeRemove>) => Promise<Res<typeof themeChannels.themeRemove>>;
    readonly reset: () => Promise<Res<typeof themeChannels.themeReset>>;
  };
  readonly embedding: {
    readonly status: () => Promise<Res<typeof channels.embeddingStatus>>;
    readonly enable: () => Promise<Res<typeof channels.embeddingEnable>>;
    readonly disable: () => Promise<Res<typeof channels.embeddingDisable>>;
    readonly pause: () => Promise<Res<typeof channels.embeddingPause>>;
    readonly resume: () => Promise<Res<typeof channels.embeddingResume>>;
    readonly onChanged: (listener: (payload: z.output<typeof events.embeddingStatusChanged.payload>) => void) => () => void;
  };
  readonly diagnostics: {
    readonly list: () => Promise<Res<typeof channels.diagnosticsList>>;
    readonly delete: (request: Req<typeof channels.diagnosticsDelete>) => Promise<Res<typeof channels.diagnosticsDelete>>;
    readonly purge: () => Promise<Res<typeof channels.diagnosticsPurge>>;
    readonly export: (request: Req<typeof channels.diagnosticsExport>) => Promise<Res<typeof channels.diagnosticsExport>>;
  };
  // Opt-in LLM assistant provider custody (ADR-0018 §7, #393). estimate/ask/spend
  // and the llm:inflight subscriber arrive with the Q&A slice.
  readonly llm: {
    readonly providers: () => Promise<Res<typeof llmChannels.llmProviders>>;
    readonly connect: (request: Req<typeof llmChannels.llmConnect>) => Promise<Res<typeof llmChannels.llmConnect>>;
    readonly disconnect: (request: Req<typeof llmChannels.llmDisconnect>) => Promise<Res<typeof llmChannels.llmDisconnect>>;
  };
  readonly libraries: {
    readonly list: () => Promise<Res<typeof channels.libraryRegistryList>>;
    readonly listRemote: () => Promise<Res<typeof channels.cloudLibraryList>>;
    readonly syncRemote: (request: Req<typeof channels.cloudLibrarySync>) => Promise<Res<typeof channels.cloudLibrarySync>>;
    readonly cancelRemoteSync: (request: Req<typeof channels.cloudLibraryCancel>) => Promise<Res<typeof channels.cloudLibraryCancel>>;
    readonly onRemoteSyncProgress: (listener: (payload: z.output<typeof events.cloudLibraryProgress.payload>) => void) => () => void;
    readonly create: (request: Req<typeof channels.libraryRegistryCreate>) => Promise<Res<typeof channels.libraryRegistryCreate>>;
    readonly open: (request: Req<typeof channels.libraryRegistryOpen>) => Promise<Res<typeof channels.libraryRegistryOpen>>;
    readonly remove: (request: Req<typeof channels.libraryRegistryRemove>) => Promise<Res<typeof channels.libraryRegistryRemove>>;
    readonly current: () => Promise<Res<typeof channels.libraryRegistryCurrent>>;
    readonly setDisplayName: (
      request: Req<typeof channels.libraryRegistrySetDisplayName>,
    ) => Promise<Res<typeof channels.libraryRegistrySetDisplayName>>;
    readonly resetDisplayName: (
      request: Req<typeof channels.libraryRegistryResetDisplayName>,
    ) => Promise<Res<typeof channels.libraryRegistryResetDisplayName>>;
    readonly add: (request: Req<typeof channels.libraryRegistryAdd>) => Promise<Res<typeof channels.libraryRegistryAdd>>;
    readonly pickLocation: () => Promise<Res<typeof channels.libraryRegistryPickLocation>>;
    readonly pickCreateLocation: () => Promise<Res<typeof channels.libraryRegistryPickCreateLocation>>;
    // Relocation (#483, ADR-0022)
    readonly pickMoveDestination: () => Promise<Res<typeof channels.libraryRelocationPickDestination>>;
    readonly revokeMoveDestination: (
      request: Req<typeof channels.libraryRelocationRevokeDestination>,
    ) => Promise<Res<typeof channels.libraryRelocationRevokeDestination>>;
    readonly move: (request: Req<typeof channels.libraryRelocationMove>) => Promise<Res<typeof channels.libraryRelocationMove>>;
    readonly renameFolder: (request: Req<typeof channels.libraryRelocationRename>) => Promise<Res<typeof channels.libraryRelocationRename>>;
    readonly probeMove: (
      request: Req<typeof channels.libraryRelocationPreflight>,
    ) => Promise<Res<typeof channels.libraryRelocationPreflight>>;
    readonly cancelMove: (request: Req<typeof channels.libraryRelocationCancel>) => Promise<Res<typeof channels.libraryRelocationCancel>>;
    readonly resumeMove: (request: Req<typeof channels.libraryRelocationResume>) => Promise<Res<typeof channels.libraryRelocationResume>>;
    readonly discardMove: (
      request: Req<typeof channels.libraryRelocationDiscard>,
    ) => Promise<Res<typeof channels.libraryRelocationDiscard>>;
    readonly finishMoveCleanup: (
      request: Req<typeof channels.libraryRelocationFinishCleanup>,
    ) => Promise<Res<typeof channels.libraryRelocationFinishCleanup>>;
    readonly pendingMoves: () => Promise<Res<typeof channels.libraryRelocationPending>>;
    readonly onMoveProgress: (listener: (payload: z.output<typeof events.relocationProgress.payload>) => void) => () => void;
  };
  readonly import: {
    readonly listSources: () => Promise<Res<typeof channels.importListSources>>;
    readonly scanSource: (request: Req<typeof channels.importScanSource>) => Promise<Res<typeof channels.importScanSource>>;
    readonly pickFolder: () => Promise<Res<typeof channels.importPickFolder>>;
    readonly scanFiles: (request: Req<typeof channels.importScanFiles>) => Promise<Res<typeof channels.importScanFiles>>;
    readonly pickGoogleDrive: () => Promise<Res<typeof channels.importGoogleDrivePick>>;
    readonly cancelGoogleDrivePick: () => Promise<Res<typeof channels.importGoogleDriveCancelPick>>;
    readonly runGoogleDrive: (request: Req<typeof channels.importGoogleDriveRun>) => Promise<Res<typeof channels.importGoogleDriveRun>>;
    readonly discardGoogleDrive: (
      request: Req<typeof channels.importGoogleDriveDiscard>,
    ) => Promise<Res<typeof channels.importGoogleDriveDiscard>>;
    readonly externalReady: () => Promise<void>;
    readonly onExternalPaths: (listener: (payload: z.output<typeof events.importExternalPaths.payload>) => void) => () => void;
    /** Sandboxed renderers can't read File.path — the preload maps a
     * DataTransfer File to its filesystem path (webUtils) for drops (#237). */
    readonly pathForFile: (file: File) => string;
    readonly run: (request: Req<typeof channels.importRun>) => Promise<Res<typeof channels.importRun>>;
    readonly cancel: (request: Req<typeof channels.importCancel>) => Promise<Res<typeof channels.importCancel>>;
    readonly onScanProgress: (listener: (payload: z.output<typeof events.scanProgress.payload>) => void) => () => void;
    readonly onStageProgress: (listener: (payload: z.output<typeof events.importStageProgress.payload>) => void) => () => void;
    readonly onCopyProgress: (listener: (payload: z.output<typeof events.importCopyProgress.payload>) => void) => () => void;
    readonly onThumbProgress: (listener: (payload: z.output<typeof events.importThumbProgress.payload>) => void) => () => void;
  };
}
