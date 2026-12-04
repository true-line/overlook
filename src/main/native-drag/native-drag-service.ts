import { open as openFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';

import { encodePhotoDrag, type PhotoDragPayload } from '../../shared/library/photo-drag.js';
import type { PhotoRecord } from '../../shared/library/types.js';
import type { NativeDragGesture, NativeDragSessionEvent } from '../../shared/ipc/native-drag-channels.js';
import { assetOwnerOf } from '../../shared/library/asset-owner.js';
import { BOUNDARY_FIELDS, type DisclosureField } from '../../shared/disclosure/policy.js';
import type { DisclosurePlanner } from '../disclosure/disclosure-service.js';
import type { EditRevisionView } from '../db/edit-revision-repository.js';
import { transcodeToJpeg } from '../export/transcode.js';
import { resolveHeicPreview } from '../import/heic-preview.js';
import type { ActivityFacade } from '../activity/activity-publication.js';
import { NativeDragDisclosureError, nativeDragActivity, nativeWithheldFields } from './native-drag-disclosure.js';
import type { NativeDragBridge, NativeDragUnavailableReason, NativePromiseItem } from './native-drag-bridge.js';

export type NativeDragStartReason = NativeDragUnavailableReason | 'content-unavailable' | 'disclosure-withheld';

interface OpenedOriginal {
  readonly stream: Readable;
  readonly release?: (() => Promise<void>) | undefined;
}

export interface NativeDragOutDeps {
  readonly disclosure: DisclosurePlanner;
  readonly activity?: (() => ActivityFacade | undefined) | undefined;
  readonly bridge: NativeDragBridge;
  readonly getPhoto: (photoId: string) => PhotoRecord | undefined;
  readonly editHead?: ((photoId: string) => EditRevisionView | null) | undefined;
  readonly openOriginal: (photo: PhotoRecord, signal: AbortSignal) => Promise<OpenedOriginal>;
  readonly isMigrating?: ((photoId: string) => boolean) | undefined;
  readonly admit: () => boolean;
  readonly writeFile?: ((destinationPath: string, stream: Readable, signal: AbortSignal) => Promise<void>) | undefined;
}

async function* checkedChunks(stream: Readable, check: () => void): AsyncGenerator<unknown> {
  const chunks: AsyncIterable<unknown> = stream;
  for await (const chunk of chunks) {
    check();
    yield chunk;
  }
}

interface DragPhoto {
  readonly photo: PhotoRecord;
  readonly withheld: readonly DisclosureField[];
}

interface PromiseRecord extends DragPhoto {
  readonly item: NativePromiseItem;
}

interface StartResult {
  readonly started: boolean;
  readonly reason: NativeDragStartReason | null;
  readonly withheld?: readonly DisclosureField[];
}

interface QueuedMaterialization {
  readonly signal: AbortSignal;
  readonly run: () => Promise<void>;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
  settled: boolean;
}

function withSuffix(fileName: string, counter: number): string {
  const dot = fileName.lastIndexOf('.');
  return dot <= 0 ? `${fileName} (${String(counter)})` : `${fileName.slice(0, dot)} (${String(counter)})${fileName.slice(dot)}`;
}

function safePromiseName(candidate: string): string {
  const normalized = candidate.normalize('NFC');
  if (
    path.basename(normalized) !== normalized ||
    normalized === '' ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.includes('\0')
  )
    throw new Error('invalid drag filename');
  return normalized;
}

export function uniquePromiseNames(fileNames: readonly string[]): string[] {
  const used = new Set<string>();
  return fileNames.map((candidate) => {
    const safe = safePromiseName(candidate);
    let output = safe;
    let counter = 2;
    while (used.has(output.toLocaleLowerCase('en-US'))) {
      output = withSuffix(safe, counter);
      counter += 1;
    }
    used.add(output.toLocaleLowerCase('en-US'));
    return output;
  });
}

async function writeReceiverFile(destinationPath: string, stream: Readable, signal: AbortSignal): Promise<void> {
  let created = false;
  try {
    const handle = await openFile(destinationPath, 'wx');
    created = true;
    await pipeline(stream, handle.createWriteStream(), { signal });
  } catch (error) {
    stream.destroy();
    if (created) await rm(destinationPath, { force: true });
    throw error;
  }
}

async function discardOpenedOriginal(opened: OpenedOriginal): Promise<void> {
  opened.stream.destroy();
  await opened.release?.();
}

async function awaitOpenedOriginal(opening: Promise<OpenedOriginal>, signal: AbortSignal): Promise<OpenedOriginal> {
  if (signal.aborted) {
    void opening.then(discardOpenedOriginal).catch(() => undefined);
    throw new Error('drag cancelled');
  }
  let aborted = false;
  let rejectAbort: ((error: Error) => void) | undefined;
  const abort = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  const onAbort = (): void => {
    aborted = true;
    rejectAbort?.(new Error('drag cancelled'));
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([opening, abort]);
  } catch (error) {
    if (aborted) void opening.then(discardOpenedOriginal).catch(() => undefined);
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

function fileType(photo: PhotoRecord): string {
  return photo.fileKind === 'jpeg'
    ? 'public.jpeg'
    : photo.fileKind === 'png'
      ? 'public.png'
      : photo.fileKind === 'gif'
        ? 'com.compuserve.gif'
        : photo.fileKind === 'heic'
          ? 'public.heic'
          : photo.fileKind === 'video'
            ? 'public.movie'
            : 'public.data';
}

function bakedName(fileName: string): string {
  const safe = safePromiseName(fileName);
  const extension = path.extname(safe);
  return `${safe.slice(0, safe.length - extension.length)}.jpg`;
}

function orderedFields(fields: ReadonlySet<DisclosureField>): DisclosureField[] {
  return BOUNDARY_FIELDS.export.filter((field) => fields.has(field));
}

async function renderBakedJpeg(
  bytes: Buffer,
  photo: PhotoRecord,
  head: EditRevisionView | null | undefined,
  signal: AbortSignal,
): Promise<Buffer> {
  const heic = photo.fileKind === 'heic' ? await resolveHeicPreview(bytes, { signal }) : null;
  const preview = heic?.ok === true ? heic.preview.bytes : undefined;
  try {
    const { jpeg } = await transcodeToJpeg(preview ?? bytes, photo.fileKind, { transform: head?.transform, signal });
    return jpeg;
  } finally {
    preview?.fill(0);
  }
}

export class NativeDragOutService {
  private controller: AbortController | null = null;
  private preparedController: AbortController | null = null;
  private closed = false;
  private active = 0;
  private readonly queue: QueuedMaterialization[] = [];
  private readonly activeTasks = new Set<Promise<void>>();

  constructor(private readonly deps: NativeDragOutDeps) {}

  status(): ReturnType<NativeDragBridge['status']> {
    return this.deps.bridge.status();
  }

  start(
    windowHandle: Buffer,
    input: Omit<PhotoDragPayload, 'version'>,
    session?: { readonly gesture?: NativeDragGesture | undefined; readonly emit: (event: NativeDragSessionEvent) => void },
  ): StartResult {
    const status = this.status();
    if (!status.available) return { started: false, reason: status.reason };
    const gesture = session?.gesture;
    if (status.pointerDriven === true && gesture === undefined) return { started: false, reason: 'content-unavailable' };
    if (this.closed || !this.deps.admit()) return { started: false, reason: 'content-unavailable' };
    const ids = [...new Set(input.photoIds)];
    if (ids.length === 0 || ids.length > 100) return { started: false, reason: 'content-unavailable' };
    const photos = ids.map((id) => this.deps.getPhoto(id));
    if (photos.some((photo) => photo === undefined || photo.deletedAt !== null || this.deps.isMigrating?.(photo.id) === true)) {
      return { started: false, reason: 'content-unavailable' };
    }
    const withheld = new Set<DisclosureField>();
    const available: DragPhoto[] = [];
    try {
      for (const photo of photos) {
        if (photo === undefined) return { started: false, reason: 'content-unavailable' };
        const current = this.current(photo);
        if (current.withheld.length > 0 && !this.canBake(current.photo)) {
          for (const field of current.withheld) withheld.add(field);
        }
        available.push(current);
      }
    } catch {
      return { started: false, reason: 'content-unavailable' };
    }
    if (withheld.size > 0) return { started: false, reason: 'disclosure-withheld', withheld: orderedFields(withheld) };
    let names: string[];
    try {
      names = uniquePromiseNames(
        available.map(({ photo, withheld }) => (withheld.length > 0 ? bakedName(photo.fileName) : photo.fileName)),
      );
    } catch {
      return { started: false, reason: 'content-unavailable' };
    }
    const records = new Map<string, PromiseRecord>();
    for (const [index, entry] of available.entries()) {
      const token = randomUUID();
      const item = { token, fileName: names[index]!, fileType: entry.withheld.length > 0 ? 'public.jpeg' : fileType(entry.photo) };
      records.set(token, { ...entry, item });
    }
    const controller = new AbortController();
    const token = gesture === undefined ? undefined : randomUUID();
    if (gesture === undefined) {
      this.cancel();
      this.controller = controller;
    }
    const bakedFields = new Set<DisclosureField>();
    const started = this.deps.bridge.start({
      windowHandle,
      items: [...records.values()].map(({ item }) => item),
      internalPayload: encodePhotoDrag({ version: 1, photoIds: ids, sourceAlbumId: input.sourceAlbumId }),
      pointer:
        gesture === undefined || token === undefined || session === undefined
          ? undefined
          : {
              token,
              gesture,
              mayBegin: () => {
                if (this.preparedController !== controller) return false;
                try {
                  for (const record of records.values()) this.currentForPromise(record, controller.signal);
                  return true;
                } catch {
                  return false;
                }
              },
              began: () => {
                this.controller?.abort();
                this.preparedController = null;
                this.controller = controller;
                this.pump();
                session.emit({
                  phase: 'began',
                  token,
                  photoIds: ids,
                  sourceAlbumId: input.sourceAlbumId,
                });
              },
            },
      materialize: ({ token, destinationPath }) =>
        this.schedule(async () => {
          const fields = await this.materialize(records, token, destinationPath, controller.signal);
          const previousCount = bakedFields.size;
          for (const field of fields) bakedFields.add(field);
          if (bakedFields.size > previousCount) {
            session?.emit({ phase: 'baked-exported', fields: orderedFields(bakedFields) });
          }
        }, controller.signal),
      // A file-promise receiver may ask for bytes after AppKit reports that
      // the pointer session ended. Keep the authority controller until the
      // next drag or library close so Locking can still revoke that work.
      ended: (acceptedInsideWindow) => {
        if (token !== undefined) session?.emit({ phase: 'ended', token, acceptedInsideWindow: acceptedInsideWindow === true });
      },
    });
    if (!started) {
      controller.abort();
      if (this.controller === controller) this.controller = null;
    } else if (gesture !== undefined) {
      this.preparedController?.abort();
      this.preparedController = controller;
    }
    return { started, reason: started ? null : 'native-unavailable' };
  }

  cancel(): void {
    this.preparedController?.abort();
    this.preparedController = null;
    this.controller?.abort();
    this.controller = null;
    this.deps.bridge.cancelAll();
    this.pump();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.cancel();
    this.deps.bridge.close();
  }

  async drain(): Promise<void> {
    this.pump();
    while (this.activeTasks.size > 0) await Promise.allSettled([...this.activeTasks]);
  }

  private current(original: PhotoRecord, signal?: AbortSignal): DragPhoto {
    if (this.closed || signal?.aborted === true || !this.deps.admit()) throw new Error('drag content unavailable');
    const photo = this.deps.getPhoto(original.id);
    if (
      photo === undefined ||
      photo.deletedAt !== null ||
      photo.locked ||
      this.deps.isMigrating?.(photo.id) === true ||
      photo.contentHash !== original.contentHash ||
      photo.fileKind !== original.fileKind ||
      assetOwnerOf(photo) !== assetOwnerOf(original)
    )
      throw new Error('drag content unavailable');
    const plan = this.deps.disclosure.plan(photo.id, 'export', 'public');
    return { photo, withheld: nativeWithheldFields(plan) };
  }

  private canBake(photo: PhotoRecord): boolean {
    if (photo.fileKind === 'video' || photo.fileKind === 'audio' || photo.fileKind === 'other') return false;
    if (photo.fileKind === 'raw' && path.extname(photo.fileName).toLowerCase() !== '.raf') return false;
    const unsupported = this.deps.editHead?.(photo.id)?.unsupported;
    return unsupported === null || unsupported === undefined;
  }

  private currentForPromise(record: PromiseRecord, signal: AbortSignal): { photo: PhotoRecord; head: EditRevisionView | null | undefined } {
    const current = this.current(record.photo, signal);
    if (record.withheld.length === 0 && current.withheld.length > 0) {
      throw new NativeDragDisclosureError(current.withheld);
    }
    const head = record.withheld.length === 0 ? undefined : this.deps.editHead?.(current.photo.id);
    if (head?.unsupported != null) throw new Error('drag edit revision cannot be rendered');
    return { photo: current.photo, head };
  }

  private async materialize(
    records: ReadonlyMap<string, PromiseRecord>,
    token: string,
    destinationPath: string,
    signal: AbortSignal,
  ): Promise<readonly DisclosureField[]> {
    const record = records.get(token);
    if (record === undefined || signal.aborted || !this.deps.admit()) throw new Error('drag content unavailable');
    if (!path.isAbsolute(destinationPath)) {
      throw new Error('invalid drag destination');
    }
    const { photo, head } = this.currentForPromise(record, signal);
    const baked = record.withheld.length > 0;
    const check = (): void => {
      const current = this.currentForPromise(record, signal);
      if (head?.id !== current.head?.id) {
        throw new Error('drag edit revision changed');
      }
    };
    const opened = await awaitOpenedOriginal(this.deps.openOriginal(photo, signal), signal);
    let checked: Readable | undefined;
    try {
      check();
      checked = Readable.from(checkedChunks(opened.stream, check), { objectMode: false, signal });
      // An aborted receiver can stop consuming before this stream emits its error.
      checked.on('error', () => undefined);
      if (baked) {
        const bytes = await buffer(checked);
        try {
          check();
          const jpeg = await renderBakedJpeg(bytes, photo, head, signal);
          check();
          checked = Readable.from([jpeg], { objectMode: false, signal });
          checked.on('error', () => undefined);
        } finally {
          bytes.fill(0);
        }
      }
      await (this.deps.writeFile ?? writeReceiverFile)(destinationPath, checked, signal);
      try {
        check();
      } catch (error) {
        await rm(destinationPath, { force: true });
        throw error;
      }
      this.deps.activity?.()?.record(nativeDragActivity(photo, baked));
      return record.withheld;
    } finally {
      checked?.destroy();
      await discardOpenedOriginal(opened);
    }
  }

  private schedule(run: () => Promise<void>, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const queued: QueuedMaterialization = { signal, run, resolve, reject, settled: false };
      signal.addEventListener(
        'abort',
        () => {
          if (queued.settled) return;
          queued.settled = true;
          reject(new Error('drag cancelled'));
        },
        { once: true },
      );
      this.queue.push(queued);
      this.pump();
    });
  }

  private pump(): void {
    while (this.active < 2) {
      const queued = this.queue.shift();
      if (queued === undefined) return;
      if (queued.settled || queued.signal.aborted) continue;
      this.active += 1;
      const running = queued
        .run()
        .then(
          () => {
            if (!queued.settled) {
              queued.settled = true;
              queued.resolve();
            }
          },
          (error: unknown) => {
            if (!queued.settled) {
              queued.settled = true;
              queued.reject(error);
            }
          },
        )
        .finally(() => {
          this.active -= 1;
          this.activeTasks.delete(running);
          this.pump();
        });
      this.activeTasks.add(running);
    }
  }
}
