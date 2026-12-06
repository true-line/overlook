import { assertCloudPendingObjects } from './cloud-staging.js';
import { assertCloudCleanupDebt, readCloudCleanupReceipt } from './cloud-cleanup-debt.js';
import { randomBytes } from 'node:crypto';
import { assertCloudFrontiers, assertCloudObjectReferences } from './cloud-frontiers.js';
import type { CloudStagingEntry } from './cloud-object-store.js';
import type { CloudVersionRef } from './cloud-sync-format.js';
import { addAbortSignal, Readable } from 'node:stream';
import { z } from 'zod';

import { ProviderError, raceWithAbort, type StorageProvider } from './provider.js';
import {
  CLOUD_BUNDLE_LIMIT,
  CLOUD_RECEIPT_LIMIT,
  cloudDigest,
  cloudReceiptSchema,
  openCloudRecord,
  readCloudBytes,
  sealCloudRecord,
  type CloudBundle,
  type CloudPendingObject,
  type CloudReceipt,
} from './cloud-sync-format.js';

const BASE = 'cloud-sync/base.ovcr';
export function cloudSlot(generation: number): string {
  if (!Number.isSafeInteger(generation) || generation < 0) throw new Error('invalid cloud generation');
  return `cloud-sync/slots/${String(generation)}.ovcr`;
}
export interface CloudHead extends CloudReceipt {
  readonly fingerprint: string;
  readonly path: string;
}
export const cloudPublicationIntentSchema = z.strictObject({
  receipt: cloudReceiptSchema,
  source: z.string().regex(/^cloud-sync\/pending\/[a-f0-9]{32}\.ovcr$/u),
  target: z.string().regex(/^cloud-sync\/(?:base\.ovcr|slots\/(?:0|[1-9]\d*)\.ovcr)$/u),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
});
export type CloudPublicationIntent = z.output<typeof cloudPublicationIntentSchema>;

export class CloudHeadConflict extends Error {
  constructor(readonly current: CloudHead | null) {
    super('The cloud library changed. Review its changes before syncing.');
    this.name = 'CloudHeadConflict';
  }
}

/** Receipts are permanent fencing records. Payload retention must never free
 * a generation slot for a stale or late writer to claim again (ADR-0036). */
export class CloudPublication {
  constructor(
    private readonly options: {
      readonly provider: StorageProvider;
      readonly libraryId: string;
      readonly accountId: string;
      readonly masterKey: () => Buffer;
      readonly ownedStaging?: () => Readonly<Record<string, CloudStagingEntry>>;
      readonly pendingStaging?: () => readonly CloudPendingObject[];
      readonly checkpoint?: () => CloudVersionRef | null;
      /** Encrypted local journal: save before conditional publication, clear
       * only after the acknowledged slot is reconciled. */
      readonly loadIntent: () => CloudPublicationIntent | null;
      readonly saveIntent: (intent: CloudPublicationIntent | null) => void;
    },
  ) {}

  private async assertAccount(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const identity = await this.options.provider.accountIdentity(signal);
    signal?.throwIfAborted();
    if (identity.accountId !== this.options.accountId) throw new ProviderError('Cloud library account changed.', 'auth', 'provider', true);
  }

  private async readReceipt(path: string, expected?: number, signal?: AbortSignal): Promise<CloudHead | null> {
    let bytes: Buffer;
    try {
      bytes = await readCloudBytes(await this.options.provider.getStream(path, signal), CLOUD_RECEIPT_LIMIT, signal);
    } catch (error) {
      if (error instanceof ProviderError && error.kind === 'not-found') return null;
      throw error;
    }
    const master = this.options.masterKey();
    try {
      const record = openCloudRecord(bytes, master, this.options.libraryId, 'receipt');
      if (record.accountId !== this.options.accountId || (expected !== undefined && record.generation !== expected)) {
        throw new ProviderError('Cloud receipt binding mismatch.', 'corrupt');
      }
      return { ...record, fingerprint: cloudDigest(bytes), path };
    } finally {
      master.fill(0);
    }
  }

