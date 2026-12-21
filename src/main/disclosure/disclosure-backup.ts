import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';
import { isDeepStrictEqual } from 'node:util';
import {
  disclosureConfigurationSchema,
  LEGACY_RECOVERY_DISCLOSURE,
  orderedDisclosureConfiguration,
  type DisclosureConfiguration,
} from '../../shared/disclosure/configuration.js';
import { queryAll, queryGet, run } from '../db/sql.js';
import { DisclosureRepository } from './disclosure-repository.js';

/** Capture both tables in one synchronous snapshot. Invalid stored policy must
 * stop publication rather than publish a wider default. */
export function disclosureBackupSnapshot(db: BetterSqlite3.Database): DisclosureConfiguration {
  return db.transaction(() => {
    const policy = queryGet<{ version: number; fields: string }>(db, 'SELECT version, fields FROM disclosure_policy WHERE id = 1');
    if (policy === undefined) throw new Error('Disclosure policy is missing.');
    return orderedDisclosureConfiguration(
      disclosureConfigurationSchema.parse({
        disclosurePolicy: { version: policy.version, fields: JSON.parse(policy.fields) as unknown },
        disclosureOverrides: queryAll<{ scope: string; scopeId: string; field: string; class: string; widened: number }>(
          db,
          'SELECT scope, scope_id AS scopeId, field, class, widened FROM disclosure_overrides ORDER BY scope, scope_id, field',
        ).map((row) => ({ ...row, widened: row.widened === 1 })),
      }),
    );
  })();
}

/** Called before restore activation or inside the cloud reconciler transaction.
 * All writes share the planner's process-local consent revision. */
export function restoreDisclosureConfiguration(
  db: BetterSqlite3.Database,
  manifest: { readonly disclosurePolicy?: unknown; readonly disclosureOverrides?: unknown },
  legacyRecovery = false,
): void {
  if (manifest.disclosurePolicy === undefined && !legacyRecovery) return;
  const configuration = orderedDisclosureConfiguration(
    manifest.disclosurePolicy === undefined
      ? LEGACY_RECOVERY_DISCLOSURE
      : disclosureConfigurationSchema.parse({
          disclosurePolicy: manifest.disclosurePolicy,
          disclosureOverrides: manifest.disclosureOverrides,
        }),
  );
  db.transaction(() => {
    if (isDeepStrictEqual(disclosureBackupSnapshot(db), configuration)) return;
    const repo = new DisclosureRepository(db);
    repo.writePolicy(configuration.disclosurePolicy);
    run(db, 'DELETE FROM disclosure_overrides');
    for (const row of configuration.disclosureOverrides) repo.setOverride(row.scope, row.scopeId, row.field, row.class, row.widened);
    if (!isDeepStrictEqual(disclosureBackupSnapshot(db), configuration))
      throw new Error('Rebuilt disclosure policy does not match the manifest.');
  })();
}
