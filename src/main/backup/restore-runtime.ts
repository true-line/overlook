import { ThumbnailPool } from '../import/thumbnail-pool.js';
import { ThumbnailService } from '../import/thumbnail-service.js';
import type { SafeStorageLike } from '../crypto/keystore.js';
import { readRecoveryKeyFile } from '../crypto/recovery-key-facade.js';
import type { StorageProvider } from './provider.js';
import { RestoreCoordinator, type RestoreSource } from './restore-coordinator.js';
import { RestoreEngine, type RestoreEngineDeps, type RestoreRunResult } from './restore-engine.js';
import { loadCheckpoint, restorePaths, type ActivationOperations } from './restore-staging.js';
import type { RestoreProgress } from './restore-types.js';
import type { RestoreStatusSnapshot } from '../../shared/backup/restore-contract.js';

export interface RestoreRuntimeOptions {
  readonly targetDir: string;
  readonly workerUrl: URL;
  readonly safeStorage: () => SafeStorageLike;
  readonly localMasterKey?: (() => Buffer | null) | undefined;
  readonly sources: (providerId: string) => Promise<readonly RestoreSource[]>;
  readonly sessionId: () => string;
  readonly progress: (value: RestoreProgress) => void;
  readonly statusChanged?: ((status: RestoreStatusSnapshot) => void) | undefined;
  readonly beforeActivate: () => Promise<void>;
  readonly activationOperations?: ActivationOperations | undefined;
  readonly resetLockAnchor?: (() => void) | undefined;
  readonly reestablishLock?: ConstructorParameters<typeof RestoreEngine>[0]['reestablishLock'];
  readonly workStarted: () => void;
  readonly workFinished: () => void;
  readonly activated: (result: RestoreRunResult) => void;
}

export function createRestoreRunner(workerUrl: URL, options: Omit<RestoreEngineDeps, 'thumbnails'>): Pick<RestoreEngine, 'run' | 'verify'> {
  const pool = new ThumbnailPool({ workerUrl });
  const engine = new RestoreEngine({ ...options, thumbnails: (store) => new ThumbnailService(pool, store) });
  return {
    run: async (request) => {
      try {
        return await engine.run(request);
      } finally {
        await pool.close();
      }
    },
    verify: async (request) => {
      try {
        return await engine.verify(request);
      } finally {
        await pool.close();
      }
    },
  };
}

export class RestoreRuntime {
  readonly coordinator: RestoreCoordinator;

  constructor(options: RestoreRuntimeOptions) {
    this.coordinator = new RestoreCoordinator({
      readRecoveryKey: readRecoveryKeyFile,
      localMasterKey: options.localMasterKey,
      sources: options.sources,
      createRunner: (provider: StorageProvider, progress) =>
        createRestoreRunner(options.workerUrl, {
          provider,
          targetDir: options.targetDir,
          safeStorage: options.safeStorage(),
          beforeActivate: options.beforeActivate,
          activationOperations: options.activationOperations,
          resetLockAnchor: options.resetLockAnchor,
          reestablishLock: options.reestablishLock,
          events: { progress },
        }),
      sessionId: options.sessionId,
      resumeAvailable: async (libraryId, candidate) => {
        const checkpoint = await loadCheckpoint(restorePaths(options.targetDir));
        return (
          checkpoint !== null &&
          checkpoint.libraryId === libraryId &&
          checkpoint.manifestPath === candidate.path &&
          checkpoint.sealedManifestSha256 === candidate.sealedSha256 &&
          (checkpoint.completedBlobIds.length > 0 || checkpoint.completedThumbnailIds.length > 0)
        );
      },
      progress: options.progress,
      statusChanged: options.statusChanged,
      workStarted: options.workStarted,
      workFinished: options.workFinished,
      activated: options.activated,
    });
  }

  dispose(): void {
    this.coordinator.dispose();
  }

  close(): Promise<void> {
    return this.coordinator.close();
  }
}