  async head(signal?: AbortSignal): Promise<CloudHead | null> {
    await this.assertAccount(signal);
    const base = await this.readReceipt(BASE, undefined, signal);
    if (base === null) {
      if (this.options.checkpoint?.() != null) throw new ProviderError('Acknowledged cloud receipts are missing.', 'corrupt');
      return null;
    }
    let low = base.generation;
    let step = 1;
    let high = low + step;
    // Exponential then binary probing bounds fresh-device discovery by log N,
    // not a listing of every permanent receipt in a long-lived library.
    for (let probes = 0; probes < 53; probes += 1) {
      if (!Number.isSafeInteger(high)) throw new ProviderError('Cloud generation exceeds supported range.', 'corrupt');
      const present = await this.readReceipt(cloudSlot(high), high, signal);
      if (present === null) break;
      low = high;
      step *= 2;
      high = base.generation + step;
    }
    while (high - low > 1) {
      const middle = low + Math.floor((high - low) / 2);
      if (await this.readReceipt(cloudSlot(middle), middle, signal)) low = middle;
      else high = middle;
    }
    if (low === base.generation) {
      this.assertCheckpoint(base);
      return base;
    }
    const head = await this.readReceipt(cloudSlot(low), low, signal);
    if (head === null) throw new ProviderError('Cloud head disappeared during discovery.', 'transient');
    const previous = low - 1 === base.generation ? base : await this.readReceipt(cloudSlot(low - 1), low - 1, signal);
    if (previous === null || head.parent !== previous.fingerprint) throw new ProviderError('Cloud receipt ancestry is invalid.', 'corrupt');
    this.assertCheckpoint(head);
    return head;
  }

  private assertCheckpoint(head: CloudHead): void {
    const checkpoint = this.options.checkpoint?.();
    if (
      checkpoint != null &&
      (head.generation < checkpoint.generation ||
        (head.generation === checkpoint.generation && head.fingerprint !== checkpoint.fingerprint))
    )
      throw new ProviderError('Cloud head predates or replaces an acknowledged version.', 'corrupt');
  }

  async version(ref: CloudVersionRef, signal?: AbortSignal): Promise<CloudHead> {
    await this.assertAccount(signal);
    let head = await this.readReceipt(cloudSlot(ref.generation), ref.generation, signal);
    if (head === null) head = await this.readReceipt(BASE, ref.generation, signal);
    if (head === null || head.fingerprint !== ref.fingerprint)
      throw new ProviderError('Retained cloud receipt is missing or changed.', 'corrupt');
    return head;
  }

  async bundle(head: CloudHead, signal?: AbortSignal): Promise<CloudBundle> {
    await this.assertAccount(signal);
    const bytes = await readCloudBytes(await this.options.provider.getStream(head.bundlePath, signal), CLOUD_BUNDLE_LIMIT, signal);
    if (cloudDigest(bytes) !== head.bundleSha256) throw new ProviderError('Cloud bundle fingerprint mismatch.', 'corrupt');
    const master = this.options.masterKey();
    try {
      const bundle = openCloudRecord(bytes, master, this.options.libraryId, 'bundle');
      if (bundle.accountId !== head.accountId || bundle.generation !== head.generation || bundle.parent !== head.parent)
        throw new ProviderError('Cloud bundle binding mismatch.', 'corrupt');
      return bundle;
    } finally {
      master.fill(0);
    }
  }

  private async put(path: string, bytes: Buffer, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const stream = Readable.from([bytes]);
    if (signal !== undefined) addAbortSignal(signal, stream);
    try {
      const put = this.options.provider.put(path, stream);
      await (signal === undefined ? put : raceWithAbort(put, signal));
      signal?.throwIfAborted();
      const verify = this.options.provider.verify(path);
      const found = await (signal === undefined ? verify : raceWithAbort(verify, signal));
      if (found.sha256 !== cloudDigest(bytes) || found.bytes !== bytes.length)
        throw new ProviderError('Cloud prepared object failed verification.', 'corrupt');
    } finally {
      stream.destroy();
    }
  }

