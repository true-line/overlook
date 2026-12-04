import { createRequire } from 'node:module';

import { OVERLOOK_MAC_BUNDLE_ID } from '../../shared/app-identity.js';
import type { NativeDragGesture } from '../../shared/ipc/native-drag-channels.js';
import { PHOTO_DRAG_TYPE } from '../../shared/library/photo-drag.js';

const nativeRequire = createRequire(import.meta.url);

export type NativeDragUnavailableReason = 'unsupported-platform' | 'unsigned-build' | 'native-unavailable' | 'disabled';

export interface NativePromiseItem {
  readonly token: string;
  readonly fileName: string;
  readonly fileType: string;
}

export interface NativePromiseRequest {
  readonly token: string;
  readonly destinationPath: string;
}

export interface NativeDragStartInput {
  readonly windowHandle: Buffer;
  readonly items: readonly NativePromiseItem[];
  readonly internalPayload: string;
  readonly pointer?:
    | {
        readonly gesture: NativeDragGesture;
        readonly token: string;
        readonly mayBegin: () => boolean;
        readonly began: () => void;
      }
    | undefined;
  readonly materialize: (request: NativePromiseRequest) => Promise<void>;
  readonly ended: (acceptedInsideWindow?: boolean) => void;
}

export interface NativeDragBridge {
  status(): { readonly available: boolean; readonly reason: NativeDragUnavailableReason | null; readonly pointerDriven?: true };
  start(input: NativeDragStartInput): boolean;
  cancelAll(): void;
  close(): void;
}

interface NativeBinding {
  readonly status: (bundleId: string) => unknown;
  readonly installInitiationProbe?: ((bundleId: string, windowHandle: Buffer) => unknown) | undefined;
  readonly prepareDrag: (
    bundleId: string,
    windowHandle: Buffer,
    items: readonly NativePromiseItem[],
    customData: Buffer,
    gesture: NativeDragGesture,
    onRequest: (requestId: string, token: string, destinationPath: string) => void,
    onEnded: (acceptedInsideWindow?: boolean) => void,
    lifecycle: { readonly mayBegin: () => boolean; readonly began: () => void },
  ) => unknown;
  readonly complete: (requestId: string, error: string | null) => void;
  readonly cancelAll: () => void;
}

function loadNativeBinding(): NativeBinding {
  return nativeRequire('@overlook/touch-id/drag.cjs') as NativeBinding;
}

/** Main-process-only entry for the signed synthetic probe. */
export function installNativeDragInitiationProbe(windowHandle: Buffer, loadBinding: () => unknown = loadNativeBinding): boolean {
  const loaded = loadBinding();
  if (typeof loaded !== 'object' || loaded === null) return false;
  const binding = loaded as Pick<NativeBinding, 'installInitiationProbe'>;
  return (
    typeof binding.installInitiationProbe === 'function' && binding.installInitiationProbe(OVERLOOK_MAC_BUNDLE_ID, windowHandle) === true
  );
}

function validBinding(value: unknown): value is NativeBinding {
  if (typeof value !== 'object' || value === null) return false;
  const binding = value as Partial<NativeBinding>;
  return (
    typeof binding.status === 'function' &&
    typeof binding.prepareDrag === 'function' &&
    typeof binding.complete === 'function' &&
    typeof binding.cancelAll === 'function'
  );
}

/** Chromium's macOS drag pasteboard custom-data type carries a Pickle with
 * a size header and a map of length-prefixed, four-byte-aligned UTF-16 strings.
 * Only the opaque drag token crosses the pasteboard. */
function chromiumCustomData(token: string): Buffer {
  const entries = [PHOTO_DRAG_TYPE, token].map((text) => {
    const value = Buffer.from(text, 'utf16le');
    const entry = Buffer.alloc(4 + Math.ceil(value.length / 4) * 4);
    entry.writeUInt32LE(text.length);
    value.copy(entry, 4);
    return entry;
  });
  const header = Buffer.alloc(8);
  header.writeUInt32LE(4 + entries.reduce((total, entry) => total + entry.length, 0));
  header.writeUInt32LE(1, 4);
  return Buffer.concat([header, ...entries]);
}

export function createNativeDragBridge(options: {
  readonly platform: NodeJS.Platform;
  readonly packaged: boolean;
  readonly enabled: boolean;
  readonly bundleId?: string | undefined;
  readonly loadBinding?: (() => unknown) | undefined;
}): NativeDragBridge {
  let binding: NativeBinding | null | undefined;
  let unavailable: NativeDragUnavailableReason | null = null;
  let closed = false;
  const resolve = (): NativeBinding | null => {
    if (closed) return null;
    if (options.platform !== 'darwin') {
      unavailable = 'unsupported-platform';
      return null;
    }
    if (!options.packaged) {
      unavailable = 'unsigned-build';
      return null;
    }
    // The signed candidate build is used to qualify receiver interoperability.
    if (!options.enabled) {
      unavailable = 'disabled';
      return null;
    }
    if (binding !== undefined) return binding;
    try {
      const loaded = (options.loadBinding ?? loadNativeBinding)();
      if (!validBinding(loaded)) throw new Error('unavailable');
      if (loaded.status(options.bundleId ?? 'com.zts1.overlook') !== true) {
        unavailable = 'unsigned-build';
        binding = null;
        return null;
      }
      binding = loaded;
      return binding;
    } catch {
      unavailable = 'native-unavailable';
      binding = null;
      return null;
    }
  };
  return {
    status: () =>
      resolve() === null
        ? { available: false, reason: unavailable ?? 'native-unavailable' }
        : { available: true, reason: null, pointerDriven: true },
    start: (input) => {
      const native = resolve();
      const pointer = input.pointer;
      if (native === null || pointer === undefined || input.items.length === 0) return false;
      try {
        const started = native.prepareDrag(
          options.bundleId ?? 'com.zts1.overlook',
          input.windowHandle,
          input.items,
          chromiumCustomData(pointer.token),
          pointer.gesture,
          (requestId, token, destinationPath) => {
            void input.materialize({ token, destinationPath }).then(
              () => native.complete(requestId, null),
              () => native.complete(requestId, 'unavailable'),
            );
          },
          input.ended,
          { mayBegin: pointer.mayBegin, began: pointer.began },
        );
        return started === true;
      } catch {
        return false;
      }
    },
    cancelAll: () => {
      resolve()?.cancelAll();
    },
    close: () => {
      if (closed) return;
      resolve()?.cancelAll();
      closed = true;
      binding = null;
    },
  };
}
