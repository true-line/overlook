import { contextBridge, ipcRenderer, webUtils } from 'electron';

import type { OverlookApi } from '../shared/ipc/api.js';
import { channels, events } from '../shared/ipc/channels.js';
import { llmChannels } from '../shared/ipc/llm-channels.js';
import { createInvoker, createSubscriber, type SubscribeTransport } from '../shared/ipc/registry.js';

// contextBridge is the only thing that belongs in this process. The renderer
// never sees ipcRenderer — only the typed, schema-validated surface below.

const invokeTransport = (channelName: string, request: unknown): Promise<unknown> => ipcRenderer.invoke(channelName, request);

const subscribeTransport: SubscribeTransport = (eventName, listener) => {
  const wrapped = (_event: Electron.IpcRendererEvent, payload: unknown): void => {
    listener(payload);
  };
  ipcRenderer.on(eventName, wrapped);
  return () => {
    ipcRenderer.removeListener(eventName, wrapped);
  };
};

const getPlatform = createInvoker(channels.getPlatform, invokeTransport);
const getLocale = createInvoker(channels.getLocale, invokeTransport);
const clipboardWrite = createInvoker(channels.clipboardWrite, invokeTransport);
const minimizeWindow = createInvoker(channels.windowMinimize, invokeTransport);
const toggleMaximizeWindow = createInvoker(channels.windowToggleMaximize, invokeTransport);
const closeWindow = createInvoker(channels.windowClose, invokeTransport);
const inspectorWindowOpen = createInvoker(channels.inspectorWindowOpen, invokeTransport);
const inspectorWindowUpdate = createInvoker(channels.inspectorWindowUpdate, invokeTransport);
const inspectorWindowClose = createInvoker(channels.inspectorWindowClose, invokeTransport);
const inspectorWindowStep = createInvoker(channels.inspectorWindowStep, invokeTransport);
const inspectorWindowSnapshot = createInvoker(channels.inspectorWindowSnapshot, invokeTransport);
const commandRendererReady = createInvoker(channels.commandRendererReady, invokeTransport);
const commandContextUpdate = createInvoker(channels.commandContextUpdate, invokeTransport);
const helpOpen = createInvoker(channels.helpOpen, invokeTransport);

