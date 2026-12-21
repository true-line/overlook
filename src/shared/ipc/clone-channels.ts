import { z } from 'zod';

import {
  cloneDiscardResponseSchema,
  cloneProbeResponseSchema,
  cloneRunResponseSchema,
  cloneStartSchema,
  cloneStatusSchema,
  cloneTargetSchema,
} from '../library/clone.js';
import { libraryIdSchema } from '../library/registry.js';

const idRequest = z.object({ id: libraryIdSchema });

export const cloneChannels = {
  libraryCloneStatus: { name: 'library-clone:status', request: z.object({}), response: cloneStatusSchema },
  libraryClonePick: {
    name: 'library-clone:pick',
    request: z.object({}),
    response: z.object({ root: z.string().min(1), authorization: z.string().uuid() }).nullable(),
  },
  libraryCloneProbe: { name: 'library-clone:probe', request: cloneTargetSchema, response: cloneProbeResponseSchema },
  libraryCloneStart: { name: 'library-clone:start', request: cloneStartSchema, response: cloneRunResponseSchema },
  libraryCloneCancel: { name: 'library-clone:cancel', request: idRequest, response: z.object({ cancelled: z.boolean() }) },
  libraryCloneResume: { name: 'library-clone:resume', request: idRequest, response: cloneRunResponseSchema },
  libraryCloneDiscard: { name: 'library-clone:discard', request: idRequest, response: cloneDiscardResponseSchema },
} as const;
