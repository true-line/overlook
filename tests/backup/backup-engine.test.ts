import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';

import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';

import { BlobStore } from '../../src/main/blobs/blob-store.js';
import { BackupEngine, type BackupEngineDeps, type BackupSettings, type NetworkKind } from '../../src/main/backup/backup-engine.js';
import { FaultInjectingProvider, MockProvider } from '../../src/main/backup/mock-provider.js';
import { ProviderError } from '../../src/main/backup/provider.js';
import type { RecoveryBootstrapPublication } from '../../src/main/backup/recovery-bootstrap.js';
import { SyncLedger } from '../../src/main/backup/sync-ledger.js';
import { createBackupClaimDeps } from '../../src/main/db/backup-claims.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { KeyringRepository } from '../../src/main/db/keyring-repository.js';
import { PhotosRepository } from '../../src/main/db/photos-repository.js';
import { run } from '../../src/main/db/sql.js';
import { sampleJpeg } from '../../src/main/library/seed.js';
import type { EnvelopeKey } from '../../src/main/crypto/envelope.js';
import type { PhotoInsert, SyncStatus } from '../../src/shared/library/types.js';

const NO_INTEGRITY_FINDINGS = {
  checked: 0,
  repaired: 0,
  unrecoverable: 0,
  recoveryRepaired: false,
  failed: false,
} as const;

// #105 exit criteria against real components: mock-provider integration —
// a full backup clears pendingCount, a killed/failed run resumes, and the
// throttle / Wi-Fi / auto settings are respected (fault-injected).

async function world(count: number, overrides?: { settings?: Partial<BackupSettings>; network?: NetworkKind; now?: () => number }) {
  const dataDir = mkdtempSync(join(tmpdir(), 'overlook-backup-'));
  const db = openLibraryDatabase({ path: join(dataDir, 'library.db'), dbKey: randomBytes(32) });
  run(db, `INSERT OR IGNORE INTO keys (id, wrapped_key, created_at) VALUES (1, 'test', '2026-07-13T00:00:00.000Z')`);
  const repo = new PhotosRepository(db);
  const store = new BlobStore({ dataDir });
  await store.init();
  const key: EnvelopeKey = { id: 1, key: randomBytes(32) };
  for (let index = 0; index < count; index += 1) {
    const bytes = sampleJpeg(index);
    const ref = await store.putOriginal(Readable.from([bytes]), key, `P${String(index)}`);
    repo.insert({
      id: `P${String(index)}`,
      fileName: `IMG_${String(index)}.JPG`,
      fileKind: 'jpeg',
      width: 1,
      height: 1,
      bytes: ref.bytes,
      contentHash: ref.contentHash,
      camera: null,
      lens: null,
      iso: null,
      aperture: null,
      shutter: null,
      focalLength: null,
      takenAt: null,
      gpsLat: null,
      gpsLon: null,
      place: null,
      importedAt: `2026-07-13T00:0${String(index % 10)}:00.000Z`,
      importSource: 'test',
      keyId: 1,
    } satisfies PhotoInsert);
  }
  const provider = new MockProvider({ rootDir: mkdtempSync(join(tmpdir(), 'overlook-remote-')) });
  const faulty = new FaultInjectingProvider(provider);
  const ledger = new SyncLedger(db);
  const sleeps: number[] = [];
  const progress: [number, number][] = [];
  const pendingCounts: number[] = [];
  const audits: string[] = [];
  const syncUpdates: { id: string; syncState: SyncStatus }[] = [];
  const bootstrapGenerations: number[] = [];
  const bootstrapPublications: RecoveryBootstrapPublication[] = [];
  let clock = 0;
  const settings: BackupSettings = {
    throttlePercent: null,
    wifiOnly: false,
    autoBackupOnImport: false,
    ...overrides?.settings,
  };
  const deps: BackupEngineDeps = {
    provider: faulty,
    ledger,
    dirtyPhotos: () => repo.dirtyPhotos(),
    encryptedStream: (hash) => store.getEncryptedStream(hash),
    sealManifest: (json) => Promise.resolve(Buffer.from(json)),
    sealRecoveryBootstrap: (publication) => {
      bootstrapGenerations.push(publication.manifestGeneration);
      bootstrapPublications.push(publication);
      return Buffer.from(`recovery-bootstrap-${String(publication.manifestGeneration)}`);
    },
    libraryId: () => '01JZZZZZZZZZZZZZZZZZZZZZZZ',
    manifestSnapshot: () => repo.manifestSnapshot(),
    settings: () => settings,
    network: () => overrides?.network ?? 'wifi',
    events: { progress: (done, total) => progress.push([done, total]) },
    now: overrides?.now ?? (() => (clock += 40)),
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    pendingCountChanged: (count) => pendingCounts.push(count),
    pendingCount: () => repo.pendingCount(),
    syncStateChanged: (updates) => syncUpdates.push(...updates),
    audit: (line) => audits.push(line),
    integrityScrub: () => Promise.resolve({ checked: 0, repaired: 0, unrecoverable: 0, cycleComplete: false }),
    recoveryGenerationHealthy: () => Promise.resolve(true),
    // #741 production wiring: preflight claim lookup, local presence, and
    // durable manifest debt all resolve against the same library DB.
    ...createBackupClaimDeps(db, store),
  };
  return {
    deps,
    keys: new KeyringRepository(db),
    repo,
    ledger,
    store,
    provider,
    faulty,
    sleeps,
    progress,
    pendingCounts,
    audits,
    syncUpdates,
    bootstrapGenerations,
    bootstrapPublications,
    engine: new BackupEngine(deps),
  };
}

