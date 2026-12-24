import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ulid } from '../../import/ulid.js';
import { z } from 'zod';

import { createDecryptStream, createEncryptStream } from '../../crypto/envelope.js';
import type { SafeStorageLike } from '../../crypto/keystore.js';
import { syncDirectoryEntry, syncFileData } from '../../filesystem/durability.js';
import { makeDirectoryPrivate } from '../../filesystem/exclusive-directory.js';
import type { DriveUploadFile } from './client.js';
import { disclosureOperationSchema } from '../../../shared/disclosure/policy.js';

const MAX_MEMBERS = 4096;
const MAX_PAYLOAD_BYTES = 32 * 1024 ** 3;
const MAX_RECORD = 4 * 1024 ** 2;
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const member = z.object({
  operation: z.uuid(),
  photoId: z.string().min(1).max(256).nullable(),
  name: z.string().min(1).max(1024),
  mimeType: z.string().min(1).max(256),
  bytes: z.number().int().nonnegative().max(MAX_PAYLOAD_BYTES),
  sha256: sha,
  key: sha,
});
const plan = z
  .object({
    version: z.literal(1),
    receipt: z.uuid(),
    operationId: z.string(),
    startedAt: z.iso.datetime(),
    library: z.string().min(1).max(256),
    account: z.string().min(1).max(256),
    folder: z.string().min(1).max(256),
    intentHash: sha,
    photoIds: z.array(z.string().min(1).max(256)).max(MAX_MEMBERS),
    photoActivityIds: z.array(z.string()).max(MAX_MEMBERS),
    disclosure: disclosureOperationSchema,
    completed: z.boolean(),
    bytes: z.number().int().nonnegative().max(MAX_PAYLOAD_BYTES),
    members: z.array(member).min(1).max(MAX_MEMBERS),
    previewTranscodes: z.number().int().nonnegative(),
    bakedEdits: z.number().int().nonnegative(),
    editSidecars: z.number().int().nonnegative(),
  })
  .refine((record) => record.photoActivityIds.length === record.photoIds.length);

type StagedMember = z.infer<typeof member>;
export type DriveStagedPlan = z.infer<typeof plan>;

export class DriveSpoolUnreadableError extends Error {
  override readonly name = 'DriveSpoolUnreadableError';

  constructor() {
    super('The pending Drive export could not be opened. Discard the local export to start again.');
  }
}

/** A profile-owned, one-batch spool per library. The committed manifest is
 * the only resume authority. Crash remnants without it contain ciphertext. */
export class DriveExportSpool {
  readonly directory: string;
  #identity: string | undefined;
  #used = 0;
  #members: StagedMember[] = [];

  constructor(
    profile: string,
    private readonly library: string,
    private readonly storage: SafeStorageLike,
  ) {
    const libraryKey = createHash('sha256').update(library).digest('hex');
    this.directory = path.join(profile, 'drive-exports', libraryKey);
  }

