import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, _electron as electron } from '@playwright/test';

import type { PhotoRecord } from '../../src/shared/library/types.js';
import { mkE2eTmpDir } from './support/tmp-dir.js';

for (const [fileName, audioCodec] of [
  ['playable-h264-aac.mov', 'AAC'],
  ['playable-h264-pcm.mov', 'PCM'],
] as const) {
  test(`real encrypted QuickTime H.264/${audioCodec} plays on the first click and replays without autoplay (#1529)`, async () => {
    const card = join(mkE2eTmpDir('overlook-video-play-card-'), 'SDCARD');
    mkdirSync(card);
    copyFileSync(join('tests/fixtures/video', fileName), join(card, fileName));
    const app = await electron.launch({
      args: ['.'],
      env: {
        ...process.env,
        OVERLOOK_USER_DATA: mkE2eTmpDir('overlook-video-play-'),
        OVERLOOK_INSECURE_KEYSTORE: '1',
        OVERLOOK_IMPORT_SOURCE: card,
      },
    });
    try {
      const page = await app.firstWindow();
      await page.getByRole('button', { name: 'Start a new library' }).click();
      await page.getByRole('button', { name: 'Import', exact: true }).click();
      await page.getByRole('button', { name: 'Import 1 photos', exact: true }).click();
      await expect(page.getByText('All 1 photos imported and encrypted.')).toBeVisible({ timeout: 30_000 });
      await page.getByRole('button', { name: 'Show in library' }).click();
      const rows = await page.evaluate<PhotoRecord[]>(`window.overlook.library.page({ source: 'all', limit: 10 }).then(r => r.photos)`);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.mediaInfo).toMatchObject({
        container: 'QuickTime',
        streams: [
          { type: 'video', codec: 'H.264' },
          { type: 'audio', codec: audioCodec },
        ],
      });
      await page.locator('.ovl-grid__cell').click();
      const viewer = page.getByTestId('lightbox');
      const video = viewer.locator('video');
      await expect(video).toHaveCount(1);
      expect(await video.getAttribute('src')).toBeNull();
      expect(await video.evaluate<boolean, void>('el => el.paused')).toBe(true);
      await viewer.getByRole('button', { name: 'Play video', exact: true }).click();
      // Actual decode through overlook-full://, not a stubbed play promise or
      // an inference from the presence of a control / container metadata.
      await expect.poll(() => video.evaluate<number, void>('el => el.videoWidth')).toBe(96);
      await expect.poll(() => video.evaluate<number, void>('el => el.currentTime')).toBeGreaterThan(0);
      await expect.poll(() => video.evaluate<number, void>('el => el.webkitAudioDecodedByteCount')).toBeGreaterThan(0);
      await test.info().attach('decoded-video-and-audio.json', {
        contentType: 'application/json',
        body: JSON.stringify(
          await video.evaluate(
            'el => ({width:el.videoWidth, height:el.videoHeight, time:el.currentTime, audioBytes:el.webkitAudioDecodedByteCount})',
          ),
        ),
      });
      await expect(viewer.getByRole('button', { name: 'Play video', exact: true })).toBeVisible({ timeout: 10_000 });
      expect(await video.getAttribute('src')).toBeNull();
      await viewer.getByRole('button', { name: 'Play video', exact: true }).click();
      await expect.poll(() => video.evaluate<number, void>('el => el.currentTime')).toBeGreaterThan(0);
      await viewer.getByRole('button', { name: 'Close (Esc)' }).click();
      await expect(page.locator('video')).toHaveCount(0);
    } finally {
      await app.close();
    }
  });
}
