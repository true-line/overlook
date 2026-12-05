import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { CloudReconciler, StaleCloudReview } from '../../src/main/backup/cloud-reconciler.js';
import { createCloudSyncStateStore } from '../../src/main/backup/cloud-sync-state.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { queryGet, run } from '../../src/main/db/sql.js';
import type { CloudValue } from '../../src/shared/backup/cloud-sync-merge.js';

const ID = `01J${'0'.repeat(23)}`;
const base = { photos: [{ id: 'p', title: 'before', description: 'before' }], albums: [] };
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'overlook-cloud-reconciler-'));
  const db = openLibraryDatabase({ path: join(root, 'library.db'), dbKey: randomBytes(32) });
  db.exec('CREATE TABLE local_projection (value TEXT NOT NULL)');
  run(db, 'INSERT INTO local_projection VALUES (?)', JSON.stringify(base));
  const store = createCloudSyncStateStore(db, ID, 'account');
  const authority = { epoch: 1, session: 'process-one', admitted: true };
  const snapshot = (): CloudValue =>
    JSON.parse(queryGet<{ value: string }>(db, 'SELECT value FROM local_projection')?.value ?? 'null') as CloudValue;
  const replace = (value: CloudValue): void => run(db, 'UPDATE local_projection SET value = ?', JSON.stringify(value));
  const options = {
    store,
    snapshot,
    apply: replace,
    epoch: () => authority.epoch,
    session: () => authority.session,
    admit: () => {
      if (!authority.admitted) throw new Error('locked');
    },
  };
  const reconciler = new CloudReconciler(options);
  reconciler.acknowledge('base', base);
  return {
    db,
    store,
    authority,
    snapshot,
    replace,
    options,
    reconciler,
    close: () => {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('cloud reconciliation applies independent remote edits transactionally and keeps local edits pending', () => {
  const w = setup();
  try {
    w.replace({ ...base, photos: [{ ...base.photos[0], title: 'local' }] });
    const cloud = { ...base, photos: [{ ...base.photos[0], description: 'cloud' }] };
    const review = w.reconciler.analyze('next', cloud);
    assert.deepEqual(review.conflicts, []);
    assert.equal(w.reconciler.decide(review.id, 'next', {}).applied, true);
    assert.deepEqual(w.snapshot(), { ...base, photos: [{ ...base.photos[0], title: 'local', description: 'cloud' }] });
    assert.deepEqual(w.store.load().base, { version: 'next', contents: cloud });
    assert.equal(w.store.load().review, null);
    assert.equal(queryGet<{ resolved: number }>(w.db, 'SELECT resolved FROM cloud_sync_reviews WHERE id = ?', review.id)?.resolved, 1);
  } finally {
    w.close();
  }
});

test('conflicting decisions survive store reconstruction without sharing another account state', () => {
  const w = setup();
  try {
    w.replace({ ...base, photos: [{ ...base.photos[0], title: 'local' }] });
    const cloud = { ...base, photos: [{ ...base.photos[0], title: 'cloud' }] };
    const review = w.reconciler.analyze('next', cloud);
    assert.deepEqual(w.reconciler.decide(review.id, 'next', {}), { applied: false, unresolved: 1 });
    assert.equal(createCloudSyncStateStore(w.db, ID, 'account').load().review?.id, review.id);
    assert.equal(createCloudSyncStateStore(w.db, ID, 'another-account').load().review, null);
    const conflict = review.conflicts[0];
    assert.ok(conflict);
    assert.equal(new CloudReconciler(w.options).decide(review.id, 'next', { [conflict.id]: 'cloud' }).applied, true);
    assert.deepEqual(w.snapshot(), cloud);
    assert.throws(() => w.reconciler.decide(review.id, 'next', {}), StaleCloudReview);
  } finally {
    w.close();
  }
});

test('local edits, remote changes, lock epoch and process restart invalidate reviewed authority', () => {
  for (const change of ['local', 'remote', 'epoch', 'session', 'locked']) {
    const w = setup();
    try {
      const review = w.reconciler.analyze('next', base);
      if (change === 'local') w.replace({ ...base, albums: [{ id: 'new' }] });
      if (change === 'epoch') w.authority.epoch += 1;
      if (change === 'session') w.authority.session = 'process-two';
      if (change === 'locked') w.authority.admitted = false;
      const before = w.snapshot();
      assert.throws(
        () => w.reconciler.decide(review.id, change === 'remote' ? 'newer' : 'next', {}),
        change === 'locked' ? /locked/u : StaleCloudReview,
      );
      assert.deepEqual(w.snapshot(), before);
      assert.equal(w.store.load().base?.version, 'base');
    } finally {
      w.close();
    }
  }
});

test('failed apply rolls back catalog and checkpoint while retaining the review', () => {
  const w = setup();
  try {
    const cloud = { ...base, photos: [{ ...base.photos[0], title: 'cloud' }] };
    const reconciler = new CloudReconciler({
      ...w.options,
      apply: (value) => {
        w.replace(value);
        throw new Error('apply failed');
      },
    });
    const review = reconciler.analyze('next', cloud);
    assert.throws(() => reconciler.decide(review.id, 'next', {}), /apply failed/u);
    assert.deepEqual(w.snapshot(), base);
    assert.equal(w.store.load().base?.version, 'base');
    assert.equal(w.store.load().review?.id, review.id);
  } finally {
    w.close();
  }
});
