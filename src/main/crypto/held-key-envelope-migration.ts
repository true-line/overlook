import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { link, open, rename, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Transform, type Readable, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { createDecryptStream, createEncryptStream, type EnvelopeKey, type KeyResolver } from './envelope.js';
import type { HeldKeyJournalStore, HeldKeyIdentity, HeldKeyJournal } from './held-key-journal.js';
import { MAX_ENVELOPE_HEADER_BYTES, parseEnvelopeHeader, type EnvelopeReference } from './envelope-header.js';
import { storedEnvelopeContext, type StoredEnvelope } from '../blobs/stored-envelope.js';
import { syncDirectoryEntry, syncFileData } from '../filesystem/durability.js';

type Verification = NonNullable<HeldKeyJournal['verification']>;

function onlyTarget(key: EnvelopeKey): KeyResolver {
  return Object.assign((id: number) => (id === key.id ? key.key : undefined), {
    byReference: (reference: EnvelopeReference) =>
      key.reference?.keyRef === reference.keyRef && key.reference.version === reference.version ? { id: key.id, key: key.key } : undefined,
  });
}

export interface EnvelopeMigrationCatalog {
  /** Transactionally update every owner and retain still-needed companion keys. */
  commit(object: StoredEnvelope, sourceId: number, targetId: number): void;
  /** Recovery proof: all participating current owners name the target custody. */
  committed(object: StoredEnvelope, targetId: number): boolean;
}

async function fingerprint(path: string): Promise<string> {
  const info = await stat(path, { bigint: true });
  if (!info.isFile()) throw new Error('held-key source is not a file');
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String).join(':');
}

