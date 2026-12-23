import type { Readable } from 'node:stream';

export const BLOCK_BYTES = 512;
const MAX_PAX_BYTES = 4096;
export const MAX_MEMBER_BYTES = 1024 ** 4;
export const MAX_MEMBERS = 20_000;
export const MAX_MANIFEST_BYTES = 8 * 1024 ** 2;
export const MANIFEST_PATH = 'manifest.json';

const MAX_USTAR_SIZE = 0o77777777777;
const INVALID_LEAF = /[<>:"/\\|?*]/u;
// eslint-disable-next-line no-control-regex -- archive paths must exclude control characters
const CONTROL = /[\u0000-\u001f\u007f]/u;
const DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?: *\.|$)/iu;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function portableLeaf(name: string): string {
  const leaf = name
    .normalize('NFC')
    .trim()
    .replace(/[<>:"/\\|?*]/gu, '_')
    .replace(new RegExp(CONTROL.source, 'gu'), '_')
    .replace(/[ .]+$/u, '');
  const dot = leaf.lastIndexOf('.');
  const extension = dot > 0 && leaf.length - dot <= 20 ? leaf.slice(dot) : '';
  const stem = extension === '' ? leaf : leaf.slice(0, dot);
  let shortened = '';
  for (const char of stem) {
    if (Buffer.byteLength(shortened + char + extension) > 220) break;
    shortened += char;
  }
  const normalized = (shortened + extension).replace(/[ .]+$/u, '');
  if (normalized === '' || normalized === '.' || normalized === '..') return 'photo';
  return DEVICE_NAME.test(normalized) || normalized.startsWith('..') ? '_' + normalized : normalized;
}

function archivePath(name: string): string {
  if (name === MANIFEST_PATH) return name;
  if (!name.startsWith('files/')) throw new Error('Invalid package filename');
  const leaf = name.slice(6);
  if (
    leaf === '' ||
    leaf !== leaf.normalize('NFC') ||
    leaf !== leaf.trim() ||
    leaf.endsWith('.') ||
    leaf.startsWith('..') ||
    INVALID_LEAF.test(leaf) ||
    CONTROL.test(leaf) ||
    DEVICE_NAME.test(leaf) ||
    Buffer.byteLength(leaf) > 255
  ) {
    throw new Error('Invalid package filename');
  }
  return name;
}

export function memberPadding(size: number): number {
  return (BLOCK_BYTES - (size % BLOCK_BYTES)) % BLOCK_BYTES;
}

function writeOctal(header: Buffer, at: number, digits: number, value: number): void {
  header.write(value.toString(8).padStart(digits - 1, '0'), at, digits - 1, 'ascii');
}

function headerBlock(name: string, size: number, type: '0' | 'x'): Buffer {
  const header = Buffer.alloc(BLOCK_BYTES);
  header.write(name, 0, 100, 'ascii');
  writeOctal(header, 100, 8, 0o600);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header.write(type, 156, 1, 'ascii');
  header.write('ustar\0' + '00', 257, 8, 'ascii');
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return header;
}

function paxRecord(key: string, value: string): Buffer {
  const body = Buffer.from(` ${key}=${value}\n`);
  let size = body.length + 1;
  while (size !== body.length + String(size).length) size = body.length + String(size).length;
  return Buffer.concat([Buffer.from(String(size)), body]);
}

export function packageMemberHeader(name: string, size: number): Buffer {
  archivePath(name);
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_MEMBER_BYTES) throw new Error('Invalid package member size');
  const longName = Buffer.byteLength(name) !== name.length || name.length > 100;
  const large = size > MAX_USTAR_SIZE;
  if (!longName && !large) return headerBlock(name, size, '0');
  if (name === MANIFEST_PATH) throw new Error('Invalid package manifest size');
  const entries = Buffer.concat([...(longName ? [paxRecord('path', name)] : []), ...(large ? [paxRecord('size', String(size))] : [])]);
  return Buffer.concat([
    headerBlock('PaxHeader', entries.length, 'x'),
    entries,
    Buffer.alloc(memberPadding(entries.length)),
    headerBlock(longName ? 'files/PaxMember' : name, large ? 0 : size, '0'),
  ]);
}

function rawText(field: Buffer): string {
  const nullAt = field.indexOf(0);
  const value = nullAt === -1 ? field : field.subarray(0, nullAt);
  if (nullAt !== -1 && field.subarray(nullAt).some((byte) => byte !== 0)) throw new Error('Invalid archive header field');
  return utf8.decode(value);
}

function octal(field: Buffer): number {
  const cleaned = field
    .toString('latin1')
    // eslint-disable-next-line no-control-regex -- tar numeric fields use NUL and space padding
    .replace(/[\x00 ]+$/u, '')
    .replace(/^ +/u, '');
  if (!/^[0-7]+$/u.test(cleaned)) throw new Error('Invalid archive header size');
  return Number.parseInt(cleaned, 8);
}

function rawHeader(header: Buffer): { name: string; size: number; type: '0' | 'x' } {
  if (header.toString('latin1', 257, 265) !== 'ustar\0' + '00' || (header[156] !== 48 && header[156] !== 120)) {
    throw new Error('Unsupported archive member type');
  }
  let checksum = 0;
  for (const [index, byte] of header.entries()) checksum += index >= 148 && index < 156 ? 32 : byte;
  if (checksum !== octal(header.subarray(148, 156)) || header.subarray(157, 257).some(Boolean)) {
    throw new Error('Invalid archive header');
  }
  const prefix = rawText(header.subarray(345, 500));
  const name = rawText(header.subarray(0, 100));
  return { name: prefix === '' ? name : `${prefix}/${name}`, size: octal(header.subarray(124, 136)), type: header[156] === 48 ? '0' : 'x' };
}

function parsePax(bytes: Buffer): { name?: string; size?: number } {
  let name: string | undefined;
  let size: number | undefined;
  for (let offset = 0; offset < bytes.length;) {
    const spaceAt = bytes.indexOf(0x20, offset);
    if (spaceAt < offset + 1 || spaceAt > offset + 4) throw new Error('Invalid pax length');
    const digits = bytes.toString('latin1', offset, spaceAt);
    if (!/^[1-9][0-9]*$/u.test(digits)) throw new Error('Invalid pax length');
    const limit = offset + Number(digits);
    if (limit > bytes.length || limit <= spaceAt + 2 || bytes[limit - 1] !== 10) throw new Error('Invalid pax record');
    const record = utf8.decode(bytes.subarray(spaceAt + 1, limit - 1));
    if (record.startsWith('path=') && name === undefined) {
      name = archivePath(record.slice(5));
    } else if (record.startsWith('size=') && size === undefined) {
      const number = record.slice(5);
      size = Number(number);
      if (!/^[1-9][0-9]*$/u.test(number) || !Number.isSafeInteger(size) || size <= MAX_USTAR_SIZE || size > MAX_MEMBER_BYTES) {
        throw new Error('Invalid pax size');
      }
    } else {
      throw new Error('Unsupported or repeated pax field');
    }
    offset = limit;
  }
  return { ...(name === undefined ? {} : { name }), ...(size === undefined ? {} : { size }) };
}

type Consume = (bytes: Buffer) => void | Promise<void>;

export class ArchiveInput {
  private readonly iterator: AsyncIterator<unknown>;
  private remaining: Buffer = Buffer.alloc(0);

  constructor(input: Readable) {
    this.iterator = input[Symbol.asyncIterator]();
  }

  async consume(size: number, use: Consume): Promise<void> {
    let pending = size;
    while (pending > 0) {
      if (this.remaining.length === 0 && !(await this.next())) throw new Error('Truncated portable archive');
      const length = Math.min(pending, this.remaining.length);
      await use(this.remaining.subarray(0, length));
      this.remaining = this.remaining.subarray(length);
      pending -= length;
    }
  }

  async read(size: number): Promise<Buffer> {
    const bytes = Buffer.allocUnsafe(size);
    let offset = 0;
    await this.consume(size, (chunk) => {
      chunk.copy(bytes, offset);
      offset += chunk.length;
    });
    return bytes;
  }

  async padding(size: number): Promise<void> {
    const padding = await this.read(memberPadding(size));
    if (padding.some(Boolean)) throw new Error('Invalid archive padding');
  }

  async member(): Promise<{ name: string; size: number } | null> {
    const block = await this.read(BLOCK_BYTES);
    if (!block.some(Boolean)) {
      if ((await this.read(BLOCK_BYTES)).some(Boolean) || this.remaining.length !== 0 || (await this.next())) {
        throw new Error('Data follows the portable archive');
      }
      return null;
    }
    const first = rawHeader(block);
    if (first.type === '0') return { name: archivePath(first.name), size: first.size };
    if (first.size === 0 || first.size > MAX_PAX_BYTES) throw new Error('Invalid pax header size');
    const override = parsePax(await this.read(first.size));
    await this.padding(first.size);
    const regular = rawHeader(await this.read(BLOCK_BYTES));
    if (regular.type !== '0') throw new Error('A pax header must precede a regular member');
    const name = archivePath(override.name ?? regular.name);
    if (name === MANIFEST_PATH) throw new Error('The manifest must use a regular header');
    if (override.size !== undefined && regular.size !== 0) throw new Error('Conflicting portable member sizes');
    return { name, size: override.size ?? regular.size };
  }

  private async next(): Promise<boolean> {
    for (;;) {
      const result = await this.iterator.next();
      if (result.done === true) return false;
      if (!(result.value instanceof Uint8Array)) throw new Error('Invalid archive stream');
      const { buffer, byteOffset, byteLength } = result.value;
      this.remaining = Buffer.from(buffer, byteOffset, byteLength);
      if (this.remaining.length !== 0) return true;
    }
  }
}
