import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { syncDirectoryEntry, syncFileData } from '../../filesystem/durability.js';
import { validatedPortableIdentity, type PortableIdentityProfile } from './age-profile.js';
import { PortableCredentialError, RememberedKeyUnusableError } from './credential-problem.js';

export interface PortableKeySealer {
  available(): Promise<boolean>;
  encrypt(identity: string): Promise<Buffer>;
  decrypt(sealed: Buffer): Promise<{ readonly result: string; readonly shouldReEncrypt: boolean }>;
}

const idSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const fields = { id: idSchema, label: z.string().trim().min(1).max(80), sealed: z.string().min(1).max(8192) };
const legacyEntry = z.strictObject({ version: z.literal(1), ...fields });
const hybridEntry = z.strictObject({ version: z.literal(2), profile: z.literal('mlkem768x25519'), ...fields });
const unknownVersion = z.object({ version: z.number().int().positive() });
const MAX_ENTRY_BYTES = 12 * 1024;
const PROFILES = ['x25519', 'mlkem768x25519'] as const;

type Entry = z.output<typeof legacyEntry> | z.output<typeof hybridEntry>;
type StoredEntry =
  { readonly profile: PortableIdentityProfile; readonly entry: Entry } | { readonly profile: 'unsupported'; readonly id: string };
type LocatedEntry = StoredEntry & { readonly directoryIdentity: string | null };
type LocatedIdentity = Exclude<LocatedEntry, { readonly profile: 'unsupported' }>;
export type PortableKeyEntry = {
  readonly id: string;
  readonly label: string;
  readonly profile: StoredEntry['profile'];
};

const recipientID = (recipient: string): string => createHash('sha256').update(recipient).digest('hex');

function publicEntry(stored: StoredEntry): PortableKeyEntry {
  if (stored.profile === 'unsupported') return { id: stored.id, label: '', profile: stored.profile };
  return { id: stored.entry.id, label: stored.entry.label, profile: stored.profile };
}

export class PortableKeyring {
  constructor(
    private readonly directory: string,
    private readonly seal: PortableKeySealer,
  ) {}

  available(): Promise<boolean> {
    return this.seal.available();
  }

  async requireAvailable(admit: () => void): Promise<void> {
    const available = await this.seal.available().catch(() => false);
    admit();
    if (!available) throw new PortableCredentialError('key-store-unavailable');
  }

