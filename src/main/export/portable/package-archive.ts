import { createHash } from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';

import {
  ArchiveInput,
  BLOCK_BYTES,
  MANIFEST_PATH,
  MAX_MANIFEST_BYTES,
  MAX_MEMBERS,
  MAX_MEMBER_BYTES,
  memberPadding,
  packageMemberHeader,
} from './archive-profile.js';
import { assertManifestRelationships, portableManifest, type PortableManifest, type PortableManifestMember } from './package-manifest.js';

type MemberFacts = Omit<PortableManifestMember, 'sha256'>;

function foldedName(name: string): string {
  return name.normalize('NFKC').toLowerCase();
}

export class PortableArchiveWriter {
  readonly stream = new PassThrough();
  readonly members: PortableManifestMember[] = [];
  private readonly names = new Set<string>();
  private bytes = 0;

  constructor(private readonly signal: AbortSignal) {}

  has(name: string): boolean {
    return this.names.has(foldedName(`files/${name}`));
  }

  async append(facts: MemberFacts, input: Readable, expectedHash?: string): Promise<void> {
    if (this.members.length >= MAX_MEMBERS || this.names.has(foldedName(facts.path)) || !facts.path.startsWith('files/')) {
      throw new Error('Invalid or repeated portable archive member');
    }
    this.bytes += facts.bytes;
    if (this.bytes > 1024 ** 4 - 512 * 1024 ** 2) throw new Error('The portable export selection exceeds the package size limit');
    const sha256 = await this.writeMember(facts.path, facts.bytes, input);
    if (expectedHash !== undefined && sha256 !== expectedHash) throw new Error('Export source bytes could not be verified');
    this.names.add(foldedName(facts.path));
    this.members.push({ ...facts, sha256 });
  }

  async finish(metadata: Omit<PortableManifest, 'version' | 'members'>): Promise<void> {
    const manifest = portableManifest.parse({ version: 1, ...metadata, members: this.members });
    assertManifestRelationships(manifest);
    const bytes = Buffer.from(JSON.stringify(manifest));
    if (bytes.length > MAX_MANIFEST_BYTES) throw new Error('Portable package manifest exceeds its limit');
    await this.writeMember(MANIFEST_PATH, bytes.length, Readable.from([bytes]));
    await this.write(Buffer.alloc(2 * BLOCK_BYTES));
    this.stream.end();
  }

  private async writeMember(path: string, bytes: number, input: Readable): Promise<string> {
    await this.write(packageMemberHeader(path, bytes));
    const digest = createHash('sha256');
    let remaining = bytes;
    for await (const chunk of input as AsyncIterable<unknown>) {
      this.signal.throwIfAborted();
      if (!(chunk instanceof Uint8Array) || chunk.byteLength > remaining) throw new Error('Portable export source length changed');
      digest.update(chunk);
      await this.write(chunk);
      remaining -= chunk.byteLength;
    }
    if (remaining !== 0) throw new Error('Portable export source length changed');
    if (memberPadding(bytes) !== 0) await this.write(Buffer.alloc(memberPadding(bytes)));
    return digest.digest('hex');
  }

  private async write(bytes: Uint8Array): Promise<void> {
    this.signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      this.stream.write(bytes, (error) => (error === null || error === undefined ? resolve() : reject(error)));
    });
  }
}

interface VerifiedMember {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface ArchiveMemberSink {
  readonly write: (bytes: Buffer) => Promise<void>;
  readonly close: () => Promise<void>;
}

async function readMedia(
  archive: ArchiveInput,
  member: { readonly name: string; readonly size: number },
  signal: AbortSignal,
  createSink: ((name: string, length: number) => Promise<ArchiveMemberSink>) | undefined,
): Promise<VerifiedMember> {
  const digest = createHash('sha256');
  const sink = await createSink?.(member.name.slice(6), member.size);
  try {
    await archive.consume(member.size, async (chunk) => {
      signal.throwIfAborted();
      digest.update(chunk);
      await sink?.write(chunk);
    });
    await archive.padding(member.size);
    return { path: member.name, bytes: member.size, sha256: digest.digest('hex') };
  } finally {
    await sink?.close();
  }
}

export async function readPortableArchive(
  input: Readable,
  ciphertextBytes: number,
  signal: AbortSignal,
  createSink?: (name: string, length: number) => Promise<ArchiveMemberSink>,
): Promise<PortableManifest> {
  const archive = new ArchiveInput(input);
  const actual: VerifiedMember[] = [];
  const names = new Set<string>();
  let bytes = 0;
  for (;;) {
    signal.throwIfAborted();
    const member = await archive.member();
    if (member === null) throw new Error('Portable package manifest is missing');
    if (member.name === MANIFEST_PATH) {
      if (member.size > MAX_MANIFEST_BYTES || member.size > ciphertextBytes - bytes) throw new Error('Invalid manifest length');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await archive.read(member.size));
      const parsed: unknown = JSON.parse(text);
      const manifest = portableManifest.parse(parsed);
      assertManifestRelationships(manifest);
      await archive.padding(member.size);
      if ((await archive.member()) !== null) throw new Error('Unexpected data after portable package manifest');
      if (
        actual.length !== manifest.members.length ||
        !manifest.members.every((entry, index) => {
          const seen = actual[index];
          return seen !== undefined && entry.path === seen.path && entry.bytes === seen.bytes && entry.sha256 === seen.sha256;
        })
      ) {
        throw new Error('Portable package manifest does not match the media');
      }
      return manifest;
    }
    const name = foldedName(member.name);
    bytes += member.size;
    if (actual.length >= MAX_MEMBERS || names.has(name) || member.size > MAX_MEMBER_BYTES || bytes > ciphertextBytes) {
      throw new Error('Invalid or repeated portable archive member');
    }
    names.add(name);
    actual.push(await readMedia(archive, member, signal, createSink));
  }
}
