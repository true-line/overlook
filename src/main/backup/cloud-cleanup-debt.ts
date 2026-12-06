import { canonicalJson } from '../../shared/library/edit-revision.js';
import { cloudVersion, nextCloudDevices, retainedCloudVersions } from './cloud-frontiers.js';
import type { CloudHead } from './cloud-publication.js';
import {
  CLOUD_RECEIPT_LIMIT,
  cloudVersionRefSchema,
  openCloudRecord,
  readCloudBytes,
  type CloudBundle,
  type CloudCleanupReceipt,
  type CloudVersionRef,
} from './cloud-sync-format.js';
import { ProviderError, type StorageProvider } from './provider.js';

export function cloudCleanupPath(version: CloudVersionRef, phase: CloudCleanupReceipt['phase']): string {
  const ref = cloudVersionRefSchema.parse(version);
  return `cloud-sync/collected/${phase}/${String(ref.generation)}-${ref.fingerprint}.ovgc`;
}
export function nextCloudCleanupDebt(
  parent: { readonly head: CloudHead; readonly bundle: CloudBundle } | null,
  writerId: string,
): CloudVersionRef[] {
  if (parent === null) return [];
  const kept = new Set([cloudVersion(parent.head), ...Object.values(nextCloudDevices(parent, writerId))].map((ref) => ref.fingerprint));
  const released = retainedCloudVersions(parent.head, parent.bundle).filter((ref) => !kept.has(ref.fingerprint));
  return [...new Map([...(parent.bundle.cleanupDebt ?? []), ...released].map((ref) => [ref.fingerprint, ref])).values()];
}
export async function readCloudCleanupReceipt(
  options: {
    readonly provider: StorageProvider;
    readonly libraryId: string;
    readonly accountId: string;
    readonly masterKey: () => Buffer;
  },
  version: CloudVersionRef,
  phase: CloudCleanupReceipt['phase'],
  signal?: AbortSignal,
): Promise<boolean> {
  let bytes: Buffer;
  try {
    bytes = await readCloudBytes(await options.provider.getStream(cloudCleanupPath(version, phase), signal), CLOUD_RECEIPT_LIMIT, signal);
  } catch (error) {
    if (error instanceof ProviderError && error.kind === 'not-found') return false;
    throw error;
  }
  const master = options.masterKey();
  try {
    const receipt = openCloudRecord(bytes, master, options.libraryId, 'cleanup');
    if (
      receipt.accountId !== options.accountId ||
      receipt.phase !== phase ||
      canonicalJson(receipt.retiredVersion) !== canonicalJson(version)
    )
      throw new ProviderError('Cloud collection receipt binding mismatch.', 'corrupt');
    return true;
  } finally {
    master.fill(0);
  }
}

/** A writer cannot silently lose collection debt. Dropping a released version
 * requires its authenticated final completion record, not a missing payload. */
export async function assertCloudCleanupDebt(
  bundle: CloudBundle,
  parent: { readonly head: CloudHead; readonly bundle: CloudBundle } | null,
  completed: (version: CloudVersionRef) => Promise<boolean>,
): Promise<void> {
  const expected = new Map(nextCloudCleanupDebt(parent, bundle.writerId).map((ref) => [ref.fingerprint, ref]));
  const actual = new Set<string>();
  for (const ref of bundle.cleanupDebt ?? []) {
    if (actual.has(ref.fingerprint) || canonicalJson(expected.get(ref.fingerprint) ?? null) !== canonicalJson(ref))
      throw new ProviderError('Cloud collection debt was replaced or invented.', 'corrupt');
    actual.add(ref.fingerprint);
  }
  for (const [fingerprint, version] of expected)
    if (!actual.has(fingerprint) && !(await completed(version)))
      throw new ProviderError('Cloud collection debt was dropped before completion.', 'corrupt');
}
