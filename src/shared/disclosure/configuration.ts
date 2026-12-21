import { z } from 'zod';
import { disclosureOverrideSchema, disclosureOverrideScopeSchema, disclosurePolicySchema, DISCLOSURE_FIELDS } from './policy.js';

export const disclosureScopedOverrideSchema = disclosureOverrideSchema.extend({
  scope: disclosureOverrideScopeSchema,
  scopeId: z.string().min(1),
});
export const disclosureConfigurationSchema = z
  .strictObject({
    disclosurePolicy: disclosurePolicySchema,
    disclosureOverrides: z.array(disclosureScopedOverrideSchema).readonly(),
  })
  .superRefine((value, ctx) => {
    const ids = new Set<string>();
    for (const [index, row] of value.disclosureOverrides.entries()) {
      const key = JSON.stringify([row.scope, row.scopeId, row.field]);
      if (ids.has(key)) ctx.addIssue({ code: 'custom', path: ['disclosureOverrides', index], message: 'duplicate disclosure override' });
      ids.add(key);
    }
  });
export type DisclosureConfiguration = z.output<typeof disclosureConfigurationSchema>;

/** Recovery cannot infer the source policy from a legacy manifest. */
export const LEGACY_RECOVERY_DISCLOSURE: DisclosureConfiguration = disclosureConfigurationSchema.parse({
  disclosurePolicy: { version: 1, fields: Object.fromEntries(DISCLOSURE_FIELDS.map((field) => [field, 'private'])) },
  disclosureOverrides: [],
});

export function orderedDisclosureConfiguration(config: DisclosureConfiguration): DisclosureConfiguration {
  const identity = (row: DisclosureConfiguration['disclosureOverrides'][number]): string =>
    JSON.stringify([row.scope, row.scopeId, row.field]);
  return {
    ...config,
    disclosureOverrides: [...config.disclosureOverrides].sort((a, b) =>
      identity(a) < identity(b) ? -1 : identity(a) > identity(b) ? 1 : 0,
    ),
  };
}

export interface DisclosureReferences {
  readonly photos: readonly { readonly id: string }[];
  readonly albums: readonly { readonly id: string }[];
  readonly folders?: readonly { readonly id: string }[];
  readonly smartAlbums?: readonly { readonly id: string }[];
  readonly protectedPhotos?: readonly { readonly id: string }[];
  readonly protectedAlbums?: readonly { readonly id: string }[];
  readonly scopedMetadata?: readonly { readonly kind: string; readonly objectId: string }[] | undefined;
}
export function retainDisclosureOverrides(config: DisclosureConfiguration, refs: DisclosureReferences): DisclosureConfiguration {
  const photos = new Set([...refs.photos, ...(refs.protectedPhotos ?? [])].map((row) => row.id));
  const collections = new Set(
    [...refs.albums, ...(refs.folders ?? []), ...(refs.smartAlbums ?? []), ...(refs.protectedAlbums ?? [])].map((row) => row.id),
  );
  for (const row of refs.scopedMetadata ?? []) if (row.kind === 'space') collections.add(row.objectId);
  return {
    ...config,
    disclosureOverrides: config.disclosureOverrides.filter((row) => (row.scope === 'photo' ? photos : collections).has(row.scopeId)),
  };
}
export function checkDisclosureLinks(config: DisclosureConfiguration, refs: DisclosureReferences, ctx: z.RefinementCtx): void {
  if (retainDisclosureOverrides(config, refs).disclosureOverrides.length !== config.disclosureOverrides.length)
    ctx.addIssue({ code: 'custom', path: ['disclosureOverrides'], message: 'disclosure override references an absent scope' });
}