  private async directoryIdentity(): Promise<string | null> {
    try {
      const info = await lstat(this.directory, { bigint: true });
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('The Drive export staging directory changed.');
      return `${String(info.dev)}:${String(info.ino)}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return null;
      throw error;
    }
  }

  private async checkDirectory(): Promise<boolean> {
    const live = await this.directoryIdentity();
    if (live === null) return false;
    if (this.#identity === undefined) {
      const owner = path.join(this.directory, 'owner');
      const marker = await lstat(owner).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return null;
        throw error;
      });
      if (marker === null) {
        // A crash between mkdir and its ownership record can leave an empty directory.
        await rmdir(this.directory);
        return false;
      }
      if (!marker.isFile() || marker.size > 120 || (await readFile(owner, 'utf8')) !== live)
        throw new Error('The Drive export staging directory changed.');
      this.#identity = live;
    }
    if (this.#identity !== live) throw new Error('The Drive export staging directory changed.');
    return true;
  }

  private get recordPath(): string {
    return path.join(this.directory, 'manifest.sealed');
  }

  private payloadPath(operation: string): string {
    return path.join(this.directory, `${member.shape.operation.parse(operation)}.payload`);
  }

  async recover(): Promise<DriveStagedPlan | null> {
    if (!(await this.checkDirectory())) return null;
    try {
      const info = await lstat(this.recordPath);
      if (!info.isFile() || info.size > MAX_RECORD) throw new Error('Invalid Drive export manifest');
      if (!this.storage.isEncryptionAvailable()) throw new DriveSpoolUnreadableError();
      const raw: unknown = JSON.parse(this.storage.decryptString(await readFile(this.recordPath)));
      const pending = plan.parse(raw);
      if (pending.library !== this.library) throw new Error('Drive export library changed');
      return pending;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        await this.discard();
        return null;
      }
      // Keep the details of the sealed manifest out of the error.
      throw new DriveSpoolUnreadableError();
    }
  }

  async create(): Promise<void> {
    if (!this.storage.isEncryptionAvailable()) throw new Error('OS keychain encryption is required for Drive export.');
    const parent = path.dirname(this.directory);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    await mkdir(this.directory, { mode: 0o700 });
    const identity = await this.directoryIdentity();
    if (identity === null) throw new Error('The Drive export staging directory changed.');
    this.#identity = identity;
    const marker = path.join(this.directory, 'owner');
    await makeDirectoryPrivate(this.directory);
    await writeFile(marker, identity, { flag: 'wx', mode: 0o600 });
    await syncFileData(marker);
    await syncDirectoryEntry(this.directory);
    await syncDirectoryEntry(parent);
  }

  async stage(
    input: Readable,
    spec: Pick<StagedMember, 'photoId' | 'name' | 'mimeType' | 'bytes'>,
    signal: AbortSignal,
    expectedHash?: string,
  ): Promise<void> {
    if (
      this.#members.length >= MAX_MEMBERS ||
      this.#used + spec.bytes > MAX_PAYLOAD_BYTES ||
      !Number.isSafeInteger(spec.bytes) ||
      spec.bytes < 0
    ) {
      input.destroy();
      throw new Error('Choose a smaller selection for Google Drive export.');
    }
    const operation = randomUUID();
    const key = randomBytes(32);
    const output = this.payloadPath(operation);
    const digest = createHash('sha256');
    let bytes = 0;
    try {
      await pipeline(
        input,
        async function* (source: AsyncIterable<Buffer>) {
          for await (const chunk of source) {
            bytes += chunk.length;
            if (bytes > spec.bytes) throw new Error('Drive export payload length changed.');
            digest.update(chunk);
            yield chunk;
          }
        },
        createEncryptStream({ id: 1, key }, { photoId: operation }),
        createWriteStream(output, { flags: 'wx', mode: 0o600 }),
        { signal },
      );
      const checksum = digest.digest('hex');
      if (bytes !== spec.bytes || (expectedHash !== undefined && checksum !== expectedHash))
        throw new Error('Drive export payload failed verification.');
      await syncFileData(output);
      this.#members.push(member.parse({ ...spec, operation, key: key.toString('hex'), sha256: checksum }));
      this.#used += bytes;
    } finally {
      key.fill(0);
    }
  }

  async commit(
    metadata: Omit<
      DriveStagedPlan,
      'version' | 'receipt' | 'photoActivityIds' | 'operationId' | 'startedAt' | 'completed' | 'library' | 'bytes' | 'members'
    >,
  ): Promise<DriveStagedPlan> {
    if (!(await this.checkDirectory())) throw new Error('Drive export staging unavailable.');
    const pending = plan.parse({
      version: 1,
      receipt: randomUUID(),
      photoActivityIds: metadata.photoIds.map(() => ulid()),
      operationId: ulid(),
      startedAt: new Date().toISOString(),
      completed: false,
      library: this.library,
      ...metadata,
      members: this.#members,
      bytes: this.#used,
    });
    await this.save(pending);
    return pending;
  }

  async markCompleted(pending: DriveStagedPlan): Promise<void> {
    if (!(await this.checkDirectory())) throw new Error('Drive export staging unavailable.');
    await this.save({ ...pending, completed: true });
  }

  private async save(record: DriveStagedPlan): Promise<void> {
    const encrypted = this.storage.encryptString(JSON.stringify(record));
    if (encrypted.byteLength > MAX_RECORD) throw new Error('Choose a smaller selection for Google Drive export.');
    const temp = path.join(this.directory, `manifest.${randomUUID()}.tmp`);
    try {
      await writeFile(temp, encrypted, { flag: 'wx', mode: 0o600 });
      await syncFileData(temp);
      await rename(temp, this.recordPath);
      await syncDirectoryEntry(this.directory);
    } finally {
      await rm(temp, { force: true });
    }
  }

  async discard(): Promise<void> {
    if (await this.checkDirectory()) {
      await rm(this.directory, { recursive: true });
      await syncDirectoryEntry(path.dirname(this.directory));
      this.#identity = undefined;
      this.#used = 0;
      this.#members = [];
    }
  }

  /** The decryptor can rewind after a resumed status probe. Sequential chunks
   * reuse the iterator and retain only the unconsumed part of one envelope chunk. */
  async open(plan: DriveStagedPlan, entry: StagedMember): Promise<{ file: DriveUploadFile; close: () => Promise<void> }> {
    if (plan.library !== this.library || !(await this.checkDirectory())) throw new Error('Drive export staging unavailable.');
    const filename = this.payloadPath(entry.operation);
    if (!(await lstat(filename)).isFile()) throw new Error('Drive export payload unavailable.');
    return openPayload(filename, plan.folder, entry);
  }
}

function openPayload(filename: string, parent: string, entry: StagedMember) {
  const key = Buffer.from(entry.key, 'hex');
  let plaintext: Readable | null = null;
  let iterator: AsyncIterator<unknown> | null = null;
  let remainder = Buffer.alloc(0);
  let position = 0;
  let completed: Promise<unknown> | null = null;
  const shutReader = async (): Promise<void> => {
    plaintext?.destroy();
    await completed;
    remainder.fill(0);
    remainder = Buffer.alloc(0);
  };
  async function read(offset: number, length: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
    if (offset < position || iterator === null) {
      await shutReader();
      const input = createReadStream(filename);
      const output = createDecryptStream(() => key, { photoId: entry.operation });
      completed = pipeline(input, output, { signal }).catch(() => undefined);
      plaintext = output;
      iterator = output[Symbol.asyncIterator]();
      position = 0;
    }
    const result = new Uint8Array(length);
    let written = 0;
    while (written < length) {
      signal.throwIfAborted();
      if (remainder.length === 0) {
        const next = await iterator.next();
        if (next.done || !Buffer.isBuffer(next.value)) throw new Error('Drive export payload is incomplete.');
        remainder = Buffer.from(next.value);
      }
      const skip = Math.min(Math.max(0, offset - position), remainder.length);
      position += skip;
      remainder = remainder.subarray(skip);
      const count = Math.min(length - written, remainder.length);
      result.set(remainder.subarray(0, count), written);
      written += count;
      position += count;
      remainder = remainder.subarray(count);
    }
    if (offset + length === entry.bytes && (!(await iterator.next()).done || remainder.length > 0)) {
      throw new Error('Drive export payload is longer than expected.');
    }
    return result;
  }
  const file: DriveUploadFile = {
    read,
    parent,
    operation: entry.operation,
    name: entry.name,
    mimeType: entry.mimeType,
    bytes: entry.bytes,
    sha256: entry.sha256,
  };
  return {
    file,
    async close() {
      await shutReader();
      key.fill(0);
    },
  };
}
