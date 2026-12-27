import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test, _electron as electron } from '@playwright/test';

import type { OverlookApi } from '../../src/shared/ipc/api.js';
import { ALBUM_REVIEW_PAGE_SIZE } from '../../src/shared/ipc/album-recommendation-channels.js';
import { ALBUM_RECOMMENDATION_BUDGETS } from './budgets.js';

const librarySize = 200_000;
const samples = 20;
const tag = 'Limited edition prints';
const photoId = (index: number) => '01J8SYNTH' + String(index).padStart(7, '0');

function p95(timings: readonly number[]): number {
  return [...timings].sort((left, right) => left - right)[Math.ceil(timings.length * 0.95) - 1] ?? Number.POSITIVE_INFINITY;
}

test('album recommendation IPC stays bounded in a 200K library', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'overlook-album-perf-'));
  const app = await electron.launch({
    args: ['.'],
    env: { ...process.env, OVERLOOK_USER_DATA: userData, OVERLOOK_SEED_SYNTHETIC: String(librarySize), OVERLOOK_INSECURE_KEYSTORE: '1' },
  });
  try {
    const page = await app.firstWindow();
    await expect(page.getByTestId('statusbar-left')).toContainText('200,000 photos', { timeout: 240_000 });
    const ids = Array.from({ length: ALBUM_REVIEW_PAGE_SIZE }, (_, index) => photoId(index));
    const reports = await page.evaluate(
      async ({ ids, tag, samples }) => {
        const { overlook } = globalThis as unknown as { overlook: OverlookApi };
        const [{ library }, { album }] = await Promise.all([overlook.libraries.current(), overlook.albums.create({ name: 'Prints' })]);
        await overlook.settings.set({ patch: { autoBackupOnImport: false } });
        await overlook.albums.setTags({ albumId: album.id, tags: [tag] });
        await overlook.library.updateMetadata({ photoIds: ids.slice(0, 12), addTags: [tag] });
        const evaluate = async (photoIds: string[]) => {
          const start = performance.now();
          const response = await overlook.albums.recommendations({ libraryId: library.id, photoIds });
          const duration = performance.now() - start;
          return { duration, matches: response.results.filter(({ matches }) => matches[0]?.albumId === album.id).length };
        };
        const warm = await evaluate(ids);
        if (warm.matches !== 12) throw new Error('the 200K fixture must contain twelve positive and twelve negative queries');
        const single = [];
        const batch = [];
        for (let index = 0; index < samples; index += 1) {
          const id = ids[index];
          if (id === undefined) throw new Error('missing recommendation fixture');
          single.push((await evaluate([id])).duration);
          const page = await evaluate(ids);
          if (page.matches !== 12) throw new Error('recommendation result changed between timing samples');
          batch.push(page.duration);
        }
        return { single, batch };
      },
      { ids, tag, samples },
    );
    const result = { librarySize, samples, focusedP95Ms: p95(reports.single), pageP95Ms: p95(reports.batch) };
    await test.info().attach('album-recommendation-latency', { body: JSON.stringify(result, null, 2), contentType: 'application/json' });
    console.info(JSON.stringify(result));
    expect(result.focusedP95Ms).toBeLessThanOrEqual(ALBUM_RECOMMENDATION_BUDGETS.focusedP95Ms);
    expect(result.pageP95Ms).toBeLessThanOrEqual(ALBUM_RECOMMENDATION_BUDGETS.pageP95Ms);
  } finally {
    // Synthetic-library maintenance is outside the timing samples. Give the
    // app a normal close, then bound disposal of this test-owned profile.
    const child = app.process();
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      const timeout = new AbortController();
      try {
        await Promise.race([
          app.close(),
          delay(10_000, undefined, { signal: timeout.signal }).then(() => {
            test
              .info()
              .annotations.push({ type: 'warning', description: 'Forced shutdown of the 200K synthetic fixture after 10 seconds.' });
            child.kill('SIGKILL');
          }),
        ]);
        await exited;
      } finally {
        timeout.abort();
      }
    }
    rmSync(userData, { recursive: true, force: true });
  }
});