describe('backup engine (#105)', () => {
  test('a cloud check failure preserves committed reconciliation and skips the local upload sweep', async () => {
    const w = await world(2);
    const engine = new BackupEngine({
      ...w.deps,
      cloudSync: {
        active: () => true,
        beforeRun: () => {
          // Simulate a committed incoming exclusion before a later cloud operation fails.
          w.ledger.markExcluding('P0', 'user', '2026-07-13T00:00:00.000Z');
          w.ledger.markExcluded('P0');
          return Promise.reject(new ProviderError('staging refused', 'quota'));
        },
        publish: () => Promise.resolve(),
      },
    });

    assert.equal(w.repo.pendingCount(), 2);
    const result = await engine.run();
    assert.equal(result.skipped, 'cloud-check-failed');
    assert.equal(result.cloudCheckFailure, 'quota');
    assert.deepEqual(w.progress, []);
    assert.equal(w.ledger.coverage('P0')?.coverage, 'excluded');
    assert.equal(w.ledger.isDirty('P1'), true);
    assert.equal(w.repo.pendingCount(), 1);
  });

  test('caller cancellation preserves dirty state and skips bandwidth rest', async () => {
    const w = await world(1, { settings: { throttlePercent: 10 } });
    const controller = new AbortController();
    w.faulty.put = (_path, source, signal?: AbortSignal) => {
      source.destroy();
      assert.equal(signal, controller.signal);
      controller.abort();
      return Promise.reject(new DOMException('canceled', 'AbortError'));
    };
    const result = await w.engine.run(controller.signal);
    assert.deepEqual([result.uploaded, result.failed], [0, 0]);
    assert.equal(w.ledger.status('P0'), 'local');
    assert.equal(w.ledger.isDirty('P0'), true);
    assert.deepEqual(w.sleeps, []);
  });

  test('cancellation releases a bandwidth rest without waiting for its timer', async () => {
    const w = await world(2, { settings: { throttlePercent: 10 } });
    const controller = new AbortController();
    const throttle = new EventEmitter();
    const started = once(throttle, 'start');
    const rest = once(throttle, 'release').then(() => undefined);
    const engine = new BackupEngine({
      ...w.deps,
      sleep: () => {
        throttle.emit('start');
        return rest;
      },
    });
    const running = engine.run(controller.signal);
    await started;
    controller.abort();
    try {
      const result = await Promise.race([
        running,
        new Promise<never>((_resolve, reject) => setImmediate(() => reject(new Error('cancellation waited for throttle')))),
      ]);
      assert.deepEqual([result.uploaded, result.failed], [1, 0]);
      assert.equal(w.ledger.isDirty('P1'), true);
    } finally {
      throttle.emit('release');
      await running;
    }
  });

  test('large locked queues emit one bounded audit record per run (#1134)', async () => {
    const w = await world(0);
    const engine = new BackupEngine({
      ...w.deps,
      lockedDirtySnapshot: () => ({ photoIds: Array.from({ length: 94_000 }, (_, index) => `P${String(index)}`), keyIds: [2, 3] }),
    });
    await engine.run();
    await engine.run();
    assert.deepEqual(w.audits, ['BACKUP-SKIP-LOCKED skips=94000 key=2,3', 'BACKUP-SKIP-LOCKED skips=94000 key=2,3']);
  });

  test('queue setup uses bulk custody selection before the first progress event (#1134)', async () => {
    const w = await world(12);
    let started = false;
    const engine = new BackupEngine({
      ...w.deps,
      unavailableKeyIdsForPhoto: (id) => {
        assert.equal(started, true, 'initial queue setup must not perform per-photo custody lookups');
        return w.deps.unavailableKeyIdsForPhoto?.(id) ?? [];
      },
      events: {
        progress: () => {
          started = true;
        },
      },
    });
    assert.equal((await engine.run()).uploaded, 12);
  });

  test('locked dirty originals stay pending only after key reimport (#1134)', async () => {
    const w = await world(1);
    w.keys.setPresent(1, false);
    const engine = new BackupEngine({
      ...w.deps,
      encryptedStream: () => {
        throw new Error('locked original must not open');
      },
    });
    assert.equal(w.repo.pendingCount(), 0);
    assert.equal(w.ledger.pendingCount(), 0);
    assert.deepEqual(w.repo.dirtyPhotos(), []);
    const skipped = await engine.run();
    assert.equal(skipped.uploaded, 0);
    assert.equal(skipped.failed, 0);
    assert.equal(skipped.manifestUploaded, true, 'skipped work creates no new publication attempt');
    assert.equal((await w.provider.list('manifest')).length, 0);
    engine.oweManifest();
    assert.equal((await engine.run()).manifestUploaded, false, 'independent publication debt cannot claim an absent remote blob');
    assert.equal(w.ledger.isDirty('P0'), true);
    assert.equal(w.ledger.status('P0'), 'local');
    assert.ok(w.audits.includes('BACKUP-SKIP-LOCKED skips=1 key=1'));
    assert.equal(w.repo.manifestSnapshot().photos.length, 1);
    assert.equal(w.repo.manifestSnapshot().keyring.length, 1);
    w.keys.setPresent(1, true);
    assert.equal(w.repo.pendingCount(), 1);
    assert.equal(w.ledger.pendingCount(), 1);
    const resumed = await w.engine.run();
    assert.equal(resumed.uploaded, 1);
    assert.equal(resumed.manifestUploaded, true);
    assert.equal(w.repo.pendingCount(), 0);
  });

  test('locked manifest-only debt keeps its row and key in a published manifest (#1134)', async () => {
    const w = await world(1);
    await w.engine.run();
    w.ledger.setStatus('P0', 'offloaded');
    w.ledger.markDirty('P0');
    w.keys.setPresent(1, false);
    const engine = new BackupEngine({
      ...w.deps,
      encryptedStream: () => {
        throw new Error('locked original must not open');
      },
    });
    engine.oweManifest();
    const result = await engine.run();
    assert.equal(result.failed, 0);
    assert.equal(result.uploaded, 0);
    assert.equal(result.manifestUploaded, true);
    const published = JSON.parse((await buffer(await w.provider.getStream('manifest/gen-2.ovlk'))).toString('utf8')) as {
      schema: number;
      photos: { id: string; keyId: number }[];
      keyring: { keyId: number }[];
    };
    assert.equal(published.schema, 18);
    assert.deepEqual(
      published.photos.map(({ id, keyId }) => ({ id, keyId })),
      [{ id: 'P0', keyId: 1 }],
    );
    assert.deepEqual(
      published.keyring.map(({ keyId }) => keyId),
      [1],
    );
    assert.equal(w.ledger.isDirty('P0'), true, 'skipping must preserve manifest-only dirt');
    assert.equal(w.repo.pendingCount(), 0);
    w.keys.setPresent(1, true);
    assert.equal(w.repo.pendingCount(), 1);
    await engine.run();
    assert.equal(w.ledger.isDirty('P0'), false);
  });

  test('key removal while a run awaits skips subsequent originals without upload errors (#1134)', async () => {
    const w = await world(2);
    const opened: string[] = [];
    const engine = new BackupEngine({
      ...w.deps,
      encryptedStream: (hash) => {
        opened.push(hash);
        return w.store.getEncryptedStream(hash);
      },
      pendingCountChanged: () => w.keys.setPresent(1, false),
    });
    const result = await engine.run();
    assert.equal(result.uploaded, 1);
    assert.equal(result.failed, 0);
    assert.equal(w.ledger.isDirty('P1'), true);
    assert.equal(w.ledger.status('P1'), 'local');
    assert.equal(w.repo.pendingCount(), 0);
    assert.equal(new Set(opened).size, 1);
    assert.ok(w.audits.includes('BACKUP-SKIP-LOCKED skips=1 key=1'));
  });

  test('manifest reconciliation cannot reupload a locked synced original (#1134)', async () => {
    const w = await world(1);
    await w.engine.run();
    const blob = (await w.provider.list('blobs'))[0];
    assert.ok(blob);
    await w.provider.delete(blob.path);
    w.ledger.markDirty('P0');
    w.keys.setPresent(1, false);
    const engine = new BackupEngine({
      ...w.deps,
      encryptedStream: () => {
        throw new Error('reconciliation must not open locked original');
      },
    });
    engine.oweManifest();
    const result = await engine.run();
    assert.equal(result.failed, 0);
    assert.equal(result.uploaded, 0);
    assert.equal(result.manifestUploaded, false);
    assert.equal(result.blockedRemoteOnly, 1);
    assert.equal(w.ledger.status('P0'), 'synced');
    assert.equal(w.ledger.isDirty('P0'), true);
    assert.equal((await w.provider.list('blobs')).length, 0);
    assert.deepEqual(
      w.audits.filter((line) => line.startsWith('BACKUP-SKIP-LOCKED')),
      ['BACKUP-SKIP-LOCKED skips=1 key=1'],
    );
  });

  test('EXIT CRITERIA: a full backup clears pendingCount, uploads ciphertext as-is + a manifest', async () => {
    const w = await world(3);
    assert.equal(w.ledger.pendingCount(), 3);
    const result = await w.engine.run();
    assert.deepEqual(result, {
      uploaded: 3,
      failed: 0,
      manifestUploaded: true,
      skipped: null,
      integrity: NO_INTEGRITY_FINDINGS,
      blockedRemoteOnly: 0,
    });
    assert.equal(w.ledger.pendingCount(), 0);
    assert.equal(w.ledger.status('P0'), 'synced');
    assert.deepEqual(w.syncUpdates, [
      { id: 'P0', syncState: 'synced' },
      { id: 'P1', syncState: 'synced' },
      { id: 'P2', syncState: 'synced' },
    ]);
    assert.notEqual(w.ledger.lastBackupAt(), null);

    // Remote blob bytes are the LOCAL CIPHERTEXT, byte-for-byte.
    const [item] = w.repo.dirtyPhotos().length === 0 ? [{ contentHash: '' }] : [];
    void item;
    const rows = await w.provider.list('blobs');
    assert.equal(rows.length, 3);
    const first = rows[0];
    const remote = await buffer(await w.provider.getStream(first?.path ?? ''));
    const localHash = first?.path.split('/').at(-1) ?? '';
    const local = await buffer(w.store.getEncryptedStream(localHash));
    assert.deepEqual(remote, local);

    const manifests = await w.provider.list('manifest');
    assert.deepEqual(
      manifests.map((entry) => entry.path),
      ['manifest/gen-1.ovlk'],
    );
    // The manifest describes EVERY live photo, not the (now-clean) batch —
    // restore without a local DB depends on it (PR #203 review, P1).
    const sealed = await buffer(await w.provider.getStream('manifest/gen-1.ovlk'));
    const manifest = JSON.parse(sealed.toString('utf8')) as { schema: number; generatedAt: string; photos: { id: string }[] };
    assert.equal(manifest.schema, 18);
    assert.equal(manifest.photos.length, 3);
    assert.equal((await w.provider.list('recovery')).length, 1, 'the fresh-machine key bootstrap landed first');
    assert.deepEqual(w.bootstrapGenerations, [1]);
    assert.deepEqual(w.bootstrapPublications[0], {
      generatedAt: manifest.generatedAt,
      manifestGeneration: 1,
      manifestSha256: createHash('sha256').update(sealed).digest('hex'),
      previousManifest: null,
    });
    // Aggregate progress is ordered 0..3 over the batch.
    assert.deepEqual(w.progress[0], [0, 3]);
    assert.deepEqual(w.progress.at(-1), [3, 3]);
  });

  test('manifest generations advance and prune past N=2', async () => {
    const w = await world(1);
    await w.engine.run();
    w.ledger.markDirty('P0');
    await w.engine.run();
    w.ledger.markDirty('P0');
    await w.engine.run();
    const manifests = (await w.provider.list('manifest')).map((entry) => entry.path).sort();
    assert.deepEqual(manifests, ['manifest/gen-2.ovlk', 'manifest/gen-3.ovlk']);
    assert.deepEqual(w.bootstrapGenerations, [1, 2, 3]);
    const second = await w.provider.verify('manifest/gen-2.ovlk');
    assert.deepEqual(w.bootstrapPublications[2]?.previousManifest, { generation: 2, sha256: second.sha256 });
  });

  test('manifest generation—not wall time—binds bootstrap-first interruption and retry (#996)', async () => {
    const w = await world(1, { now: () => 100 });
    await w.engine.run();
    w.engine.oweManifest();
    const put = w.deps.provider.put.bind(w.deps.provider);
    w.deps.provider.put = (path, bytes) =>
      path === 'manifest/gen-2.ovlk'
        ? Promise.reject(new ProviderError('interrupted manifest publish', 'transient', 'provider', true))
        : put(path, bytes);

    assert.equal((await w.engine.run()).manifestUploaded, false);
    assert.deepEqual(w.bootstrapGenerations, [1, 2]);
    w.deps.provider.put = put;
    assert.equal((await w.engine.run()).manifestUploaded, true);
    assert.deepEqual(w.bootstrapGenerations, [1, 2, 2], 'the retry reuses N because no manifest N was published');
    assert.deepEqual(
      (await w.provider.list('manifest')).map((entry) => entry.path),
      ['manifest/gen-1.ovlk', 'manifest/gen-2.ovlk'],
    );
  });

  test('unsafe remote generation fails before refreshing the recovery bootstrap (#996)', async () => {
    const w = await world(1);
    await w.engine.run();
    await w.provider.put(`manifest/gen-${String(Number.MAX_SAFE_INTEGER + 1)}.ovlk`, Readable.from([Buffer.from('untrusted')]));
    w.engine.oweManifest();

    assert.equal((await w.engine.run()).manifestUploaded, false);
    assert.deepEqual(w.bootstrapGenerations, [1]);
  });

  test('EXIT CRITERIA: transient failures retry with backoff, then error; the next run RESUMES', async () => {
    const w = await world(2);
    w.faulty.arm('put');
    const first = await w.engine.run();
    assert.deepEqual({ uploaded: first.uploaded, failed: first.failed }, { uploaded: 0, failed: 2 });
    assert.equal(w.ledger.status('P0'), 'error');
    assert.equal(w.ledger.pendingCount(), 2, 'errored rows stay dirty');
    // Two items × two backoffs (500, 1000) before the third attempt fails.
    assert.deepEqual(w.sleeps, [500, 1000, 500, 1000]);

    w.faulty.disarm('put');
    const second = await w.engine.run();
    assert.deepEqual({ uploaded: second.uploaded, failed: second.failed }, { uploaded: 2, failed: 0 });
    assert.equal(w.ledger.pendingCount(), 0, 'the dirty set is the resume state');
  });

  test('pending counts are tracked incrementally — never a re-materialized dirty set (113K-import freeze)', async () => {
    const w = await world(3);
    await w.engine.run();
    assert.deepEqual(w.pendingCounts, [2, 1, 0], 'each verified upload decrements once');

    const failing = await world(2);
    failing.faulty.arm('put');
    await failing.engine.run();
    assert.deepEqual(failing.pendingCounts, [2, 2], 'failed rows stay pending');
    assert.equal(failing.ledger.pendingCount(), 2, 'emitted count matches the ledger');
  });

  test('a row dirtied mid-run survives the incremental count: the final emission is the live DB count (PR #831 review)', async () => {
    const w = await world(3);
    const originalProgress = w.deps.events.progress.bind(w.deps.events);
    w.deps.events.progress = (done, total, photoId) => {
      originalProgress(done, total, photoId);
      // An edit lands between uploads — after P0 is synced, its user dirties
      // it again. The markDirty site emits its own live count in production;
      // a later per-item emission must not bury it under the stale snapshot.
      if (done === 2) {
        w.ledger.markDirty('P0');
      }
    };
    await w.engine.run();
    assert.equal(w.repo.pendingCount(), 1, 'the mid-run edit is next-run work');
    assert.deepEqual(w.pendingCounts, [2, 1, 0, 1], 'the run ends by reconciling to the authoritative count');
  });

  test('object-scoped transient failures never trip the circuit breaker', async () => {
    const w = await world(12);
    (w.deps.provider as { put: typeof w.deps.provider.put }).put = () =>
      Promise.reject(new ProviderError('object busy', 'transient', 'object'));
    const result = await w.engine.run();
    assert.deepEqual({ uploaded: result.uploaded, failed: result.failed }, { uploaded: 0, failed: 12 });
    assert.equal(
      w.audits.some((line) => line.startsWith('BACKUP-CIRCUIT-BREAKER')),
      false,
      'per-object trouble is not provider-outage evidence',
    );
  });

  test('circuit breaker: 10 consecutive transient failures abort the sweep; dirty rows resume next run', async () => {
    const w = await world(12);
    w.faulty.arm('put');
    const first = await w.engine.run();
    assert.deepEqual({ uploaded: first.uploaded, failed: first.failed }, { uploaded: 0, failed: 10 });
    const statuses = w.repo.dirtyPhotos().map((row) => row.status);
    assert.equal(statuses.filter((status) => status === 'error').length, 10);
    assert.equal(statuses.filter((status) => status === 'local').length, 2, 'the breaker spared the tail');
    assert.ok(w.audits.some((line) => line.startsWith('BACKUP-CIRCUIT-BREAKER consecutive=10')));
    assert.equal(w.ledger.pendingCount(), 12, 'nothing lost — the dirty set is the resume state');

    w.faulty.disarm('put');
    const second = await w.engine.run();
    assert.deepEqual({ uploaded: second.uploaded, failed: second.failed }, { uploaded: 12, failed: 0 });
    assert.equal(w.ledger.pendingCount(), 0);
  });

  test('auth failure stops the run — retrying the rest cannot help', async () => {
    const w = await world(3);
    w.faulty.arm('auth-expired');
    const result = await w.engine.run();
    assert.deepEqual({ uploaded: result.uploaded, failed: result.failed }, { uploaded: 0, failed: 1 });
    assert.equal(w.ledger.status('P0'), 'error');
    assert.equal(w.ledger.status('P1'), 'local', 'the rest were never attempted');
    assert.deepEqual(w.syncUpdates, [{ id: 'P0', syncState: 'error' }]);
  });

  test('EXIT CRITERIA: the Wi-Fi gate skips on metered; unknown interfaces proceed (recorded heuristic)', async () => {
    const gated = await world(1, { settings: { wifiOnly: true }, network: 'other' });
    assert.deepEqual(await gated.engine.run(), {
      uploaded: 0,
      failed: 0,
      manifestUploaded: true,
      skipped: 'wifi',
      integrity: NO_INTEGRITY_FINDINGS,
      blockedRemoteOnly: 0,
    });
    assert.equal(gated.ledger.pendingCount(), 1);

    const unknown = await world(1, { settings: { wifiOnly: true }, network: 'unknown' });
    assert.equal((await unknown.engine.run()).uploaded, 1);
  });

  test('EXIT CRITERIA: throttle rests between items; unlimited never sleeps', async () => {
    const throttled = await world(2, { settings: { throttlePercent: 50 } });
    await throttled.engine.run();
    const rests = throttled.sleeps.filter((ms) => ms > 0);
    assert.equal(rests.length, 2, 'one rest per item at 50%');

    const unlimited = await world(2);
    await unlimited.engine.run();
    assert.deepEqual(unlimited.sleeps, []);
  });

  test('EXIT CRITERIA (#106): a verify mismatch goes error + stays dirty (re-queued); audit records it', async () => {
    const w = await world(1);
    w.faulty.arm('verify-mismatch');
    const result = await w.engine.run();
    assert.deepEqual({ uploaded: result.uploaded, failed: result.failed }, { uploaded: 0, failed: 1 });
    assert.equal(w.ledger.status('P0'), 'error', 'the cloud-alert state');
    assert.equal(w.ledger.pendingCount(), 1, 're-queued for the next run');
    assert.ok(w.audits.some((line) => line.startsWith('VERIFY-MISMATCH photo=P0')));

    // Healed: the next run verifies clean and the audit says so.
    w.faulty.disarm('verify-mismatch');
    const second = await w.engine.run();
    assert.equal(second.uploaded, 1);
    assert.equal(w.ledger.status('P0'), 'synced');
    assert.ok(w.audits.some((line) => line.startsWith('VERIFY-OK photo=P0')));
  });

  test('a row killed mid-upload (already syncing, still dirty) RESUMES (PR #203 review)', async () => {
    const w = await world(1);
    w.ledger.setStatus('P0', 'syncing'); // the kill left it here
    const result = await w.engine.run();
    assert.deepEqual({ uploaded: result.uploaded, failed: result.failed }, { uploaded: 1, failed: 0 });
    assert.equal(w.ledger.status('P0'), 'synced');
  });

  test('a failed manifest upload is owed and retried by the NEXT run (PR #203 review)', async () => {
    const w = await world(1);
    // Blobs succeed; the manifest list/put path fails transiently.
    w.faulty.arm('transient-get'); // does not affect put/list
    const originalList = w.deps.provider.list.bind(w.deps.provider);
    let failLists = true;
    (w.deps.provider as { list: typeof originalList }).list = (prefix) => {
      if (failLists && prefix === 'manifest') {
        failLists = false;
        return Promise.reject(new Error('manifest listing exploded'));
      }
      return originalList(prefix);
    };
    const first = await w.engine.run();
    assert.equal(first.uploaded, 1);
    assert.equal(first.manifestUploaded, false, 'the run reports the owed manifest');
    assert.equal(w.ledger.pendingCount(), 0, 'blob rows are truthfully synced');

    // Nothing dirty — the next run still settles the debt.
    const second = await w.engine.run();
    assert.equal(second.manifestUploaded, true);
    assert.equal((await w.provider.list('manifest')).length, 1);
  });

  test('oweManifest(): a clean-world run still uploads a fresh generation (PR #218 review)', async () => {
    const w = await world(1);
    await w.engine.run();
    assert.equal((await w.provider.list('manifest')).length, 1);

    // Nothing dirty, nothing owed: a run uploads no new generation.
    await w.engine.run();
    assert.equal((await w.provider.list('manifest')).length, 1);

    // A soft delete of a synced row changes manifestSnapshot() with pending 0 —
    // the owed generation must land or a backup restore resurrects it.
    w.engine.oweManifest();
    const settle = await w.engine.run();
    assert.equal(settle.manifestUploaded, true);
    assert.equal((await w.provider.list('manifest')).length, 2, 'a new generation landed');
  });

  test('auto-backup-on-import runs only when the setting says so', async () => {
    const off = await world(1);
    off.engine.maybeAutoRun();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(off.ledger.pendingCount(), 1);

    const on = await world(1, { settings: { autoBackupOnImport: true } });
    on.engine.maybeAutoRun();
    // maybeAutoRun is fire-and-forget — poll for the drain instead of racing
    // it with a fixed sleep (50ms flaked on a loaded CI runner).
    const deadline = Date.now() + 10_000;
    while (on.ledger.pendingCount() > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(on.ledger.pendingCount(), 0);
  });

  test('a dirty OFFLOADED row is manifest-only debt: settled by the generation, never uploaded (PR #274 review)', async () => {
    const w = await world(2);
    // Backup everything, then offload P0 the way the offload service leaves
    // it: synced -> offloaded, clean.
    await w.engine.run();
    w.ledger.setStatus('P0', 'offloaded');
    // An edit in the Offloaded view (album add, favorite) dirties the row.
    w.ledger.markDirty('P0');
    assert.equal(w.ledger.pendingCount(), 1);

    const blobsBefore = (await w.provider.list('blobs')).length;
    const result = await w.engine.run();

    // No blob traveled and nothing failed -- the run did not crash on the
    // offloaded -> syncing transition (the pre-#274 behavior)...
    assert.deepEqual(result, {
      uploaded: 0,
      failed: 0,
      manifestUploaded: true,
      skipped: null,
      integrity: NO_INTEGRITY_FINDINGS,
      blockedRemoteOnly: 0,
    });
    assert.equal((await w.provider.list('blobs')).length, blobsBefore);
    // ...a fresh manifest generation carried the edit...
    const manifests = await w.provider.list('manifest');
    assert.equal(manifests.length, 2);
    // ...and the dirt settled with the status untouched.
    assert.equal(w.ledger.pendingCount(), 0);
    assert.equal(w.ledger.status('P0'), 'offloaded');
  });

  test('a failed manifest upload keeps offloaded dirt pending -- the next run settles it (debt survives)', async () => {
    const w = await world(1);
    await w.engine.run();
    w.ledger.setStatus('P0', 'offloaded');
    w.ledger.markDirty('P0');
    w.faulty.arm('put');
    const failed = await w.engine.run();
    assert.equal(failed.manifestUploaded, false);
    assert.equal(w.ledger.pendingCount(), 1, 'unsettled dirt stays visible');
    w.faulty.disarm('put');
    const retried = await w.engine.run();
    assert.equal(retried.manifestUploaded, true);
    assert.equal(w.ledger.pendingCount(), 0);
    assert.equal(w.ledger.status('P0'), 'offloaded');
  });

  test('confirmed remote-only loss fails the backup: no publish, no prune, retained generations intact (#741)', async () => {
    const w = await world(1);
    (w.deps as { integrityScrub: BackupEngineDeps['integrityScrub'] }).integrityScrub = () =>
      Promise.resolve({ checked: 50, repaired: 2, unrecoverable: 1, cycleComplete: false });

    const result = await w.engine.run();
    assert.deepEqual(result.integrity, {
      checked: 50,
      repaired: 2,
      unrecoverable: 1,
      recoveryRepaired: false,
      failed: false,
    });
    // The batch generation landed BEFORE the loss was confirmed; the loss
    // must never publish the old "refreshed" generation on top of it.
    assert.deepEqual(
      (await w.provider.list('manifest')).map((entry) => entry.path),
      ['manifest/gen-1.ovlk'],
      'the retained generation is preserved; no refresh published',
    );
    assert.equal(result.manifestUploaded, false, 'the run fails truthfully');
    assert.ok(!w.audits.includes('INTEGRITY-MANIFEST-REFRESHED'));
    assert.ok(w.audits.includes('INTEGRITY-PUBLISH-BLOCKED unrecoverable=1'));
  });

  test('confirmed loss leaves durable debt: a restarted engine still owes the generation and a clean run settles it (#741)', async () => {
    const w = await world(1);
    (w.deps as { integrityScrub: BackupEngineDeps['integrityScrub'] }).integrityScrub = () =>
      Promise.resolve({ checked: 1, repaired: 0, unrecoverable: 1, cycleComplete: true });
    const blocked = await w.engine.run();
    assert.equal(blocked.manifestUploaded, false);
    assert.equal((await w.provider.list('manifest')).length, 1);

    // The loss resolves (photo deleted / re-imported); a FRESH engine —
    // the restart — must still know the remote is owed a generation.
    (w.deps as { integrityScrub: BackupEngineDeps['integrityScrub'] }).integrityScrub = () =>
      Promise.resolve({ checked: 0, repaired: 0, unrecoverable: 0, cycleComplete: true });
    const restarted = new BackupEngine(w.deps);
    const settled = await restarted.run();
    assert.equal(settled.manifestUploaded, true);
    assert.equal((await w.provider.list('manifest')).length, 2, 'the owed generation landed after restart');
  });

  test('an integrity provider failure is audited without losing completed uploads', async () => {
    const w = await world(1);
    (w.deps as { integrityScrub: BackupEngineDeps['integrityScrub'] }).integrityScrub = () =>
      Promise.reject(new Error('provider unavailable'));

    const result = await w.engine.run();
    assert.equal(result.uploaded, 1);
    assert.deepEqual(result.integrity, {
      checked: 0,
      repaired: 0,
      unrecoverable: 0,
      recoveryRepaired: false,
      failed: true,
    });
    assert.ok(w.audits.includes('INTEGRITY-CHECK-FAILED reason=provider unavailable'));
  });

  test('publication preflight: a restarted engine refuses an incomplete generation, then repairs it from the local original (#741)', async () => {
    const w = await world(2);
    await w.engine.run();
    const [lost] = await w.provider.list('blobs');
    assert.ok(lost !== undefined);
    await w.provider.delete(lost.path);

    // A fresh engine (restart: no presence cache, no verified-upload notes)
    // owes a generation — publication must preflight, refuse, and re-upload
    // from the local original within the run.
    let deadlines = 0;
    const restarted = new BackupEngine({
      ...w.deps,
      publicationTimeoutSignal: (ms) => {
        assert.equal(ms, 120_000);
        deadlines += 1;
        return new AbortController().signal;
      },
    });
    restarted.oweManifest();
    const result = await restarted.run();
    assert.equal(result.manifestUploaded, true);
    assert.equal(deadlines, 1, 'publication retries must not reset the budget');
    assert.equal(result.blockedRemoteOnly, 0);
    assert.equal(result.uploaded, 1, 'the missing blob re-uploaded from local');
    assert.ok(w.audits.some((line) => line.startsWith('MANIFEST-INCOMPLETE count=1')));
    assert.equal((await w.provider.list('blobs')).length, 2, 'the provider holds every referenced blob again');
    assert.equal((await w.provider.list('manifest')).length, 2);
  });

  test('publication preflight fails closed when a referenced blob is remote-only and absent (#741)', async () => {
    const w = await world(1);
    await w.engine.run();
    const [lost] = await w.provider.list('blobs');
    assert.ok(lost !== undefined);
    await w.provider.delete(lost.path);
    const contentHash = lost.path.split('/').at(-1) ?? '';
    await w.store.deleteOriginal(contentHash);

    const restarted = new BackupEngine(w.deps);
    restarted.oweManifest();
    const result = await restarted.run();
    assert.equal(result.manifestUploaded, false, 'no incomplete generation publishes');
    assert.equal(result.blockedRemoteOnly, 1);
    assert.deepEqual(
      (await w.provider.list('manifest')).map((entry) => entry.path),
      ['manifest/gen-1.ovlk'],
      'nothing published, nothing pruned',
    );
    assert.equal(w.ledger.status('P0'), 'synced', 'the claim is never flipped by the publication path');
    assert.ok(w.audits.some((line) => line.startsWith('BACKUP-BLOCKED-REMOTE-ONLY')));
    assert.deepEqual(result.integrity, NO_INTEGRITY_FINDINGS, 'no scrub runs against unprovable claims');
  });

  test('publication preflight blocks ledger-error claims even when the remote path is listed (#915)', async () => {
    // Partial-restore aftermath (PR #916 review): a failed-verification
    // original leaves a LISTED remote object whose ciphertext already failed
    // decrypt, a ledger 'error' row, and no local original. Path presence
    // alone must not let a generation publish over that claim.
    const w = await world(1);
    await w.engine.run();
    const [claimed] = await w.provider.list('blobs');
    assert.ok(claimed !== undefined);
    const contentHash = claimed.path.split('/').at(-1) ?? '';
    await w.store.deleteOriginal(contentHash);
    // repairStatus, not setStatus: restore rebuilds rows outside the ledger
    // machine exactly like the consistency tool, and synced → error is not a
    // machine transition.
    w.ledger.repairStatus('P0', 'error');

    const restarted = new BackupEngine(w.deps);
    restarted.oweManifest();
    const result = await restarted.run();
    assert.equal(result.manifestUploaded, false, 'no generation publishes over an unprovable error claim');
    assert.ok(
      w.audits.some((line) => line.startsWith('MANIFEST-INCOMPLETE count=1')),
      'the blocked claim is audited',
    );
    assert.deepEqual(
      (await w.provider.list('manifest')).map((entry) => entry.path),
      ['manifest/gen-1.ovlk'],
      'nothing published, nothing pruned',
    );

    // Recovery releases the claim: the local original returns (re-import /
    // re-run restore), the reconcile pass re-uploads, and publication heals.
    await w.store.putOriginal(Readable.from([sampleJpeg(0)]), { id: 1, key: randomBytes(32) }, 'P0');
    w.ledger.markDirty('P0');
    const healed = await new BackupEngine(w.deps).run();
    assert.equal(healed.manifestUploaded, true, 'a recovered claim publishes again');
    assert.equal(w.ledger.status('P0'), 'synced');
  });

  test('a failed recovery-repair refresh remains debt for the next clean run', async () => {
    const w = await world(1);
    await w.engine.run();
    (w.deps as { recoveryGenerationHealthy: BackupEngineDeps['recoveryGenerationHealthy'] }).recoveryGenerationHealthy = () => {
      w.faulty.arm('put');
      return Promise.resolve(false);
    };

    const failed = await w.engine.run();
    assert.equal(failed.manifestUploaded, false);
    assert.equal(failed.integrity.failed, true);
    assert.equal((await w.provider.list('manifest')).length, 1);

    w.faulty.disarm('put');
    (w.deps as { recoveryGenerationHealthy: BackupEngineDeps['recoveryGenerationHealthy'] }).recoveryGenerationHealthy = () =>
      Promise.resolve(true);
    const retried = await w.engine.run();
    assert.equal(retried.manifestUploaded, true);
    assert.equal((await w.provider.list('manifest')).length, 2);
  });

  test('a damaged recovery index publishes and verifies a fresh generation', async () => {
    const w = await world(1);
    (w.deps as { recoveryGenerationHealthy: BackupEngineDeps['recoveryGenerationHealthy'] }).recoveryGenerationHealthy = () =>
      Promise.resolve(false);

    const result = await w.engine.run();
    assert.equal(result.integrity.recoveryRepaired, true);
    assert.equal((await w.provider.list('manifest')).length, 2);
    assert.ok(w.audits.includes('INTEGRITY-RECOVERY-REPAIRED'));
  });
});

test('purged exclusion debt forces a verified manifest before retry, including a new engine instance', async () => {
  const w = await world(1);
  await w.engine.run();
  const events: string[] = [];
  let retained: readonly string[] = [];
  const deps: BackupEngineDeps = {
    ...w.deps,
    manifestSnapshot: () => {
      events.push('ordinary-snapshot');
      return w.deps.manifestSnapshot();
    },
    purgeCleanup: {
      hasManifestDebt: () => true,
      snapshot: () => {
        events.push('cleanup-snapshot');
        return Promise.resolve([17]);
      },
      settleManifest: (ids, paths) => {
        assert.deepEqual(ids, [17]);
        retained = paths;
        events.push('published');
      },
      retry: () => {
        events.push('retry');
        return Promise.resolve();
      },
    },
  };
  w.faulty.arm('put');
  const failed = await new BackupEngine(deps).run();
  assert.equal(failed.manifestUploaded, false);
  assert.ok(!events.includes('published'));
  assert.ok(!events.includes('retry'));
  events.length = 0;
  w.faulty.disarm('put');
  const result = await new BackupEngine(deps).run();
  assert.equal(result.uploaded, 0);
  assert.equal(result.manifestUploaded, true);
  assert.deepEqual(events, ['cleanup-snapshot', 'ordinary-snapshot', 'published', 'retry']);
  const blobs = await w.provider.list('blobs');
  assert.deepEqual(
    retained,
    blobs.map((blob) => blob.path),
  );
});
