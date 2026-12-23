import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';

import type { SafeStorageLike } from '../../crypto/keystore.js';
import { embeddedFieldsOf } from '../../disclosure/disclosure-service.js';
import type { ExportRunResult } from '../../ipc.js';
import { exportMediaType, exportPortablePackage, MAX_BAKED_INPUT, MAX_BAKED_PIXELS } from '../portable/package-export.js';
import { identifyPortableDirectory, requirePortableSpace } from '../portable/staging.js';
import type { PortableExportRunIntent } from '../portable/service.js';
import type { PortableExportRuntimeOptions } from '../export-runtime.js';
import {
  ExportEngine,
  resolvePayloadMode,
  type ExportDisclosureIntent,
  type ExportEditOptions,
  type ExportEngineDeps,
  type ExportMember,
  type ExportMetadataMode,
} from '../export-engine.js';
import { boundedBytes } from '../portable/identity-file.js';
import type { DriveDestination, DriveExportAuthority } from './authority.js';
import { DriveExportError } from './client.js';
import { DriveUploadJournal } from './journal.js';
import { DriveExportSpool, type DriveStagedPlan } from './spool.js';

export interface DriveRunGrant {
  readonly destination: DriveDestination;
  readonly signal: AbortSignal;
}

export interface DriveExportOptions {
  readonly authority: Pick<DriveExportAuthority, 'pick' | 'revalidate' | 'close' | 'client'>;
  readonly profile: string;
  readonly library: string;
  readonly storage: SafeStorageLike;
  readonly allowed: () => boolean;
}

interface DriveExportInput {
  readonly photoIds: readonly string[];
  readonly format: 'original' | 'jpeg';
  readonly metadata: ExportMetadataMode;
  readonly edits: ExportEditOptions;
  readonly disclosure: ExportDisclosureIntent;
  readonly portable: PortableExportRunIntent | undefined;
  readonly support: PortableExportRuntimeOptions | undefined;
  readonly deps: ExportEngineDeps;
}

function summary(photoIds: readonly string[], exported: number, error?: string, pending = false, cancelled = false): ExportRunResult {
  return {
    exported,
    failed: error === undefined || cancelled ? 0 : photoIds.length - exported,
    cancelled: cancelled ? photoIds.length - exported : 0,
    previewTranscodes: 0,
    bakedEdits: 0,
    editSidecars: 0,
    failures: error === undefined ? [] : [{ photoId: '', fileName: 'Google Drive', reason: error }],
    drivePending: pending,
  };
}

function hashIntent(input: DriveExportInput): string {
  const { photoIds, format, metadata, edits, disclosure, portable, deps } = input;
  const carriesOriginal = resolvePayloadMode(format, edits) !== 'baked';
  const photos = photoIds.map((id) => {
    const photo = deps.repo.get(id);
    const payload =
      photo === undefined
        ? null
        : {
            name: photo.fileName,
            kind: photo.fileKind,
            contentHash: photo.contentHash,
            embedded: carriesOriginal ? embeddedFieldsOf(photo) : [],
            deletedAt: photo.deletedAt,
            locked: photo.locked,
            title: photo.title,
            description: photo.description,
            tags: photo.tags,
          };
    return { payload, revision: deps.editHead?.(id), companions: deps.sidecarsFor?.(id), plan: deps.disclosure?.(id, disclosure) };
  });
  return createHash('sha256')
    .update(
      JSON.stringify({
        photoIds,
        format,
        metadata,
        edits,
        protection: portable?.protection,
        destination: disclosure.destination,
        operation: disclosure.operation,
        photos,
      }),
    )
    .digest('hex');
}

export class DriveExporter {
  private active: AbortController | undefined;
  private picker: AbortController | undefined;
  private picking: Promise<DriveDestination | null> | undefined;
  private closed = false;
  private completedReceipt: string | undefined;
  private readonly spool: DriveExportSpool;
  private readonly journal: DriveUploadJournal;

  constructor(private readonly options: DriveExportOptions) {
    this.spool = new DriveExportSpool(options.profile, options.library, options.storage);
    this.journal = new DriveUploadJournal(this.spool.directory, options.storage);
  }

  private admit = (): void => {
    if (this.closed || !this.options.allowed()) throw new Error('Unlock the current library to export to Google Drive.');
  };

  pick(): Promise<DriveDestination | null> {
    this.admit();
    if (this.active !== undefined || this.picker !== undefined)
      throw new Error('A Google Drive export or folder selection is already active.');
    this.picker = new AbortController();
    const selection = this.options.authority.pick(this.picker.signal, this.admit).finally(() => {
      this.picker = undefined;
      this.picking = undefined;
    });
    this.picking = selection;
    return selection;
  }

  cancelPicker(): void {
    this.picker?.abort();
  }