  async list(admit: () => void): Promise<readonly PortableKeyEntry[]> {
    admit();
    const entries = new Map<string, PortableKeyEntry>();
    for (const profile of PROFILES) {
      if (profile === 'mlkem768x25519' && (await this.hybridDirectoryIdentity()) === null) continue;
      const names = await readdir(this.directoryFor(profile)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      for (const filename of names.sort()) {
        const id = filename.slice(0, -5);
        if (!filename.endsWith('.json') || !idSchema.safeParse(id).success) continue;
        admit();
        const stored = await this.readOptional(id, profile);
        if (stored === null) continue;
        if (entries.has(id)) throw new Error('Conflicting portable Keyring entries');
        entries.set(id, publicEntry(stored));
      }
    }
    admit();
    return [...entries.values()];
  }

  async remember(identity: string, label: string, admit: () => void): Promise<PortableKeyEntry> {
    admit();
    const { identity: canonical, profile, recipient } = await validatedPortableIdentity(identity);
    const id = recipientID(recipient);
    const current = await this.find(id);
    admit();
    if (current !== null) {
      if (current.profile !== profile) throw new Error('Conflicting portable Keyring entries');
      await this.unseal(current, admit);
      admit();
      return publicEntry(current);
    }
    return publicEntry({ profile, entry: await this.writeIdentity(canonical, { id, label, profile }, admit) });
  }

  async release(id: string, admit: () => void, expectedProfile?: PortableIdentityProfile): Promise<string> {
    admit();
    const stored = await this.find(id);
    if (stored === null) throw new Error('The portable key is missing');
    if (stored.profile === 'unsupported') throw new PortableCredentialError('unsupported-profile');
    if (expectedProfile !== undefined && stored.profile !== expectedProfile) {
      throw new PortableCredentialError('credential-profile-mismatch');
    }
    const { entry, profile } = stored;
    const restored = await this.unseal(stored, admit);
    if (restored.shouldReEncrypt) await this.writeIdentity(restored.identity, { id, label: entry.label, profile }, admit);
    admit();
    return restored.identity;
  }

  private async unseal(stored: LocatedIdentity, admit: () => void): Promise<{ identity: string; shouldReEncrypt: boolean }> {
    const { entry, profile } = stored;
    await this.checkHybridDirectory(stored.directoryIdentity);
    admit();
    await this.requireAvailable(admit);
    let decrypted;
    try {
      admit();
      decrypted = await this.seal.decrypt(Buffer.from(entry.sealed, 'base64'));
    } catch {
      admit();
      // Electron does not distinguish lost custody from a temporarily locked store.
      throw new PortableCredentialError('key-store-unavailable');
    }
    admit();
    const restored = await validatedPortableIdentity(decrypted.result).catch(() => {
      admit();
      throw new RememberedKeyUnusableError(entry.id);
    });
    admit();
    if (restored.profile !== profile || recipientID(restored.recipient) !== entry.id) throw new RememberedKeyUnusableError(entry.id);
    await this.checkHybridDirectory(stored.directoryIdentity);
    admit();
    return { identity: restored.identity, shouldReEncrypt: decrypted.shouldReEncrypt };
  }

  async remove(id: string, admit: () => void): Promise<void> {
    admit();
    const stored = await this.find(id);
    admit();
    if (stored === null) return;
    const profile = stored.profile === 'unsupported' ? 'mlkem768x25519' : stored.profile;
    const file = this.pathFor(id, profile);
    await this.checkHybridDirectory(stored.directoryIdentity);
    admit();
    await rm(file, { force: true });
    await syncDirectoryEntry(this.directoryFor(profile)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }

  private directoryFor(profile: PortableIdentityProfile): string {
    return profile === 'x25519' ? this.directory : path.join(this.directory, 'hybrid');
  }

  private pathFor(id: string, profile: PortableIdentityProfile): string {
    return path.join(this.directoryFor(profile), `${idSchema.parse(id)}.json`);
  }

  private async hybridDirectoryIdentity(): Promise<string | null> {
    const info = await lstat(this.directoryFor('mlkem768x25519'), { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    return info?.isDirectory() === true ? `${info.dev}:${info.ino}` : null;
  }

  private async checkHybridDirectory(identity: string | null): Promise<void> {
    if (identity !== null && identity !== (await this.hybridDirectoryIdentity())) throw new Error('The portable Keyring directory changed');
  }

  private async find(id: string): Promise<LocatedEntry | null> {
    const legacy = await this.readOptional(id, 'x25519');
    const hybrid = await this.readOptional(id, 'mlkem768x25519');
    if (legacy !== null && hybrid !== null) throw new Error('Conflicting portable Keyring entries');
    return legacy ?? hybrid;
  }

  private async readOptional(id: string, profile: PortableIdentityProfile): Promise<LocatedEntry | null> {
    const directoryIdentity = profile === 'mlkem768x25519' ? await this.hybridDirectoryIdentity() : null;
    if (profile === 'mlkem768x25519' && directoryIdentity === null) return null;
    const flags = constants.O_RDONLY | constants.O_NONBLOCK | (profile === 'mlkem768x25519' ? (constants.O_NOFOLLOW ?? 0) : 0);
    const handle = await open(this.pathFor(id, profile), flags).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (handle === null) return null;
    try {
      await this.checkHybridDirectory(directoryIdentity);
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_ENTRY_BYTES) throw new Error('Invalid portable Keyring entry');
      const data = Buffer.alloc(MAX_ENTRY_BYTES + 1);
      const { bytesRead } = await handle.read(data);
      if (bytesRead !== info.size) throw new Error('Invalid portable Keyring entry');
      const record: unknown = JSON.parse(data.toString('utf8', 0, bytesRead));
      if (profile === 'mlkem768x25519') {
        const version = unknownVersion.safeParse(record);
        if (version.success && version.data.version !== 2) return { profile: 'unsupported', id, directoryIdentity };
      }
      const entry = (profile === 'x25519' ? legacyEntry : hybridEntry).parse(record);
      if (entry.id !== id) throw new Error('Invalid portable Keyring identity');
      return { profile, entry, directoryIdentity };
    } finally {
      await handle.close();
    }
  }

  private async writeIdentity(
    identity: string,
    { id, label, profile }: { readonly id: string; readonly label: string; readonly profile: PortableIdentityProfile },
    admit: () => void,
  ): Promise<Entry> {
    await this.requireAvailable(admit);
    admit();
    const sealed = await this.seal.encrypt(identity);
    admit();
    const bytes = sealed.toString('base64');
    const entry =
      profile === 'x25519'
        ? legacyEntry.parse({ version: 1, id, label, sealed: bytes })
        : hybridEntry.parse({ version: 2, id, profile, label, sealed: bytes });
    const directory = this.directoryFor(profile);
    const created = await mkdir(directory, { recursive: true, mode: 0o700 });
    const directoryIdentity = profile === 'mlkem768x25519' ? await this.hybridDirectoryIdentity() : null;
    if (profile === 'mlkem768x25519' && directoryIdentity === null) throw new Error('The portable Keyring directory changed');
    if (created !== undefined && profile === 'mlkem768x25519') await syncDirectoryEntry(this.directory);
    const temporary = path.join(directory, `.${id}.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify(entry), { mode: 0o600, flag: 'wx' });
      await syncFileData(temporary);
      await this.checkHybridDirectory(directoryIdentity);
      admit();
      await rename(temporary, this.pathFor(id, profile));
      await syncDirectoryEntry(directory);
      return entry;
    } finally {
      if (directoryIdentity === null || directoryIdentity === (await this.hybridDirectoryIdentity())) await rm(temporary, { force: true });
    }
  }
}
