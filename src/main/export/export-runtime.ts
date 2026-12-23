import { access, statfs } from 'node:fs/promises';
import path from 'node:path';
import { addAbortSignal, type Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';

import type { KeyResolver } from '../crypto/envelope.js';
import type { ExportFacade } from '../ipc.js';
import {
  ExportEngine,
  writeFileCleanly,
  type ExportDisclosureIntent,
  type ExportDisclosurePlanner,
  type ExportEditOptions,
  type ExportMetadataMode,
  type ExportEngineDeps,
  type ExportSummary,
} from './export-engine.js';
import type { EditRevisionView } from '../db/edit-revision-repository.js';
import { transcodeToJpeg } from './transcode.js';
import { BoardExportCancelledError, exportBoardPng } from './board-export.js';
import type { PhotoRecord } from '../../shared/library/types.js';
import type { BoardExportRequest, BoardExportResult } from '../../shared/moodboard/export-contract.js';
import type { PhotoCustodyStatus } from '../../shared/backup/custody-status.js';
import { exportPortablePackage } from './portable/package-export.js';
import type { PortableManifest } from './portable/package-manifest.js';
import type { PortableExportRunIntent, PortablePackageService } from './portable/service.js';
import type { PortableStages } from './portable/staging.js';
import { DriveExporter, type DriveExportOptions, type DriveRunGrant } from './google-drive/exporter.js';

export type DrainableExportFacade = ExportFacade & { close(): void; drain(): Promise<void>; invalidateDrive?(): void };

export interface PortableExportRuntimeOptions {
  readonly service: PortablePackageService;
  readonly stages: PortableStages;
  readonly excluded: readonly string[];
  readonly provenance?:
    ((photo: PhotoRecord) => Omit<PortableManifest['provenance'][number], 'variant' | 'subject'> | undefined) | undefined;
}

export interface ExportRuntimeOptions {
  readonly repo: {
    readonly get: (id: string) => PhotoRecord | undefined;
    readonly exportableIds: () => readonly string[];
  };
  readonly blobs: { readonly getStream: (contentHash: string, resolveKey: KeyResolver, photoId: string, signal?: AbortSignal) => Readable };
  readonly resolveKey: KeyResolver;
  /** The head edit revision (#497); absent = no edits anywhere. */
  readonly editHead?: ((photoId: string) => EditRevisionView | null) | undefined;
  readonly openOriginal: (
    photo: PhotoRecord,
    signal?: AbortSignal,
  ) => Promise<{
    readonly stream: Readable;
    readonly release?: (() => Promise<void>) | undefined;
  }>;
  readonly custodyStatus?: ((photoId: string, error: unknown) => Promise<PhotoCustodyStatus | undefined>) | undefined;
  /** Encrypted companion custody (#484); absent = no sidecar export. */
  readonly sidecarsFor?:
    | ((photoId: string) => readonly {
        readonly fileName: string;
        readonly contentHash: string;
        readonly keyId: number;
        readonly bytes: number;
        readonly ownerId?: string | undefined;
      }[])
    | undefined;
  readonly sidecarStream?: ((photoId: string, contentHash: string, signal?: AbortSignal) => Readable) | undefined;
  readonly progress: (done: number, total: number) => void;
  readonly pickDestination: () => Promise<string | null>;
  /** ADR-0032 §6 planner (#509); absent = permissive (unit worlds). */
  readonly disclosure?: ExportDisclosurePlanner | undefined;
  readonly portable?: PortableExportRuntimeOptions | undefined;
  readonly drive?: DriveExportOptions | undefined;
}

function summarize(summary: ExportSummary, packagePath?: string) {
  return {
    exported: summary.exported,
    failed: summary.failed,
    cancelled: summary.cancelled,
    previewTranscodes: summary.previewTranscodes,
    bakedEdits: summary.bakedEdits,
    editSidecars: summary.editSidecars,
    failures: [...summary.failures],
    ...(packagePath === undefined ? {} : { packagePath }),
  };
}

function cancelledPackage(total: number) {
  return { exported: 0, failed: 0, cancelled: total, previewTranscodes: 0, bakedEdits: 0, editSidecars: 0, failures: [] };
}

export function createExportRuntime(options: ExportRuntimeOptions): DrainableExportFacade {
  const engineDeps: ExportEngineDeps = {
    repo: options.repo,
    blobs: options.blobs,
    resolveKey: options.resolveKey,
    openOriginal: options.openOriginal,
    ...(options.editHead === undefined ? {} : { editHead: options.editHead }),
    ...(options.custodyStatus === undefined ? {} : { custodyStatus: options.custodyStatus }),
    ...(options.sidecarsFor === undefined ? {} : { sidecarsFor: options.sidecarsFor }),
    ...(options.sidecarStream === undefined ? {} : { sidecarStream: options.sidecarStream }),
    ...(options.disclosure === undefined ? {} : { disclosure: options.disclosure }),
    writeFile: writeFileCleanly,
    exists: async (filePath) =>
      access(filePath).then(
        () => true,
        () => false,
      ),
    freeBytes: async (dir) => {
      const stats = await statfs(dir);
      return stats.bavail * stats.bsize;
    },
    joinPath: (dir, name) => path.join(dir, name),
    transcodeJpeg: transcodeToJpeg,
    bufferStream: async (stream, signal) => buffer(signal === undefined ? stream : addAbortSignal(signal, stream)),
    events: { progress: options.progress },
  };
  const engine = new ExportEngine(engineDeps);
  const driveExporter = options.drive === undefined ? undefined : new DriveExporter(options.drive);
  let controller: AbortController | null = null;
  let turn: Promise<unknown> = Promise.resolve();
  let closed = false;
  const schedule = (
    photoIds: () => readonly string[],
    destination: string,
    format: 'original' | 'jpeg' = 'original',
    metadata: ExportMetadataMode = 'original',
    edits: ExportEditOptions = {},
    disclosure?: ExportDisclosureIntent,
    portable?: PortableExportRunIntent,
    drive?: DriveRunGrant,
  ) => {
    const task = async () => {
      if (closed) throw new Error('export service is closed');
      controller = new AbortController();
      const external = drive?.signal ?? portable?.destinationSignal;
      const signal = external === undefined ? controller.signal : AbortSignal.any([controller.signal, external]);
      const selection = photoIds();
      try {
        if (drive !== undefined) {
          if (driveExporter === undefined || disclosure === undefined) throw new Error('Google Drive export is unavailable.');
          return await driveExporter.run(
            drive.destination,
            { photoIds: selection, format, metadata, edits, disclosure, portable, support: options.portable, deps: engineDeps },
            signal,
          );
        }
        if (portable === undefined)
          return summarize(await engine.exportPhotos(selection, destination, signal, format, metadata, edits, disclosure));
        const support = options.portable;
        if (support === undefined || portable.directory === undefined || portable.password === undefined || disclosure === undefined) {
          throw new Error('Choose an authorized destination and confirm the portable export password');
        }
        const folder = portable.directory;
        const result = await support.service.export(portable.protection, portable.password, signal, (credential, activeSignal, admit) =>
          exportPortablePackage({
            photoIds: selection,
            destination: folder,
            credential,
            signal: activeSignal,
            admit,
            deps: engineDeps,
            stages: support.stages,
            excluded: support.excluded,
            provenance: support.provenance,
            format,
            metadata,
            edits,
            disclosure,
          }),
        );
        return result === null ? cancelledPackage(selection.length) : summarize(result.summary, result.packagePath);
      } catch (error) {
        if (portable !== undefined) {
          if (signal.aborted) return cancelledPackage(selection.length);
          // eslint-disable-next-line preserve-caught-error -- IPC diagnostics must not include package paths or credentials
          throw new Error('Encrypted photo export could not be completed');
        }
        throw error;
      } finally {
        controller = null;
      }
    };
    const next = turn.then(task, task);
    turn = next.then(
      () => engine.drain(),
      () => engine.drain(),
    );
    return next;
  };
  const scheduleBoard = (request: BoardExportRequest): Promise<BoardExportResult> => {
    const task = async (): Promise<BoardExportResult> => {
      if (closed) throw new Error('export service is closed');
      controller = new AbortController();
      try {
        return await exportBoardPng(
          request,
          {
            getPhoto: options.repo.get,
            openOriginal: options.openOriginal,
            writeFile: writeFileCleanly,
            exists: async (filePath) =>
              access(filePath).then(
                () => true,
                () => false,
              ),
            freeBytes: async (directory) => {
              const stats = await statfs(directory);
              return stats.bavail * stats.bsize;
            },
            joinPath: (directory, fileName) => path.join(directory, fileName),
            progress: options.progress,
          },
          controller.signal,
        );
      } catch (error) {
        if (!(error instanceof BoardExportCancelledError)) throw error;
        return {
          exported: false,
          cancelled: true,
          rendered: 0,
          skipped: 0,
          skippedLocked: 0,
          skippedUnavailable: 0,
          fileName: null,
          path: null,
        };
      } finally {
        controller = null;
      }
    };
    const next = turn.then(task, task);
    turn = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
  return {
    run: (photoIds, destination, format, metadata, edits, disclosure, portable, drive) =>
      schedule(() => photoIds, destination, format, metadata, edits, disclosure, portable, drive),
    runAll: (destination, metadata, edits, disclosure) =>
      schedule(options.repo.exportableIds, destination, edits?.mode === 'baked' ? 'jpeg' : 'original', metadata, edits, disclosure),
    preflight: (photoIds, mode) => Promise.resolve(engine.preflightEdits(photoIds ?? options.repo.exportableIds(), mode)),
    runBoard: scheduleBoard,
    cancel: () => controller?.abort(),
    close: () => {
      closed = true;
      controller?.abort();
      driveExporter?.close();
    },
    drain: async () => {
      await turn;
      await driveExporter?.drain();
    },
    ...(driveExporter === undefined
      ? {}
      : {
          pickDriveDestination: () => driveExporter.pick(),
          cancelDrivePicker: () => driveExporter.cancelPicker(),
          discardDrive: () => driveExporter.discard(),
          acknowledgeDrive: (receipt: string) => driveExporter.acknowledge(receipt),
          invalidateDrive: () => driveExporter.invalidate(),
        }),
    pickDestination: options.pickDestination,
  };
}
