import { z } from 'zod';

import { libraryDisplayNameSchema, libraryIdSchema } from './registry.js';

export const cloneFailureSchema = z.enum([
  'busy',
  'cancelled',
  'conflict',
  'destination-changed',
  'disabled',
  'failed',
  'insufficient-space',
  'source-changed',
  'source-custody',
]);

export const cloneFailureResponseSchema = z.object({ ok: z.literal(false), reason: cloneFailureSchema });

export const cloneTargetSchema = z.object({ id: libraryIdSchema, root: z.string().min(1), authorization: z.string().uuid() });
export const cloneStartSchema = cloneTargetSchema.extend({ name: libraryDisplayNameSchema });

export const cloneProbeResponseSchema = z.discriminatedUnion('ok', [
  cloneFailureResponseSchema,
  z.object({
    ok: z.literal(true),
    requiredBytes: z.number().nonnegative(),
    availableBytes: z.number().nonnegative(),
  }),
]);

export const cloneRunResponseSchema = z.discriminatedUnion('ok', [
  cloneFailureResponseSchema,
  z.object({ ok: z.literal(true), id: libraryIdSchema }),
]);
export const cloneDiscardResponseSchema = z.discriminatedUnion('ok', [cloneFailureResponseSchema, z.object({ ok: z.literal(true) })]);

export const cloneStatusSchema = z.object({
  enabled: z.boolean(),
  progress: z
    .object({ sourceId: libraryIdSchema, copied: z.number().int().nonnegative(), total: z.number().int().nonnegative() })
    .nullable(),
  pending: z.array(
    z.object({
      id: libraryIdSchema,
      sourceId: libraryIdSchema,
      name: libraryDisplayNameSchema,
      state: z.enum(['copying', 'verified']),
      running: z.boolean(),
    }),
  ),
  unreadable: z.number().int().nonnegative(),
});

export type CloneFailure = z.output<typeof cloneFailureSchema>;
export type CloneStatus = z.output<typeof cloneStatusSchema>;
