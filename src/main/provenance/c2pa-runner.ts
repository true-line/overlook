import { Worker } from 'node:worker_threads';
import {
  C2PA_DEADLINE_MS,
  C2PA_SUBJECT_LIMIT,
  c2paResultSchema,
  type C2paPolicy,
  type C2paResult,
  type C2paWorkerRequest,
} from './c2pa-protocol.js';

interface WorkerHandle {
  on(event: 'message', listener: (value: unknown) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  terminate(): Promise<unknown>;
}
interface RunnerOptions {
  readonly deadlineMs?: number;
  readonly createWorker?: (request: C2paWorkerRequest) => WorkerHandle;
}
let activeValidations = 0;

/** One bounded, disposable local SDK instance; late results never escape revocation. */
export class C2paRunner {
  constructor(private readonly options: RunnerOptions = {}) {
    if (options.deadlineMs !== undefined && (!Number.isFinite(options.deadlineMs) || options.deadlineMs <= 0))
      throw new RangeError('invalid C2PA deadline');
  }

  async validate(bytes: Uint8Array, format: string, policy: C2paPolicy, authorized: () => boolean = () => true): Promise<C2paResult> {
    if (!authorized()) return { outcome: 'unverifiable', reason: 'revoked' };
    if (bytes.byteLength > C2PA_SUBJECT_LIMIT) return { outcome: 'unverifiable', reason: 'incomplete' };
    if (activeValidations > 0) return { outcome: 'unverifiable', reason: 'busy' };
    activeValidations += 1;
    try {
      const request: C2paWorkerRequest = { bytes: Uint8Array.from(bytes), format, policy };
      let worker: WorkerHandle;
      try {
        worker =
          this.options.createWorker?.(request) ??
          new Worker(new URL('./c2pa-worker.js', import.meta.url), {
            workerData: request,
            resourceLimits: { maxOldGenerationSizeMb: 128 },
          });
      } finally {
        request.bytes.fill(0);
      }
      return await new Promise<C2paResult>((resolve) => {
        let settled = false;
        const finish = (result: C2paResult): void => {
          if (settled) return;
          settled = true;
          clearTimeout(deadline);
          clearInterval(revocation);
          // Resolve only after termination, including timeout and late completion.
          void worker.terminate().then(
            () => resolve(result),
            () => resolve({ outcome: 'unverifiable', reason: 'unavailable' }),
          );
        };
        const deadline = setTimeout(
          () => finish({ outcome: 'unverifiable', reason: 'timeout' }),
          this.options.deadlineMs ?? C2PA_DEADLINE_MS,
        );
        const revocation = setInterval(() => {
          if (!authorized()) finish({ outcome: 'unverifiable', reason: 'revoked' });
        }, 25);
        worker.on('message', (value) => {
          if (!authorized()) {
            finish({ outcome: 'unverifiable', reason: 'revoked' });
            return;
          }
          const parsed = c2paResultSchema.safeParse(value);
          finish(parsed.success ? parsed.data : { outcome: 'unverifiable', reason: 'unsupported' });
        });
        worker.on('error', () => finish({ outcome: 'unverifiable', reason: 'unavailable' }));
        worker.on('exit', () => finish({ outcome: 'unverifiable', reason: 'unavailable' }));
      });
    } catch {
      return { outcome: 'unverifiable', reason: 'unavailable' };
    } finally {
      activeValidations -= 1;
    }
  }
}
