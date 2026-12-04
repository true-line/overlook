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
  test('retains the dormant NSFilePromiseProvider custody contract for a safe redesign', () => {
    const source = readFileSync(join(process.cwd(), 'native/touch-id/native_drag.mm'), 'utf8');
    for (const contract of [
      'NSFilePromiseProvider',
      'writePromiseToURL',
      'beginDraggingSessionWithItems',
      'NSDragOperationCopy',
      'SecCodeCheckValidity',
      'kSecCodeSignatureAdhoc',
      'overlookInternalType',
      'napi_add_env_cleanup_hook',
    ]) {
      assert.ok(source.includes(contract), `native bridge must enforce ${contract}`);
    }
    assert.doesNotMatch(source, /NSTemporaryDirectory|mkdtemp|temporaryDirectory/u);
    assert.doesNotMatch(source, /URLByAppendingPathComponent:self\.fileName/u, 'AppKit already supplies the complete destination URL');
    assert.match(source, /CallRequest\(callbacks_, requestId, self\.token, url\.path\)/u);
    assert.match(readFileSync(join(process.cwd(), 'native/touch-id/drag.cjs'), 'utf8'), /drag\.node\.napi/u);
  });

  test('does not load on unsupported or unpackaged processes and fails malformed bindings closed', () => {
    let loads = 0;
    const loadBinding = () => {
      loads += 1;
      return {};
    };
    assert.deepEqual(createNativeDragBridge({ platform: 'win32', packaged: true, enabled: true, loadBinding }).status(), {
      available: false,
      reason: 'unsupported-platform',
    });
    assert.deepEqual(createNativeDragBridge({ platform: 'darwin', packaged: false, enabled: true, loadBinding }).status(), {
      available: false,
      reason: 'unsigned-build',
    });
    assert.equal(loads, 0);
    assert.deepEqual(createNativeDragBridge({ platform: 'darwin', packaged: true, enabled: true, loadBinding }).status(), {
      available: false,
      reason: 'native-unavailable',
    });
  });

  test('keeps the signed production session disabled without loading native code (#1027)', () => {
    let loads = 0;
    const bridge = createNativeDragBridge({
      platform: 'darwin',
      packaged: true,
      enabled: false,
      loadBinding: () => {
        loads += 1;
        throw new Error('must not load');
      },
    });

    assert.deepEqual(bridge.status(), { available: false, reason: 'disabled' });
    assert.equal(loads, 0);
    assert.match(
      readFileSync(join(process.cwd(), 'src/main/egress-runtime.ts'), 'utf8'),
      /createNativeDragBridge\(\{ platform: process\.platform, packaged: app\.isPackaged, enabled: false \}\)/u,
    );
  });

  test('completes receiver promises only after the bounded materializer settles', async () => {
    const completions: Array<readonly [string, string | null]> = [];
    let request: ((requestId: string, token: string, destinationPath: string) => void) | undefined;
    const binding = {
      status: () => true,
      startDrag: (
        _bundle: string,
        _handle: Buffer,
        _items: unknown,
        _type: string,
        _payload: string,
        onRequest: (requestId: string, token: string, destinationPath: string) => void,
      ) => {
        request = onRequest;
        return true;
      },
      complete: (requestId: string, error: string | null) => completions.push([requestId, error]),
      cancelAll: () => undefined,
    };
    const bridge = createNativeDragBridge({ platform: 'darwin', packaged: true, enabled: true, loadBinding: () => binding });
    let materialized = '';
    assert.equal(
      bridge.start({
        windowHandle: Buffer.alloc(8),
        items: [{ token: 'token', fileName: 'IMG.JPG', fileType: 'public.jpeg' }],
        internalPayload: '{}',
        materialize: ({ destinationPath }) => {
          materialized = destinationPath;
          return Promise.resolve();
        },
        ended: () => undefined,
      }),
      true,
    );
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