const libraryStats = createInvoker(channels.libraryStats, invokeTransport);
const libraryCustody = createInvoker(channels.libraryCustody, invokeTransport);
const libraryGalleryPolicy = createInvoker(channels.libraryGalleryPolicy, invokeTransport);
const nativeDragStatus = createInvoker(channels.nativeDragStatus, invokeTransport);
const photoKitStatus = createInvoker(channels.photoKitStatus, invokeTransport);
const photoKitImportReview = createInvoker(channels.photoKitImportReview, invokeTransport);
const photoKitCancel = createInvoker(channels.photoKitCancel, invokeTransport);
const fileProviderStatus = createInvoker(channels.fileProviderStatus, invokeTransport);
const fileProviderDisable = createInvoker(channels.fileProviderDisable, invokeTransport);
const settingsGet = createInvoker(channels.settingsGet, invokeTransport);
const themeList = createInvoker(channels.themeList, invokeTransport);
const themePickImport = createInvoker(channels.themePickImport, invokeTransport);
const themeActive = createInvoker(channels.themeActive, invokeTransport);
const embeddingStatus = createInvoker(channels.embeddingStatus, invokeTransport);
const embeddingEnable = createInvoker(channels.embeddingEnable, invokeTransport);
const embeddingDisable = createInvoker(channels.embeddingDisable, invokeTransport);
const embeddingPause = createInvoker(channels.embeddingPause, invokeTransport);
const embeddingResume = createInvoker(channels.embeddingResume, invokeTransport);
const diagnosticsList = createInvoker(channels.diagnosticsList, invokeTransport);
const diagnosticsPurge = createInvoker(channels.diagnosticsPurge, invokeTransport);
const llmProviders = createInvoker(llmChannels.llmProviders, invokeTransport);
const libraryRegistryList = createInvoker(channels.libraryRegistryList, invokeTransport);
const libraryRegistryCurrent = createInvoker(channels.libraryRegistryCurrent, invokeTransport);
const libraryRegistryPickLocation = createInvoker(channels.libraryRegistryPickLocation, invokeTransport);
const libraryRegistryPickCreateLocation = createInvoker(channels.libraryRegistryPickCreateLocation, invokeTransport);
const libraryRelocationPickDestination = createInvoker(channels.libraryRelocationPickDestination, invokeTransport);
const libraryRelocationPending = createInvoker(channels.libraryRelocationPending, invokeTransport);
const backupProviders = createInvoker(channels.backupProviders, invokeTransport);
const backupProviderStatus = createInvoker(channels.backupProviderStatus, invokeTransport);
const backupProviderStorage = createInvoker(channels.backupProviderStorage, invokeTransport);
const backupConnect = createInvoker(channels.backupConnect, invokeTransport);
const backupDisconnectPreflight = createInvoker(channels.backupDisconnectPreflight, invokeTransport);
const backupDisconnect = createInvoker(channels.backupDisconnect, invokeTransport);
const backupOpenCapacitySettings = createInvoker(channels.backupOpenCapacitySettings, invokeTransport);
const libraryAlbums = createInvoker(channels.libraryAlbums, invokeTransport);
const boardList = createInvoker(channels.boardList, invokeTransport);
const historyStatus = createInvoker(channels.historyStatus, invokeTransport);
const protectedAlbumsList = createInvoker(channels.protectedAlbumsList, invokeTransport);
const protectedAlbumPickRecovery = createInvoker(channels.protectedAlbumPickRecovery, invokeTransport);
const protectedAlbumCancelWorkflow = createInvoker(channels.protectedAlbumCancelWorkflow, invokeTransport);
const protectedAlbumExportPickDestination = createInvoker(channels.protectedAlbumExportPickDestination, invokeTransport);
const protectedAlbumExportCancel = createInvoker(channels.protectedAlbumExportCancel, invokeTransport);
const importListSources = createInvoker(channels.importListSources, invokeTransport);
const importPickFolder = createInvoker(channels.importPickFolder, invokeTransport);
const importGoogleDrivePick = createInvoker(channels.importGoogleDrivePick, invokeTransport);
const importGoogleDriveCancelPick = createInvoker(channels.importGoogleDriveCancelPick, invokeTransport);
const importExternalReady = createInvoker(channels.importExternalReady, invokeTransport);
const keysStatus = createInvoker(channels.keysStatus, invokeTransport);
const keysPickFile = createInvoker(channels.keysPickFile, invokeTransport);
const restoreProfileStatus = createInvoker(channels.restoreProfileStatus, invokeTransport);
const restorePickKey = createInvoker(channels.restorePickKey, invokeTransport);
const restoreStatus = createInvoker(channels.restoreStatus, invokeTransport);
const appLockStatus = createInvoker(channels.appLockStatus, invokeTransport);
const appLockNow = createInvoker(channels.appLockNow, invokeTransport);
const appLockPickRecovery = createInvoker(channels.appLockPickRecovery, invokeTransport);
const appLockTouchIdStatus = createInvoker(channels.appLockTouchIdStatus, invokeTransport);
const appLockTouchIdDisable = createInvoker(channels.appLockTouchIdDisable, invokeTransport);
const appLockTouchIdUnlock = createInvoker(channels.appLockTouchIdUnlock, invokeTransport);
const appLockAnchorPolicyStatus = createInvoker(channels.appLockAnchorPolicyStatus, invokeTransport);
const interopStatus = createInvoker(channels.interopStatus, invokeTransport);
const interopPairingSelect = createInvoker(channels.interopPairingSelect, invokeTransport);
const interopRefresh = createInvoker(channels.interopRefresh, invokeTransport);
const interopPause = createInvoker(channels.interopPause, invokeTransport);
const interopResume = createInvoker(channels.interopResume, invokeTransport);
const interopCancel = createInvoker(channels.interopCancel, invokeTransport);
const interopRetry = createInvoker(channels.interopRetry, invokeTransport);

