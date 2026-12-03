import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'react-intl';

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

function mount(capabilities: DeviceMediaCapabilities) {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      <IntlProvider locale="en">
        <AnnouncerProvider>
          <LightboxVideo
            photo={photo}
            src={source}
            chromeVisible
            onActivity={() => undefined}
            onExport={() => undefined}
            capabilities={capabilities}
          />
        </AnnouncerProvider>
      </IntlProvider>,
    ),
  );
  return {
    container,
    click(name: string) {
      const button = container.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`);
      assert.ok(button);
      act(() => button.click());
    },
    close() {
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
