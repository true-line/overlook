import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';

import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';
import type { KeysFile } from '../../src/main/crypto/keystore.js';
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

/** Seed only the synthetic test library with pre-fix stored facts. Run SQLite
 * in Electron for its native ABI; production IPC exposes no metadata override. */
async function seedUnknownAudio(app: ElectronApplication, userData: string, id: string): Promise<void> {
  await app.evaluate(
    (_electron, input) => {
      // Inspector evaluation has no dynamic-import callback. Builtins remain
      // available without an ESM loader or a production-only test seam.
      const { createRequire } = process.getBuiltinModule('module');
      const { readFileSync } = process.getBuiltinModule('fs');
      const path = process.getBuiltinModule('path');
      const { createDecipheriv } = process.getBuiltinModule('crypto');
      const require = createRequire(path.join(process.cwd(), 'package.json'));
      const Database = require('better-sqlite3-multiple-ciphers') as typeof BetterSqlite3;
      const dir = path.join(input.userData, 'library');
      const master = Buffer.from(
        Buffer.from(readFileSync(path.join(dir, 'master.key')).map((byte) => byte ^ 0x5f)).toString('utf8'),
        'base64',
      );
      const keys = JSON.parse(readFileSync(path.join(dir, 'keys.json'), 'utf8')) as KeysFile;
      const first = keys.keys.find((key) => key.id === 1);
      if (first === undefined) throw new Error('synthetic library has no DB key');
      const wrapped = Buffer.from(first.wrappedKey, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', master, wrapped.subarray(0, 12));
      const aad = Buffer.alloc(4);
      aad.writeUInt32BE(1);
      decipher.setAAD(aad);
      decipher.setAuthTag(wrapped.subarray(12, 28));
      const key = Buffer.concat([decipher.update(wrapped.subarray(28)), decipher.final()]);
      const db = new Database(path.join(dir, 'library.db'));
      try {
        db.pragma("cipher='sqlcipher'");
        db.pragma(`key="x'${key.toString('hex')}'"`);
        db.prepare("UPDATE photos SET media_info = json_set(media_info, '$.streams[1].codec', NULL) WHERE id = ?").run(input.id);
      } finally {
        db.close();
        master.fill(0);
        key.fill(0);
      }
    },
    { userData, id },
  );
}

for (const [fileName, container, videoCodec, audioCodec, repair] of [
  ['playable-h264-aac.mov', 'QuickTime', 'H.264', 'AAC', false],
  ['playable-h264-pcm.mov', 'QuickTime', 'H.264', 'PCM', false],
  ['playable-vp9-opus.mp4', 'MP4', 'VP9', 'Opus', false],
  ['playable-av1-opus.mp4', 'MP4', 'AV1', 'Opus', false],
  ['playable-vp9-opus.webm', 'WebM', 'VP9', 'Opus', false],
  ['playable-av1-opus.webm', 'WebM', 'AV1', 'Opus', false],
  ['playable-vp9-opus.mp4', 'MP4', 'VP9', 'Opus', true],
  ['playable-av1-opus.mp4', 'MP4', 'AV1', 'Opus', true],
] as const) {
  test(`real encrypted ${container} ${videoCodec}/${audioCodec} ${repair ? 'repairs existing facts then plays' : 'plays on the first click'} and replays without autoplay (#1529/#1532)`, async () => {
    const card = join(mkE2eTmpDir('overlook-video-play-card-'), 'SDCARD');
    mkdirSync(card);
    copyFileSync(join('tests/fixtures/video', fileName), join(card, fileName));
    const userData = mkE2eTmpDir('overlook-video-play-');
    const app = await electron.launch({
      args: ['.'],
      env: {
        ...process.env,
        OVERLOOK_USER_DATA: userData,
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
        container,
        streams: [
          { type: 'video', codec: videoCodec },
          { type: 'audio', codec: audioCodec },
        ],
      });
      if (repair) {
        const id = rows[0]?.id;
        expect(id).toBeTruthy();
        await seedUnknownAudio(app, userData, id ?? '');
        await page.reload();
      }
      await page.locator('.ovl-grid__cell').click();
      const viewer = page.getByTestId('lightbox');
      const video = viewer.locator('video');
      const bigPlay = viewer.locator('.ovl-video__bigplay');
      if (repair) {
        await expect(viewer.getByText('Some stream details are unknown.', { exact: false })).toBeVisible();
        await viewer.getByRole('button', { name: 'Retry repair', exact: true }).click();
        await expect(video).toHaveCount(1, { timeout: 15_000 });
        const repaired = await page.evaluate<PhotoRecord>(
          `window.overlook.library.get({id:${JSON.stringify(rows[0]?.id)}}).then(r => r.photo)`,
        );
        expect(repaired.mediaInfo?.streams?.map((stream) => stream.codec)).toEqual([videoCodec, audioCodec]);
        expect(repaired.contentHash).toBe(rows[0]?.contentHash);
      }
      await expect(video).toHaveCount(1);
      expect(await video.getAttribute('src')).toBeNull();
      expect(await page.evaluate<boolean>(`document.querySelector('[data-testid="lightbox"] video').paused`)).toBe(true);
      await bigPlay.click();
      // Actual decode through overlook-full://, not a stubbed play promise or
      // an inference from the presence of a control / container metadata.
      const initial = await waitForDecodedSamples(page);
      // A real native seek: prove decoded time advances from the new position.
      await page.evaluate(`document.querySelector('[data-testid="lightbox"] video').currentTime = 1`);
      await expect
        .poll(() => page.evaluate<number>(`document.querySelector('[data-testid="lightbox"] video').currentTime`))
        .toBeGreaterThan(1);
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
