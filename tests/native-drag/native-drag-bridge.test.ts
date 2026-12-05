import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { createNativeDragBridge, installNativeDragInitiationProbe } from '../../src/main/native-drag/native-drag-bridge.js';
import { TestNativeDragBridge } from '../../src/main/native-drag/test-native-drag-bridge.js';

test('probe installation requires the opt-in binding and an explicit success result', () => {
  const handle = Buffer.alloc(8);
  assert.equal(
    installNativeDragInitiationProbe(handle, () => ({})),
    false,
  );
  assert.equal(
    installNativeDragInitiationProbe(handle, () => ({ installInitiationProbe: () => 'started' })),
    false,
  );
  assert.equal(
    installNativeDragInitiationProbe(handle, () => ({
      installInitiationProbe: (bundleId: string, receivedHandle: Buffer) => {
        assert.equal(bundleId, 'com.zts1.overlook');
        assert.equal(receivedHandle, handle);
        return true;
      },
    })),
    true,
  );
});

describe('native macOS file-promise bridge (#796/#1027)', () => {
  test('uses the original pointer event and retains NSFilePromiseProvider custody', () => {
    const source = readFileSync(join(process.cwd(), 'native/touch-id/native_drag.mm'), 'utf8');
    for (const contract of [
      'NSFilePromiseProvider',
      'writePromiseToURL',
      'beginDraggingSessionWithItems',
      'NSDragOperationCopy',
      'SecCodeCheckValidity',
      'kSecCodeSignatureAdhoc',
      'org.chromium.web-custom-data',
      'addLocalMonitorForEventsMatchingMask',
      'Napi::CallbackScope',
      'napi_add_env_cleanup_hook',
    ]) {
      assert.ok(source.includes(contract), `native bridge must enforce ${contract}`);
    }
    assert.doesNotMatch(source, /NSTemporaryDirectory|mkdtemp|temporaryDirectory/u);
    assert.doesNotMatch(source, /NSApp\.currentEvent/u);
    assert.doesNotMatch(source, /event\.eventNumber != pointerDown\.eventNumber/u);
    assert.doesNotMatch(source, /URLByAppendingPathComponent:self\.fileName/u, 'AppKit already supplies the complete destination URL');
    assert.match(source, /CallRequest\(callbacks_, requestId, self\.token, url\.path\)/u);
    assert.match(readFileSync(join(process.cwd(), 'native/touch-id/drag.cjs'), 'utf8'), /drag\.node\.napi/u);
  });

  test('forwards unmatched pointer motion before applying the native drag threshold', () => {
    const source = readFileSync(join(process.cwd(), 'native/touch-id/native_drag.mm'), 'utf8');
    assert.match(
      source,
      /OverlookDragSource\* source = preparedSource;\s*if \(source == nil\) \{[^}]*return event;\s*\}\s*NSPoint down = [\s\S]*?std::hypot\(current\.x - down\.x, current\.y - down\.y\) < 5\.0/u,
    );
  });

  test('does not load on unsupported or unpackaged processes and fails malformed bindings closed', () => {
    let loads = 0;
    const loadBinding = () => {
      loads += 1;
      return {};
    };
    assert.deepEqual(createNativeDragBridge({ platform: 'win32', packaged: true, loadBinding }).status(), {
      available: false,
      reason: 'unsupported-platform',
    });
    assert.deepEqual(createNativeDragBridge({ platform: 'darwin', packaged: false, loadBinding }).status(), {
      available: false,
      reason: 'unsigned-build',
    });
    assert.equal(loads, 0);
    assert.deepEqual(createNativeDragBridge({ platform: 'darwin', packaged: true, loadBinding }).status(), {
      available: false,
      reason: 'native-unavailable',
    });
  });

  test('refuses a packaged Mac build when the native signature check fails', () => {
    const bridge = createNativeDragBridge({
      platform: 'darwin',
      packaged: true,
      loadBinding: () => ({
        status: () => false,
        prepareDrag: () => assert.fail('must not prepare drag'),
        complete: () => undefined,
        cancelAll: () => undefined,
      }),
    });

    assert.deepEqual(bridge.status(), { available: false, reason: 'unsigned-build' });
  });

  test('completes receiver promises only after the bounded materializer settles', async () => {
    const completions: Array<readonly [string, string | null]> = [];
    let request: ((requestId: string, token: string, destinationPath: string) => void) | undefined;
    const gesture = { screenX: 82, screenY: 75, time: 1234 };
    const binding = {
      status: () => true,
      prepareDrag: (
        _bundle: string,
        _handle: Buffer,
        _items: unknown,
        data: Buffer,
        receivedGesture: typeof gesture,
        onRequest: (requestId: string, token: string, destinationPath: string) => void,
      ) => {
        assert.deepEqual(receivedGesture, gesture);
        assert.equal(data.readUInt32LE(0), data.length - 4);
        assert.equal(data.readUInt32LE(4), 1);
        const typeBytes = data.readUInt32LE(8) * 2;
        assert.equal(data.toString('utf16le', 12, 12 + typeBytes), 'application/x-overlook-photo-selection+json');
        const tokenOffset = 12 + Math.ceil(typeBytes / 4) * 4;
        assert.equal(data.readUInt32LE(tokenOffset), 'ticket'.length);
        assert.equal(data.toString('utf16le', tokenOffset + 4, tokenOffset + 16), 'ticket');
        request = onRequest;
        return true;
      },
      complete: (requestId: string, error: string | null) => completions.push([requestId, error]),
      cancelAll: () => undefined,
    };
    const bridge = createNativeDragBridge({ platform: 'darwin', packaged: true, loadBinding: () => binding });
    assert.deepEqual(bridge.status(), { available: true, reason: null, pointerDriven: true });
    let materialized = '';
    const input = {
      windowHandle: Buffer.alloc(8),
      items: [{ token: 'token', fileName: 'IMG.JPG', fileType: 'public.jpeg' }],
      internalPayload: '{}',
      materialize: ({ destinationPath }: { destinationPath: string }) => {
        materialized = destinationPath;
        return Promise.resolve();
      },
      ended: () => undefined,
    };
    assert.equal(bridge.start(input), false, 'HTML dragstart cannot prepare a native session');
    assert.equal(bridge.start({ ...input, pointer: { gesture, token: 'ticket', mayBegin: () => true, began: () => undefined } }), true);
    request?.('request', 'token', '/receiver/IMG.JPG');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(materialized, '/receiver/IMG.JPG');
    assert.deepEqual(completions, [['request', null]]);
  });

  test('test receiver resolves destination paths and closes fail-closed', async () => {
    const destinations: string[] = [];
    let ended = 0;
    let resolveEnded: (() => void) | undefined;
    const completed = new Promise<void>((resolve) => {
      resolveEnded = resolve;
    });
    const bridge = new TestNativeDragBridge(tmpdir());
    assert.deepEqual(bridge.status(), { available: true, reason: null });
    assert.equal(
      bridge.start({
        windowHandle: Buffer.alloc(8),
        items: [
          { token: 'one', fileName: 'ONE.JPG', fileType: 'public.jpeg' },
          { token: 'two', fileName: 'TWO.JPG', fileType: 'public.jpeg' },
        ],
        internalPayload: '{}',
        materialize: ({ destinationPath }) => {
          destinations.push(destinationPath);
          return Promise.resolve();
        },
        ended: () => {
          ended += 1;
          resolveEnded?.();
        },
      }),
      true,
    );
    await completed;
    assert.deepEqual(destinations, [join(tmpdir(), 'ONE.JPG'), join(tmpdir(), 'TWO.JPG')]);
    assert.equal(ended, 1);
    bridge.cancelAll();
    bridge.close();
    assert.deepEqual(bridge.status(), { available: false, reason: 'native-unavailable' });
    assert.equal(
      bridge.start({
        windowHandle: Buffer.alloc(8),
        items: [],
        internalPayload: '{}',
        materialize: () => Promise.resolve(),
        ended: () => undefined,
      }),
      false,
    );
    assert.throws(() => new TestNativeDragBridge('relative'), /must be absolute/u);
  });

  test('test receiver contains materialization failures and still ends the drag', async () => {
    let resolveEnded: (() => void) | undefined;
    const ended = new Promise<void>((resolve) => {
      resolveEnded = resolve;
    });
    const bridge = new TestNativeDragBridge(tmpdir());
    bridge.start({
      windowHandle: Buffer.alloc(8),
      items: [{ token: 'one', fileName: 'ONE.JPG', fileType: 'public.jpeg' }],
      internalPayload: '{}',
      materialize: () => Promise.reject(new Error('receiver rejected')),
      ended: () => resolveEnded?.(),
    });
    await ended;
  });
});