  /** Caller supplies an internally consistent snapshot with verified object
   * references. No canonical head changes until the conditional slot claim. */
  async prepare(bundle: CloudBundle, parent: CloudHead | null, signal?: AbortSignal): Promise<CloudPublicationIntent> {
    await this.assertAccount(signal);
    if (this.options.loadIntent() !== null) throw new Error('Reconcile the pending cloud publication before preparing another version.');
    if (this.options.provider.copyIfAbsent === undefined)
      throw new ProviderError('Provider cannot conditionally publish a cloud library.', 'transient', 'provider', true);
    if (
      bundle.libraryId !== this.options.libraryId ||
      bundle.accountId !== this.options.accountId ||
      bundle.parent !== (parent?.fingerprint ?? null) ||
      (parent !== null && bundle.generation !== parent.generation + 1)
    )
      throw new ProviderError('Prepared cloud version has a stale parent.', 'corrupt');
    const previous = parent === null ? null : { head: parent, bundle: await this.bundle(parent, signal) };
    assertCloudFrontiers(bundle, previous);
    await assertCloudCleanupDebt(bundle, previous, (ref) => readCloudCleanupReceipt(this.options, ref, 'complete', signal));
    assertCloudObjectReferences(bundle.objects, previous?.bundle.objects ?? {}, this.options.ownedStaging?.() ?? {});
    const previousOwnRef = previous?.bundle.devices[bundle.writerId];
    const previousOwn =
      previous?.bundle.writerId === bundle.writerId
        ? previous.bundle
        : previousOwnRef === undefined
          ? null
          : await this.bundle(await this.version(previousOwnRef, signal), signal);
    await assertCloudPendingObjects(
      { ...this.options, admit: () => signal?.throwIfAborted() },
      bundle,
      previousOwn?.pendingObjects ?? [],
      this.options.pendingStaging?.() ?? [],
      signal,
    );
    const token = randomBytes(16).toString('hex');
    const bundlePath = `cloud-sync/bundles/${token}.ovcb`;
    const source = `cloud-sync/pending/${token}.ovcr`;
    const master = this.options.masterKey();
    let sealed: Buffer;
    let receiptBytes: Buffer;
    let receipt: CloudReceipt;
    try {
      sealed = sealCloudRecord(bundle, master, 'bundle');
      receipt = {
        schema: 1,
        libraryId: bundle.libraryId,
        accountId: bundle.accountId,
        generation: bundle.generation,
        parent: bundle.parent,
        bundlePath,
        bundleSha256: cloudDigest(sealed),
      };
      receiptBytes = sealCloudRecord(receipt, master, 'receipt');
    } finally {
      master.fill(0);
    }
    await this.put(bundlePath, sealed, signal);
    await this.put(source, receiptBytes, signal);
    const intent = {
      receipt,
      source,
      target: parent === null ? BASE : cloudSlot(bundle.generation),
      fingerprint: cloudDigest(receiptBytes),
    };
    this.options.saveIntent(intent);
    return intent;
  }

  async commit(input: CloudPublicationIntent, signal?: AbortSignal): Promise<CloudHead> {
    const intent = cloudPublicationIntentSchema.parse(input);
    await this.assertAccount(signal);
    const target = intent.receipt.parent === null ? BASE : cloudSlot(intent.receipt.generation);
    if (
      target !== intent.target ||
      intent.receipt.libraryId !== this.options.libraryId ||
      intent.receipt.accountId !== this.options.accountId
    )
      throw new ProviderError('Cloud publication intent binding mismatch.', 'corrupt');
    const existing = await this.readReceipt(target, intent.receipt.generation, signal);
    if (existing?.fingerprint === intent.fingerprint) {
      return existing;
    }
    if (existing !== null) throw new CloudHeadConflict(await this.head(signal));
    const current = await this.head(signal);
    if (
      (current?.fingerprint ?? null) !== intent.receipt.parent ||
      (current !== null && current.generation + 1 !== intent.receipt.generation)
    )
      throw new CloudHeadConflict(current);
    const prepared = await this.readReceipt(intent.source, intent.receipt.generation, signal);
    if (prepared?.fingerprint !== intent.fingerprint) throw new ProviderError('Prepared cloud receipt changed.', 'corrupt');
    const copy = this.options.provider.copyIfAbsent;
    if (copy === undefined) throw new ProviderError('Conditional cloud publication is unavailable.', 'transient', 'provider', true);
    // Save again before the atomic mutation. A lost acknowledgement keeps the
    // intent; replay reads this exact slot instead of advancing a generation.
    this.options.saveIntent(intent);
    const pending = copy.call(this.options.provider, intent.source, target, signal);
    await (signal === undefined ? pending : raceWithAbort(pending, signal));
    signal?.throwIfAborted();
    const winner = await this.readReceipt(target, intent.receipt.generation, signal);
    if (winner?.fingerprint !== intent.fingerprint) throw new CloudHeadConflict(await this.head(signal));
    // The caller acknowledges its base/frontier and clears this intent in
    // one local transaction. Confirmation alone must remain restartable.
    return winner;
  }
}
