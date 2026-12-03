import { parentPort, workerData, type Transferable } from 'node:worker_threads';
import { createC2paMessageQueue } from './c2pa-message-queue.js';
import { runInThisContext } from 'node:vm';

// The fixed, bundled SDK creates a classic worker script as a local Blob.
// Adapt public Blob APIs in this isolated thread; never patch Electron main.
const payload = workerData as { readonly script?: unknown };
if (typeof payload.script !== 'string' || payload.script.length > 1024 * 1024) throw new Error('invalid local SDK worker');
const blobs = new WeakMap<Blob, Uint8Array>();
// eslint-disable-next-line @typescript-eslint/unbound-method -- every invocation below supplies the original Blob receiver via call().
const slice = Blob.prototype.slice;
Blob.prototype.slice = function (start, end, type) {
  const result = slice.call(this, start, end, type);
  const bytes = blobs.get(this);
  if (bytes !== undefined) blobs.set(result, bytes.subarray(start, end));
  return result;
};
async function hydrate(value: unknown, seen = new WeakSet<object>()): Promise<void> {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  if (value instanceof Blob) {
    if (!blobs.has(value)) blobs.set(value, new Uint8Array(await value.arrayBuffer()));
    return;
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return;
  for (const child of Object.values(value)) await hydrate(child, seen);
}
class LocalFileReaderSync {
  readAsArrayBuffer(blob: Blob): ArrayBuffer {
    const bytes = blobs.get(blob);
    if (bytes === undefined) throw new Error('unprepared local SDK blob');
    return Uint8Array.from(bytes).buffer;
  }
}
Reflect.set(globalThis, 'self', globalThis);
Reflect.set(globalThis, 'FileReaderSync', LocalFileReaderSync);
const enqueue = createC2paMessageQueue(() => {
  process.exitCode = 1;
  parentPort?.close();
});
Reflect.set(globalThis, 'addEventListener', (name: string, listener: (event: { data: unknown }) => void) => {
  parentPort?.on(name, (data: unknown) => {
    enqueue(async () => {
      await hydrate(data);
      listener({ data });
    });
  });
});
Reflect.set(globalThis, 'postMessage', (value: unknown, options?: { transfer?: readonly Transferable[] }) =>
  parentPort?.postMessage(value, options?.transfer),
);
Reflect.set(globalThis, 'fetch', () => {
  parentPort?.postMessage({ overlookNetworkAttempt: true });
  throw new Error('network disabled for local provenance');
});
// This is the SDK's application-owned worker source, never an asset/renderer URL.
runInThisContext(payload.script, { timeout: 1000, filename: 'bundled-c2pa-worker' });
