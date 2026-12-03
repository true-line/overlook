import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'react-intl';
import mpegts from 'mpegts.js';

import { AnnouncerProvider } from '../../src/renderer/src/components/LiveAnnouncer.js';
import { LightboxVideo } from '../../src/renderer/src/lightbox/LightboxVideo.js';
import type { PhotoRecord } from '../../src/shared/library/types.js';
import type { DeviceMediaCapabilities } from '../../src/shared/library/playability.js';

const source = 'overlook-full://photo/video';
// Only these record fields are consumed by the player; custody is exercised
// separately by the full-protocol/range suites.
const photo = {
  id: 'video',
  fileName: 'clip.mov',
  fileKind: 'video',
  mediaInfo: {
    animated: false,
    frameCount: null,
    loopCount: null,
    container: 'QuickTime',
    streams: [
      { type: 'video', codec: 'H.265', profile: null },
      { type: 'audio', codec: 'AAC', profile: null },
    ],
    durationSeconds: 40,
  },
} as PhotoRecord;

function mount(capabilities: DeviceMediaCapabilities, record = photo) {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  let closed = false;
  const render = (mediaSource = source) =>
    root.render(
      <IntlProvider locale="en">
        <AnnouncerProvider>
          <LightboxVideo
            photo={record}
            src={mediaSource}
            chromeVisible
            onActivity={() => undefined}
            onExport={() => undefined}
            capabilities={capabilities}
          />
        </AnnouncerProvider>
      </IntlProvider>,
    );
  act(() => render());
  return {
    container,
    updateSource: (mediaSource: string) => act(() => render(mediaSource)),
    click(name: string) {
      const button = container.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`);
      assert.ok(button);
      act(() => button.click());
    },
    close() {
      if (closed) return;
      closed = true;
      act(() => root.unmount());
      container.remove();
    },
  };
}

function mockPlay(implementation: (this: HTMLMediaElement) => Promise<void>) {
  const previous = Object.getOwnPropertyDescriptor(window.HTMLMediaElement.prototype, 'play');
  assert.ok(previous);
  Object.defineProperty(window.HTMLMediaElement.prototype, 'play', { configurable: true, value: implementation });
  return () => Object.defineProperty(window.HTMLMediaElement.prototype, 'play', previous);
}

test('intentional first play and replay attach the source before calling the native player (#1529)', () => {
  const observed: (string | null)[] = [];
  const restore = mockPlay(function () {
    observed.push(this.getAttribute('src'));
    return Promise.resolve();
  });
  const view = mount({ canDecodeCodec: () => true, transportStreamRemuxAvailable: false });
  const { container } = view;
  try {
    const video = container.querySelector('video');
    assert.ok(video);
    assert.equal(video.getAttribute('src'), null, 'opening the viewer must not load the original');
    assert.deepEqual(observed, [], 'opening the viewer must not play');
    view.click('Play video');
    assert.deepEqual(observed, [source], 'native play must see the source on the first click');
    act(() => {
      video.dispatchEvent(new Event('ended'));
    });
    assert.equal(video.getAttribute('src'), null);
    view.click('Play video');
    assert.deepEqual(observed, [source, source], 'replay must attach the source again before play');
  } finally {
    view.close();
    restore();
  }
});

test('a native play rejection offers retry, which attaches a fresh source before play (#1529)', async () => {
  let calls = 0;
  const restore = mockPlay(function () {
    assert.equal(this.getAttribute('src'), source);
    return ++calls === 1 ? Promise.reject(new Error('decode failed')) : Promise.resolve();
  });
  const view = mount({ canDecodeCodec: () => true, transportStreamRemuxAvailable: false });
  try {
    await act(async () => {
      view.click('Play video');
      await Promise.resolve();
    });
    assert.match(view.container.textContent ?? '', /Playback stopped/u);
    assert.equal(view.container.querySelector('video'), null);
    const retry = [...view.container.querySelectorAll('button')].find((button) => button.textContent === 'Try again');
    assert.ok(retry);
    act(() => retry.click());
    assert.equal(view.container.querySelector('video')?.getAttribute('src'), null);
    await act(async () => {
      view.click('Play video');
      await Promise.resolve();
    });
    assert.equal(calls, 2);
    assert.doesNotMatch(view.container.textContent ?? '', /Playback stopped/u);
  } finally {
    view.close();
    restore();
  }
});

test('refreshing a custody URL cannot remove the new source before playback (#1529)', () => {
  const observed: (string | null)[] = [];
  const restore = mockPlay(function () {
    observed.push(this.getAttribute('src'));
    return Promise.resolve();
  });
  const view = mount({ canDecodeCodec: () => true, transportStreamRemuxAvailable: false });
  try {
    view.click('Play video');
    view.updateSource(`${source}?refreshed=1`);
    assert.deepEqual(observed, [source, `${source}?refreshed=1`]);
  } finally {
    view.close();
    restore();
  }
});

test('pause interrupts pending play honestly and stale resume failures cannot affect a refreshed or closed viewer (#1529)', async () => {
  const previousPause = Object.getOwnPropertyDescriptor(window.HTMLMediaElement.prototype, 'pause');
  assert.ok(previousPause);
  const pending: ((error: Error) => void)[] = [];
  const restore = mockPlay(function () {
    Object.defineProperty(this, 'paused', { configurable: true, value: false });
    this.dispatchEvent(new Event('play'));
    return new Promise<void>((_resolve, reject) => {
      pending.push(reject);
    });
  });
  Object.defineProperty(window.HTMLMediaElement.prototype, 'pause', {
    configurable: true,
    value: function (this: HTMLMediaElement) {
      Object.defineProperty(this, 'paused', { configurable: true, value: true });
      this.dispatchEvent(new Event('pause'));
    },
  });
  const view = mount({ canDecodeCodec: () => true, transportStreamRemuxAvailable: false });
  try {
    view.click('Play video');
    const first = pending[0];
    assert.ok(first);
    await act(async () => {
      view.click('Pause');
      first(new DOMException('interrupted by pause', 'AbortError'));
      await Promise.resolve();
    });
    assert.doesNotMatch(view.container.textContent ?? '', /Playback stopped/u);
    assert.ok(view.container.querySelector('video'));
    view.click('Play video');
    const resumed = pending[1];
    assert.ok(resumed);
    view.updateSource(`${source}?new-session=1`);
    await act(async () => {
      resumed(new Error('old resume failed late'));
      await Promise.resolve();
    });
    assert.doesNotMatch(view.container.textContent ?? '', /Playback stopped/u);
    assert.equal(view.container.querySelector('video')?.getAttribute('src'), `${source}?new-session=1`);
    const refreshed = pending[2];
    assert.ok(refreshed);
    view.close();
    await act(async () => {
      refreshed(new Error('closed resume failed late'));
      await Promise.resolve();
    });
    assert.equal(view.container.textContent, '');
  } finally {
    view.close();
    restore();
    Object.defineProperty(window.HTMLMediaElement.prototype, 'pause', previousPause);
  }
});

test('a rejected video OR audio capability keeps originals unloaded and export available (#1529)', () => {
  for (const rejected of ['H.265', 'AAC']) {
    const view = mount({ canDecodeCodec: (codec) => codec !== rejected, transportStreamRemuxAvailable: false });
    try {
      assert.equal(view.container.querySelector('video'), null);
      assert.equal(view.container.querySelector('[aria-label="Play video"]'), null);
      assert.match(view.container.textContent ?? '', /Can't play on this device/u);
      const exportButton = [...view.container.querySelectorAll('button')].find((button) => button.textContent === 'Export original');
      assert.ok(exportButton);
      assert.equal(exportButton.disabled, false);
    } finally {
      view.close();
    }
  }
});

test('closing while play is pending clears its source and ignores a late rejection (#1529)', async () => {
  let reject: ((error: Error) => void) | undefined;
  const restore = mockPlay(
    () =>
      new Promise<void>((_resolve, fail) => {
        reject = fail;
      }),
  );
  const view = mount({ canDecodeCodec: () => true, transportStreamRemuxAvailable: false });
  try {
    const video = view.container.querySelector('video');
    assert.ok(video);
    view.click('Play video');
    assert.equal(video.getAttribute('src'), source);
    view.close();
    assert.equal(video.getAttribute('src'), null, 'teardown releases the original media source');
    const fail = reject;
    assert.ok(fail);
    await act(async () => {
      fail(new Error('play interrupted by close'));
      await Promise.resolve();
    });
    assert.equal(view.container.textContent, '', 'no late error UI is resurrected');
  } finally {
    restore();
  }
});

test('remux play, end, replay and close own exactly one transport at a time (#1529)', () => {
  const previous = Object.getOwnPropertyDescriptors(mpegts);
  const mediaSource = Object.getOwnPropertyDescriptor(window, 'MediaSource');
  const events: string[] = [];
  let nativePlays = 0;
  const restore = mockPlay(() => {
    nativePlays += 1;
    return Promise.resolve();
  });
  Object.defineProperty(window, 'MediaSource', { configurable: true, value: { isTypeSupported: () => true } });
  Object.defineProperty(mpegts, 'isSupported', { configurable: true, value: () => true });
  Object.defineProperty(mpegts, 'createPlayer', {
    configurable: true,
    value: () => {
      let element: HTMLVideoElement | undefined;
      const setPaused = (paused: boolean): void => {
        assert.ok(element);
        Object.defineProperty(element, 'paused', { configurable: true, value: paused });
        element.dispatchEvent(new Event(paused ? 'pause' : 'play'));
      };
      return {
        attachMediaElement: (video: HTMLVideoElement) => {
          element = video;
          events.push('attach');
        },
        load: () => events.push('load'),
        play: () => {
          events.push('play');
          setPaused(false);
          return Promise.resolve();
        },
        pause: () => {
          events.push('pause');
          setPaused(true);
        },
        unload: () => events.push('unload'),
        detachMediaElement: () => events.push('detach'),
        destroy: () => events.push('destroy'),
      };
    },
  });
  const record: PhotoRecord = {
    ...photo,
    mediaInfo: {
      animated: false,
      frameCount: null,
      loopCount: null,
      container: 'MPEG-TS',
      streams: [
        { type: 'video', codec: 'H.264', profile: null },
        { type: 'audio', codec: 'AAC', profile: null },
      ],
    },
  };
  const view = mount({ canDecodeCodec: () => true, transportStreamRemuxAvailable: true }, record);
  try {
    assert.deepEqual(events, [], 'opening the viewer does not create a transport');
    const video = view.container.querySelector('video');
    assert.ok(video);
    view.click('Play video');
    assert.deepEqual(events, ['attach', 'load', 'play']);
    view.click('Pause');
    view.click('Play video');
    assert.deepEqual(events, ['attach', 'load', 'play', 'pause', 'play']);
    act(() => {
      video.dispatchEvent(new Event('ended'));
    });
    assert.deepEqual(events.slice(-4), ['pause', 'unload', 'detach', 'destroy']);
    view.click('Play video');
    view.close();
    assert.equal(events.filter((event) => event === 'play').length, 3);
    assert.equal(events.filter((event) => event === 'destroy').length, 2);
    assert.equal(nativePlays, 0, 'MPEG-TS must not bypass its remux adapter');
  } finally {
    view.close();
    Object.defineProperties(mpegts, previous);
    if (mediaSource === undefined) Reflect.deleteProperty(window, 'MediaSource');
    else Object.defineProperty(window, 'MediaSource', mediaSource);
    restore();
  }
});

test('unknown MP4 audio offers the shared exact-photo repair without asserting a VP9 device failure (#1532)', async () => {
  const previous = Reflect.get(window, 'overlook') as unknown;
  const requested: string[] = [];
  Reflect.set(window, 'overlook', {
    library: {
      repairPhoto: ({ photoId }: { photoId: string }) => {
        requested.push(photoId);
        return Promise.resolve({ status: 'failed' });
      },
    },
  });
  const record: PhotoRecord = {
    ...photo,
    deletedAt: null,
    locked: false,
    syncState: 'local',
    previewFailure: null,
    dimensionStatus: 'verified',
    mediaInfo: {
      animated: false,
      frameCount: null,
      loopCount: null,
      container: 'MP4',
      streams: [
        { type: 'video', codec: 'VP9', profile: null },
        { type: 'audio', codec: null, profile: null },
      ],
    },
  };
  const view = mount({ canDecodeCodec: () => true, transportStreamRemuxAvailable: false }, record);
  try {
    assert.match(view.container.textContent ?? '', /Some stream details are unknown/);
    assert.doesNotMatch(view.container.textContent ?? '', /This VP9 video/);
    assert.equal(view.container.querySelector('video'), null);
    const button = [...view.container.querySelectorAll('button')].find((el) => el.textContent === 'Retry repair');
    assert.ok(button);
    await act(async () => {
      button.click();
      await Promise.resolve();
    });
    assert.deepEqual(requested, [record.id]);
    assert.match(view.container.textContent ?? '', /could not be repaired/);
  } finally {
    view.close();
    Reflect.set(window, 'overlook', previous);
  }
});

test('a completed unknown-stream recheck explains preserved custody without offering endless repair (#1532)', () => {
  const record: PhotoRecord = {
    ...photo,
    contentHash: 'a'.repeat(64),
    deletedAt: null,
    locked: false,
    syncState: 'local',
    previewFailure: null,
    dimensionStatus: 'verified',
    mediaInfo: {
      animated: false,
      frameCount: null,
      loopCount: null,
      container: 'MP4',
      mp4Recheck: { version: 1, contentHash: 'a'.repeat(64) },
      streams: [
        { type: 'video', codec: 'VP9', profile: null },
        { type: 'audio', codec: null, profile: null },
      ],
    },
  };
  const view = mount({ canDecodeCodec: () => true, transportStreamRemuxAvailable: false }, record);
  try {
    assert.match(view.container.textContent ?? '', /original was checked/);
    assert.match(view.container.textContent ?? '', /saved and protected/);
    assert.doesNotMatch(view.container.textContent ?? '', /Retry repair|This VP9 video/);
    assert.equal(view.container.querySelector('video'), null);
  } finally {
    view.close();
  }
});
