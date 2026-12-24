import { parentPort } from 'node:worker_threads';
import { transformAge, type AgeOperation } from './age-profile.js';
import { PortableCredentialError } from './credential-problem.js';

const port = parentPort;
if (port === null) throw new Error('Portable crypto must run in a worker');

let started = false;
// The transferred web stream can temporarily have no referenced readers
// while the main process installs its sink. Keep the worker alive until
// the owning operation terminates it.
port.on('message', (operation: AgeOperation) => {
  if (started) return;
  started = true;
  void transformAge(operation).then(
    (stream) => port.postMessage({ stream }, [stream]),
    (error: unknown) => port.postMessage(error instanceof PortableCredentialError ? { problem: error.problem } : { refused: true }),
  );
});
