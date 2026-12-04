import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import Database from 'better-sqlite3-multiple-ciphers';

import { createActivityFacade } from '../../src/main/activity/activity-publication.js';
import { ActivityRepository } from '../../src/main/activity/activity-repository.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { migrate } from '../../src/main/db/migrations.js';
import { queryAll, queryGet, run } from '../../src/main/db/sql.js';
import { moveCompensationCommand } from '../../src/main/history/command-drafts.js';
import { CommandRepository, DEFAULT_COMMAND_RETENTION } from '../../src/main/history/command-repository.js';

function world() {
  const db = openLibraryDatabase({
    path: join(mkdtempSync(join(tmpdir(), 'overlook-history-')), 'library.db'),
    dbKey: randomBytes(32),
  });
  return { db, activity: new ActivityRepository(db), commands: new CommandRepository(db) };
}

function record(state: ReturnType<typeof world>, id: string, createdAt = '2026-07-21T00:00:00.000Z') {
  const event = state.activity.append({
    eventId: `event-${id}`,
    operationId: `operation-${id}`,
    eventType: 'photo.favorite-changed',
    occurredAt: createdAt,
    outcome: 'succeeded',
  });
  return state.commands.append({
    recordId: `record-${id}`,
    activityEventId: event.eventId,
    commandId: 'photo.favorite.toggle',
    classification: 'immediately-reversible',
    inverse: { kind: 'favorite', photoId: `photo-${id}`, before: false, after: true },
    createdAt,
    expiresAt: '2026-08-20T00:00:00.000Z',
  });
}

