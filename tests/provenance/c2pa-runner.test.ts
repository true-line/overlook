import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { test } from 'node:test';
import { C2paRunner } from '../../src/main/provenance/c2pa-runner.js';
import { C2PA_SUBJECT_LIMIT, type C2paResult } from '../../src/main/provenance/c2pa-protocol.js';
const policy = { version: 'fixture', signerAnchors: '', tsaAnchors: '' };
const valid: C2paResult = { outcome: 'valid', reason: 'validated' };
class ControlledWorker extends EventEmitter {
  terminations = 0;
  release: () => void = () => undefined;
  readonly stopped = new Promise<void>((resolve) => {
    this.release = resolve;
  });
  terminate() {
    this.terminations += 1;
    return this.stopped;
  }
}
test('completion awaits disposal, excludes concurrent reuse, and ignores late success/failure (#1112)', async () => {
  const worker = new ControlledWorker();
  let resolved = false;
  const runner = new C2paRunner({ createWorker: () => worker });
  const running = runner.validate(Buffer.from('subject'), 'image/jpeg', policy).then((result) => {
    resolved = true;
    return result;
  });
  await nextTurn();
  worker.emit('message', valid);
  await nextTurn();
  assert.equal(resolved, false);
  assert.equal((await runner.validate(Buffer.from('other'), 'image/jpeg', policy)).reason, 'busy');
  worker.emit('message', { outcome: 'invalid', reason: 'integrity' });
  worker.emit('error', new Error('late failure'));
  worker.release();
  assert.deepEqual(await running, valid);
  assert.equal(worker.terminations, 1);
});
test('deadline and revocation terminate before settling and cannot publish late success (#1112)', async () => {
  for (const cause of ['timeout', 'revoked'] as const) {
    const worker = new ControlledWorker();
    let authorized = true;
    const runner = new C2paRunner({ deadlineMs: cause === 'timeout' ? 10 : 1000, createWorker: () => worker });
    const running = runner.validate(Buffer.from('subject'), 'image/jpeg', policy, () => authorized);
    if (cause === 'revoked') authorized = false;
    while (worker.terminations === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    worker.emit('message', valid);
    worker.emit('error', new Error('late'));
    worker.release();
    assert.equal((await running).reason, cause);
    assert.equal(worker.terminations, 1);
  }
});
test('bad worker output, errors, exit, startup failure and oversized input never validate (#1112)', async () => {
  for (const event of ['message', 'error', 'exit'] as const) {
    const worker = new ControlledWorker();
    worker.release();
    const running = new C2paRunner({ createWorker: () => worker }).validate(Buffer.from('subject'), 'image/jpeg', policy);
    await nextTurn();
    worker.emit(event, event === 'error' ? new Error('failed') : event === 'exit' ? 1 : { outcome: 'valid' });
    assert.equal((await running).outcome, 'unverifiable');
    assert.equal(worker.terminations, 1);
  }
  let startupCopy: Uint8Array | undefined;
  const runner = new C2paRunner({
    createWorker: (request) => {
      startupCopy = request.bytes;
      throw new Error('startup');
    },
  });
  assert.equal((await runner.validate(Buffer.from('subject'), 'image/jpeg', policy)).reason, 'unavailable');
  assert.ok(startupCopy?.every((byte) => byte === 0));
  assert.equal((await runner.validate(Buffer.alloc(C2PA_SUBJECT_LIMIT + 1), 'image/jpeg', policy)).reason, 'incomplete');
  assert.equal((await runner.validate(Buffer.from('subject'), 'image/jpeg', policy, () => false)).reason, 'revoked');
  assert.throws(() => new C2paRunner({ deadlineMs: 0 }));
});
