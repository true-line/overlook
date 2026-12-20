import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';

import { z } from 'zod';

import { createDecryptStream, createEncryptStream, type EnvelopeKey, type KeyResolver } from './envelope.js';

/** Binding the library, object kind and object id prevents moving a document
 * between items or spaces that happen to use the same key. */
export interface ScopedMetadataContext {
  readonly libraryId: string;
  readonly kind: 'item' | 'space';
  readonly objectId: string;
}

const MAX_BYTES = 4 * 1024 * 1024;
const contextSchema = z.strictObject({
  libraryId: z.string().min(1).max(256),
  kind: z.enum(['item', 'space']),
  objectId: z.string().min(1).max(256),
});
const metadataSchema = z.json();
const documentSchema = z.strictObject({ version: z.literal(1), metadata: metadataSchema });
export type ScopedMetadata = z.output<typeof metadataSchema>;

function envelopeContext(context: ScopedMetadataContext): { photoId: string } {
  const parsed = contextSchema.parse(context);
  return { photoId: JSON.stringify(['scoped-metadata', 1, parsed.libraryId, parsed.kind, parsed.objectId]) };
}

/** Uses the same nonce reservation and authenticated envelope as other data. */
export async function sealScopedMetadata(key: EnvelopeKey, context: ScopedMetadataContext, metadata: ScopedMetadata): Promise<Buffer> {
  const plaintext = Buffer.from(JSON.stringify(documentSchema.parse({ version: 1, metadata })), 'utf8');
  try {
    if (plaintext.length > MAX_BYTES) throw new Error('scoped metadata exceeds the size limit');
    return await buffer(Readable.from([plaintext]).pipe(createEncryptStream(key, envelopeContext(context))));
  } finally {
    plaintext.fill(0);
  }
}

export async function openScopedMetadata(resolver: KeyResolver, context: ScopedMetadataContext, sealed: Buffer): Promise<ScopedMetadata> {
  if (sealed.length > MAX_BYTES + 1024) throw new Error('scoped metadata exceeds the size limit');
  const plaintext = await buffer(Readable.from([sealed]).pipe(createDecryptStream(resolver, envelopeContext(context))));
  try {
    if (plaintext.length > MAX_BYTES) throw new Error('scoped metadata exceeds the size limit');
    return documentSchema.parse(JSON.parse(plaintext.toString('utf8')) as unknown).metadata;
  } finally {
    plaintext.fill(0);
  }
}
