import { z } from 'zod';

import { providerIdSchema } from '../backup/provider-descriptor.js';
import { restoreFailureSchema, restoreProgressSchema } from '../backup/restore-contract.js';
import { libraryIdSchema } from './registry.js';

export const cloudLibrarySchema = z.object({
  id: libraryIdSchema,
  providerId: providerIdSchema,
  providerLabel: z.string().min(1),
});

export const cloudLibraryListSchema = z.object({
  libraries: z.array(cloudLibrarySchema).readonly(),
  unavailable: z.boolean(),
});

export const cloudLibrarySyncRequestSchema = cloudLibrarySchema.omit({ providerLabel: true }).extend({
  keyPath: z.string().min(1),
  password: z.string().min(1).max(1024),
});

export const cloudLibrarySyncFailureSchema = z.union([restoreFailureSchema, z.enum(['busy', 'excluded', 'open-failed'])]);
export const cloudLibrarySyncResponseSchema = z.object({ failure: cloudLibrarySyncFailureSchema.nullable() });
export const cloudLibraryProgressSchema = restoreProgressSchema.omit({ photoId: true }).extend({ id: libraryIdSchema });

export type CloudLibrary = z.output<typeof cloudLibrarySchema>;
export type CloudLibraryList = z.output<typeof cloudLibraryListSchema>;
export type CloudLibrarySyncRequest = z.output<typeof cloudLibrarySyncRequestSchema>;
export type CloudLibrarySyncResponse = z.output<typeof cloudLibrarySyncResponseSchema>;
export type CloudLibrarySyncFailure = z.output<typeof cloudLibrarySyncFailureSchema>;
export type CloudLibraryProgress = z.output<typeof cloudLibraryProgressSchema>;
