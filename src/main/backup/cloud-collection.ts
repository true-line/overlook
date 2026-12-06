import { setImmediate } from 'node:timers/promises';
import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';
import { queryGet, run } from '../db/sql.js';
import { retainedCloudVersions } from './cloud-frontiers.js';
import type { CloudPublication, CloudHead } from './cloud-publication.js';
import { cloudCleanupPath, readCloudCleanupReceipt } from './cloud-cleanup-debt.js';
import { publishCloudProof, readCloudStagingReceipt, recordCloudStagingRemoval, type CloudReceiptAccess } from './cloud-staging.js';
import { sealCloudRecord, type CloudBundle, type CloudVersionRef } from './cloud-sync-format.js';
import type { createCloudSyncStateStore } from './cloud-sync-state.js';
import { ProviderError, raceWithAbort } from './provider.js';

type Store = ReturnType<typeof createCloudSyncStateStore>;
/** Permanent receipts fence old claims. Only payloads released from every
 * retained device frontier are collected; uncertain staging stays reserved. */
export class CloudCollection {
  constructor(
    private readonly options: CloudReceiptAccess & {
      readonly db: BetterSqlite3.Database;
      readonly store: Store;
      readonly publication: CloudPublication;
    },
  ) {}
  async filterDebt(versions: readonly CloudVersionRef[], signal: AbortSignal): Promise<CloudVersionRef[]> {
    const pending: CloudVersionRef[] = [];
    for (const version of versions) if (!(await readCloudCleanupReceipt(this.options, version, 'complete', signal))) pending.push(version);
    return pending;
  }
  private async current(signal: AbortSignal): Promise<{ head: CloudHead; bundle: CloudBundle }> {
    const head = await this.options.publication.head(signal);
    if (head === null) throw new ProviderError('Cloud removal waits for the first committed sync.', 'transient', 'object', true);
    return { head, bundle: await this.options.publication.bundle(head, signal) };
  }
  private async kept(
    current: { head: CloudHead; bundle: CloudBundle },
    signal: AbortSignal,
  ): Promise<{ paths: Set<string>; logical: Set<string> }> {
    const paths = new Set<string>();
    const logical = new Set<string>();
    for (const ref of retainedCloudVersions(current.head, current.bundle)) {
      this.options.admit();
      signal.throwIfAborted();
      const bundle =
        ref.fingerprint === current.head.fingerprint
          ? current.bundle
          : await this.options.publication.bundle(await this.options.publication.version(ref, signal), signal);
      let count = 0;
      for (const [key, binding] of Object.entries(bundle.objects)) {
        paths.add(binding.path);
        logical.add(key);
        if (++count % 2048 === 0) {
          await setImmediate();
          signal.throwIfAborted();
        }
      }
      for (const pending of bundle.pendingObjects ?? []) {
        if (
          (await readCloudStagingReceipt(this.options, bundle.writerId, pending, 'removed', signal)) ||
          (await readCloudStagingReceipt(this.options, bundle.writerId, pending, 'not-started', signal))
        )
          continue;
        paths.add(pending.path);
        logical.add(pending.logical);
      }
    }
    return { paths, logical };
  }
  private async removePath(path: string, signal: AbortSignal): Promise<void> {
    this.options.admit();
    signal.throwIfAborted();
    await raceWithAbort(this.options.provider.delete(path), signal);
    this.options.admit();
    signal.throwIfAborted();
    try {
      await this.options.provider.probe(path, signal);
    } catch (error) {
      if (error instanceof ProviderError && error.kind === 'not-found') return;
      throw error;
    }
    throw new ProviderError('Cloud cleanup did not remove its object.', 'transient', 'object');
  }
  private async proof(version: CloudVersionRef, phase: 'objects' | 'complete', signal: AbortSignal): Promise<void> {
    this.options.admit();
    const master = this.options.masterKey();
    let bytes: Buffer;
    try {
      bytes = sealCloudRecord(
        { schema: 1, libraryId: this.options.libraryId, accountId: this.options.accountId, retiredVersion: version, phase },
        master,
        'cleanup',
      );
    } finally {
      master.fill(0);
    }
    await publishCloudProof(this.options, cloudCleanupPath(version, phase), bytes, signal);
    if (!(await readCloudCleanupReceipt(this.options, version, phase, signal)))
      throw new ProviderError('Cloud cleanup completion is missing.', 'corrupt');
  }
  async collect(signal: AbortSignal, budget = 64): Promise<void> {
    this.options.admit();
    signal.throwIfAborted();
    if (this.options.store.load().intent !== null) return; // Preserve uncertain claims until their immutable slot is reconciled.
    const current = await this.current(signal);
    const kept = await this.kept(current, signal);
    for (const version of current.bundle.cleanupDebt ?? []) {
      signal.throwIfAborted();
      this.options.admit();
      if (budget <= 0) return;
      if (retainedCloudVersions(current.head, current.bundle).some((ref) => ref.fingerprint === version.fingerprint))
        throw new ProviderError('Cloud cleanup debt includes a retained version.', 'corrupt');
      if (await readCloudCleanupReceipt(this.options, version, 'complete', signal)) continue;
      const receipt = await this.options.publication.version(version, signal);
      if (!(await readCloudCleanupReceipt(this.options, version, 'objects', signal))) {
        const retired = await this.options.publication.bundle(receipt, signal);
        const after =
          queryGet<{ after: string | null }>(
            this.options.db,
            'SELECT after_key AS after FROM cloud_sync_collection WHERE account_id = ? AND fingerprint = ?',
            this.options.accountId,
            version.fingerprint,
          )?.after ?? null;
        const eligible: Array<[string, string]> = [];
        let inspected = 0;
        for (const [logical, binding] of Object.entries(retired.objects)) {
          if (!kept.paths.has(binding.path) && (after === null || logical > after)) eligible.push([logical, binding.path]);
          if (++inspected % 2048 === 0) {
            await setImmediate();
            signal.throwIfAborted();
          }
        }
        eligible.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        for (const [logical, path] of eligible) {
          if (budget-- <= 0) return;
          await this.removePath(path, signal);
          this.options.admit();
          signal.throwIfAborted();
          run(
            this.options.db,
            `INSERT INTO cloud_sync_collection (account_id, fingerprint, after_key) VALUES (?, ?, ?)
            ON CONFLICT(account_id, fingerprint) DO UPDATE SET after_key = excluded.after_key`,
            this.options.accountId,
            version.fingerprint,
            logical,
          );
        }
        await this.proof(version, 'objects', signal);
      }
      // Phase one survives payload deletion and process exit. Another device
      // can complete this phase without downloading an already removed bundle.
      await this.removePath(receipt.bundlePath, signal);
      const token = /^cloud-sync\/bundles\/([a-f0-9]{32})\.ovcb$/u.exec(receipt.bundlePath)?.[1];
      if (token === undefined) throw new ProviderError('Invalid collected cloud payload path.', 'corrupt');
      await this.removePath(`cloud-sync/pending/${token}.ovcr`, signal);
      await this.proof(version, 'complete', signal);
      run(
        this.options.db,
        'DELETE FROM cloud_sync_collection WHERE account_id = ? AND fingerprint = ?',
        this.options.accountId,
        version.fingerprint,
      );
    }
  }
  /** Serialize with publication in CloudSyncRuntime. Retiring ownership is
   * durable before deletion, so a future candidate must upload a fresh path. */
  async retireUnused(used: ReadonlySet<string>, signal: AbortSignal, budget = 64): Promise<void> {
    const state = this.options.store.load();
    if (state.intent !== null) return;
    for (const row of this.options.store.stageRows()) {
      signal.throwIfAborted();
      this.options.admit();
      if (used.has(row.path) || !row.settled) continue;
      if (budget-- <= 0) return;
      this.options.store.retireStage(row.logical, row.path);
      await this.removePath(row.path, signal);
      await recordCloudStagingRemoval(this.options, state.writerId, row, signal);
      this.options.store.clearStaging([row.path]);
    }
  }
  async remove(logical: string, signal: AbortSignal): Promise<void> {
    if (this.options.store.load().intent !== null)
      throw new ProviderError('Cloud removal waits for publication reconciliation.', 'transient', 'object', true);
    await this.collect(signal);
    const current = await this.current(signal);
    const kept = await this.kept(current, signal);
    if (kept.logical.has(logical))
      throw new ProviderError('Cloud removal is pending while a device retains this object.', 'transient', 'object', true);
    if (current.bundle.legacy != null)
      throw new ProviderError('Cloud removal is pending while the legacy source remains retained.', 'transient', 'object', true);
    const owned = this.options.store.stageRows().filter((row) => row.logical === logical);
    if (owned.some((row) => !row.settled))
      throw new ProviderError('Cloud removal is pending for an upload with an unknown outcome.', 'transient', 'object', true);
    await this.retireUnused(
      new Set(
        owned.length === 0
          ? []
          : this.options.store
              .stageRows()
              .filter((row) => row.logical !== logical)
              .map((row) => row.path),
      ),
      signal,
    );
    if (this.options.store.stageRows().some((row) => row.logical === logical))
      throw new ProviderError('Cloud removal is pending while staged copies are collected.', 'transient', 'object', true);
    // No canonical or retained payload promises this logical object; all
    // released references have authenticated completion evidence before success.
    const outstanding = await this.filterDebt(current.bundle.cleanupDebt ?? [], signal);
    if (outstanding.length > 0)
      throw new ProviderError('Cloud removal is pending while released versions are collected.', 'transient', 'object', true);
  }
}