describe('CommandRepository (#615, ADR-0025)', () => {
  test('persists a library-scoped durable stack and clears redo on a branch', () => {
    const state = world();
    record(state, 'one');
    state.commands.transition('record-one', 'undo');
    assert.equal(state.commands.top('redo')?.recordId, 'record-one');

    record(state, 'two');
    assert.equal(state.commands.top('redo'), undefined);
    assert.equal(state.commands.top('undo')?.recordId, 'record-two');
    assert.equal(new CommandRepository(state.db).top('undo')?.recordId, 'record-two');
    state.db.close();
  });

  test('reports expiry honestly and returns idempotent execution results', () => {
    const state = world();
    record(state, 'expired', '2026-06-01T00:00:00.000Z');
    run(state.db, 'UPDATE command_records SET expires_at = ? WHERE record_id = ?', '2026-06-30T00:00:00.000Z', 'record-expired');
    assert.equal(state.commands.capability('undo', new Date('2026-07-21T00:00:00.000Z')).status, 'expired');

    record(state, 'current');
    const capability = state.commands.capability('undo', new Date('2026-07-21T00:00:00.000Z'));
    const result = { applied: true, direction: 'undo' as const, capability };
    state.commands.rememberExecution('request-one', 'record-current', result, '2026-07-21T00:00:01.000Z');
    assert.deepEqual(state.commands.execution('request-one'), result);
    state.db.close();
  });

  test('redacts Move paths at the earlier of the explicit expiry and the retention age limit', () => {
    const state = world();
    const event = state.activity.append({
      eventId: 'event-move',
      operationId: 'operation-move',
      eventType: 'import.completed',
      occurredAt: '2026-07-01T00:00:00.000Z',
      outcome: 'succeeded',
    });
    const draft = {
      recordId: 'record-move',
      activityEventId: event.eventId,
      commandId: 'library.import',
      classification: 'compensating-only',
      inverse: {
        kind: 'move-compensation',
        photoId: 'photo-one',
        contentHash: 'a'.repeat(64),
        sourcePath: '/Volumes/Card/photo.jpg',
        byteCharge: 10,
        parentIdentity: 'parent-one',
      },
      createdAt: '2026-07-01T00:00:00.000Z',
      expiresAt: '2026-07-31T00:00:00.000Z',
      sensitiveExpiresAt: '2026-07-04T00:00:00.000Z',
      byteCharge: 10,
    } as const;
    state.commands.appendAll([draft, { ...draft, recordId: 'record-age', sensitiveExpiresAt: '2026-07-18T00:00:00.000Z' }]);
    const hold = queryGet<{ expires_at: string }>(
      state.db,
      'SELECT expires_at FROM activity_retention_holds WHERE event_id = ? AND hold_id = ?',
      'event-move',
      'record-move',
    );
    assert.equal(hold?.expires_at, '2026-07-04T00:00:00.000Z');
    state.commands.prune(new Date('2026-07-04T00:00:00.000Z'));
    const pathFor = (id: string): string | undefined => {
      const inverse = state.commands.byId(id)?.inverse;
      return inverse?.kind === 'move-compensation' ? inverse.sourcePath : undefined;
    };
    assert.equal(pathFor('record-move'), '');
    assert.equal(pathFor('record-age'), draft.inverse.sourcePath);
    state.commands.prune(new Date('2026-07-09T00:00:00.000Z'));
    assert.equal(pathFor('record-age'), '');
    assert.equal(state.commands.byId('record-move')?.expiresAt, draft.sensitiveExpiresAt);
    state.db.close();
  });

  test('admits each Move lease against the byte budget before evicting old commands', () => {
    const db = new Database(':memory:');
    try {
      migrate(db);
      const commands = new CommandRepository(db, { ...DEFAULT_COMMAND_RETENTION, maxCommands: 2, maxByteCharge: 3 });
      const createdAt = '2026-07-21T00:00:00.000Z';
      const event = new ActivityRepository(db).append({
        eventId: 'batch',
        operationId: 'batch',
        eventType: 'import.completed',
        occurredAt: createdAt,
        outcome: 'succeeded',
      });
      commands.appendAll(
        [2, 2, 1, 2].map((byteCharge, index) => ({
          ...moveCompensationCommand({
            photoId: `photo-${String(index)}`,
            contentHash: 'a'.repeat(64),
            sourcePath: `/Volumes/Card/photo-${String(index)}.jpg`,
            parentIdentity: 'card',
            byteCharge,
          }),
          recordId: `record-${String(index)}`,
          activityEventId: event.eventId,
          createdAt,
          expiresAt: '2026-08-20T00:00:00.000Z',
          sensitiveExpiresAt: '2026-07-28T00:00:00.000Z',
        })),
      );
      assert.equal(commands.byId('record-0')?.stack, 'discarded');
      assert.equal(commands.byId('record-1')?.expiresAt, createdAt);
      assert.equal(commands.byId('record-1')?.byteCharge, 0);
      assert.equal(commands.byId('record-2')?.byteCharge, 1);
      assert.equal(commands.byId('record-3')?.byteCharge, 2);
      const holds = queryAll<{ hold_id: string }>(db, 'SELECT hold_id FROM activity_retention_holds ORDER BY hold_id');
      assert.deepEqual(
        holds.map(({ hold_id }) => hold_id),
        ['record-2', 'record-3'],
      );
    } finally {
      db.close();
    }
  });

  test('large Move imports discard each old command once and keep the newest Undo leases', () => {
    const { db, commands } = world();
    try {
      db.exec(`
        CREATE TEMP TABLE discarded_writes (record_id TEXT PRIMARY KEY, writes INTEGER NOT NULL);
        CREATE TEMP TRIGGER count_discarded_writes AFTER UPDATE OF stack ON command_records
        WHEN NEW.stack = 'discarded' BEGIN
          INSERT INTO discarded_writes VALUES (NEW.record_id, 1)
          ON CONFLICT (record_id) DO UPDATE SET writes = writes + 1;
        END;
      `);
      const count = 3 * DEFAULT_COMMAND_RETENTION.maxCommands;
      const activity = createActivityFacade(db, () => undefined);
      activity.record(
        { eventType: 'import.completed', outcome: 'succeeded', payload: { mode: 'move', imported: count } },
        Array.from({ length: count }, (_, index) =>
          moveCompensationCommand({
            photoId: `photo-${String(index)}`,
            contentHash: 'a'.repeat(64),
            sourcePath: `/Volumes/Card/photo-${String(index)}.jpg`,
            parentIdentity: 'card',
            byteCharge: 1,
          }),
        ),
      );

      const newest = commands.top('undo')?.inverse;
      assert.equal(newest?.kind === 'move-compensation' && newest.photoId, `photo-${String(count - 1)}`);
      const holds = queryGet<{ count: number }>(db, 'SELECT count(*) AS count FROM activity_retention_holds');
      assert.equal(holds?.count, DEFAULT_COMMAND_RETENTION.maxCommands);
      const discarded = queryGet<{ count: number; maxWrites: number }>(
        db,
        'SELECT count(*) AS count, max(writes) AS maxWrites FROM discarded_writes',
      );
      assert.deepEqual(discarded, { count: count - DEFAULT_COMMAND_RETENTION.maxCommands, maxWrites: 1 });

      const event = activity.page(1).events[0];
      assert.equal(event?.eventType, 'import.completed');
      assert.equal(event.payload['imported'], count);
      commands.prune(new Date(Date.parse(event.occurredAt) + DEFAULT_COMMAND_RETENTION.maxSensitiveAgeMs));
      const paths = queryGet<{ count: number }>(
        db,
        "SELECT count(*) AS count FROM command_records WHERE json_extract(inverse_json, '$.sourcePath') != ''",
      );
      assert.equal(paths?.count, 0);
    } finally {
      db.close();
    }
  });
});
