import { z } from 'zod';
import type { ChannelDefinition } from './channels.js';
import { heldKeyMigrationStateSchema, heldKeyMigrationPreflightSchema } from '../keyring/migration.js';

function channel<A extends z.ZodType, B extends z.ZodType>(name: string, request: A, response: B): ChannelDefinition<A, B> {
  return { name, request, response };
}

export const heldKeyMigrationChannels = {
  heldKeyMigrationPreflight: channel(
    'keyring:migration-preflight',
    z.strictObject({ id: z.number().int().positive() }),
    heldKeyMigrationPreflightSchema,
  ),
  heldKeyMigrationStart: channel('keyring:migration-start', z.strictObject({ token: z.uuid() }), heldKeyMigrationStateSchema),
  heldKeyMigrationStatus: channel('keyring:migration-status', z.strictObject({}), heldKeyMigrationStateSchema),
  heldKeyMigrationCancel: channel('keyring:migration-cancel', z.strictObject({}), heldKeyMigrationStateSchema),
};
