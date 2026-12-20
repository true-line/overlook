import { CloudHeadConflict } from './cloud-publication.js';
import { StaleCloudReview } from './cloud-reconciler.js';
import type { CloudBackupManifest } from './cloud-manifest.js';

export interface CloudBackupHooks {
  readonly active: () => boolean;
  readonly collect?: (signal?: AbortSignal) => Promise<void>;
  readonly beforeRun: (interactive: boolean, signal?: AbortSignal) => Promise<'ready' | 'conflict'>;
  readonly publish: (manifest: CloudBackupManifest, signal: AbortSignal) => Promise<void>;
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
