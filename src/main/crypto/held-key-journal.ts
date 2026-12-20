import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, open, opendir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';

import { createDecryptStream, createEncryptStream, type EnvelopeKey, type KeyResolver } from './envelope.js';
import { storedEnvelopeSchema } from '../blobs/stored-envelope.js';
import { syncDirectoryEntry, syncFileData } from '../filesystem/durability.js';

const identity = z.strictObject({
  id: z.number().int().positive(),
  keyRef: z.string().regex(/^[a-f0-9]{32}$/u),
  version: z.number().int().positive(),
});
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const unitId = z.uuid();
export const heldKeyJournalSchema = z
  .strictObject({
    schema: z.literal(1),
    id: unitId,
    libraryId: z.string().min(1).max(256),
    source: identity,
    target: identity,
    object: storedEnvelopeSchema,
    phase: z.enum(['copying', 'prepared', 'published', 'committed']),
    sourceFingerprint: z.string().min(1).max(512),
    verification: z
      .strictObject({
        sourceCiphertext: digest,
        targetCiphertext: digest,
        plaintext: digest,
        bytes: z.number().int().nonnegative(),
      })
      .nullable(),
  })
  .superRefine((record, context) => {
    if (record.phase !== 'copying' && record.verification === null)
      context.addIssue({ code: 'custom', message: 'published custody requires verified ciphertext' });
  });
export type HeldKeyJournal = z.output<typeof heldKeyJournalSchema>;
export type HeldKeyIdentity = z.output<typeof identity>;

const MAX_JOURNAL_BYTES = 32 * 1024;

/** One encrypted record per physical envelope; no catalog-sized JSON rewrite. */
export class HeldKeyJournalStore {
  private readonly root: string;

  constructor(
    dataDir: string,
    private readonly libraryId: string,
  ) {
    this.root = join(dataDir, 'key-migrations');
  }

  directory(id: string): string {
    return join(this.root, unitId.parse(id));
  }

  async create(id: string): Promise<void> {
    await mkdir(this.root, { recursive: true });
    await syncDirectoryEntry(dirname(this.root));
    await mkdir(this.directory(id));
    await syncDirectoryEntry(this.root);
  }

  private context(id: string): { photoId: string } {
    return { photoId: JSON.stringify(['held-key-journal', 1, this.libraryId, unitId.parse(id)]) };
  }

  async save(record: HeldKeyJournal, key: EnvelopeKey): Promise<void> {
    const parsed = heldKeyJournalSchema.parse(record);
    const reference = key.reference;
    if (
      reference === undefined ||
      parsed.libraryId !== this.libraryId ||
      parsed.target.id !== key.id ||
      parsed.target.keyRef !== reference.keyRef ||
      parsed.target.version !== reference.version
    ) {
      throw new Error('held-key journal custody does not match');
    }
    const plaintext = Buffer.from(JSON.stringify(parsed));
    const path = join(this.directory(parsed.id), 'journal.ovlk');
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      if (plaintext.length > MAX_JOURNAL_BYTES) throw new Error('held-key journal exceeds its size bound');
      await pipeline(
        Readable.from([plaintext]),
        createEncryptStream(key, this.context(parsed.id)),
        createWriteStream(temporary, { flags: 'wx' }),
      );
      await syncFileData(temporary);
      await rename(temporary, path);
      await syncDirectoryEntry(dirname(path));
    } finally {
      plaintext.fill(0);
      await rm(temporary, { force: true });
    }
  }

  async read(id: string, resolver: KeyResolver): Promise<HeldKeyJournal> {
    const file = await open(join(this.directory(id), 'journal.ovlk'), 'r');
    let bytes: Buffer;
    try {
      const bounded = Buffer.alloc(MAX_JOURNAL_BYTES + 1025);
      let offset = 0;
      while (offset < bounded.length) {
        const { bytesRead } = await file.read(bounded, offset, bounded.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset > MAX_JOURNAL_BYTES + 1024) throw new Error('held-key journal exceeds its size bound');
      bytes = bounded.subarray(0, offset);
    } finally {
      await file.close();
    }
    const plaintext = await buffer(Readable.from([bytes]).pipe(createDecryptStream(resolver, this.context(id))));
    try {
      const record = heldKeyJournalSchema.parse(JSON.parse(plaintext.toString('utf8')) as unknown);
      if (record.id !== id || record.libraryId !== this.libraryId) throw new Error('held-key journal identity does not match');
      return record;
    } finally {
      plaintext.fill(0);
    }
  }

  async *ids(): AsyncGenerator<string> {
    await mkdir(this.root, { recursive: true });
    // opendir avoids loading an unbounded interrupted-job directory listing.
    for await (const entry of await opendir(this.root)) {
      if (entry.isDirectory() && unitId.safeParse(entry.name).success) yield entry.name;
    }
  }

  async remove(id: string): Promise<void> {
    await rm(this.directory(id), { recursive: true, force: true });
    await syncDirectoryEntry(this.root);
  }
}
