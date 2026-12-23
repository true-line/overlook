import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { identityToRecipient } from 'age-encryption';
import { z } from 'zod';
import { syncDirectoryEntry, syncFileData } from '../../filesystem/durability.js';

export interface PortableKeySealer {
  available(): Promise<boolean>;
  encrypt(identity: string): Promise<Buffer>;
  decrypt(sealed: Buffer): Promise<{ readonly result: string; readonly shouldReEncrypt: boolean }>;
}

const idSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const entrySchema = z
  .object({
    version: z.literal(1),
    id: idSchema,
    label: z.string().trim().min(1).max(80),
    sealed: z.string().min(1).max(8192),
  })
  .strict();

type Entry = z.output<typeof entrySchema>;
export type PortableKeyEntry = Pick<Entry, 'id' | 'label'>;

export class PortableKeyring {
  constructor(
    private readonly directory: string,
    private readonly seal: PortableKeySealer,
  ) {}

  available(): Promise<boolean> {
    return this.seal.available();
  }

  async list(admit: () => void): Promise<readonly PortableKeyEntry[]> {
    admit();
    const names = await readdir(this.directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const entries: PortableKeyEntry[] = [];
    for (const filename of names.sort()) {
      const id = filename.slice(0, -5);
      if (!filename.endsWith('.json') || !idSchema.safeParse(id).success) continue;
      const entry = await this.readOptional(id);
      if (entry !== null) entries.push({ id, label: entry.label });
    }
    admit();
    return entries;
  }

  async remember(identity: string, label: string, admit: () => void): Promise<PortableKeyEntry> {
    admit();
    const recipient = await identityToRecipient(identity);
    const id = createHash('sha256').update(recipient).digest('hex');
    const current = await this.readOptional(id);
    admit();
    if (current !== null) return { id, label: current.label };
    const entry = await this.writeIdentity(identity, { id, label }, admit);
    return { id, label: entry.label };
  }

  async release(id: string, admit: () => void): Promise<string> {
    admit();
    const entry = await this.readOptional(id);
    if (entry === null) throw new Error('The portable key is missing');
    if (!(await this.seal.available())) throw new Error('The operating system key store is unavailable');
    admit();
    const decrypted = await this.seal.decrypt(Buffer.from(entry.sealed, 'base64'));
    admit();
    if (decrypted.shouldReEncrypt) await this.writeIdentity(decrypted.result, entry, admit);
    admit();
    return decrypted.result;
  }

  async remove(id: string, admit: () => void): Promise<void> {
    admit();
    const file = this.pathFor(id);
    await rm(file, { force: true });
    await syncDirectoryEntry(this.directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }

  private pathFor(id: string): string {
    return path.join(this.directory, `${idSchema.parse(id)}.json`);
  }

  private async readOptional(id: string): Promise<Entry | null> {
    const handle = await open(this.pathFor(id), 'r').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (handle === null) return null;
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > 12 * 1024) throw new Error('Invalid portable Keyring entry');
      const data = Buffer.alloc(12 * 1024 + 1);
      const { bytesRead } = await handle.read(data);
      if (bytesRead !== info.size) throw new Error('Invalid portable Keyring entry');
      const entry = entrySchema.parse(JSON.parse(data.toString('utf8', 0, bytesRead)) as unknown);
      if (entry.id !== id) throw new Error('Invalid portable Keyring identity');
      return entry;
    } finally {
      await handle.close();
    }
  }

  private async writeIdentity(identity: string, { id, label }: PortableKeyEntry, admit: () => void): Promise<Entry> {
    if (!(await this.seal.available())) throw new Error('The operating system key store is unavailable');
    admit();
    const sealed = await this.seal.encrypt(identity);
    admit();
    const entry = entrySchema.parse({ version: 1, id, label, sealed: sealed.toString('base64') });
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temporary = path.join(this.directory, `.${id}.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify(entry), { mode: 0o600, flag: 'wx' });
      await syncFileData(temporary);
      admit();
      await rename(temporary, this.pathFor(id));
      await syncDirectoryEntry(this.directory);
      return entry;
    } finally {
      await rm(temporary, { force: true });
    }
  }
}