  async acknowledge(receipt: string): Promise<void> {
    this.admit();
    if (this.completedReceipt !== receipt) return;
    await this.discard();
  }

  async discard(): Promise<void> {
    this.admit();
    if (this.active !== undefined) throw new Error('Cancel the active Google Drive export first.');
    this.active = new AbortController();
    try {
      await this.spool.discard();
      this.completedReceipt = undefined;
    } finally {
      this.active = undefined;
    }
  }

  close(): void {
    this.closed = true;
    this.active?.abort();
    this.cancelPicker();
    this.options.authority.close();
  }

  async drain(): Promise<void> {
    await this.picking?.catch(() => undefined);
  }

  async run(destination: DriveDestination, input: DriveExportInput, sourceSignal: AbortSignal): Promise<ExportRunResult> {
    this.admit();
    if (input.photoIds.length > 4096 || new Set(input.photoIds).size !== input.photoIds.length) {
      return summary(input.photoIds, 0, 'Choose a smaller selection for Google Drive export.');
    }
    if (input.disclosure.destination !== 'shared') throw new Error('Google Drive export requires shared disclosure review.');
    if (this.picker !== undefined || this.active !== undefined)
      throw new Error('A Google Drive export or folder selection is already active.');
    this.active = new AbortController();
    const signal = AbortSignal.any([sourceSignal, this.active.signal]);
    let pending = false;
    let reusePackage = false;
    try {
      input.disclosure.assertCurrent?.();
      const intentHash = hashIntent(input);
      const prior = await this.spool.recover();
      pending = prior !== null;
      if (
        prior !== null &&
        (prior.intentHash !== intentHash || prior.folder !== destination.folder.id || prior.account !== destination.account.id)
      ) {
        return summary(
          input.photoIds,
          0,
          'A different Google Drive export is pending. Resume that selection and destination or discard the pending export.',
          true,
        );
      }
      reusePackage = prior !== null && input.portable !== undefined;
      if (reusePackage && input.portable?.resumeExisting !== true) {
        return {
          ...summary(
            input.photoIds,
            0,
            'This interrupted export already has an encrypted package. Resume it with its original credentials.',
            true,
          ),
          driveResumePackage: true,
        };
      }
      if (prior === null && input.portable?.resumeExisting === true) {
        return summary(input.photoIds, 0, 'There is no pending encrypted package to resume. Start a new export.');
      }
      const checked = await this.options.authority.revalidate(destination, signal);
      this.admit();
      let plan = prior;
      if (plan === null) {
        plan = await this.stage(checked, input, intentHash, signal);
        if (plan === null) return summary(input.photoIds, 0, undefined, false, true);
        pending = true;
        reusePackage = input.portable !== undefined;
      }
      return await this.deliver(plan, input, signal);
    } catch (error) {
      if (signal.aborted)
        return {
          ...summary(input.photoIds, 0, pending ? 'Retry to check the status of the interrupted upload.' : undefined, pending, true),
          driveResumePackage: reusePackage,
        };
      if (error instanceof DriveExportError || error instanceof DrivePreparationError)
        return { ...summary(input.photoIds, 0, error.message, pending), driveResumePackage: reusePackage };
      return {
        ...summary(input.photoIds, 0, 'The Google Drive export could not be completed. Check the destination and try again.', pending),
        driveResumePackage: reusePackage,
      };
    } finally {
      this.active = undefined;
    }
  }

  private async stage(destination: DriveDestination, input: DriveExportInput, intentHash: string, signal: AbortSignal) {
    try {
      await this.spool.create();
      const engineSummary =
        input.portable === undefined
          ? await this.stagePlain(destination, input, signal)
          : await this.stagePortable(destination, input, signal);
      if (engineSummary === null || engineSummary.cancelled > 0) {
        await this.spool.discard();
        return null;
      }
      const failure = engineSummary.failures[0];
      if (failure !== undefined) throw new DrivePreparationError(failure.reason);
      signal.throwIfAborted();
      const plan = await this.spool.commit({
        account: destination.account.id,
        folder: destination.folder.id,
        intentHash,
        photoIds: [...input.photoIds],
        previewTranscodes: engineSummary.previewTranscodes,
        bakedEdits: engineSummary.bakedEdits,
        editSidecars: engineSummary.editSidecars,
      });
      const quota = await this.options.authority.client.quota(destination.folder, signal).catch((error: unknown) => {
        if (error instanceof DriveExportError && error.fault === 'read-only') return undefined;
        throw error;
      });
      if (quota !== undefined && quota < plan.bytes) throw new DriveExportError('quota');
      return plan;
    } catch (error) {
      await this.spool.discard();
      throw error;
    }
  }

