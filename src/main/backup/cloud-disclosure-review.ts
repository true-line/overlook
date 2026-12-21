import { disclosureConfigurationSchema } from '../../shared/disclosure/configuration.js';
import { DISCLOSURE_FIELDS } from '../../shared/disclosure/policy.js';
import type { CloudConflict } from '../../shared/backup/cloud-sync-merge.js';

/** Native review shows changed classifications, never a truncated configuration
 * prefix. Every page must be visited before choosing one complete version. */
export function disclosureConflictPages(conflict: CloudConflict): readonly string[] {
  const local = disclosureConfigurationSchema.parse(conflict.local);
  const cloud = disclosureConfigurationSchema.parse(conflict.cloud);
  const lines: string[] = [];
  for (const field of DISCLOSURE_FIELDS) {
    const left = local.disclosurePolicy.fields[field],
      right = cloud.disclosurePolicy.fields[field];
    if (left !== right) lines.push(`Library ${field}: this device ${left}; cloud ${right}`);
  }
  type Override = (typeof local.disclosureOverrides)[number];
  const key = (row: Override): string => JSON.stringify([row.scope, row.scopeId, row.field]);
  const left = new Map(local.disclosureOverrides.map((row) => [key(row), row]));
  const right = new Map(cloud.disclosureOverrides.map((row) => [key(row), row]));
  const describe = (row: Override | undefined): string =>
    row === undefined ? 'inherit' : `${row.class} (explicit widening: ${row.widened ? 'yes' : 'no'})`;
  for (const id of [...new Set([...left.keys(), ...right.keys()])].sort()) {
    const l = describe(left.get(id)),
      r = describe(right.get(id));
    if (l !== r) lines.push(`${id}: this device ${l}; cloud ${r}`);
  }
  const text = lines.join('\n') || 'Both versions have the same disclosure classifications.';
  // Bound each native dialog, including unusually long stable identifiers.
  return text.match(/[\s\S]{1,4000}/gu) ?? [];
}
