import { z } from 'zod';

import { libraryDisplayNameSchema, libraryIdSchema } from './registry.js';

export const cloneFailureSchema = z.enum([
  'busy',
  'cancelled',
  'conflict',
  'destination-changed',
  'destination-file-too-large',
  'destination-filesystem',
  'destination-macos-filesystem',
  'disabled',
  'failed',
  'insufficient-space',
  'source-changed',
  'source-custody',
  'source-authorization',
  'destination-custody',
]);

export const cloneFailureResponseSchema = z.object({ ok: z.literal(false), reason: cloneFailureSchema });

export const cloneTargetSchema = z.object({ id: libraryIdSchema, root: z.string().min(1), authorization: z.string().uuid() });
const password = z.string().min(1).max(1024);
const albumCredentials = z.object({ albumId: z.string().min(1).max(256), sourcePassword: password, destinationPassword: password });
const credentials = z.object({
  albums: z.array(albumCredentials).max(10000),
  appLock: z
    .object({ sourcePassword: password, destinationPassword: password, recoveryPassword: password, recoveryGrant: z.string().uuid() })
    .optional(),
});
export type CloneAlbumCredentials = z.output<typeof albumCredentials>;
export type CloneCredentialsRequest = z.output<typeof credentials>;

export const cloneStartSchema = cloneTargetSchema.extend({ name: libraryDisplayNameSchema, credentials: credentials.optional() });
export const cloneResumeSchema = z.object({ id: libraryIdSchema, credentials: credentials.optional() });
export const cloneRequirementsSchema = z.discriminatedUnion('ok', [
  cloneFailureResponseSchema,
  z.object({
    ok: z.literal(true),
    appLock: z.enum(['ordinary', 'authorize', 'open-and-unlock']),
    albums: z.array(z.string()),
  }),
]);
export type CloneRequirements = z.output<typeof cloneRequirementsSchema>;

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
