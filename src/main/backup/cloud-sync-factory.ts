import { readCloudBackupSource } from './cloud-backup-source.js';
import type { BackupEngine } from './backup-engine.js';
import { dialog } from 'electron';
import type { CloudChoice } from '../../shared/backup/cloud-sync-merge.js';
import type { CloudReview } from './cloud-sync-state.js';
import { CloudSyncRuntime } from './cloud-sync-runtime.js';
import { createCloudSyncContext, type CloudContextOptions } from './cloud-sync-context.js';
import { raceWithAbort } from './provider.js';

/** Decisions stay in main and are revalidated after all IO and dialogs.
 * Opaque protected records are never printed or exposed to the renderer. */
async function reviewCloudChanges(review: CloudReview, signal: AbortSignal): Promise<Readonly<Record<string, CloudChoice>> | null> {
  const choices: Record<string, CloudChoice> = {};
  if (review.conflicts.length === 0) {
    const result = await raceWithAbort(
      dialog.showMessageBox({
        type: 'question',
        title: 'Sync this cloud library',
        message: 'Combine this device with the cloud library?',
        detail:
          'The original common version is unavailable. Both versions are preserved, and missing items are kept rather than treated as deletions. Conflicting changes require a choice.',
        buttons: ['Cancel', 'Combine libraries'],
        defaultId: 0,
        cancelId: 0,
        signal,
      }),
      signal,
    );
    return result.response === 1 ? choices : null;
  }
  for (const conflict of review.conflicts) {
    signal.throwIfAborted();
    const protectedRecord = conflict.path[0]?.startsWith('protected') === true || conflict.path[0] === 'scopedFamilies';
    const summary = (value: unknown, present: boolean): string =>
      !present ? '(removed)' : protectedRecord ? '(encrypted records; choose the complete version)' : JSON.stringify(value).slice(0, 1500);
    const result = await raceWithAbort(
      dialog.showMessageBox({
        type: 'question',
        title: 'Review cloud changes',
        message: 'Choose which conflicting change to keep',
        detail: `${conflict.path.join(' / ')}\n\nThis device: ${summary(conflict.local, conflict.localPresent)}\n\nCloud library: ${summary(conflict.cloud, conflict.cloudPresent)}\n\nOther nonconflicting changes will be combined. Both published versions remain recoverable.`,
        buttons: ['Cancel', 'Keep this device', 'Use cloud change'],
        defaultId: 0,
        cancelId: 0,
        signal,
      }),
      signal,
    );
    if (result.response === 0) return null;
    choices[conflict.id] = result.response === 1 ? 'local' : 'cloud';
  }
  return choices;
}

export function createCloudLibrarySync(
  options: Omit<CloudContextOptions, 'review'> & { readonly dataDir: string; readonly accountId: () => string | null },
): CloudSyncRuntime {
  return new CloudSyncRuntime({
    libraryId: options.libraryId,
    admit: options.admit,
    accountId: options.accountId,
    createContext: (provider, signal, uploadSignal, admit) =>
      createCloudSyncContext(
        { ...options, receivedSource: readCloudBackupSource(options.dataDir) === 'pcloud', review: reviewCloudChanges },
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
