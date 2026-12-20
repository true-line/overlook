import type { BlobStore } from '../blobs/blob-store.js';
import type { KeyResolver } from '../crypto/envelope.js';
import type { PhotosRepository } from '../db/photos-repository.js';
import { createEphemeralRuntime } from './ephemeral-runtime.js';
import type { CustodyHandleResolver } from './custody-handle.js';
import type { EphemeralStage } from './ephemeral-originals.js';
import { OffloadService } from './offload.js';
import type { StorageProvider } from './provider.js';
import type { SyncLedger } from './sync-ledger.js';
import type { SyncStatus } from '../../shared/library/types.js';
import type { PhotoCustodyStatus } from '../../shared/backup/custody-status.js';

export interface OriginalCustodyRuntimeOptions {
  readonly beforeOffload?: () => Promise<void>;
  readonly provider: StorageProvider;
  readonly connected: () => boolean;
  readonly offloadAuthority: (bytes: number) => Promise<number>;
  readonly custodyChanged: () => void;
  readonly custody: Pick<CustodyHandleResolver, 'resolve'>;
  readonly custodyStatus: (photoId: string) => Promise<PhotoCustodyStatus>;
  readonly ledger: SyncLedger;
  readonly repo: PhotosRepository;
  readonly blobs: BlobStore;
  readonly blobsReady: Promise<void>;
  readonly resolveKey: KeyResolver;
  readonly reOffloadAfterViewing: () => boolean;
  readonly workChanged: (delta: 1 | -1) => void;
  readonly syncStateChanged: (updates: readonly { readonly id: string; readonly syncState: SyncStatus }[]) => void;
  readonly storageChanged: () => void;
  readonly originalVerified?: ((contentHash: string, photoId?: string) => void) | undefined;
  readonly originalsRestored?: ((contentHashes: readonly string[]) => void) | undefined;
  readonly stateChanged: (state: { readonly photoId: string; readonly stage: EphemeralStage }) => void;
  readonly invalidateFull: (photoId: string) => void;
  readonly audit: (line: string) => void;
}

export function createOriginalCustodyRuntime(options: OriginalCustodyRuntimeOptions) {
  const syncStateChanged: OriginalCustodyRuntimeOptions['syncStateChanged'] = (updates) => {
    for (const update of updates) if (update.syncState === 'offloaded') options.invalidateFull(update.id);
    options.syncStateChanged(updates);
  };
  const stateChanged: OriginalCustodyRuntimeOptions['stateChanged'] = (state) => {
    if (state.stage === 'released') options.invalidateFull(state.photoId);
    options.stateChanged(state);
  };
  const offload = new OffloadService({
    remoteRef: (id) => options.repo.scopedOriginalRef(id),
    ...(options.beforeOffload === undefined ? {} : { beforeOffload: options.beforeOffload }),
    provider: options.provider,
    providerConnected: options.connected,
    offloadAuthority: options.offloadAuthority,
    custodyChanged: options.custodyChanged,
    custody: options.custody,
    ledger: options.ledger,
    repo: {
      get: (id) => options.repo.get(id),
      countByContentHash: (hash) => options.repo.countByContentHash(hash),
      offloadedIds: () => options.repo.offloadedPhotoIds(),
    },
    ledgerDirty: (photoId) => options.ledger.isDirty(photoId),
    blobs: {
      deleteOriginal: (hash, id) => options.blobs.deleteOriginal(hash, id),
      hasOriginal: (hash, id) => options.blobs.hasOriginal(hash, id),
      encryptedStream: (hash, id) => options.blobs.getEncryptedStream(hash, id),
      restoreOriginal: async (hash, ciphertext, photoId) => {
        await options.blobs.restoreOriginal(hash, ciphertext, options.resolveKey, photoId);
        options.originalVerified?.(hash, photoId);
      },
    },
    syncStateChanged,
    storageChanged: options.storageChanged,
    originalsRestored: options.originalsRestored,
    audit: options.audit,
  });
  const ephemeral = createEphemeralRuntime({
    remoteRef: (id) => options.repo.scopedOriginalRef(id),
    custody: options.custody,
    custodyStatus: options.custodyStatus,
    custodyChanged: options.custodyChanged,
    ledger: options.ledger,
    repo: options.repo,
    blobs: options.blobs,
    blobsReady: options.blobsReady,
    resolveKey: options.resolveKey,
    reOffloadAfterViewing: options.reOffloadAfterViewing,
    permanentRestore: (photoId) => offload.rehydrate(photoId),
    workChanged: options.workChanged,
    syncStateChanged,
    storageChanged: options.storageChanged,
    stateChanged,
    audit: options.audit,
  });
  return { offload, ephemeral };
}
