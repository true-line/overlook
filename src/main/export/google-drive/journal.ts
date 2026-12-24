import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

import type { SafeStorageLike } from '../../crypto/keystore.js';
import { syncDirectoryEntry, syncFileData } from '../../filesystem/durability.js';
import { driveUploadCheckpoint, type DriveExportClient, type DriveUploadFile } from './client.js';

const MAX_RECEIPT_BYTES = 24 * 1024;
const receiptSchema = z.object({
  version: z.literal(1),
  library: z.string().min(1).max(256),
  account: z.string().min(1).max(256),
  file: z.object({
    operation: z.string().uuid(),
    parent: z.string().min(1).max(256),
    name: z.string().min(1).max(1024),
    mimeType: z.string().min(1).max(256),
    bytes: z.number().int().nonnegative().safe(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  }),
  checkpoint: driveUploadCheckpoint,
  completed: z.boolean(),
});

type Receipt = z.infer<typeof receiptSchema>;

export interface DriveUploadScope {
  readonly library: string;
  readonly account: string;
  readonly admit: () => void;
}

export class DriveJournalUnreadableError extends Error {
  override readonly name = 'DriveJournalUnreadableError';

  constructor() {
    super('The pending Drive upload record could not be opened. Discard the local export to start again.');
  }
}

/** The IO runtime serializes calls for one operation. A receipt is written
 * before the first resumable create, and survives ambiguous network failures. */
export class DriveUploadJournal {
  constructor(
    private readonly directory: string,
    private readonly storage: SafeStorageLike,
  ) {}

  async deliver(
    client: DriveExportClient,
    scope: DriveUploadScope,
    file: DriveUploadFile,
    progress: (acknowledged: number) => void,
    signal: AbortSignal,
  ): Promise<string> {
    this.requireSealing();
    signal.throwIfAborted();
    scope.admit();
    const storedFile = receiptSchema.shape.file.parse(file);
    let receipt = await this.load(storedFile.operation);
    if (receipt === null) {
      const checkpoint = await client.reserve(signal);
      receipt = { version: 1, library: scope.library, account: scope.account, file: storedFile, checkpoint, completed: false };
      await this.save(receipt);
    }
    if (
      receipt.library !== scope.library ||
      receipt.account !== scope.account ||
      JSON.stringify(receipt.file) !== JSON.stringify(storedFile)
    ) {
      throw new Error('This Drive upload belongs to a different export. Choose the original account and destination to resume.');
    }
    if (receipt.completed) return receipt.checkpoint.id;
    let final = receipt;
    await client.upload(
      { ...file, admit: scope.admit },
      receipt.checkpoint,
      async (checkpoint, verified) => {
        final = { ...final, checkpoint, completed: verified };
        await this.save(final);
        progress(checkpoint.acknowledged);
      },
      signal,
    );
    if (!final.completed) throw new Error('Drive upload verification was not recorded.');
    return final.checkpoint.id;
  }

  async completed(scope: Pick<DriveUploadScope, 'library' | 'account'>, operation: string): Promise<boolean> {
    const receipt = await this.load(operation);
    return receipt?.completed === true && receipt.library === scope.library && receipt.account === scope.account;
  }

  async discard(operation: string): Promise<void> {
    await rm(this.target(operation), { force: true });
    await syncDirectoryEntry(this.directory);
  }

  private requireSealing(): void {
    if (!this.storage.isEncryptionAvailable()) throw new Error('OS keychain encryption is required for Drive export.');
  }

  private target(operation: string): string {
    const id = receiptSchema.shape.file.shape.operation.parse(operation);
    return path.join(this.directory, `${id}.upload`);
  }

  private async load(operation: string): Promise<Receipt | null> {
    const target = this.target(operation);
    try {
      const info = await lstat(target);
      if (!info.isFile() || info.size > MAX_RECEIPT_BYTES) throw new Error('Invalid Drive upload receipt');
      const plain = this.storage.decryptString(await readFile(target));
      const raw: unknown = JSON.parse(plain);
      return receiptSchema.parse(raw);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return null;
      // Keep the details of the sealed receipt out of the error.
      throw new DriveJournalUnreadableError();
    }
  }

  private async save(receipt: Receipt): Promise<void> {
    const valid = receiptSchema.parse(receipt);
    const encrypted = this.storage.encryptString(JSON.stringify(valid));
    if (encrypted.byteLength > MAX_RECEIPT_BYTES) throw new Error('Drive upload receipt is too large');
    await mkdir(this.directory, { mode: 0o700, recursive: true });
    const target = this.target(valid.file.operation);
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, encrypted, { flag: 'wx', mode: 0o600 });
      await syncFileData(temporary);
      await rename(temporary, target);
      await syncDirectoryEntry(this.directory);
    } finally {
      await rm(temporary, { force: true });
    }
  }
}
