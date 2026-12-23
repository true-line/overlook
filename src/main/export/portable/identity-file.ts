import { open } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { constants, createWriteStream } from 'node:fs';

import { canonicalPortableIdentity, MAX_IDENTITY_FILE_BYTES } from './age-profile.js';
import { withAgeStream } from './age-worker.js';
import { assertPortableDestination, identifyPortableDirectory, publishPortableFile, type PortableStages } from './staging.js';

export async function boundedBytes(input: Readable, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  let total = 0;
  const parts: Uint8Array[] = [];
  for await (const chunk of input as AsyncIterable<unknown>) {
    signal.throwIfAborted();
    if (!(chunk instanceof Uint8Array) || total + chunk.byteLength > maxBytes) {
      throw new Error('The file exceeds the supported size');
    }
    total += chunk.byteLength;
    parts.push(chunk);
  }
  return Buffer.concat(parts, total);
}

export async function openIdentityFile(fileName: string, password: string, signal: AbortSignal): Promise<string> {
  const handle = await open(fileName, constants.O_RDONLY | constants.O_NONBLOCK);
  let source: Buffer;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size === 0 || info.size > MAX_IDENTITY_FILE_BYTES) throw new Error('Invalid portable key file');
    const bytes = Buffer.alloc(MAX_IDENTITY_FILE_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, size, bytes.length - size, size);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    if (size !== info.size) throw new Error('Portable key file changed while it was opened');
    source = bytes.subarray(0, size);
  } finally {
    await handle.close();
  }

  return withAgeStream('decrypt', { kind: 'password', value: password }, Readable.from([source]), signal, async (plain) => {
    const bytes = await boundedBytes(plain, 128, signal);
    try {
      return await canonicalPortableIdentity(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
    } finally {
      bytes.fill(0);
    }
  });
}

export async function saveIdentityFile(
  stages: PortableStages,
  output: string,
  identity: string,
  password: string,
  excluded: readonly string[],
  signal: AbortSignal,
): Promise<void> {
  const parent = await identifyPortableDirectory(path.dirname(output));
  await assertPortableDestination(parent, excluded);
  const stage = await stages.open(parent, true);
  const name = 'identity.age';
  const file = path.join(stage.directory, name);
  try {
    const secret = Buffer.from(identity + '\n');
    try {
      await withAgeStream('encrypt', { kind: 'password', value: password }, Readable.from([secret]), signal, (encrypted) =>
        pipeline(encrypted, createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal }),
      );
    } finally {
      secret.fill(0);
    }
    if ((await openIdentityFile(file, password, signal)) !== identity) throw new Error('The saved key could not be verified');
    await publishPortableFile(stage, name, parent, path.join(parent.path, path.basename(output)), signal);
  } finally {
    await stage.dispose();
  }
}
