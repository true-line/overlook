import { z } from 'zod';

import type { ChannelDefinition } from './channels.js';
import { disclosureFieldSchema } from '../disclosure/policy.js';

function channel<TRequest extends z.ZodType, TResponse extends z.ZodType>(
  name: string,
  request: TRequest,
  response: TResponse,
): ChannelDefinition<TRequest, TResponse> {
  return { name, request, response };
}

const unavailableReason = z.enum([
  'unsupported-platform',
  'unsigned-build',
  'native-unavailable',
  'disabled',
  'content-unavailable',
  'disclosure-withheld',
]);

const selection = {
  photoIds: z.array(z.string().min(1)).min(1).max(100),
  sourceAlbumId: z.string().min(1).nullable(),
};
const gesture = z.object({ screenX: z.number(), screenY: z.number(), time: z.number() }).strict();
export type NativeDragGesture = z.output<typeof gesture>;

export const nativeDragChannels = {
  nativeDragStatus: channel(
    'native-drag:status',
    z.object({}),
    z.object({ available: z.boolean(), reason: unavailableReason.nullable(), pointerDriven: z.literal(true).optional() }),
  ),
  nativeDragStart: channel(
    'native-drag:start',
    z
      .object({
        ...selection,
        gesture: gesture.optional(),
      })
      .strict(),
    z.object({
      started: z.boolean(),
      reason: unavailableReason.nullable(),
      withheld: z.array(disclosureFieldSchema).optional(),
    }),
  ),
} as const;

export const nativeDragSessionSchema = z.discriminatedUnion('phase', [
  z.object({ phase: z.literal('began'), token: z.uuid(), ...selection }),
  z.object({ phase: z.literal('ended'), token: z.uuid(), acceptedInsideWindow: z.boolean() }),
  z.object({ phase: z.literal('baked-exported'), fields: z.array(disclosureFieldSchema) }),
]);

export type NativeDragSessionEvent = z.output<typeof nativeDragSessionSchema>;