async function ciphertextDigest(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

export async function readStoredEnvelopeKeyId(path: string, resolver: KeyResolver): Promise<number> {
  const file = await open(path, 'r');
  try {
    const bytes = Buffer.alloc(MAX_ENVELOPE_HEADER_BYTES);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    const header = parseEnvelopeHeader(bytes.subarray(0, bytesRead));
    if (header === null) throw new Error('held-key source header is incomplete');
    const id = header.format === 1 ? header.keyId : resolver.byReference?.(header.reference)?.id;
    if (id === undefined) throw new Error('held-key source identity is unavailable');
    return id;
  } finally {
    await file.close();
  }
}

/** One physical envelope, including all shared owners, is a recoverable commit.
 * The caller owns the admission fence and drains it before releasing any key. */
export class HeldKeyEnvelopeMigration {
  constructor(
    private readonly options: {
      readonly libraryId: string;
      readonly journal: HeldKeyJournalStore;
      readonly location: (object: StoredEnvelope) => string;
      readonly resolver: () => KeyResolver;
      readonly target: () => EnvelopeKey;
      readonly catalog: EnvelopeMigrationCatalog;
      readonly io?: {
        readonly read?: (path: string) => Readable;
        readonly write?: (path: string) => Writable;
        readonly publish?: (staged: string, destination: string) => Promise<void>;
      };
      /** Revalidate library, custody epoch and target identity at every boundary. */
      readonly admit: () => void;
    },
  ) {}

  private admit(signal?: AbortSignal): void {
    signal?.throwIfAborted();
    this.options.admit();
  }

  private target(identity: HeldKeyIdentity): EnvelopeKey {
    const key = this.options.target();
    if (key.id !== identity.id || key.reference?.keyRef !== identity.keyRef || key.reference.version !== identity.version)
      throw new Error('held-key migration target changed');
    return key;
  }

  async migrate(object: StoredEnvelope, source: HeldKeyIdentity, signal?: AbortSignal): Promise<boolean> {
    this.admit(signal);
    if (this.options.resolver().byReference?.(source)?.id !== source.id)
      throw new Error('held-key source registry identity is unavailable');
    const path = this.options.location(object);
    if ((await readStoredEnvelopeKeyId(path, this.options.resolver())) !== source.id) return false;
    const key = this.options.target();
    if (key.reference === undefined || key.id === source.id) throw new Error('held-key migration needs distinct registered local custody');
    const id = randomUUID();
    let record: HeldKeyJournal = {
      schema: 1,
      id,
      libraryId: this.options.libraryId,
      object,
      source,
      target: { id: key.id, ...key.reference },
      phase: 'copying',
      sourceFingerprint: await fingerprint(path),
      verification: null,
    };
    await this.options.journal.create(id);
    let commitAttempted = false;
    try {
      await this.options.journal.save(record, key);
      const verification = await this.copy(record, signal);
      record = { ...record, phase: 'prepared', verification };
      await this.options.journal.save(record, this.target(record.target));
      this.admit(signal);
      if ((await fingerprint(path)) !== record.sourceFingerprint) throw new Error('held-key source changed while staging');
      // A hard link pins the exact old inode before the atomic replacement.
      await link(path, join(this.options.journal.directory(id), 'before'));
      await syncDirectoryEntry(this.options.journal.directory(id));
      this.admit(signal);
      await (this.options.io?.publish ?? rename)(join(this.options.journal.directory(id), 'target'), path);
      await syncDirectoryEntry(dirname(path));
      record = { ...record, phase: 'published' };
      await this.options.journal.save(record, this.target(record.target));
      this.admit(signal);
      commitAttempted = true;
      this.options.catalog.commit(object, source.id, record.target.id);
      record = { ...record, phase: 'committed' };
      await this.options.journal.save(record, this.target(record.target));
      await this.finish(record);
      return true;
    } catch (error) {
      // Cancellation cannot race an uninterruptible rename: this catch runs
      // only after the in-flight publication has settled. DB custody decides
      // whether recovery must preserve the new bytes or restore the old inode.
      const committed = await this.reconcile(record, !commitAttempted);
      if (committed) return true;
      throw error;
    }
  }

  private async copy(record: HeldKeyJournal, signal?: AbortSignal): Promise<Verification> {
    const plaintext = createHash('sha256');
    const ciphertext = createHash('sha256');
    let bytes = 0;
    const stage = join(this.options.journal.directory(record.id), 'target');
    const sourceTap = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        ciphertext.update(chunk);
        callback(null, chunk);
      },
    });
    const plainTap = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        plaintext.update(chunk);
        bytes += chunk.length;
        callback(null, chunk);
      },
    });
    this.admit(signal);
    await pipeline(
      (this.options.io?.read ?? createReadStream)(this.options.location(record.object)),
      sourceTap,
      createDecryptStream(this.options.resolver(), storedEnvelopeContext(record.object)),
      plainTap,
      createEncryptStream(this.target(record.target), storedEnvelopeContext(record.object)),
      this.options.io?.write?.(stage) ?? createWriteStream(stage, { flags: 'wx' }),
      { signal },
    );
    const digest = plaintext.digest('hex');
    if ((record.object.kind === 'original' || record.object.kind === 'sidecar') && digest !== record.object.address)
      throw new Error('held-key source plaintext address does not match');
    this.admit(signal);
    await syncFileData(stage);
    const targetCiphertext = await this.verifyPlaintext(
      stage,
      record.object,
      digest,
      bytes,
      onlyTarget(this.target(record.target)),
      signal,
    );
    return { sourceCiphertext: ciphertext.digest('hex'), targetCiphertext, plaintext: digest, bytes };
  }

  private async verifyPlaintext(
    path: string,
    object: StoredEnvelope,
    expected: string,
    expectedBytes: number,
    resolver: KeyResolver,
    signal?: AbortSignal,
  ): Promise<string> {
    const ciphertext = createHash('sha256');
    const plaintext = createHash('sha256');
    let bytes = 0;
    await pipeline(
      createReadStream(path),
      new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          ciphertext.update(chunk);
          callback(null, chunk);
        },
      }),
      createDecryptStream(resolver, storedEnvelopeContext(object)),
      new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          plaintext.update(chunk);
          bytes += chunk.length;
          callback();
        },
      }),
      { signal },
    );
    if (plaintext.digest('hex') !== expected || bytes !== expectedBytes) throw new Error('held-key target did not verify');
    return ciphertext.digest('hex');
  }

  private async finish(record: HeldKeyJournal): Promise<void> {
    const verification = record.verification;
    if (verification === null || (await ciphertextDigest(this.options.location(record.object))) !== verification.targetCiphertext)
      throw new Error('held-key committed target changed before cleanup');
    if (!this.options.catalog.committed(record.object, record.target.id)) throw new Error('held-key target ownership changed');
    await this.options.journal.remove(record.id);
  }

  /** Called before exposing a library after restart, with mutation admission held. */
  async recover(record: HeldKeyJournal): Promise<void> {
    if (record.libraryId !== this.options.libraryId) throw new Error('held-key journal belongs to another library');
    this.options.admit();
    await this.reconcile(record);
  }

  private async reconcile(record: HeldKeyJournal, rollback = false): Promise<boolean> {
    if (record.phase === 'copying') {
      await this.options.journal.remove(record.id);
      return false;
    }
    const verification = record.verification;
    if (verification === null) throw new Error('held-key recovery lacks verified source custody');
    const path = this.options.location(record.object);
    const before = join(this.options.journal.directory(record.id), 'before');
    // The source may not have been linked yet when prepared journal save failed.
    const current = await ciphertextDigest(path);
    if (current === verification.sourceCiphertext) {
      if (record.phase === 'committed') throw new Error('held-key committed ciphertext was replaced');
      await this.options.journal.remove(record.id);
      return false;
    }
    if (current !== verification.targetCiphertext) throw new Error('held-key recovery found unrelated ciphertext');
    if (!rollback && this.options.catalog.committed(record.object, record.target.id)) {
      // A derivative may already name the target as its original key. Repeat
      // the idempotent catalog transaction so dirty/retained facts are durable,
      // rather than treating that pre-existing key id as a commit receipt.
      this.options.catalog.commit(record.object, record.source.id, record.target.id);
      await this.finish(record);
      return true;
    }
    if (record.phase === 'committed') throw new Error('held-key committed ownership changed');
    if ((await ciphertextDigest(before)) !== verification.sourceCiphertext) throw new Error('held-key old custody cannot be verified');
    await rename(before, path);
    await syncDirectoryEntry(dirname(path));
    await this.options.journal.remove(record.id);
    return false;
  }
}
