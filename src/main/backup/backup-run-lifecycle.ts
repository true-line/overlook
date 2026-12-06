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
  }) => void;
}): (auto: boolean, signal?: AbortSignal) => Promise<BackupRunResult> {
  const originalRun = options.engine.run.bind(options.engine);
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
      const result = await originalRun(controller.signal, !auto);
      if (result.skipped !== 'wifi')
        options.completed({
          uploaded: result.uploaded,
          failed: result.failed,
          manifestUploaded: result.manifestUploaded,
          auto,
          integrity: result.integrity,
          cloudConflict: result.skipped === 'cloud-conflict',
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
