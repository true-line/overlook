import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'react-intl';

import { AnnouncerProvider } from '../../src/renderer/src/components/LiveAnnouncer.js';
import { LightboxVideo } from '../../src/renderer/src/lightbox/LightboxVideo.js';
import {
  createCodecCapabilityStore,
  deviceMediaCapabilities,
  useDeviceMediaCapabilities,
  videoTileProps,
} from '../../src/renderer/src/media/device-capabilities.js';
import { derivePlayability } from '../../src/shared/library/playability.js';
import type { PhotoRecord } from '../../src/shared/library/types.js';

const photo = {
  id: 'hevc-pcm',
  fileName: 'clip.mov',
  fileKind: 'video',
  mediaInfo: {
    animated: false,
    frameCount: null,
    loopCount: null,
    container: 'QuickTime',
    streams: [
      { type: 'video', codec: 'H.265', profile: null },
      { type: 'audio', codec: 'PCM', profile: null },
    ],
  },
} as PhotoRecord;

function deferred() {
  let finish: () => void = () => {
    throw new Error('not initialized');
  };
  const promise = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return { promise, finish: () => finish() };
}

test('delayed decoder discovery refreshes a mounted grid and HEVC/PCM viewer without autoplay (#1529)', async () => {
  let ready = false;
  let discoveries = 0;
  const pending = deferred();
  const store = createCodecCapabilityStore(
    (mime) => !mime.includes('hvc1') || ready,
    () => {
      discoveries += 1;
      return pending.promise;
    },
  );
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  function Tile() {
    const caps = useDeviceMediaCapabilities(store);
    return <output>{videoTileProps(photo, caps)?.preserved ? 'preserved' : 'playable'}</output>;
  }
  function Viewer() {
    const caps = useDeviceMediaCapabilities(store);
    return (
      <LightboxVideo
        photo={photo}
        src="overlook-full://library/hevc-pcm"
        chromeVisible
        onActivity={() => undefined}
        onExport={() => undefined}
        capabilities={caps}
      />
    );
  }
  try {
    act(() =>
      root.render(
        <IntlProvider locale="en">
          <AnnouncerProvider>
            <Tile />
            <Viewer />
          </AnnouncerProvider>
        </IntlProvider>,
      ),
    );
    assert.equal(container.querySelector('output')?.textContent, 'preserved');
    assert.match(container.textContent ?? '', /Can't play on this device/u);
    assert.equal(
      container.querySelector('[data-testid="screen-reader-announcer-polite"]')?.textContent,
      '',
      'do not announce an unsettled negative',
    );
    await act(async () => {
      ready = true;
      pending.finish();
      await pending.promise;
    });
    assert.equal(discoveries, 1, 'all consumers share one device discovery');
    assert.equal(container.querySelector('output')?.textContent, 'playable');
    assert.ok(container.querySelector('[aria-label="Play video"]'));
    assert.equal(
      container.querySelector('[data-testid="screen-reader-announcer-polite"]')?.textContent,
      '',
      'no stale refusal reaches assistive technology',
    );
    assert.equal(container.querySelector('video')?.getAttribute('src'), null, 'discovery cannot start or load playback');
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

function mountViewer(store: ReturnType<typeof createCodecCapabilityStore>) {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  function Surface() {
    const caps = useDeviceMediaCapabilities(store);
    return (
      <LightboxVideo
        photo={photo}
        src="overlook-full://library/hevc-pcm"
        chromeVisible
        onActivity={() => undefined}
        onExport={() => undefined}
        capabilities={caps}
      />
    );
  }
  act(() =>
    root.render(
      <IntlProvider locale="en">
        <AnnouncerProvider>
          <Surface />
        </AnnouncerProvider>
      </IntlProvider>,
    ),
  );
  return {
    container,
    close: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

test('a genuinely unsupported viewer announces refusal after discovery settles (#1529)', async () => {
  const pending = deferred();
  const store = createCodecCapabilityStore(
    () => false,
    () => pending.promise,
  );
  const view = mountViewer(store);
  const announcement = () => view.container.querySelector('[data-testid="screen-reader-announcer-polite"]')?.textContent;
  try {
    assert.equal(announcement(), '');
    await act(async () => {
      pending.finish();
      await pending.promise;
    });
    assert.match(announcement() ?? '', /can’t be played on this device/u);
    assert.equal(view.container.querySelector('video'), null);
  } finally {
    view.close();
  }
});

test('a new viewer cannot announce a stale cached refusal during its subscription flush (#1529)', async () => {
  let ready = false;
  const store = createCodecCapabilityStore(
    () => ready,
    () => Promise.resolve(),
  );
  assert.equal(store.canDecodeCodec('H.265', 'QuickTime'), false);
  await act(async () => {
    await Promise.resolve();
  });
  ready = true;
  const view = mountViewer(store);
  try {
    await act(async () => {
      await Promise.resolve();
    });
    assert.ok(view.container.querySelector('[aria-label="Play video"]'));
    assert.equal(view.container.querySelector('[data-testid="screen-reader-announcer-polite"]')?.textContent, '');
  } finally {
    view.close();
  }
});

test('truly unsupported codecs stay refused with bounded shared work (#1529)', async () => {
  let probes = 0;
  let discoveries = 0;
  const store = createCodecCapabilityStore(
    () => {
      probes += 1;
      return false;
    },
    () => {
      discoveries += 1;
      return Promise.resolve({ supported: true });
    },
  );
  const caps = deviceMediaCapabilities(store);
  for (let tile = 0; tile < 10_000; tile++) assert.equal(caps.canDecodeCodec('H.265', 'QuickTime'), false);
  assert.equal(probes, 1);
  await act(async () => {
    await Promise.resolve();
  });
  assert.equal(discoveries, 1);
  assert.equal(probes, 2, 'one final re-probe, not per-tile retries');
  assert.equal(derivePlayability('video', photo.mediaInfo, caps), 'preserved-only', 'warm-up support never authorizes HEVC');
  for (let tile = 0; tile < 10_000; tile++) caps.canDecodeCodec('H.265', 'QuickTime');
  assert.equal(probes, 2);
});

test('an actual codec MIME verdict never leaks across container families (#1529)', async () => {
  const probes: string[] = [];
  const store = createCodecCapabilityStore(
    (mime) => {
      probes.push(mime);
      return mime.startsWith('video/webm');
    },
    () => Promise.resolve(),
  );
  assert.equal(store.canDecodeCodec('VP9', 'WebM'), true);
  assert.equal(store.canDecodeCodec('VP9', 'MP4'), false);
  assert.equal(store.canDecodeCodec('VP9', 'QuickTime'), false);
  assert.equal(store.canDecodeCodec('ProRes', 'QuickTime'), false);
  await act(async () => {
    await Promise.resolve();
  });
  assert.equal(probes.filter((mime) => mime.startsWith('video/webm')).length, 1);
  assert.equal(probes.filter((mime) => mime.startsWith('video/mp4')).length, 2);
});

test('opening a later viewer refreshes negatives even when device discovery rejected (#1529)', async () => {
  let ready = false;
  let discoveries = 0;
  let notifications = 0;
  const store = createCodecCapabilityStore(
    () => ready,
    () => {
      discoveries += 1;
      return Promise.reject(new Error('capability service unavailable'));
    },
  );
  assert.equal(store.canDecodeCodec('H.265', 'QuickTime'), false);
  const unsubscribe = store.subscribe(() => {
    notifications += 1;
  });
  unsubscribe();
  await act(async () => {
    await Promise.resolve();
  });
  assert.equal(notifications, 0, 'closed consumers receive no late notifications');
  assert.equal(store.canDecodeCodec('H.265', 'QuickTime'), false);
  ready = true;
  const close = store.subscribe(() => {
    notifications += 1;
  });
  assert.equal(store.canDecodeCodec('H.265', 'QuickTime'), true);
  assert.equal(notifications, 1);
  assert.equal(discoveries, 1, 'new subscribers never create another discovery request');
  close();
});

test('browser discovery uses a builtin codec and never treats its answer as target support (#1529)', async () => {
  const previous = Object.getOwnPropertyDescriptor(navigator, 'mediaCapabilities');
  const configurations: MediaDecodingConfiguration[] = [];
  Object.defineProperty(navigator, 'mediaCapabilities', {
    configurable: true,
    value: {
      decodingInfo: (configuration: MediaDecodingConfiguration) => {
        configurations.push(configuration);
        return Promise.resolve({ supported: true, smooth: true, powerEfficient: true });
      },
    },
  });
  try {
    const store = createCodecCapabilityStore(() => false);
    assert.equal(store.canDecodeCodec('H.265', 'QuickTime'), false);
    await act(async () => {
      await Promise.resolve();
    });
    assert.equal(configurations.length, 1);
    assert.equal(configurations[0]?.type, 'file');
    assert.match(configurations[0]?.video?.contentType ?? '', /avc1/u, 'HEVC can short-circuit before GPU discovery');
    assert.equal(store.canDecodeCodec('H.265', 'QuickTime'), false);
  } finally {
    if (previous === undefined) Reflect.deleteProperty(navigator, 'mediaCapabilities');
    else Object.defineProperty(navigator, 'mediaCapabilities', previous);
  }
});

for (const supported of ['MP4', 'WebM'] as const) {
  test(`Opus capability is specific to ${supported}; QuickTime and unknown streams stay refused (#1532)`, () => {
    const probes: string[] = [];
    const store = createCodecCapabilityStore(
      (mime) => {
        probes.push(mime);
        return mime === (supported === 'MP4' ? 'audio/mp4; codecs="opus"' : 'audio/webm; codecs="opus"');
      },
      () => Promise.resolve(),
    );
    assert.equal(store.canDecodeCodec('Opus', supported), true);
    assert.equal(store.canDecodeCodec('Opus', supported === 'MP4' ? 'WebM' : 'MP4'), false);
    assert.equal(store.canDecodeCodec('Opus', 'QuickTime'), false);
    assert.equal(store.canDecodeCodec('Unknown', 'MP4'), false);
    assert.ok(probes.includes('audio/mp4; codecs="opus"'));
    assert.ok(probes.includes('audio/webm; codecs="opus"'));
  });
}
