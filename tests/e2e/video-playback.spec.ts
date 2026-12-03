import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, _electron as electron, type Page } from '@playwright/test';

import type { PhotoRecord } from '../../src/shared/library/types.js';
import { mkE2eTmpDir } from './support/tmp-dir.js';

interface DecodedSamples {
  readonly width: number;
  readonly height: number;
  readonly time: number;
  readonly audioBytes: number;
}

async function waitForDecodedSamples(page: Page): Promise<DecodedSamples> {
  let captured: DecodedSamples | undefined;
  await expect
    .poll(async () => {
      const sample = await page.evaluate<DecodedSamples>(`(() => {
      const el = document.querySelector('[data-testid="lightbox"] video');
      return {width:el.videoWidth, height:el.videoHeight, time:el.currentTime, audioBytes:el.webkitAudioDecodedByteCount};
    })()`);
      if (sample.width === 96 && sample.height === 64 && sample.time > 0 && sample.audioBytes > 0) captured = sample;
      return captured !== undefined;
    })
    .toBe(true);
  if (captured === undefined) throw new Error('decoded video/audio sample was not captured');
  return captured;
}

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
      const bigPlay = viewer.locator('.ovl-video__bigplay');
      await expect(video).toHaveCount(1);
      expect(await video.getAttribute('src')).toBeNull();
      expect(await page.evaluate<boolean>(`document.querySelector('[data-testid="lightbox"] video').paused`)).toBe(true);
      await bigPlay.click();
      // Actual decode through overlook-full://, not a stubbed play promise or
      // an inference from the presence of a control / container metadata.
      const initial = await waitForDecodedSamples(page);
      await expect(video).not.toHaveAttribute('src', { timeout: 10_000 });
      await expect(bigPlay).toBeVisible();
      await bigPlay.click();
      const replay = await waitForDecodedSamples(page);
      await test.info().attach('decoded-video-and-audio.json', {
        contentType: 'application/json',
        body: JSON.stringify({ initial, replay }),
      });
      await viewer.getByRole('button', { name: 'Close (Esc)' }).click();
      await expect(page.locator('video')).toHaveCount(0);
    } finally {
      await app.close();
    }
  });
}
