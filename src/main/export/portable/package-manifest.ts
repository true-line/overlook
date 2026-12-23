import { z } from 'zod';

const asset = z.string().regex(/^a[1-9][0-9]{0,4}$/u);
const variant = z.string().regex(/^v[1-9][0-9]{0,4}$/u);
const revision = z.string().regex(/^r[1-9][0-9]{0,4}$/u);

const member = z
  .object({
    path: z.string().min(1).max(270),
    mediaType: z
      .string()
      .max(127)
      .regex(/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/u),
    bytes: z.number().int().nonnegative(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/u),
    asset,
    variant,
    revision: revision.nullable(),
    role: z.enum(['photo', 'source-companion', 'authored-xmp']),
  })
  .strict();

const loss = z.object({ variant, reason: z.enum(['unsupported-edit', 'preview-resolution']) }).strict();

const outcome = z
  .object({
    variant,
    subject: z.enum(['source', 'exported']),
    tier: z.enum(['verified', 'declared', 'detected', 'unknown']),
    outcome: z.enum(['valid', 'invalid', 'unverifiable']).optional(),
  })
  .strict();

export const portableManifest = z
  .object({
    version: z.literal(1),
    mode: z.enum(['baked', 'original-sidecars', 'original']),
    members: z.array(member).min(1).max(20_000),
    compatibilityLosses: z.array(loss).max(20_000),
    provenance: z.array(outcome).max(20_000),
  })
  .strict();

export type PortableManifest = z.output<typeof portableManifest>;
export type PortableManifestMember = z.output<typeof member>;

export function assertManifestRelationships(manifest: PortableManifest): void {
  const photos = new Map<string, PortableManifestMember>();
  for (const entry of manifest.members) {
    if (entry.role === 'photo') {
      if (photos.has(entry.variant)) throw new Error('Repeated package photo');
      photos.set(entry.variant, entry);
      continue;
    }
    const photo = photos.get(entry.variant);
    if (
      photo === undefined ||
      entry.asset !== photo.asset ||
      entry.revision !== photo.revision ||
      manifest.mode === 'original' ||
      (entry.role === 'source-companion' && manifest.mode !== 'original-sidecars')
    ) {
      throw new Error('Invalid package companion relationship');
    }
  }
  for (const record of manifest.compatibilityLosses) {
    if (!photos.has(record.variant)) throw new Error('Unknown package photo relationship');
  }
  const subject = manifest.mode === 'baked' ? 'source' : 'exported';
  for (const record of manifest.provenance) {
    if (record.subject !== subject || !photos.has(record.variant)) throw new Error('Invalid package provenance relationship');
  }
}
