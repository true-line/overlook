import { readCloudBackupSource } from './cloud-backup-source.js';
import type { BackupEngine } from './backup-engine.js';
import { dialog } from 'electron';
import { CloudSyncRuntime } from './cloud-sync-runtime.js';
import { createCloudSyncContext, type CloudContextOptions } from './cloud-sync-context.js';
import { reviewCloudChanges } from './cloud-conflict-review.js';

export function createCloudLibrarySync(
  options: Omit<CloudContextOptions, 'review'> & { readonly dataDir: string; readonly accountId: () => string | null },
): CloudSyncRuntime {
  return new CloudSyncRuntime({
    libraryId: options.libraryId,
    admit: options.admit,
    accountId: options.accountId,
    createContext: (provider, signal, uploadSignal, admit) =>
      createCloudSyncContext(
        {
          ...options,
          receivedSource: readCloudBackupSource(options.dataDir) === 'pcloud',
          review: (review, scope) => reviewCloudChanges(review, scope, (options) => dialog.showMessageBox(options)),
        },
        provider,
        signal,
        uploadSignal,
        admit,
      ),
  });
}

/** Claim the current frontier before the caller classifies or evicts a photo. */
export async function claimCloudBeforeOffload(providerId: string | null, engine: BackupEngine): Promise<void> {
  if (providerId !== 'pcloud') return;
  engine.oweManifest();
  const result = await engine.run();
  if (result.skipped !== null || result.failed > 0 || !result.manifestUploaded)
    throw new Error('Sync cloud changes before removing local originals.');
}
