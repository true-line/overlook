import { z } from 'zod';

/** Physical ordinary-store object; the owner is also its authenticated context. */
export const storedEnvelopeSchema = z.strictObject({
  kind: z.enum(['original', 'thumb', 'mid', 'sidecar']),
  address: z.string().regex(/^[a-f0-9]{64}$/u),
  ownerId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/u),
});

export type StoredEnvelope = z.output<typeof storedEnvelopeSchema>;

export function storedEnvelopeContext(object: StoredEnvelope): { photoId: string } {
  return { photoId: object.kind === 'sidecar' ? `sidecar:${object.ownerId}` : object.ownerId };
}