  private async stagePlain(destination: DriveDestination, input: DriveExportInput, signal: AbortSignal) {
    const occupied = new Set<string>();
    const baked = resolvePayloadMode(input.format, input.edits) === 'baked';
    const engine = new ExportEngine({
      ...input.deps,
      packageOutput: {
        fileName: (name) => name,
        write: async (entry: ExportMember, data: Readable) => {
          await this.spool.stage(
            data,
            { photoId: entry.photo.id, name: entry.fileName, mimeType: exportMediaType(entry, baked), bytes: entry.bytes },
            signal,
            entry.expectedHash,
          );
          occupied.add(entry.fileName);
        },
      },
      exists: async (filename) =>
        occupied.has(path.basename(filename)) ||
        (await this.options.authority.client.nameExists(destination.folder, path.basename(filename), signal)),
      removeFile: () => Promise.resolve(),
      bufferStream: (data) => boundedBytes(data, MAX_BAKED_INPUT, signal),
      transcodeJpeg: (bytes, kind, options) => input.deps.transcodeJpeg(bytes, kind, { ...options, maxInputPixels: MAX_BAKED_PIXELS }),
      failure: () => undefined,
      events: { progress: () => undefined },
    });
    try {
      return await engine.exportPhotos(
        input.photoIds,
        this.spool.directory,
        signal,
        input.format,
        input.metadata,
        input.edits,
        input.disclosure,
      );
    } finally {
      await engine.drain();
    }
  }

  private async stagePortable(destination: DriveDestination, input: DriveExportInput, signal: AbortSignal) {
    const { support, portable } = input;
    if (support === undefined || portable?.password === undefined)
      throw new DrivePreparationError('Confirm a password for the encrypted package.');
    const directory = await identifyPortableDirectory(this.spool.directory);
    await requirePortableSpace(directory.path, 8 * 1024 ** 2);
    const result = await support.service.export(portable.protection, portable.password, signal, (credential, activeSignal, admit) =>
      exportPortablePackage({
        photoIds: input.photoIds,
        destination: directory,
        credential,
        signal: activeSignal,
        admit,
        deps: input.deps,
        stages: support.stages,
        excluded: [],
        provenance: support.provenance,
        format: input.format,
        metadata: input.metadata,
        edits: input.edits,
        disclosure: input.disclosure,
      }),
    );
    if (result === null) return null;
    if (result.packagePath !== undefined) {
      const { size } = await stat(result.packagePath);
      const name = path.basename(result.packagePath);
      if (await this.options.authority.client.nameExists(destination.folder, name, signal)) {
        throw new DrivePreparationError('A package with that name already exists in the Drive folder. Retry to use a new name.');
      }
      await this.spool.stage(
        createReadStream(result.packagePath),
        { photoId: null, name, mimeType: 'application/octet-stream', bytes: size },
        signal,
      );
      await rm(result.packagePath);
    }
    return result.summary;
  }

  private async deliver(plan: DriveStagedPlan, input: DriveExportInput, signal: AbortSignal): Promise<ExportRunResult> {
    const completed = new Set<string>();
    let bytes = 0;
    const admit = () => {
      this.admit();
      input.disclosure.assertCurrent?.();
    };
    const scope = { library: plan.library, account: plan.account, admit };
    for (const [index, entry] of plan.members.entries()) {
      try {
        const payload = await this.spool.open(plan, entry);
        try {
          await this.journal.deliver(
            this.options.authority.client,
            scope,
            payload.file,
            (offset) => input.deps.events.progress(bytes + offset, plan.bytes),
            signal,
          );
        } finally {
          await payload.close();
        }
      } catch (error) {
        const reason = error instanceof DriveExportError ? error.message : 'Retry to check the status of the interrupted Drive export.';
        const result = summary(plan.photoIds, completed.size, reason, true, signal.aborted);
        return {
          ...result,
          driveResumePackage: input.portable !== undefined,
          failures: [{ photoId: entry.photoId ?? '', fileName: entry.name, reason }],
        };
      }
      bytes += entry.bytes;
      input.deps.events.progress(bytes, plan.bytes);
      if (entry.photoId === null) for (const id of plan.photoIds) completed.add(id);
      else if (entry.photoId !== plan.members[index + 1]?.photoId) completed.add(entry.photoId);
    }
    admit();
    this.completedReceipt = plan.receipt;
    return {
      driveReceipt: plan.receipt,
      driveActivity: {
        eventId: plan.activityId,
        operationId: plan.operationId,
        rootCorrelationId: plan.operationId,
        occurredAt: plan.startedAt,
      },
      ...summary(plan.photoIds, completed.size),
      previewTranscodes: plan.previewTranscodes,
      bakedEdits: plan.bakedEdits,
      editSidecars: plan.editSidecars,
    };
  }
}

class DrivePreparationError extends Error {
  override readonly name = 'DrivePreparationError';
}
