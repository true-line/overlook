import { canonicalJson } from '../../shared/library/edit-revision.js';
import type { CloudValue } from '../../shared/backup/cloud-sync-merge.js';
import type { CloudHead } from './cloud-publication.js';
import { cloudVersion } from './cloud-frontiers.js';
import type { createCloudSyncStateStore } from './cloud-sync-state.js';

type Store = ReturnType<typeof createCloudSyncStateStore>;
/** One SQLCipher transaction is the local completion point. A crash before it
 * leaves the intent, complete prepared snapshot and staging ownership intact;
 * restart confirms the same immutable slot rather than publishing twice. */
export function acknowledgeCloudPublication(store: Store, head: CloudHead, contents: CloudValue, applyStorage?: () => void): void {
  store.transaction(() => {
    const state = store.load();
    const intent = state.intent;
    const plan = state.publicationPlan;
    if (
      intent === null ||
      plan === null ||
      intent.fingerprint !== head.fingerprint ||
      canonicalJson(plan.contents) !== canonicalJson(contents)
    )
      throw new Error('Cloud acknowledgement does not match its durable publication.');
    const objects = plan.objects;
    applyStorage?.();
    store.update((current) => ({
      ...current,
      base: { version: head.fingerprint, contents },
      observed: cloudVersion(head),
      objects,
      intent: null,
      publicationPlan: null,
      review: null,
    }));
    store.clearStaging(Object.values(objects).map((binding) => binding.path));
  });
}
