import { z } from 'zod';

export const heldKeyMigrationStateSchema = z.strictObject({
  revision: z.number().int().nonnegative(),
  status: z.enum(['idle', 'running', 'cancelling', 'complete', 'partial', 'cancelled', 'failed']),
  sourceId: z.number().int().positive().nullable(),
  targetId: z.number().int().positive().nullable(),
  scanned: z.number().int().nonnegative(),
  migrated: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  reason: z
    .enum([
      'unavailable',
      'busy',
      'stale-plan',
      'unsupported-domain',
      'provider-versioning',
      'originals-not-local',
      'io',
      'recovery-required',
    ])
    .nullable(),
});
export type HeldKeyMigrationState = z.output<typeof heldKeyMigrationStateSchema>;
export const heldKeyMigrationPreflightSchema = z.strictObject({
  allowed: z.boolean(),
  reason: heldKeyMigrationStateSchema.shape.reason,
  token: z.uuid().nullable(),
  sourceId: z.number().int().positive(),
  targetId: z.number().int().positive().nullable(),
  photos: z.number().int().nonnegative(),
  sidecars: z.number().int().nonnegative(),
});
export type HeldKeyMigrationPreflight = z.output<typeof heldKeyMigrationPreflightSchema>;