const overlook: OverlookApi = {
  ping: createInvoker(channels.ping, invokeTransport),
  onFocusChanged: createSubscriber(events.focusChanged, subscribeTransport),
  commands: Object.freeze({
    ready: async (context) => {
      await commandRendererReady(context);
    },
    updateContext: async (context) => {
      await commandContextUpdate(context);
    },
    onInvoked: createSubscriber(events.commandInvoked, subscribeTransport),
  }),
  help: Object.freeze({
    open: async () => {
      await helpOpen({});
    },
  }),
  clipboard: Object.freeze({
    writeText: async (text) => {
      await clipboardWrite({ text });
    },
  }),
  inspectorWindow: Object.freeze({
    open: async (request) => {
      await inspectorWindowOpen(request);
    },
    update: async (request) => {
      await inspectorWindowUpdate(request);
    },
    close: async () => {
      await inspectorWindowClose({});
    },
    step: async (delta) => {
      await inspectorWindowStep({ delta });
    },
    snapshot: async () => inspectorWindowSnapshot({}),
    onChanged: createSubscriber(events.inspectorWindowChanged, subscribeTransport),
    onClosed: (listener) => createSubscriber(events.inspectorWindowClosed, subscribeTransport)(listener),
    onStepRequested: (listener) =>
      createSubscriber(events.inspectorWindowStepRequested, subscribeTransport)(({ delta }) => listener(delta)),
  }),
  appLock: Object.freeze({
    status: async () => appLockStatus({}),
    unlock: createInvoker(channels.appLockUnlock, invokeTransport),
    configure: createInvoker(channels.appLockConfigure, invokeTransport),
    lockNow: async () => appLockNow({}),
    changePassword: createInvoker(channels.appLockChangePassword, invokeTransport),
    anchorPolicyStatus: async () => appLockAnchorPolicyStatus({}),
    setAnchorPolicy: createInvoker(channels.appLockSetAnchorPolicy, invokeTransport),
    remove: createInvoker(channels.appLockRemove, invokeTransport),
    pickRecovery: async () => appLockPickRecovery({}),
    recover: createInvoker(channels.appLockRecover, invokeTransport),
    touchIdStatus: async () => appLockTouchIdStatus({}),
    touchIdEnable: createInvoker(channels.appLockTouchIdEnable, invokeTransport),
    touchIdDisable: async () => appLockTouchIdDisable({}),
    touchIdUnlock: async () => appLockTouchIdUnlock({}),
    onChanged: createSubscriber(events.appLockStateChanged, subscribeTransport),
    onTouchIdChanged: createSubscriber(events.appLockTouchIdChanged, subscribeTransport),
  }),
  interop: Object.freeze({
    status: async () => interopStatus({}),
    localStatus: async () => createInvoker(channels.interopLocalStatus, invokeTransport)({}),
    connectProvider: createInvoker(channels.interopProviderConnect, invokeTransport),
    disconnectProvider: createInvoker(channels.interopProviderDisconnect, invokeTransport),
    selectPairing: async () => interopPairingSelect({}),
    unlockPairing: createInvoker(channels.interopPairingUnlock, invokeTransport),
    refresh: async () => interopRefresh({}),
    start: createInvoker(channels.interopStart, invokeTransport),
    pause: async () => interopPause({}),
    resume: async () => interopResume({}),
    cancel: async () => interopCancel({}),
    retry: async () => interopRetry({}),
    onChanged: createSubscriber(events.interopStatusChanged, subscribeTransport),
    onLocalChanged: createSubscriber(events.interopLocalStatusChanged, subscribeTransport),
  }),
  library: Object.freeze({
    repairPhoto: createInvoker(channels.photoRepair, invokeTransport),
    recoverOriginal: createInvoker(channels.photoRecoverOriginal, invokeTransport),
    page: createInvoker(channels.libraryPage, invokeTransport),
    photoKeySelection: createInvoker(channels.libraryPhotoKeySelection, invokeTransport),
    selectAll: createInvoker(channels.librarySelectAll, invokeTransport),
    selectionRange: createInvoker(channels.librarySelectionRange, invokeTransport),
    get: createInvoker(channels.libraryGet, invokeTransport),
    updateMetadata: createInvoker(channels.libraryMetadataUpdate, invokeTransport),
    metadataSummary: createInvoker(channels.libraryMetadataSummary, invokeTransport),
    manageTag: createInvoker(channels.libraryTagManage, invokeTransport),
    tagSuggestions: createInvoker(channels.libraryTagSuggestions, invokeTransport),
    repairDimensions: createInvoker(channels.libraryRepairDimensions, invokeTransport),
    toggleFavorite: createInvoker(channels.libraryToggleFavorite, invokeTransport),
    toggleFavorites: createInvoker(channels.libraryToggleFavorites, invokeTransport),
    setOriginal: createInvoker(channels.librarySetOriginal, invokeTransport),
    counts: createInvoker(channels.libraryCounts, invokeTransport),
    galleryPolicy: async () => libraryGalleryPolicy({}),
    setGalleryPolicy: createInvoker(channels.librarySetGalleryPolicy, invokeTransport),
    stats: async () => libraryStats({}),
    custody: async () => libraryCustody({}),
    albums: async () => libraryAlbums({}),
    facetValues: createInvoker(channels.libraryFacetValues, invokeTransport),
    delete: createInvoker(channels.libraryDelete, invokeTransport),
    restore: createInvoker(channels.libraryRestore, invokeTransport),
    purge: createInvoker(channels.libraryPurge, invokeTransport),
    originalDeletePreflight: createInvoker(channels.libraryOriginalDeletePreflight, invokeTransport),
    originalDeleteAuthorize: createInvoker(channels.libraryOriginalDeleteAuthorize, invokeTransport),
    originalDeleteCommit: createInvoker(channels.libraryOriginalDeleteCommit, invokeTransport),
    originalDeleteCancel: async (request) => {
      await createInvoker(channels.libraryOriginalDeleteCancel, invokeTransport)(request);
    },
    onChanged: createSubscriber(events.libraryChanged, subscribeTransport),
    onOriginalClassificationChanged: createSubscriber(events.originalClassificationChanged, subscribeTransport),
    onSyncStateChanged: createSubscriber(events.photoSyncStateChanged, subscribeTransport),
    onStorageChanged: createSubscriber(events.storageChanged, subscribeTransport),
    onPendingCountChanged: createSubscriber(events.pendingCountChanged, subscribeTransport),
  }),
  nativeDrag: Object.freeze({
    status: async () => nativeDragStatus({}),
    start: createInvoker(channels.nativeDragStart, invokeTransport),
    onSession: createSubscriber(events.nativeDragSession, subscribeTransport),
  }),
  photoKit: Object.freeze({
    status: async () => photoKitStatus({}),
    reviewImport: async () => photoKitImportReview({}),
    import: createInvoker(channels.photoKitImportRun, invokeTransport),
    export: createInvoker(channels.photoKitExportRun, invokeTransport),
    cancel: async () => {
      await photoKitCancel({});
    },
    onProgress: createSubscriber(events.photoKitProgress, subscribeTransport),
  }),
  fileProvider: Object.freeze({
    status: async () => fileProviderStatus({}),
    enable: createInvoker(channels.fileProviderEnable, invokeTransport),
    disable: async () => fileProviderDisable({}),
  }),
  activity: Object.freeze({
    page: createInvoker(channels.activityPage, invokeTransport),
  }),
  history: Object.freeze({
    status: async () => historyStatus({}),
    undo: createInvoker(channels.historyUndo, invokeTransport),
    redo: createInvoker(channels.historyRedo, invokeTransport),
  }),
  albums: Object.freeze({
    recommendations: createInvoker(channels.albumRecommendations, invokeTransport),
    addRecommendation: createInvoker(channels.albumRecommendationAdd, invokeTransport),
    dismissRecommendation: createInvoker(channels.albumRecommendationDismiss, invokeTransport),
    undoRecommendation: createInvoker(channels.albumRecommendationUndo, invokeTransport),
    create: createInvoker(channels.albumCreate, invokeTransport),
    rename: createInvoker(channels.albumRename, invokeTransport),
    delete: createInvoker(channels.albumDelete, invokeTransport),
    addPhotos: createInvoker(channels.albumAddPhotos, invokeTransport),
    removePhotos: createInvoker(channels.albumRemovePhotos, invokeTransport),
    movePhotos: createInvoker(channels.albumMovePhotos, invokeTransport),
    reorder: createInvoker(channels.albumReorder, invokeTransport),
    setVisibility: createInvoker(channels.albumSetVisibility, invokeTransport),
    move: createInvoker(channels.albumMove, invokeTransport),
    setTags: createInvoker(channels.albumSetTags, invokeTransport),
    setPredicate: createInvoker(channels.albumSetPredicate, invokeTransport),
    duplicate: createInvoker(channels.albumDuplicate, invokeTransport),
  }),
  edits: Object.freeze({
    head: createInvoker(channels.photoEditHead, invokeTransport),
    save: createInvoker(channels.photoEditSave, invokeTransport),
    reset: createInvoker(channels.photoEditReset, invokeTransport),
    revert: createInvoker(channels.photoEditRevert, invokeTransport),
  }),
  provenance: Object.freeze({
    get: createInvoker(channels.photoProvenance, invokeTransport),
    refresh: createInvoker(channels.photoProvenanceRefresh, invokeTransport),
  }),
  variants: Object.freeze({
    duplicate: createInvoker(channels.photoDuplicate, invokeTransport),
    family: createInvoker(channels.photoVariants, invokeTransport),
    promote: createInvoker(channels.photoPromoteVariant, invokeTransport),
  }),
  histogram: Object.freeze({
    get: createInvoker(channels.photoHistogram, invokeTransport),
  }),
  duplicates: Object.freeze({
    review: async () => createInvoker(channels.duplicatesReview, invokeTransport)({}),
    rescan: async () => createInvoker(channels.duplicatesRescan, invokeTransport)({}),
    onChanged: createSubscriber(events.duplicatesChanged, subscribeTransport),
  }),
  boards: Object.freeze({
    list: async () => boardList({}),
    get: createInvoker(channels.boardGet, invokeTransport),
    save: createInvoker(channels.boardSave, invokeTransport),
    delete: createInvoker(channels.boardDelete, invokeTransport),
    onReload: createSubscriber(events.boardsReload, subscribeTransport),
  }),
  protectedAlbums: Object.freeze({
    list: async () => protectedAlbumsList({}),
    protect: createInvoker(channels.protectedAlbumProtect, invokeTransport),
    unprotect: createInvoker(channels.protectedAlbumUnprotect, invokeTransport),
    changePassword: createInvoker(channels.protectedAlbumChangePassword, invokeTransport),
    pickRecovery: async () => protectedAlbumPickRecovery({}),
    recover: createInvoker(channels.protectedAlbumRecover, invokeTransport),
    cancelWorkflow: async () => protectedAlbumCancelWorkflow({}),
    unlock: createInvoker(channels.protectedAlbumUnlock, invokeTransport),
    relock: createInvoker(channels.protectedAlbumRelock, invokeTransport),
    summary: createInvoker(channels.protectedAlbumSummary, invokeTransport),
    page: createInvoker(channels.protectedAlbumPage, invokeTransport),
    get: createInvoker(channels.protectedAlbumGet, invokeTransport),
    toggleFavorite: createInvoker(channels.protectedAlbumToggleFavorite, invokeTransport),
    delete: createInvoker(channels.protectedAlbumDelete, invokeTransport),
    restore: createInvoker(channels.protectedAlbumRestore, invokeTransport),
    pickExportDestination: protectedAlbumExportPickDestination,
    revokeExportDestination: createInvoker(channels.protectedAlbumExportRevokeDestination, invokeTransport),
    export: createInvoker(channels.protectedAlbumExportRun, invokeTransport),
    cancelExport: async () => protectedAlbumExportCancel({}),
    onChanged: createSubscriber(events.protectedAlbumsChanged, subscribeTransport),
    onProgress: createSubscriber(events.protectedWorkflowProgress, subscribeTransport),
  }),
  coverage: Object.freeze({
    preflight: createInvoker(channels.coveragePreflight, invokeTransport),
    exclude: createInvoker(channels.coverageExclude, invokeTransport),
    include: createInvoker(channels.coverageInclude, invokeTransport),
  }),
  backup: Object.freeze({
    run: createInvoker(channels.backupRun, invokeTransport),
    onProgress: createSubscriber(events.backupProgress, subscribeTransport),
    onCompleted: createSubscriber(events.backupCompleted, subscribeTransport),
    offloadPreflight: createInvoker(channels.backupOffloadPreflight, invokeTransport),
    offload: createInvoker(channels.backupOffload, invokeTransport),
    rehydrate: createInvoker(channels.backupRehydrate, invokeTransport),
    keepDownloaded: createInvoker(channels.backupKeepDownloaded, invokeTransport),
    releaseEphemeral: createInvoker(channels.backupReleaseEphemeral, invokeTransport),
    ephemeralStatus: createInvoker(channels.backupEphemeralStatus, invokeTransport),
    photoCustodyStatus: createInvoker(channels.backupPhotoCustodyStatus, invokeTransport),
    prepareEphemeral: createInvoker(channels.backupPrepareEphemeral, invokeTransport),
    onEphemeralState: createSubscriber(events.ephemeralOriginalState, subscribeTransport),
    restoreOriginals: createInvoker(channels.backupRestoreOriginals, invokeTransport),
    providers: async () => backupProviders({}),
    providerStatus: backupProviderStatus,
    providerStorage: backupProviderStorage,
    connect: backupConnect,
    disconnectPreflight: backupDisconnectPreflight,
    disconnect: backupDisconnect,
    removeAuthorizationAnyway: createInvoker(channels.backupRemoveAuthorizationAnyway, invokeTransport),
    openCapacitySettings: backupOpenCapacitySettings,
  }),
  export: Object.freeze({
    pickDestination: createInvoker(channels.exportPickDestination, invokeTransport),
    cancelDrivePicker: createInvoker(channels.exportCancelDrivePicker, invokeTransport),
    acknowledgeDrive: createInvoker(channels.exportAcknowledgeDrive, invokeTransport),
    discardDrive: createInvoker(channels.exportDiscardDrive, invokeTransport),
    driveStatus: createInvoker(channels.exportDriveStatus, invokeTransport),
    revokeDestination: createInvoker(channels.exportRevokeDestination, invokeTransport),
    run: createInvoker(channels.exportRun, invokeTransport),
    runAll: createInvoker(channels.exportRunAll, invokeTransport),
    runBoard: createInvoker(channels.exportRunBoard, invokeTransport),
    cancel: createInvoker(channels.exportCancel, invokeTransport),
    preflight: createInvoker(channels.exportPreflight, invokeTransport),
    onProgress: createSubscriber(events.exportProgress, subscribeTransport),
  }),
  portable: Object.freeze({
    keys: async () => createInvoker(channels.portableKeys, invokeTransport)({}),
    remember: createInvoker(channels.portableRemember, invokeTransport),
    forget: createInvoker(channels.portableForget, invokeTransport),
    open: createInvoker(channels.portableOpen, invokeTransport),
    cancel: async () => createInvoker(channels.portableCancel, invokeTransport)({}),
  }),
  keys: Object.freeze({
    status: async () => keysStatus({}),
    export: createInvoker(channels.keysExport, invokeTransport),
    pickFile: async () => keysPickFile({}),
    import: createInvoker(channels.keysImport, invokeTransport),
  }),
  disclosure: Object.freeze({
    policy: async () => createInvoker(channels.disclosurePolicy, invokeTransport)({}),
    setField: createInvoker(channels.disclosureSetField, invokeTransport),
    overrides: createInvoker(channels.disclosureOverrides, invokeTransport),
    setOverride: createInvoker(channels.disclosureSetOverride, invokeTransport),
    preview: createInvoker(channels.disclosurePreview, invokeTransport),
  }),
  keyring: Object.freeze({
    list: async () => createInvoker(channels.keyringList, invokeTransport)({}),
    export: createInvoker(channels.keyringExport, invokeTransport),
    pickFile: async () => createInvoker(channels.keyringPickFile, invokeTransport)({}),
    import: createInvoker(channels.keyringImport, invokeTransport),
    removePreflight: createInvoker(channels.keyringRemovePreflight, invokeTransport),
    remove: createInvoker(channels.keyringRemove, invokeTransport),
    setLabel: createInvoker(channels.keyringSetLabel, invokeTransport),
  }),
  keyMigration: Object.freeze({
    preflight: createInvoker(channels.heldKeyMigrationPreflight, invokeTransport),
    start: createInvoker(channels.heldKeyMigrationStart, invokeTransport),
    status: async () => createInvoker(channels.heldKeyMigrationStatus, invokeTransport)({}),
    cancel: async () => createInvoker(channels.heldKeyMigrationCancel, invokeTransport)({}),
    onProgress: createSubscriber(events.heldKeyMigrationProgress, subscribeTransport),
  }),
  restore: Object.freeze({
    profileStatus: async () => restoreProfileStatus({}),
    pickKey: async () => restorePickKey({}),
    discover: createInvoker(channels.restoreDiscover, invokeTransport),
    run: createInvoker(channels.restoreRun, invokeTransport),
    verify: createInvoker(channels.restoreVerify, invokeTransport),
    trash: createInvoker(channels.restoreTrash, invokeTransport),
    exportCsv: createInvoker(channels.restoreExportCsv, invokeTransport),
    exportCorrupt: createInvoker(channels.restoreExportCorrupt, invokeTransport),
    cancel: createInvoker(channels.restoreCancel, invokeTransport),
    status: async () => restoreStatus({}),
    onProgress: createSubscriber(events.restoreProgress, subscribeTransport),
    onStatusChanged: createSubscriber(events.restoreStatusChanged, subscribeTransport),
  }),
  settings: Object.freeze({
    get: async () => settingsGet({}),
    set: createInvoker(channels.settingsSet, invokeTransport),
    onChanged: createSubscriber(events.settingsChanged, subscribeTransport),
  }),
  themes: Object.freeze({
    list: async () => themeList({}),
    pickImport: async () => themePickImport({}),
    importPath: createInvoker(channels.themeImportPath, invokeTransport),
    exportTemplate: createInvoker(channels.themeExportTemplate, invokeTransport),
    active: async () => themeActive({}),
    preview: createInvoker(channels.themePreview, invokeTransport),
    previewHealthy: createInvoker(channels.themePreviewHealthy, invokeTransport),
    confirm: createInvoker(channels.themeConfirm, invokeTransport),
    cancel: createInvoker(channels.themeCancel, invokeTransport),
    remove: createInvoker(channels.themeRemove, invokeTransport),
    reset: async () => createInvoker(channels.themeReset, invokeTransport)({}),
  }),
  embedding: Object.freeze({
    status: async () => embeddingStatus({}),
    enable: async () => embeddingEnable({ consent: true }),
    disable: async () => embeddingDisable({}),
    pause: async () => embeddingPause({}),
    resume: async () => embeddingResume({}),
    onChanged: createSubscriber(events.embeddingStatusChanged, subscribeTransport),
  }),
  diagnostics: Object.freeze({
    list: async () => diagnosticsList({}),
    delete: createInvoker(channels.diagnosticsDelete, invokeTransport),
    purge: async () => diagnosticsPurge({}),
    export: createInvoker(channels.diagnosticsExport, invokeTransport),
  }),
  // Opt-in LLM assistant (ADR-0018 §7, #393): provider custody. Keys cross
  // inbound on connect and never come back out; the Q&A surface lands next.
  llm: Object.freeze({
    providers: async () => llmProviders({}),
    connect: createInvoker(llmChannels.llmConnect, invokeTransport),
    disconnect: createInvoker(llmChannels.llmDisconnect, invokeTransport),
  }),
  libraryClone: Object.freeze({
    status: async () => createInvoker(channels.libraryCloneStatus, invokeTransport)({}),
    requirements: createInvoker(channels.libraryCloneRequirements, invokeTransport),
    pickRecovery: async () => createInvoker(channels.libraryClonePickRecovery, invokeTransport)({}),
    pick: async () => createInvoker(channels.libraryClonePick, invokeTransport)({}),
    probe: createInvoker(channels.libraryCloneProbe, invokeTransport),
    start: createInvoker(channels.libraryCloneStart, invokeTransport),
    cancel: createInvoker(channels.libraryCloneCancel, invokeTransport),
    resume: createInvoker(channels.libraryCloneResume, invokeTransport),
    discard: createInvoker(channels.libraryCloneDiscard, invokeTransport),
  }),
  libraries: Object.freeze({
    list: async () => libraryRegistryList({}),
    listRemote: async () => createInvoker(channels.cloudLibraryList, invokeTransport)({}),
    syncRemote: createInvoker(channels.cloudLibrarySync, invokeTransport),
    cancelRemoteSync: createInvoker(channels.cloudLibraryCancel, invokeTransport),
    onRemoteSyncProgress: createSubscriber(events.cloudLibraryProgress, subscribeTransport),
    create: createInvoker(channels.libraryRegistryCreate, invokeTransport),
    open: createInvoker(channels.libraryRegistryOpen, invokeTransport),
    remove: createInvoker(channels.libraryRegistryRemove, invokeTransport),
    current: async () => libraryRegistryCurrent({}),
    setDisplayName: createInvoker(channels.libraryRegistrySetDisplayName, invokeTransport),
    resetDisplayName: createInvoker(channels.libraryRegistryResetDisplayName, invokeTransport),
    add: createInvoker(channels.libraryRegistryAdd, invokeTransport),
    pickLocation: async () => libraryRegistryPickLocation({}),
    pickCreateLocation: async () => libraryRegistryPickCreateLocation({}),
    // Relocation (#483, ADR-0022): move/cancel/cleanup + journal-backed
    // pending list for the resume banner; progress drives the wizard tracks.
    pickMoveDestination: async () => libraryRelocationPickDestination({}),
    revokeMoveDestination: createInvoker(channels.libraryRelocationRevokeDestination, invokeTransport),
    move: createInvoker(channels.libraryRelocationMove, invokeTransport),
    renameFolder: createInvoker(channels.libraryRelocationRename, invokeTransport),
    probeMove: createInvoker(channels.libraryRelocationPreflight, invokeTransport),
    cancelMove: createInvoker(channels.libraryRelocationCancel, invokeTransport),
    resumeMove: createInvoker(channels.libraryRelocationResume, invokeTransport),
    discardMove: createInvoker(channels.libraryRelocationDiscard, invokeTransport),
    finishMoveCleanup: createInvoker(channels.libraryRelocationFinishCleanup, invokeTransport),
    pendingMoves: async () => libraryRelocationPending({}),
    onMoveProgress: createSubscriber(events.relocationProgress, subscribeTransport),
  }),
  import: Object.freeze({
    listSources: async () => importListSources({}),
    scanSource: createInvoker(channels.importScanSource, invokeTransport),
    pickFolder: async () => importPickFolder({}),
    scanFiles: createInvoker(channels.importScanFiles, invokeTransport),
    pickGoogleDrive: async () => importGoogleDrivePick({}),
    cancelGoogleDrivePick: async () => importGoogleDriveCancelPick({}),
    runGoogleDrive: createInvoker(channels.importGoogleDriveRun, invokeTransport),
    discardGoogleDrive: createInvoker(channels.importGoogleDriveDiscard, invokeTransport),
    externalReady: async () => {
      await importExternalReady({});
    },
    onExternalPaths: createSubscriber(events.importExternalPaths, subscribeTransport),
    // The documented sandbox pattern for drag-and-drop paths: the renderer
    // hands the File across the bridge and webUtils resolves it here (#237).
    pathForFile: (file: File) => webUtils.getPathForFile(file),
    run: createInvoker(channels.importRun, invokeTransport),
    cancel: createInvoker(channels.importCancel, invokeTransport),
    onScanProgress: createSubscriber(events.scanProgress, subscribeTransport),
    onStageProgress: createSubscriber(events.importStageProgress, subscribeTransport),
    onCopyProgress: createSubscriber(events.importCopyProgress, subscribeTransport),
    onThumbProgress: createSubscriber(events.importThumbProgress, subscribeTransport),
  }),
  getPlatform: async () => (await getPlatform({})).platform,
  getLocale: async () => (await getLocale({})).locale,
  minimizeWindow: async () => {
    await minimizeWindow({});
  },
  toggleMaximizeWindow: async () => (await toggleMaximizeWindow({})).maximized,
  closeWindow: async () => {
    await closeWindow({});
  },
};

contextBridge.exposeInMainWorld('overlook', Object.freeze(overlook));
