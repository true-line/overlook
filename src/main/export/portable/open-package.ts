import { constants, createWriteStream } from 'node:fs';
import { open, statfs, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { withAgeStream } from './age-worker.js';
import { admitAgeInput, requireAgeCredential, type AgeCredential, type PortableAgeProfile } from './age-profile.js';
import { BLOCK_BYTES, MAX_MEMBERS } from './archive-profile.js';
import { PortableCredentialError } from './credential-problem.js';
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
  if (!info.isFile() || info.size <= 0 || info.size > MAX_PACKAGE_BYTES) throw new PortableCredentialError('invalid-package-or-credential');
  return info.size;
}

function readCiphertext(handle: FileHandle, size: number, signal: AbortSignal): Readable {
  async function* chunks(): AsyncGenerator<Buffer> {
    let offset = 0;
    while (offset < size) {
      signal.throwIfAborted();
      const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, size - offset));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
      if (bytesRead === 0) throw new PortableCredentialError('invalid-package-or-credential');
      offset += bytesRead;
      yield chunk.subarray(0, bytesRead);
    }
    if ((await handle.stat()).size !== size) throw new PortableCredentialError('invalid-package-or-credential');
  }
  return Readable.from(chunks(), { objectMode: false, highWaterMark: CHUNK_BYTES });
}

type CredentialSource = AgeCredential | ((profile: PortableAgeProfile) => Promise<AgeCredential | null>);

async function withPackageCredential<T>(
  handle: FileHandle,
  size: number,
  credential: CredentialSource,
  signal: AbortSignal,
  use: (resolved: AgeCredential, admitted: Readable) => Promise<T>,
): Promise<T | null> {
  const source = readCiphertext(handle, size, signal);
  try {
    const admitted = await admitAgeInput(
      Readable.toWeb(source, { strategy: { highWaterMark: CHUNK_BYTES, size: (chunk: Buffer) => chunk.length } }),
    );
    signal.throwIfAborted();
    const resolved = typeof credential === 'function' ? await credential(admitted.profile) : credential;
    signal.throwIfAborted();
    if (resolved === null) return null;
    requireAgeCredential(admitted.profile, resolved);
    return await use(resolved, Readable.fromWeb(admitted.input, { signal }));
  } finally {
    source.destroy();
  }
}

export async function verifyPortablePackage(
  source: string,
  credential: CredentialSource,
  signal: AbortSignal,
): Promise<AgeCredential | null> {
  const input = await open(source, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const size = await cipherSize(input);
    return await withPackageCredential(input, size, credential, signal, async (resolved, admitted) => {
      await withAgeStream('decrypt', resolved, admitted, signal, (plain) => readPortableArchive(plain, size, signal));
      return resolved;
    });
  } finally {
    await input.close();
  }
}

export interface PortableExtraction {
  readonly source: string;
  readonly scratch: string;
  readonly destination: PortableDirectory;
  readonly blocked: readonly string[];
  readonly credential: CredentialSource;
  readonly stages: PortableStages;
  readonly requireSpace?: typeof requirePortableSpace;
  readonly signal: AbortSignal;
  readonly admit: () => void;
}

async function openExtractedMember(directory: string, name: string, signal: AbortSignal, admit: () => void) {
  admit();
  const out = await open(path.join(directory, name), 'wx', 0o600);
  return {
    async write(bytes: Buffer) {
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
}

export async function extractPortablePackage(options: PortableExtraction): Promise<string | null> {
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
      options.admit();
      const verified = await withPackageCredential(stable, size, credential, signal, async (resolved, admitted) => {
        const manifest = await withAgeStream('decrypt', resolved, admitted, signal, (plain) => readPortableArchive(plain, size, signal));
        return { manifest, credential: resolved };
      });
      options.admit();
      if (verified === null) return null;
      const stats = await statfs(destination.path);
      await requireSpace(
        destination.path,
        verified.manifest.members.reduce((sum, member) => sum + Math.ceil(member.bytes / stats.bsize) * stats.bsize, 65_536),
      );
      const stage = await stages.open(destination, true);
      try {
        await withAgeStream('decrypt', verified.credential, readCiphertext(stable, size, signal), signal, (plain) =>
          readPortableArchive(plain, size, signal, (name) => openExtractedMember(stage.directory, name, signal, options.admit)),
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
