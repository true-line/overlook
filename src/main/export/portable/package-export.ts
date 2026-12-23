import { createWriteStream } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

import type { FileKind, PhotoRecord } from '../../../shared/library/types.js';
import { assetOwnerOf } from '../../../shared/library/asset-owner.js';
import { discloses } from '../../../shared/disclosure/policy.js';
import {
  ExportEngine,
  type ExportDisclosureIntent,
  type ExportEditOptions,
  type ExportEngineDeps,
  type ExportFormat,
  type ExportMember,
  type ExportMetadataMode,
  type ExportSummary,
  resolvePayloadMode,
} from '../export-engine.js';
import { portableLeaf } from './archive-profile.js';
import { withAgeStream } from './age-worker.js';
import type { AgeCredential } from './age-profile.js';
import { boundedBytes } from './identity-file.js';
import { PortableArchiveWriter } from './package-archive.js';
import type { PortableManifest } from './package-manifest.js';
import {
  assertPortableDestination,
  publishPortableFile,
  requirePortableSpace,
  type PortableDirectory,
  type PortableStages,
} from './staging.js';

export const MAX_BAKED_INPUT = 64 * 1024 ** 2;
export const MAX_BAKED_PIXELS = 40_000_000;
const BASIC_TYPE: Partial<Record<FileKind, string>> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  heic: 'image/heic',
};
const EXTENSION_TYPE = new Map([
  ['.xmp', 'application/rdf+xml'],
  ['.aae', 'application/xml'],
  ['.mp4', 'video/mp4'],
  ['.mov', 'video/quicktime'],
  ['.m4v', 'video/mp4'],
  ['.webm', 'video/webm'],
  ['.mp3', 'audio/mpeg'],
  ['.m4a', 'audio/mp4'],
  ['.wav', 'audio/wav'],
]);

export function exportMediaType(entry: ExportMember, baked: boolean): string {
  const extension = path.extname(entry.fileName).toLowerCase();
  if (entry.role === 'photo' && baked) return 'image/jpeg';
  if (entry.role === 'photo') return BASIC_TYPE[entry.photo.fileKind] ?? EXTENSION_TYPE.get(extension) ?? 'application/octet-stream';
  return EXTENSION_TYPE.get(extension) ?? 'application/octet-stream';
}

function ordinal(ids: Map<string, string>, prefix: string, value: string): string {
  let id = ids.get(value);
  if (id === undefined) {
    id = prefix + String(ids.size + 1);
    ids.set(value, id);
  }
  return id;
}

interface PackageExportOptions {
  readonly photoIds: readonly string[];
  readonly destination: PortableDirectory;
  readonly excluded: readonly string[];
  readonly credential: AgeCredential;
  readonly stages: PortableStages;
  readonly deps: ExportEngineDeps;
  readonly format: ExportFormat;
  readonly metadata: ExportMetadataMode;
  readonly edits: ExportEditOptions;
  readonly disclosure: ExportDisclosureIntent;
  readonly signal: AbortSignal;
  readonly admit: () => void;
  readonly provenance?:
    ((photo: PhotoRecord) => Omit<PortableManifest['provenance'][number], 'variant' | 'subject'> | undefined) | undefined;
}

