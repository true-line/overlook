import { randomBytes } from 'node:crypto';

import { canonicalJson } from '../../shared/library/edit-revision.js';
import { mergeCloudValues, type CloudChoice, type CloudValue } from '../../shared/backup/cloud-sync-merge.js';
import { cloudDigest } from './cloud-sync-format.js';
import type { CloudReview, CloudSyncState, createCloudSyncStateStore } from './cloud-sync-state.js';

type StateStore = ReturnType<typeof createCloudSyncStateStore>;
const fingerprint = (value: CloudValue): string => cloudDigest(Buffer.from(canonicalJson(value)));

export class StaleCloudReview extends Error {
  constructor() {
    super('The library changed. Refresh cloud conflicts before choosing a version.');
    this.name = 'StaleCloudReview';
  }
}

/** Main owns both snapshots and the apply transaction. Renderer choices have
 * no authority after the local state, remote head or authorization changes. */
export class CloudReconciler {
  constructor(
    private readonly options: {
      readonly store: StateStore;
      readonly epoch: () => number;
      readonly session: () => string;
      readonly admit: () => void;
      readonly snapshot: () => CloudValue;
      readonly apply: (contents: CloudValue) => void;
    },
  ) {}

  analyze(remoteVersion: string, cloud: CloudValue, mergeBase?: CloudValue): CloudReview {
    this.options.admit();
    const state = this.options.store.load();
    const local = this.options.snapshot();
    const localDigest = fingerprint(local);
    const epoch = this.options.epoch();
    const current = state.review;
    if (
      current !== null &&
      current.epoch === epoch &&
      current.session === this.options.session() &&
      current.remoteVersion === remoteVersion &&
      current.localDigest === localDigest &&
      fingerprint(current.cloud) === fingerprint(cloud) &&
      canonicalJson(current.mergeBase ?? null) === canonicalJson(mergeBase ?? null)
    )
      return current;
    const result = mergeCloudValues(mergeBase ?? state.base?.contents ?? {}, local, cloud);
    const review = {
      id: randomBytes(16).toString('hex'),
      epoch,
      session: this.options.session(),
      localDigest,
      remoteVersion,
      cloud,
      ...(mergeBase === undefined ? {} : { mergeBase }),
      conflicts: [...result.conflicts],
    };
    this.options.store.update((value) => ({ ...value, review }));
    return review;
  }

  /** Caller re-reads the remote head before entering this synchronous seam.
   * Another writer can still win afterwards; conditional publication fences it. */
  decide(
    id: string,
    remoteVersion: string,
    choices: Readonly<Record<string, CloudChoice>>,
  ): { readonly applied: boolean; readonly unresolved: number } {
    return this.options.store.transaction(() => {
      this.options.admit();
      const state = this.options.store.load();
      const review = state.review;
      const local = this.options.snapshot();
      if (
        review === null ||
        review.id !== id ||
        review.epoch !== this.options.epoch() ||
        review.session !== this.options.session() ||
        review.remoteVersion !== remoteVersion ||
        review.localDigest !== fingerprint(local)
      )
        throw new StaleCloudReview();
      const result = mergeCloudValues(review.mergeBase ?? state.base?.contents ?? {}, local, review.cloud, choices);
      if (result.unresolved.length > 0) return { applied: false, unresolved: result.unresolved.length };
      this.options.apply(result.merged);
      this.options.store.recordDecision(review.id, choices);
      this.options.store.update((current) => ({
        ...current,
        base: review.mergeBase === undefined ? { version: remoteVersion, contents: review.cloud } : current.base,
        review: null,
      }));
      return { applied: true, unresolved: 0 };
    });
  }

  acknowledge(version: string, contents: CloudValue): void {
    this.options.admit();
    this.options.store.update((current: CloudSyncState) => ({ ...current, base: { version, contents }, review: null }));
  }
}
