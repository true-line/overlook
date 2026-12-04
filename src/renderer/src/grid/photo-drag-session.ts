import { decodePhotoDrag, encodePhotoDrag, PHOTO_DRAG_TYPE, type PhotoDragPayload } from '../../../shared/library/photo-drag.js';

let activePayload: PhotoDragPayload | null = null;
let nativeSelection: { readonly token: string; readonly payload: PhotoDragPayload } | null = null;
let pendingNativeDrop: ReturnType<typeof setTimeout> | undefined;

export interface PhotoDragDataTransfer {
  effectAllowed: 'none' | 'copy' | 'copyLink' | 'copyMove' | 'link' | 'linkMove' | 'move' | 'all' | 'uninitialized';
  readonly types: readonly string[];
  readonly getData: (type: string) => string;
  readonly setData: (type: string, value: string) => void;
}

export function beginPhotoDrag(dataTransfer: PhotoDragDataTransfer, payload: PhotoDragPayload): void {
  const normalized = decodePhotoDrag(encodePhotoDrag(payload));
  if (normalized === null) {
    activePayload = null;
    dataTransfer.effectAllowed = 'none';
    return;
  }
  activePayload = normalized;
  dataTransfer.effectAllowed = normalized.sourceAlbumId === null ? 'copy' : 'copyMove';
  dataTransfer.setData(PHOTO_DRAG_TYPE, encodePhotoDrag(normalized));
}

export function readPhotoDrag(dataTransfer: PhotoDragDataTransfer, dropping = false): PhotoDragPayload | null {
  const encoded = dataTransfer.getData(PHOTO_DRAG_TYPE);
  if (nativeSelection !== null && Array.from(dataTransfer.types).includes(PHOTO_DRAG_TYPE)) {
    if (dropping && encoded === nativeSelection.token) {
      const payload = nativeSelection.payload;
      endNativePhotoDrag();
      return payload;
    }
    if (!dropping && pendingNativeDrop === undefined && (encoded === '' || encoded === nativeSelection.token)) {
      return nativeSelection.payload;
    }
  }
  return (encoded === '' ? null : decodePhotoDrag(encoded)) ?? activePayload;
}

export function hasPhotoDrag(dataTransfer: PhotoDragDataTransfer): boolean {
  return Array.from(dataTransfer.types).includes(PHOTO_DRAG_TYPE) || activePayload !== null;
}

export function endPhotoDrag(): void {
  activePayload = null;
}

export function beginNativePhotoDrag(token: string, payload: PhotoDragPayload): void {
  endPhotoDrag();
  endNativePhotoDrag();
  nativeSelection = { token, payload };
}

export function endNativePhotoDrag(token?: string, acceptedInsideWindow = false): void {
  if (token !== undefined && token !== nativeSelection?.token) return;
  clearTimeout(pendingNativeDrop);
  if (acceptedInsideWindow) {
    // Chromium can dispatch the DOM drop after the AppKit end callback, while
    // it resolves the target frame. Hold one matching drop briefly, excluding hover.
    pendingNativeDrop = setTimeout(() => endNativePhotoDrag(token), 2000);
  } else {
    pendingNativeDrop = undefined;
    nativeSelection = null;
  }
}
