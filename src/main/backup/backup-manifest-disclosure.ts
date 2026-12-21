import { z } from 'zod';
import type { backupManifestV16Schema } from './backup-manifest.js';
import { scopedManifestSchema } from './backup-manifest-scoped.js';
import {
  disclosureConfigurationSchema,
  checkDisclosureLinks,
  retainDisclosureOverrides,
  type DisclosureConfiguration,
} from '../../shared/disclosure/configuration.js';
import type { BackupManifestV17 } from './backup-manifest-scoped.js';

/** Schema 18 adds recoverable policy without changing scoped custody. */
export function disclosureManifestSchema(previousSchema: typeof backupManifestV16Schema) {
  const scoped = scopedManifestSchema(previousSchema);
  return z
    .strictObject({
      ...scoped.shape,
      ...disclosureConfigurationSchema.shape,
      schema: z.literal(18),
    })
    .superRefine((manifest, ctx) => {
      const { disclosurePolicy, disclosureOverrides, ...previous } = manifest;
      const parsed = scoped.safeParse({ ...previous, schema: 17 });
      if (!parsed.success)
        ctx.addIssue({ code: 'custom', message: `schema-17 records are inconsistent: ${z.prettifyError(parsed.error)}` });
      const config = disclosureConfigurationSchema.safeParse({ disclosurePolicy, disclosureOverrides });
      if (!config.success)
        for (const issue of config.error.issues) ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
      checkDisclosureLinks(manifest, manifest, ctx);
    });
}
export type BackupManifestV18 = z.output<ReturnType<typeof disclosureManifestSchema>>;

export function buildDisclosureBackupManifest(
  previousSchema: typeof backupManifestV16Schema,
  base: BackupManifestV17,
  configuration: DisclosureConfiguration,
): BackupManifestV18 {
  return disclosureManifestSchema(previousSchema).parse({ ...base, ...retainDisclosureOverrides(configuration, base), schema: 18 });
}
