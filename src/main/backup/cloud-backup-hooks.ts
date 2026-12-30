import { CloudHeadConflict } from './cloud-publication.js';
import { StaleCloudReview } from './cloud-reconciler.js';
import type { CloudBackupManifest } from './cloud-manifest.js';
import type { BackupCheckFailure } from '../../shared/backup/backup-check-failure.js';
import { ProviderError } from './provider.js';
import { RestoreError } from './restore-types.js';

export interface CloudBackupHooks {
  readonly active: () => boolean;
  readonly collect?: (signal?: AbortSignal) => Promise<void>;
  readonly beforeRun: (interactive: boolean, signal?: AbortSignal) => Promise<'ready' | 'conflict'>;
  readonly publish: (manifest: CloudBackupManifest, signal: AbortSignal) => Promise<void>;
}

type CloudCheckStop =
  | { readonly skipped: 'cloud-conflict' }
  | {
      readonly skipped: 'cloud-check-failed';
      readonly cloudCheckFailure: BackupCheckFailure;
    };

/** Report a failed cloud check before the local upload sweep begins. */
export async function checkCloudBackup(
  hooks: CloudBackupHooks,
  interactive: boolean,
  audit: (line: string) => void,
  signal?: AbortSignal,
): Promise<CloudCheckStop | undefined> {
  try {
    signal?.throwIfAborted();
    const result = await hooks.beforeRun(interactive, signal);
    signal?.throwIfAborted();
    return result === 'conflict' ? { skipped: 'cloud-conflict' } : undefined;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof RestoreError && error.reason === 'cancelled') throw error;
    if (isCloudBackupConflict(error)) return { skipped: 'cloud-conflict' };
    const cause = error instanceof RestoreError ? error.cause : error;
    const kind = cause instanceof ProviderError ? cause.kind : error instanceof RestoreError ? error.reason : undefined;
    const failure = kind === 'auth' || kind === 'quota' ? kind : 'unavailable';
    audit(`BACKUP-CLOUD-CHECK-FAILED reason=${failure}`);
    return { skipped: 'cloud-check-failed', cloudCheckFailure: failure };
  }
}

/** Collection failure leaves durable debt; it does not undo a committed catalog. */
export async function collectCloudBackup(
  hooks: CloudBackupHooks | undefined,
  audit: (line: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  if (hooks?.active() !== true) return;
  try {
    await hooks.collect?.(signal);
  } catch {
    audit('CLOUD-CLEANUP-PENDING');
  }
}

export function isCloudBackupConflict(error: unknown): boolean {
  return error instanceof CloudHeadConflict || error instanceof StaleCloudReview;
}
