import { z } from 'zod';
import type { ChannelDefinition } from './channels.js';

function channel<Request extends z.ZodType, Response extends z.ZodType>(
  name: string,
  request: Request,
  response: Response,
): ChannelDefinition<Request, Response> {
  return { name, request, response };
}

export const portableProtection = z.enum(['password', 'generated']);
const password = z.string().max(1024);
const id = z.string().regex(/^[a-f0-9]{64}$/u);

export const portablePasswordConfirmation = z.strictObject({ password, confirmation: password });
const openCredential = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('password'), password }),
  z.strictObject({ kind: z.literal('file'), password }),
  z.strictObject({ kind: z.literal('remembered'), id }),
]);

export const portableChannels = {
  portableKeys: channel(
    'portable:list-keys',
    z.strictObject({}),
    z.object({
      available: z.boolean(),
      keys: z.array(z.object({ id, label: z.string() })).readonly(),
    }),
  ),
  portableRemember: channel(
    'portable:remember-key',
    z.strictObject({ password, label: z.string().trim().min(1).max(80) }),
    z.object({ remembered: z.boolean() }),
  ),
  portableForget: channel('portable:forget-key', z.strictObject({ id }), z.object({ removed: z.boolean() })),
  portableOpen: channel(
    'portable:open-package',
    z.strictObject({ credential: openCredential, extract: z.boolean() }),
    z.object({ verified: z.boolean(), path: z.string().nullable(), problem: z.literal('insufficient-space').optional() }),
  ),
  portableCancel: channel('portable:cancel', z.strictObject({}), z.object({})),
};

export type PortableProtection = z.output<typeof portableProtection>;
export type PortablePasswordConfirmation = z.output<typeof portablePasswordConfirmation>;
export type PortableOpenCredential = z.output<typeof openCredential>;
