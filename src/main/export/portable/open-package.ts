import { constants, createWriteStream } from 'node:fs';
import { open, statfs, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { withAgeStream } from './age-worker.js';
import type { AgeCredential } from './age-profile.js';
import { BLOCK_BYTES, MAX_MEMBERS } from './archive-profile.js';
import { readPortableArchive } from './package-archive.js';
import {
  assertPortableDestination,
  identifyPortableDirectory,
  publishPortableDirectory,
  requirePortableSpace,
  type PortableDirectory,
  type PortableStages,
} from './staging.js';

const MAX_PACKAGE_BYTES = 1024 ** 4;
const CHUNK_BYTES = 64 * 1024;

async function cipherSize(handle: FileHandle): Promise<number> {
  const info = await handle.stat();
  if (!info.isFile() || info.size <= 0 || info.size > MAX_PACKAGE_BYTES) throw new Error('Invalid portable package file');
  return info.size;
}

function readCiphertext(handle: FileHandle, size: number, signal: AbortSignal): Readable {
  async function* chunks(): AsyncGenerator<Buffer> {
    let offset = 0;
    while (offset < size) {
      signal.throwIfAborted();
      const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, size - offset));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
      if (bytesRead === 0) throw new Error('Portable package was truncated');
      offset += bytesRead;
      yield chunk.subarray(0, bytesRead);
    }
    if ((await handle.stat()).size !== size) throw new Error('Portable package length changed');
  }
  return Readable.from(chunks(), { objectMode: false, highWaterMark: CHUNK_BYTES });
}

export async function verifyPortablePackage(source: string, credential: AgeCredential, signal: AbortSignal): Promise<void> {
  const input = await open(source, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const size = await cipherSize(input);
    await withAgeStream('decrypt', credential, readCiphertext(input, size, signal), signal, (plain) =>
      readPortableArchive(plain, size, signal),
    );
  } finally {
    await input.close();
  }
}

export interface PortableExtraction {
  readonly source: string;
  readonly scratch: string;
  readonly destination: PortableDirectory;
  readonly blocked: readonly string[];
  readonly credential: AgeCredential;
  readonly stages: PortableStages;
  readonly requireSpace?: typeof requirePortableSpace;
  readonly signal: AbortSignal;
  readonly admit: () => void;
}

export async function extractPortablePackage(options: PortableExtraction): Promise<string> {
  const { source, destination, credential, stages, signal, requireSpace = requirePortableSpace } = options;
  const scratch = await identifyPortableDirectory(options.scratch);
  await assertPortableDestination(destination, options.blocked);
  const input = await open(source, constants.O_RDONLY | constants.O_NONBLOCK);
  let snapshotPath: string | undefined;
  let snapshot: Awaited<ReturnType<PortableStages['open']>> | undefined;
  let size: number;
  try {
    size = await cipherSize(input);
    const scratchBlock = (await statfs(scratch.path)).bsize;
    const outputBlock = (await statfs(destination.path)).bsize;
    const scratchBudget = size + scratchBlock * 2;
    const maxMembers = Math.min(MAX_MEMBERS, Math.floor(size / BLOCK_BYTES));
    const outputBudget = size + outputBlock * (maxMembers + 2);
    await requireSpace(scratch.path, scratchBudget);
    await requireSpace(destination.path, outputBudget + (scratch.device === destination.device ? scratchBudget : 0));
    snapshot = await stages.open(scratch, true);
    snapshotPath = path.join(snapshot.directory, 'package.age');
    await pipeline(readCiphertext(input, size, signal), createWriteStream(snapshotPath, { flags: 'wx', mode: 0o600 }), { signal });
  } catch (error) {
    await snapshot?.dispose();
    throw error;
  } finally {
    await input.close();
  }

  try {
    const stable = await open(snapshotPath, 'r');
    try {
      const manifest = await withAgeStream('decrypt', credential, readCiphertext(stable, size, signal), signal, (plain) =>
        readPortableArchive(plain, size, signal),
      );
      options.admit();
      const stats = await statfs(destination.path);
      await requireSpace(
        destination.path,
        manifest.members.reduce((sum, member) => sum + Math.ceil(member.bytes / stats.bsize) * stats.bsize, 65_536),
      );
      const stage = await stages.open(destination, true);
      try {
        await withAgeStream('decrypt', credential, readCiphertext(stable, size, signal), signal, (plain) =>
          readPortableArchive(plain, size, signal, async (name) => {
            options.admit();
            const out = await open(path.join(stage.directory, name), 'wx', 0o600);
            return {
              async write(bytes) {
                let written = 0;
                while (written < bytes.length) {
                  signal.throwIfAborted();
                  const result = await out.write(bytes, written, bytes.length - written);
                  if (result.bytesWritten === 0) throw new Error('Extraction write did not advance');
                  written += result.bytesWritten;
                }
              },
              async close() {
                try {
                  await out.sync();
                } finally {
                  await out.close();
                }
              },
            };
          }),
        );
        options.admit();
        const target = path.join(destination.path, `Overlook export ${Date.now()}`);
        await publishPortableDirectory(stage, destination, target, () => {
          signal.throwIfAborted();
          options.admit();
        });
        return target;
      } finally {
        await stage.dispose();
      }
    } finally {
      await stable.close();
    }
  } finally {
    await snapshot.dispose();
  }
}
