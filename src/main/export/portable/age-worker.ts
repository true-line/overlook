import { Readable } from 'node:stream';
import { Worker } from 'node:worker_threads';

import type { AgeCredential, AgeOperation } from './age-profile.js';
import { PortableCredentialError, portableProblemCode } from './credential-problem.js';

export async function withAgeStream<T>(
  direction: AgeOperation['direction'],
  credential: AgeCredential,
  input: Readable,
  signal: AbortSignal,
  use: (output: Readable) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const worker = new Worker(new URL('./portable-crypto-worker.js', import.meta.url));
  const abort = (): void => {
    input.destroy();
    void worker.terminate().catch(() => undefined);
  };
  signal.addEventListener('abort', abort, { once: true });
  let output: Readable | undefined;
  try {
    const stream = await new Promise<ReadableStream<Uint8Array>>((resolve, reject) => {
      const workerFailed = () => {
        const error = new Error('Portable crypto worker exited');
        output?.destroy(error);
        reject(error);
      };
      worker.once('error', workerFailed);
      worker.once('exit', workerFailed);
      worker.once('message', (reply: { readonly stream?: ReadableStream<Uint8Array>; readonly problem?: unknown }) => {
        if (reply.stream !== undefined) resolve(reply.stream);
        else {
          const problem = portableProblemCode(reply.problem);
          reject(
            problem === undefined
              ? new Error('The encrypted file or credential could not be verified')
              : new PortableCredentialError(problem),
          );
        }
      });
      const web = Readable.toWeb(input, { strategy: { highWaterMark: 64 * 1024, size: (chunk: Uint8Array) => chunk.byteLength } });
      worker.postMessage({ direction, credential, input: web } satisfies AgeOperation, [web]);
    });
    signal.throwIfAborted();
    output = Readable.fromWeb(stream, { signal });
    return await use(output);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error && error.message === 'invalid-package-or-credential') {
      throw new PortableCredentialError('invalid-package-or-credential');
    }
    throw error;
  } finally {
    signal.removeEventListener('abort', abort);
    output?.destroy();
    input.destroy();
    await worker.terminate();
  }
}
