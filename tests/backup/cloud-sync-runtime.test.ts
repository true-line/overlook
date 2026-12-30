import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { CloudSyncRuntime } from '../../src/main/backup/cloud-sync-runtime.js';
import { CloudObjectStore } from '../../src/main/backup/cloud-object-store.js';
import { MockProvider } from '../../src/main/backup/mock-provider.js';
import { createTrackedBackupRunner } from '../../src/main/backup/backup-run-lifecycle.js';
import { checkCloudBackup, type CloudBackupHooks } from '../../src/main/backup/cloud-backup-hooks.js';
import { toRestoreError, RestoreError } from '../../src/main/backup/restore-types.js';
import { channels, events } from '../../src/shared/ipc/channels.js';
import type { BackupRunResult } from '../../src/main/backup/backup-engine.js';
import { ID } from './cloud-catalog-fixture.js';

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'overlook-cloud-runtime-'));
  const provider = new MockProvider({ rootDir: root, libraryId: ID, accountIdentity: { accountId: 'a', accountLabel: 'Synthetic' } });
  let account = 'a';
  const received: Array<{ account: string; logical: string }> = [];
  const interactive: boolean[] = [];
  const contexts: string[] = [];
  let versioned = false;
  const runtime = new CloudSyncRuntime({
    libraryId: ID,
    admit: () => undefined,
    accountId: () => account,
    createContext: async (raw, signal, uploadSignal, admit) => {
      const identity = await raw.accountIdentity(signal);
      contexts.push(identity.accountId);
      const objects = new CloudObjectStore({
        provider: raw,
        objects: {},
        signal: uploadSignal,
        save: () => undefined,
        saveBinding: (logical) => {
          admit();
          received.push({ account: identity.accountId, logical });
        },
      });
      return {
        accountId: identity.accountId,
        objects,
        versioned: () => versioned,
        remove: () => Promise.resolve(),
        coordinator: {
          beforeRun: (manual: boolean) => {
            interactive.push(manual);
            return Promise.resolve('conflict' as const);
          },
          publish: () => Promise.resolve(),
        },
      };
    },
  });
  t.after(async () => {
    await runtime.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    provider,
    runtime,
    view: runtime.wrap(provider),
    received,
    contexts,
    interactive,
    selectAccount: (value: string) => {
      account = value;
      provider.setAccountIdentity({ accountId: value, accountLabel: 'Synthetic' });
    },
    versioned: () => {
      versioned = true;
    },
  };
}
function gate() {
  let resolve = (): void => {
    throw new Error('not ready');
  };
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('cloud runtime stages data without overwriting legacy bytes and does not invent a public copy capability', async (t) => {
  const w = setup(t);
  const logical = 'blobs/aa/original';
  await w.provider.put(logical, Readable.from(['legacy ciphertext']));
  assert.equal((await buffer(await w.view.getStream(logical))).toString(), 'legacy ciphertext');
  await w.view.put(logical, Readable.from(['new immutable ciphertext']));
  assert.equal((await buffer(await w.view.getStream(logical))).toString(), 'new immutable ciphertext');
  assert.equal((await buffer(await w.provider.getStream(logical))).toString(), 'legacy ciphertext');
  assert.equal(w.view.copyIfAbsent, undefined);
  await assert.rejects(w.view.put('recovery/bootstrap.ovrb', Readable.from(['cannot bypass main'])), /versioned/u);
  assert.equal(await w.runtime.hooks(() => 'mock').beforeRun(false), 'conflict');
  assert.deepEqual(w.interactive, [false]);
  w.versioned();
  await assert.rejects(w.view.getStream('blobs/aa/missing'), /absent/u);
});

test('closing a cloud runtime cancels callers, ignores late upload acknowledgement, and preserves completed legacy data', async (t) => {
  const w = setup(t);
  const logical = 'blobs/aa/original';
  await w.provider.put(logical, Readable.from(['legacy']));
  const entered = gate();
  const release = gate();
  const settled = gate();
  const put = w.provider.put.bind(w.provider);
  w.provider.put = async (path, source) => {
    const bytes = await buffer(source);
    entered.resolve();
    await release.promise;
    try {
      return await put(path, Readable.from([bytes]));
    } finally {
      settled.resolve();
    }
  };
  const pending = w.view.put(logical, Readable.from(['late upload']));
  await entered.promise;
  await w.runtime.close();
  await assert.rejects(pending, /abort/u);
  release.resolve();
  await settled.promise;
  assert.deepEqual(w.received, []);
  assert.equal((await buffer(await w.provider.getStream(logical))).toString(), 'legacy');
  await assert.rejects(w.view.getStream(logical), /abort/u);
});

test('a deliberate account change constructs isolated context and never reuses the previous account bindings', async (t) => {
  const w = setup(t);
  await w.view.put('blobs/aa/first', Readable.from(['account a bytes']));
  w.selectAccount('b');
  await w.view.put('blobs/bb/second', Readable.from(['account b bytes']));
  assert.deepEqual(w.contexts, ['a', 'b']);
  assert.deepEqual(w.received, [
    { account: 'a', logical: 'blobs/aa/first' },
    { account: 'b', logical: 'blobs/bb/second' },
  ]);
});

test('tracked automatic backup reports conflict distinctly and keeps the existing typed IPC contract', async () => {
  const result: BackupRunResult = {
    uploaded: 0,
    failed: 0,
    manifestUploaded: false,
    skipped: 'cloud-conflict',
    blockedRemoteOnly: 0,
    integrity: { checked: 0, repaired: 0, unrecoverable: 0, recoveryRepaired: false, failed: false },
  };
  const controllers = new Set<AbortController>();
  const runs = new Set<Promise<BackupRunResult>>();
  const work: number[] = [];
  const manual: Array<boolean | undefined> = [];
  const completed: unknown[] = [];
  const run = createTrackedBackupRunner({
    engine: {
      run: (_signal, interactive) => {
        manual.push(interactive);
        return Promise.resolve(result);
      },
    },
    controllers,
    runs,
    workChanged: (delta) => work.push(delta),
    completed: (payload) => completed.push(events.backupCompleted.payload.parse(payload)),
  });
  assert.equal((await run(true)).skipped, 'cloud-conflict');
  assert.deepEqual(manual, [false]);
  assert.deepEqual(work, [1, -1]);
  assert.equal(controllers.size, 0);
  assert.equal(runs.size, 0);
  assert.equal(events.backupCompleted.payload.parse(completed[0]).cloudConflict, true);
  assert.equal(
    channels.backupRun.response.parse({ uploaded: 0, failed: 0, skipped: 'cloud-conflict', integrity: result.integrity }).skipped,
    'cloud-conflict',
  );
});

test('cloud backup reports legacy authorization failure and leaves cancellation as an abort', async () => {
  const audit: string[] = [];
  const report = (line: string): void => {
    audit.push(line);
  };
  const hooks: CloudBackupHooks = {
    active: () => true,
    beforeRun: () => Promise.reject(new RestoreError('auth', 'private provider detail')),
    publish: () => Promise.resolve(),
  };
  assert.deepEqual(await checkCloudBackup(hooks, true, report), { skipped: 'cloud-check-failed', cloudCheckFailure: 'auth' });
  assert.deepEqual(audit, ['BACKUP-CLOUD-CHECK-FAILED reason=auth']);

  const caller = new AbortController();
  const aborting: CloudBackupHooks = {
    ...hooks,
    beforeRun: () => {
      caller.abort();
      return Promise.resolve('ready');
    },
  };
  await assert.rejects(checkCloudBackup(aborting, true, report, caller.signal), { name: 'AbortError' });
  assert.deepEqual(audit, ['BACKUP-CLOUD-CHECK-FAILED reason=auth']);
});

test('cloud backup does not treat local disk exhaustion as provider quota', async () => {
  const localError = Object.assign(new Error('disk exhausted'), { code: 'ENOSPC' });
  const hooks: CloudBackupHooks = {
    active: () => true,
    beforeRun: () => Promise.reject(toRestoreError(localError)),
    publish: () => Promise.resolve(),
  };
  assert.deepEqual(await checkCloudBackup(hooks, true, () => undefined), {
    skipped: 'cloud-check-failed',
    cloudCheckFailure: 'unavailable',
  });
});

test('joined backup callers share one failure notice, and retry can report a new failure', async () => {
  const failure: BackupRunResult = {
    uploaded: 0,
    failed: 0,
    manifestUploaded: false,
    skipped: 'cloud-check-failed',
    cloudCheckFailure: 'quota',
    blockedRemoteOnly: 0,
    integrity: { checked: 0, repaired: 0, unrecoverable: 0, recoveryRepaired: false, failed: false },
  };
  const first = gate();
  let sweep = first.promise.then(() => failure);
  const completed: unknown[] = [];
  const run = createTrackedBackupRunner({
    engine: { run: () => sweep },
    controllers: new Set(),
    runs: new Set(),
    workChanged: () => undefined,
    completed: (payload) => completed.push(events.backupCompleted.payload.parse(payload)),
  });
  const joined = Promise.all([run(true), run(false)]);
  first.resolve();
  assert.deepEqual(await joined, [failure, failure]);
  assert.equal(completed.length, 1);
  assert.equal(events.backupCompleted.payload.parse(completed[0]).cloudCheckFailure, 'quota');

  sweep = Promise.resolve(failure);
  await run(false);
  assert.equal(completed.length, 2);
});

test('a cancelled preflight publishes no completion and releases the tracked run', async () => {
  const held = gate();
  const controllers = new Set<AbortController>();
  const runs = new Set<Promise<BackupRunResult>>();
  const completed: unknown[] = [];
  const success: BackupRunResult = {
    uploaded: 0,
    failed: 0,
    manifestUploaded: true,
    skipped: null,
    blockedRemoteOnly: 0,
    integrity: { checked: 0, repaired: 0, unrecoverable: 0, recoveryRepaired: false, failed: false },
  };
  const hooks: CloudBackupHooks = {
    active: () => true,
    beforeRun: () => held.promise.then(() => 'ready'),
    publish: () => Promise.resolve(),
  };
  const run = createTrackedBackupRunner({
    engine: {
      run: async (signal) => {
        await checkCloudBackup(hooks, true, () => undefined, signal);
        return success;
      },
    },
    controllers,
    runs,
    workChanged: () => undefined,
    completed: (result) => completed.push(result),
  });
  const caller = new AbortController();
  const pending = assert.rejects(run(false, caller.signal), { name: 'AbortError' });
  caller.abort();
  held.resolve();
  await pending;
  assert.equal(controllers.size, 0);
  assert.equal(runs.size, 0);
  assert.equal(completed.length, 0);

  assert.equal(await run(false), success);
  assert.equal(completed.length, 1);
});

for (const late of ['success', 'failure'] as const)
  test(`caller cancellation releases an active cloud upload before late ${late}, without poisoning retries`, async (t) => {
    const w = setup(t);
    const logical = 'blobs/aa/original';
    await w.provider.put(logical, Readable.from(['legacy']));
    const entered = gate();
    const release = gate();
    const settled = gate();
    const put = w.provider.put.bind(w.provider);
    let first = true;
    w.provider.put = async (path, source) => {
      if (!first) return put(path, source);
      first = false;
      const bytes = await buffer(source);
      entered.resolve();
      await release.promise;
      try {
        if (late === 'failure') throw new Error('late upload failure');
        return await put(path, Readable.from([bytes]));
      } finally {
        settled.resolve();
      }
    };
    const caller = new AbortController();
    const pending = w.view.put(logical, Readable.from(['cancelled bytes']), caller.signal);
    let outcome = 'pending';
    void pending.then(
      () => {
        outcome = 'completed';
      },
      () => {
        outcome = 'rejected';
      },
    );
    try {
      await entered.promise;
      caller.abort();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(outcome, 'rejected', 'the caller must return while the server operation is still gated');
      assert.deepEqual(w.received, []);
      await w.view.put(logical, Readable.from(['retry ciphertext']));
      assert.equal((await buffer(await w.view.getStream(logical))).toString(), 'retry ciphertext');
    } finally {
      release.resolve();
      await settled.promise;
      await pending.catch(() => undefined);
    }
    assert.equal((await buffer(await w.view.getStream(logical))).toString(), 'retry ciphertext');
    assert.equal((await buffer(await w.provider.getStream(logical))).toString(), 'legacy');
  });

test('caller cancellation releases a stalled cloud verification and leaves the library usable', async (t) => {
  const w = setup(t);
  const logical = 'blobs/aa/original';
  await w.view.put(logical, Readable.from(['verified ciphertext']));
  const entered = gate();
  const release = gate();
  const settled = gate();
  const verify = w.provider.verify.bind(w.provider);
  let first = true;
  w.provider.verify = async (path) => {
    const found = await verify(path);
    if (!first) return found;
    first = false;
    entered.resolve();
    await release.promise;
    settled.resolve();
    return found;
  };
  const caller = new AbortController();
  const pending = w.view.verify(logical, caller.signal);
  let outcome = 'pending';
  void pending.then(
    () => {
      outcome = 'completed';
    },
    () => {
      outcome = 'rejected';
    },
  );
  try {
    await entered.promise;
    caller.abort();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(outcome, 'rejected');
  } finally {
    release.resolve();
    await settled.promise;
    await pending.catch(() => undefined);
  }
  assert.ok((await w.view.verify(logical)).bytes > 0);
});
