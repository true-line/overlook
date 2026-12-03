import { Worker } from 'node:worker_threads';
import type { Transferable } from 'node:worker_threads';
import { resolveObjectURL } from 'node:buffer';

interface TransferOptions {
  readonly transfer?: readonly Transferable[];
}
/** Browser-worker surface expected by the SDK, backed by a trusted Node worker. */
export function installC2paWorkerBridge(): { close(): Promise<void>; networkAttempted(): boolean } {
  const workers = new Set<LocalBrowserWorker>();
  let attempted = false;
  class LocalBrowserWorker extends EventTarget {
    private readonly pending: Promise<Worker | null>;
    private worker: Worker | null = null;
    private closed = false;
    constructor(url: string) {
      super();
      const blob = resolveObjectURL(url);
      if (blob === undefined || blob.size > 1024 * 1024) throw new Error('SDK worker must be a bounded local blob');
      workers.add(this);
      this.pending = blob.text().then((script) => {
        if (this.closed) return null;
        const worker = new Worker(new URL('./c2pa-wasm-worker.js', import.meta.url), {
          workerData: { script },
          resourceLimits: { maxOldGenerationSizeMb: 128 },
        });
        this.worker = worker;
        worker.on('message', (data: unknown) => {
          if (data !== null && typeof data === 'object' && Reflect.get(data, 'overlookNetworkAttempt') === true) {
            attempted = true;
            return;
          }
          this.dispatchEvent(new MessageEvent('message', { data }));
        });
        worker.on('error', () => {
          this.dispatchEvent(new Event('error'));
        });
        return worker;
      });
    }
    postMessage(value: unknown, options?: TransferOptions): void {
      void this.pending
        .then((worker) => {
          if (!this.closed) worker?.postMessage(value, options?.transfer);
        })
        .catch(() => this.dispatchEvent(new Event('error')));
    }
    terminate(): void {
      this.closed = true;
      if (this.worker !== null) void this.worker.terminate().catch(() => undefined);
    }
    async close(): Promise<void> {
      this.closed = true;
      const worker = await this.pending.catch(() => null);
      if (worker !== null) await worker.terminate();
      workers.delete(this);
    }
  }
  Reflect.set(globalThis, 'self', globalThis);
  Reflect.set(globalThis, 'Worker', LocalBrowserWorker);
  Reflect.set(globalThis, 'fetch', () => {
    attempted = true;
    throw new Error('network disabled for local provenance');
  });
  return {
    close: async () => {
      await Promise.all([...workers].map((worker) => worker.close()));
    },
    networkAttempted: () => attempted,
  };
}
