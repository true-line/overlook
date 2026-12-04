import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createActivityFacade } from '../../src/main/activity/activity-publication.js';
import { ActivityRepository } from '../../src/main/activity/activity-repository.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { queryGet, run } from '../../src/main/db/sql.js';
import { moveCompensationCommand } from '../../src/main/history/command-drafts.js';
import { CommandRepository, DEFAULT_COMMAND_RETENTION } from '../../src/main/history/command-repository.js';

test('records a second large Move batch over 163K previously redacted commands', () => {
  const directory = mkdtempSync(join(tmpdir(), 'overlook-command-retention-'));
  const db = openLibraryDatabase({ path: join(directory, 'library.db'), dbKey: randomBytes(32) });
  const previous = 163_000;
  const batchSize = 16_341;
  const now = new Date();
  const daysAgo = (days: number): string => new Date(now.getTime() - days * 86_400_000).toISOString();
  try {
    const history = new ActivityRepository(db).append({
      eventId: 'first-import',
      operationId: 'first-import',
      eventType: 'import.completed',
      occurredAt: daysAgo(15),
      outcome: 'succeeded',
    });
    run(
      db,
      `WITH RECURSIVE seed(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM seed WHERE n < ?)
       INSERT INTO command_records (record_id, activity_event_id, command_id, classification, inverse_json,
         stack, created_at, expires_at, sensitive_expires_at)
       SELECT 'old-' || n, ?, 'library.import', 'compensating-only',
         json_object('kind', 'move-compensation', 'photoId', 'old-' || n, 'sourcePath', '', 'parentIdentity', '',
           'contentHash', ?, 'byteCharge', 1),
         'discarded', ?, ?, ?
       FROM seed`,
      previous,
      history.eventId,
      'a'.repeat(64),
      history.occurredAt,
      daysAgo(7),
      daysAgo(8),
    );

    const commands = new CommandRepository(db);
    const pruneTimes = Array.from({ length: 10 }, () => {
      const started = performance.now();
      commands.prune(now);
      return performance.now() - started;
    }).sort((left, right) => left - right);
    const median = pruneTimes[5];
    assert.ok(median !== undefined);
    console.log(`Median no-op history prune over 163K redacted rows: ${median.toFixed(2)} ms`);

    const activity = createActivityFacade(db, () => undefined);
    const drafts = Array.from({ length: batchSize }, (_, index) =>
      moveCompensationCommand({
        photoId: `new-${String(index)}`,
        contentHash: 'b'.repeat(64),
        sourcePath: `/Volumes/Card/new-${String(index)}.jpg`,
        parentIdentity: 'card',
        byteCharge: 1,
      }),
    );
    const started = performance.now();
    activity.record({ eventType: 'import.completed', outcome: 'succeeded', payload: { mode: 'move', imported: batchSize } }, drafts);
    console.log(`Second Move import history over 163K redacted rows: ${(performance.now() - started).toFixed(2)} ms`);
    const stored = queryGet<{ count: number }>(db, 'SELECT count(*) AS count FROM command_records');
    const held = queryGet<{ count: number }>(db, 'SELECT count(*) AS count FROM activity_retention_holds');
    assert.equal(stored?.count, previous + batchSize);
    assert.equal(held?.count, DEFAULT_COMMAND_RETENTION.maxCommands);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
