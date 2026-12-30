import type { BackupEngine, BackupRunResult } from './backup-engine.js';

/** Main's one tracked backup lifecycle, shared by manual, automatic and
 * custody-claim runs. Automatic conflict discovery never opens a dialog. */
export function createTrackedBackupRunner(options: {
  readonly engine: Pick<BackupEngine, 'run'>;
  readonly controllers: Set<AbortController>;
  readonly runs: Set<Promise<BackupRunResult>>;
  readonly workChanged: (change: 1 | -1) => void;
  readonly completed: (result: {
    readonly uploaded: number;
    readonly failed: number;
    readonly manifestUploaded: boolean;
    readonly auto: boolean;
    readonly integrity: BackupRunResult['integrity'];
    readonly cloudConflict?: boolean;
    readonly cloudCheckFailure?: BackupRunResult['cloudCheckFailure'];
  }) => void;
}): (auto: boolean, signal?: AbortSignal) => Promise<BackupRunResult> {
  const originalRun = options.engine.run.bind(options.engine);
  const reportedCloudCheckFailures = new WeakSet<Promise<BackupRunResult>>();
  const execute = async (auto: boolean, signal?: AbortSignal): Promise<BackupRunResult> => {
    const controller = new AbortController();
    const abort = (): void => {
      controller.abort();
    };
    if (signal?.aborted === true) controller.abort();
    else signal?.addEventListener('abort', abort, { once: true });
    options.controllers.add(controller);
    options.workChanged(1);
    try {
      const sweep = originalRun(controller.signal, !auto);
      const result = await sweep;
      // Automatic and manual callers get the same notice from a failed cloud check.
      if (result.cloudCheckFailure !== undefined) {
        if (reportedCloudCheckFailures.has(sweep)) return result;
        reportedCloudCheckFailures.add(sweep);
      }
      if (result.skipped !== 'wifi')
        options.completed({
          uploaded: result.uploaded,
          failed: result.failed,
          manifestUploaded: result.manifestUploaded,
          auto,
          integrity: result.integrity,
          cloudConflict: result.skipped === 'cloud-conflict',
          ...(result.cloudCheckFailure === undefined ? {} : { cloudCheckFailure: result.cloudCheckFailure }),
        });
      return result;
    } finally {
      signal?.removeEventListener('abort', abort);
      options.controllers.delete(controller);
      options.workChanged(-1);
    }
  };
  return (auto, signal) => {
    const run = execute(auto, signal);
    options.runs.add(run);
    const remove = (): void => {
      options.runs.delete(run);
    };
    void run.then(remove, remove);
    return run;
  };
}

/** Pure catalog edits arriving during a publication owe another snapshot.
 * Coalesce triggers and re-arm only after success, never after a conflict. */
export function createManifestSyncTrigger(options: {
  readonly engine: Pick<BackupEngine, 'oweManifest' | 'hasManifestDebt'>;
  readonly active: () => boolean;
  readonly pendingCount: () => number;
  readonly run: () => Promise<BackupRunResult>;
}): () => void {
  let pending = false;
  const push = (): void => {
    if (pending || !options.active() || options.pendingCount() !== 0) return;
    pending = true;
    void options.run().then(
      (result) => {
        pending = false;
        if (result.skipped === null && result.failed === 0 && result.manifestUploaded && options.engine.hasManifestDebt())
          queueMicrotask(push);
      },
      () => {
        pending = false;
      },
    );
  };
  return () => {
    options.engine.oweManifest();
    push();
  };
}
