import { nextCloudCleanupDebt } from './cloud-cleanup-debt.js';
import { randomBytes } from 'node:crypto';
import { canonicalJson } from '../../shared/library/edit-revision.js';
import { mergeCloudValues, type CloudChoice, type CloudValue } from '../../shared/backup/cloud-sync-merge.js';
import { acknowledgeCloudPublication } from './cloud-acknowledgement.js';
import { nextCloudDevices } from './cloud-frontiers.js';
import { CloudHeadConflict, type CloudPublication, type CloudHead } from './cloud-publication.js';
import { CloudReconciler, StaleCloudReview } from './cloud-reconciler.js';
import type { CloudReview, createCloudSyncStateStore } from './cloud-sync-state.js';
import type { CloudBundle } from './cloud-sync-format.js';
import type { CloudObjectStore } from './cloud-object-store.js';
import type { CloudBackupManifest } from './cloud-manifest.js';

export interface CloudRemoteCatalog {
  readonly head: CloudHead;
  readonly bundle: CloudBundle;
  readonly contents: CloudValue;
  readonly manifest: CloudBackupManifest;
}
type Store = ReturnType<typeof createCloudSyncStateStore>;
export interface CloudSyncCoordinatorOptions {
  readonly store: Store;
  readonly publication: CloudPublication;
  readonly objects: CloudObjectStore;
  readonly admit: () => void;
  readonly pendingObjects?: (objects: CloudBundle['objects'], signal: AbortSignal) => Promise<NonNullable<CloudBundle['pendingObjects']>>;
  readonly filterCleanupDebt?: (
    versions: NonNullable<CloudBundle['cleanupDebt']>,
    signal: AbortSignal,
  ) => Promise<NonNullable<CloudBundle['cleanupDebt']>>;
  readonly acknowledgeStorage: (objects: CloudBundle['objects']) => void;
  readonly epoch: () => number;
  readonly snapshot: () => CloudValue;
  readonly emptyManifest: () => CloudBackupManifest;
  readonly legacy: (signal: AbortSignal) => Promise<CloudRemoteCatalog | null>;
  readonly legacyUnchanged: (remote: CloudRemoteCatalog, signal: AbortSignal) => Promise<boolean>;
  readonly receive: (head: CloudHead, bundle: CloudBundle, signal: AbortSignal) => Promise<CloudRemoteCatalog>;
  /** Performs only verified, no-replace ciphertext materialization. Returns
   * the synchronous catalog apply, which runs inside the bound review tx. */
  readonly prepareApply: (
    merged: CloudValue,
    remote: CloudRemoteCatalog,
    signal: AbortSignal,
  ) => Promise<{ readonly apply: () => void; readonly committed: () => void | Promise<void> }>;
  readonly review: (review: CloudReview, signal: AbortSignal) => Promise<Readonly<Record<string, CloudChoice>> | null>;
  readonly seal: (
    manifest: CloudBackupManifest,
    objects: CloudBundle['objects'],
    parent: CloudRemoteCatalog | null,
    signal: AbortSignal,
  ) => Promise<
    Pick<CloudBundle, 'bootstrap' | 'manifest' | 'objects'> & { readonly contents: CloudValue; readonly compiled: CloudBackupManifest }
  >;
}

/** Orchestrates versions, admission and durable decisions. All IO completes
 * before a synchronous, freshness-checked catalog transaction. The immutable
 * slot is the only cross-device publication decision. */