function packageWriter(
  options: PackageExportOptions,
  archive: PortableArchiveWriter,
  mode: PortableManifest['mode'],
): {
  engine: ExportEngine;
  metadata: Omit<PortableManifest, 'version' | 'members'>;
  variants: Map<string, string>;
} {
  const { deps, disclosure, signal } = options;
  const assets = new Map<string, string>();
  const variants = new Map<string, string>();
  const revisions = new Map<string, string>();
  const metadata: Omit<PortableManifest, 'version' | 'members'> = { mode, compatibilityLosses: [], provenance: [] };
  const engine = new ExportEngine({
    ...deps,
    exists: (name) => Promise.resolve(archive.has(path.basename(name))),
    removeFile: () => Promise.resolve(),
    failure: () => undefined,
    freeBytes: async (directory) => {
      const free = await deps.freeBytes(directory);
      return Math.max(0, free - 8 * 1024 ** 2);
    },
    bufferStream: async (input) => {
      try {
        return await boundedBytes(input, MAX_BAKED_INPUT, signal);
      } catch (error) {
        signal.throwIfAborted();
        throw new Error('This photo exceeds the Baked package input limit or could not be read. Try Original only.', { cause: error });
      }
    },
    transcodeJpeg: async (bytes, kind, transcodeOptions) => {
      try {
        return await deps.transcodeJpeg(bytes, kind, { ...transcodeOptions, maxInputPixels: MAX_BAKED_PIXELS });
      } catch (error) {
        signal.throwIfAborted();
        throw new Error('This photo could not be rendered within the Baked package limits. Try Original only.', { cause: error });
      }
    },
    packageOutput: {
      fileName: portableLeaf,
      async write(entry, input) {
        options.admit();
        const asset = ordinal(assets, 'a', assetOwnerOf(entry.photo));
        const variant = ordinal(variants, 'v', entry.photo.id);
        const revision = entry.revision === null ? null : ordinal(revisions, 'r', entry.revision.id);
        await archive.append(
          {
            path: `files/${entry.fileName}`,
            bytes: entry.bytes,
            mediaType: exportMediaType(entry, mode === 'baked'),
            role: entry.role,
            asset,
            variant,
            revision,
          },
          input,
          entry.expectedHash,
        );
        if (entry.role !== 'photo') return;
        if (entry.preview === true) metadata.compatibilityLosses.push({ variant, reason: 'preview-resolution' });
        const plan = deps.disclosure?.(entry.photo.id, disclosure);
        if (plan !== undefined && discloses(plan, 'provenance')) {
          const outcome = options.provenance?.(entry.photo);
          if (outcome !== undefined) metadata.provenance.push({ ...outcome, variant, subject: mode === 'baked' ? 'source' : 'exported' });
        }
      },
    },
  });
  return { engine, metadata, variants };
}

export async function exportPortablePackage(options: PackageExportOptions): Promise<{ summary: ExportSummary; packagePath?: string }> {
  const { destination, excluded, signal, stages } = options;
  await assertPortableDestination(destination, excluded);
  await requirePortableSpace(destination.path, 8 * 1024 ** 2);
  const stage = await stages.open(destination, true);
  try {
    const name = 'package.age';
    const archive = new PortableArchiveWriter(signal);
    archive.stream.on('error', () => undefined);
    const mode = resolvePayloadMode(options.format, options.edits);
    const { engine, metadata, variants } = packageWriter(options, archive, mode);
    const encrypted = withAgeStream('encrypt', options.credential, archive.stream, signal, (output) =>
      pipeline(output, createWriteStream(path.join(stage.directory, name), { flags: 'wx', mode: 0o600 }), { signal }),
    );
    void encrypted.catch((error: unknown) => archive.stream.destroy(error instanceof Error ? error : undefined));
    try {
      const losses = engine.preflightEdits(options.photoIds, mode).losses;
      const summary = await engine.exportPhotos(
        options.photoIds,
        destination.path,
        signal,
        options.format,
        options.metadata,
        options.edits,
        options.disclosure,
      );
      if (summary.failed > 0) return { summary };
      if (summary.cancelled > 0) {
        return {
          summary: {
            ...summary,
            cancelled: options.photoIds.length,
            exported: 0,
            files: [],
            previewTranscodes: 0,
            bakedEdits: 0,
            editSidecars: 0,
            sidecarsExported: 0,
          },
        };
      }
      for (const loss of losses) {
        const variant = variants.get(loss.photoId);
        if (variant !== undefined) metadata.compatibilityLosses.push({ variant, reason: 'unsupported-edit' });
      }
      await archive.finish(metadata);
      await encrypted;
      options.admit();
      options.disclosure.assertCurrent?.();
      const packagePath = path.join(destination.path, `Overlook export ${Date.now()}.overlook.tar.age`);
      await publishPortableFile(stage, name, destination, packagePath, signal);
      return { summary, packagePath };
    } finally {
      archive.stream.destroy();
      await Promise.allSettled([encrypted, engine.drain()]);
    }
  } finally {
    await stage.dispose();
  }
}
