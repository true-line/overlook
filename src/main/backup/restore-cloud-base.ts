import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';
import type { RestoreCandidate, RestoreDiscovery } from './restore-discovery.js';
import { cloudCompatibleManifest } from './cloud-bundle-catalog.js';
import { projectCloudCatalog } from './cloud-catalog.js';
import { createCloudSyncStateStore } from './cloud-sync-state.js';

/** A restored device gets a new writer identity and the exact verified common
 * base, never the source device's pending operations or nonce allocation. */
export async function recordRestoredCloudBase(
  db: BetterSqlite3.Database,
  candidate: RestoreCandidate,
  discovery: RestoreDiscovery,
): Promise<void> {
  if (candidate.manifest.schema !== 15 && candidate.manifest.schema !== 16) return;
  const cloud = candidate.context?.cloud;
  const identity = await discovery.provider.accountIdentity();
  const store = createCloudSyncStateStore(db, candidate.manifest.libraryId, identity.accountId);
  const version = cloud?.head.fingerprint ?? candidate.sealedSha256;
  store.update((state) => ({
    ...state,
    base: { version, contents: projectCloudCatalog(cloudCompatibleManifest(candidate.manifest)) },
    observed: cloud === undefined ? null : { generation: cloud.head.generation, fingerprint: cloud.head.fingerprint },
    objects: cloud?.bundle.objects ?? {},
  }));
}