export class CloudSyncCoordinator {
  private readonly session = randomBytes(16).toString('hex');
  private parent: CloudRemoteCatalog | null = null;
  private apply: (() => void) | undefined;
  private readonly reconciler: CloudReconciler;
  constructor(private readonly options: CloudSyncCoordinatorOptions) {
    this.reconciler = new CloudReconciler({
      store: options.store,
      epoch: options.epoch,
      session: () => this.session,
      admit: options.admit,
      snapshot: options.snapshot,
      apply: () => {
        if (this.apply === undefined) throw new Error('Cloud apply was not prepared.');
        this.apply();
      },
    });
  }
  private async reconcileIntent(signal: AbortSignal): Promise<void> {
    const state = this.options.store.load();
    if (state.intent === null) return;
    try {
      const head = await this.options.publication.commit(state.intent, signal);
      signal.throwIfAborted();
      this.options.admit();
      if (state.publicationPlan === null) throw new Error('Cloud publication has no durable prepared catalog.');
      acknowledgeCloudPublication(this.options.store, head, state.publicationPlan.contents, () =>
        this.options.acknowledgeStorage(state.publicationPlan?.objects ?? {}),
      );
      this.options.objects.replace(this.options.store.load().objects);
    } catch (error) {
      if (!(error instanceof CloudHeadConflict)) throw error;
      signal.throwIfAborted();
      this.options.admit();
      // A confirmed other winner makes this exact candidate unpublishable.
      // Keep its evidence privately before clearing only the losing intent.
      this.options.store.rejectIntent();
    }
  }
  async beforeRun(interactive: boolean, signal: AbortSignal): Promise<'ready' | 'conflict'> {
    signal.throwIfAborted();
    this.options.admit();
    await this.reconcileIntent(signal);
    const head = await this.options.publication.head(signal);
    const remote =
      head === null
        ? await this.options.legacy(signal)
        : await this.options.receive(head, await this.options.publication.bundle(head, signal), signal);
    if (remote === null) {
      this.parent = await this.publishVersion(this.options.emptyManifest(), {}, null, signal);
      return 'ready';
    }
    if ((await this.reconcileCatalog(remote, interactive, signal, head, head === null)) !== 'ready') return 'conflict';
    if (head === null) {
      // Fence the complete legacy recovery version before publishing local
      // edits. Its matching keys/manifest and copied originals stay usable
      // as fallback even if the first subsequent local publication fails.
      const objects = remote.bundle.objects;
      const adoptedBundle = { ...remote.bundle, pendingObjects: (await this.options.pendingObjects?.(objects, signal)) ?? [] };
      this.options.store.update((value) => ({ ...value, publicationPlan: { contents: remote.contents, objects } }));
      const intent = await this.options.publication.prepare(adoptedBundle, null, signal);
      const adopted = await this.options.publication.commit(intent, signal);
      signal.throwIfAborted();
      this.options.admit();
      acknowledgeCloudPublication(this.options.store, adopted, remote.contents, () => this.options.acknowledgeStorage(objects));
      this.parent = { ...remote, bundle: adoptedBundle, head: adopted };
    } else {
      this.parent = remote;
      const writer = this.options.store.load().writerId;
      if (remote.bundle.writerId !== writer && remote.bundle.devices[writer] === undefined)
        this.parent = await this.publishVersion(remote.manifest, remote.bundle.objects, remote, signal);
    }
    if (head !== null && this.parent?.bundle.legacy != null && !(await this.options.legacyUnchanged(this.parent, signal))) {
      const legacy = await this.options.legacy(signal);
      if (legacy === null) throw new Error('The legacy cloud recovery source disappeared.');
      if ((await this.reconcileCatalog(legacy, interactive, signal, this.parent.head, true, {})) !== 'ready') return 'conflict';
      // The new publication binds the reviewed legacy input, while its CAS
      // parent and common base remain the actual committed cloud version.
      this.parent = { ...this.parent, bundle: { ...this.parent.bundle, legacy: legacy.bundle.legacy } };
    }
    return 'ready';
  }
  private async reconcileCatalog(
    remote: CloudRemoteCatalog,
    interactive: boolean,
    signal: AbortSignal,
    expectedHead: CloudHead | null,
    legacySource: boolean,
    mergeBase?: CloudValue,
  ): Promise<'ready' | 'conflict'> {
    this.options.admit();
    signal.throwIfAborted();
    const review = this.reconciler.analyze(remote.head.fingerprint, remote.contents, mergeBase);
    let choices: Readonly<Record<string, CloudChoice>> = {};
    if (review.conflicts.length > 0 || this.options.store.load().base === null || mergeBase !== undefined) {
      if (!interactive) return 'conflict';
      const decision = await this.options.review(review, signal);
      if (decision === null) return 'conflict';
      choices = decision;
    }
    const state = this.options.store.load();
    const merged = mergeCloudValues(mergeBase ?? state.base?.contents ?? {}, this.options.snapshot(), remote.contents, choices);
    if (merged.unresolved.length > 0) return 'conflict';
    const prepared = await this.options.prepareApply(merged.merged, remote, signal);
    this.apply = prepared.apply;
    try {
      const current = await this.options.publication.head(signal);
      if (
        (current?.fingerprint ?? null) !== (expectedHead?.fingerprint ?? null) ||
        (legacySource && !(await this.options.legacyUnchanged(remote, signal)))
      )
        throw new StaleCloudReview();
      signal.throwIfAborted();
      this.options.admit();
      if (!this.reconciler.decide(review.id, remote.head.fingerprint, choices).applied) return 'conflict';
      await prepared.committed();
      signal.throwIfAborted();
      this.options.admit();
      return 'ready';
    } finally {
      this.apply = undefined;
    }
  }
  async publish(manifest: CloudBackupManifest, signal: AbortSignal): Promise<void> {
    this.parent = await this.publishVersion(manifest, this.options.objects.snapshot(), this.parent, signal);
  }
  private async publishVersion(
    manifest: CloudBackupManifest,
    objects: CloudBundle['objects'],
    parent: CloudRemoteCatalog | null,
    signal: AbortSignal,
  ): Promise<CloudRemoteCatalog> {
    signal.throwIfAborted();
    this.options.admit();
    const state = this.options.store.load();
    const current = await this.options.publication.head(signal);
    if ((current?.fingerprint ?? null) !== (parent?.head.fingerprint ?? null)) throw new CloudHeadConflict(current);
    const { contents, compiled, ...sealed } = await this.options.seal(manifest, objects, parent, signal);
    const generation = (parent?.head.generation ?? 0) + 1;
    const bundle: CloudBundle = {
      schema: 1,
      libraryId: state.libraryId,
      accountId: state.accountId,
      generation,
      parent: parent?.head.fingerprint ?? null,
      writerId: state.writerId,
      devices: nextCloudDevices(parent, state.writerId),
      cleanupDebt:
        this.options.filterCleanupDebt === undefined
          ? nextCloudCleanupDebt(parent, state.writerId)
          : await this.options.filterCleanupDebt(nextCloudCleanupDebt(parent, state.writerId), signal),
      legacy: parent?.bundle.legacy ?? null,
      pendingObjects: (await this.options.pendingObjects?.(sealed.objects, signal)) ?? [],
      ...sealed,
    };
    // The exact semantic catalog compiled into the bundle is the new base;
    // later local edits remain pending, rather than being acknowledged away.
    this.options.store.update((value) => ({ ...value, publicationPlan: { contents, objects: sealed.objects } }));
    const intent = await this.options.publication.prepare(bundle, parent?.head ?? null, signal);
    const head = await this.options.publication.commit(intent, signal);
    signal.throwIfAborted();
    this.options.admit();
    acknowledgeCloudPublication(this.options.store, head, contents, () => this.options.acknowledgeStorage(sealed.objects));
    if (canonicalJson(sealed.objects) !== canonicalJson(this.options.objects.snapshot())) this.options.objects.replace(sealed.objects);
    return { head, bundle, contents, manifest: compiled };
  }
}
