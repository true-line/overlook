import { existsSync } from 'node:fs';
import { mkdir, realpath, rename, rm, statfs, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { SafeStorageLike } from '../crypto/keystore.js';
import { queryGet } from '../db/sql.js';
import { syncDirectoryEntry, syncFileData } from '../filesystem/durability.js';
import { ulid } from '../import/ulid.js';
import { hasAppLockDiskEvidence } from '../crypto/app-lock-credentials.js';
import { libraryDisplayNameSchema, type LibraryEntry } from '../../shared/library/registry.js';
import { CLONE_PENDING_MARKER, clonePackagePath, ownsClonePackage, type CloneJournal, type CloneJournalStore } from './clone-journal.js';
import {
  CLONE_STAGED_CATALOG,
  assertOrdinaryCloneSource,
  stageOrdinaryLibraryClone,
  verifyClonePackage,
  type OrdinaryCloneStagingOptions,
} from './clone-staging.js';
import { writeLibraryDocumentSummary } from './library-document-summary.js';
import { readStoredLibraryId, writeLibraryId } from './library-id.js';
import type { LibraryRegistry } from './library-registry.js';
import { classifyVolume } from './volume-info.js';

export type CloneSource = OrdinaryCloneStagingOptions['source'];
type CloneProgress = OrdinaryCloneStagingOptions['progress'];

interface CloneEngineOptions {
  readonly registry: LibraryRegistry;
  readonly syncRegistry: () => Promise<void>;
  readonly journals: CloneJournalStore;
  readonly safeStorage: SafeStorageLike;
  readonly freeBytes?: (root: string) => Promise<number>;
  readonly checkpoint?: (phase: 'reserved' | 'verified' | 'published' | 'registered') => void;
}

type CloneFailure = 'insufficient-space' | 'conflict' | 'source-changed' | 'destination-changed';

export class CloneTransferError extends Error {
  override readonly name = 'CloneTransferError';

  constructor(readonly reason: CloneFailure) {
    super(reason);
  }
}

async function freeBytes(root: string): Promise<number> {
  const capacity = await statfs(root);
  return capacity.bavail * capacity.bsize;
}

function isWithin(directory: string, root: string): boolean {
  const relative = path.relative(root, directory);
  return relative === '' || (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..');
}

export class CloneEngine {
  constructor(private readonly options: CloneEngineOptions) {}

  private assertSourceRegistered(sourceId: string, directory: string): void {
    const entry = this.options.registry.get(sourceId);
    if (entry === undefined || path.resolve(entry.path) !== path.resolve(directory)) throw new CloneTransferError('source-changed');
  }

  async probe(source: CloneSource, requestedRoot: string): Promise<{ requiredBytes: number; availableBytes: number }> {
    const root = await realpath(requestedRoot);
    if (classifyVolume(root).blocked) throw new CloneTransferError('destination-changed');
    const id = await assertOrdinaryCloneSource(source, root);
    this.assertSourceRegistered(id, source.dataDir);
    for (const entry of this.options.registry.list()) {
      if (!existsSync(entry.path)) continue;
      if (isWithin(root, await realpath(entry.path))) throw new CloneTransferError('destination-changed');
    }
    const { page_count: pages } = queryGet<{ page_count: number }>(source.db, 'PRAGMA page_count') ?? { page_count: 0 };
    const { page_size: size } = queryGet<{ page_size: number }>(source.db, 'PRAGMA page_size') ?? { page_size: 0 };
    const payload =
      queryGet<{ total: number }>(
        source.db,
        `
      SELECT coalesce((SELECT sum(bytes) FROM (SELECT max(bytes) AS bytes FROM photos GROUP BY content_hash)), 0)
           + coalesce((SELECT sum(bytes) FROM photo_sidecars), 0) AS total
    `,
      )?.total ?? 0;
    // Allow space for the encrypted catalog and its WAL, envelope overhead, and settings.
    const requiredBytes = Math.ceil(1.02 * payload + 3 * pages * size + 4 * 1024 * 1024);
    return { requiredBytes, availableBytes: await (this.options.freeBytes ?? freeBytes)(root) };
  }

  async start(
    source: CloneSource,
    requestedRoot: string,
    name: string,
    signal?: AbortSignal,
    progress?: CloneProgress,
  ): Promise<LibraryEntry> {
    const root = await realpath(requestedRoot);
    const sourceId = await assertOrdinaryCloneSource(source, root);
    const capacity = await this.probe(source, root);
    if (capacity.availableBytes < capacity.requiredBytes) throw new CloneTransferError('insufficient-space');
    signal?.throwIfAborted();
    const journal: CloneJournal = {
      version: 1,
      id: ulid(),
      sourceId,
      root,
      name: libraryDisplayNameSchema.parse(name),
      createdAt: new Date().toISOString(),
      state: 'copying',
    };
    await this.options.journals.save(journal);
    return this.copy(journal, source, signal, progress);
  }

  async resume(journal: CloneJournal, source: CloneSource, signal?: AbortSignal, progress?: CloneProgress): Promise<LibraryEntry> {
    if ((await realpath(journal.root)) !== journal.root) throw new CloneTransferError('destination-changed');
    const sourceId = await assertOrdinaryCloneSource(source, journal.root);
    this.assertSourceRegistered(sourceId, source.dataDir);
    if (sourceId !== journal.sourceId) throw new CloneTransferError('source-changed');
    const committed = await this.finishCommitted(journal);
    if (committed !== undefined) return committed;
    if (journal.state === 'verified') return this.activate(journal, source, signal);
    await this.removeUncommittedPackage(journal);
    const capacity = await this.probe(source, journal.root);
    if (capacity.availableBytes < capacity.requiredBytes) throw new CloneTransferError('insufficient-space');
    return this.copy(journal, source, signal, progress);
  }

  async discard(journal: CloneJournal): Promise<void> {
    if ((await realpath(journal.root)) !== journal.root) throw new CloneTransferError('destination-changed');
    if ((await this.finishCommitted(journal)) !== undefined) return;
    await this.removeUncommittedPackage(journal);
    await this.options.journals.clear(journal.id);
  }

  private async copy(journal: CloneJournal, source: CloneSource, signal?: AbortSignal, progress?: CloneProgress): Promise<LibraryEntry> {
    const directory = clonePackagePath(journal);
    try {
      signal?.throwIfAborted();
      await mkdir(directory, { mode: 0o700 });
      const marker = path.join(directory, CLONE_PENDING_MARKER);
      await writeFile(marker, journal.id, { flag: 'wx', mode: 0o600 });
      await syncFileData(marker);
      await syncDirectoryEntry(directory);
      await syncDirectoryEntry(journal.root);
      this.options.checkpoint?.('reserved');
      await stageOrdinaryLibraryClone({
        source,
        destinationParent: journal.root,
        safeStorage: this.options.safeStorage,
        signal,
        progress,
        reservation: { libraryId: journal.id, directory },
      });
      await this.flushPackage(directory, CLONE_STAGED_CATALOG);
      const verified = { ...journal, state: 'verified' } as const;
      await this.options.journals.save(verified);
      this.options.checkpoint?.('verified');
      return await this.activate(verified, source, signal);
    } catch (error) {
      if (signal?.aborted === true && this.options.registry.get(journal.id) === undefined) await this.discard(journal);
      throw error;
    }
  }

  private async activate(journal: CloneJournal, source: CloneSource, signal?: AbortSignal): Promise<LibraryEntry> {
    signal?.throwIfAborted();
    const directory = clonePackagePath(journal);
    if (!(await ownsClonePackage(journal))) throw new CloneTransferError('destination-changed');
    this.assertDestinationUnregistered(journal);
    const finalCatalog = path.join(directory, 'library.db');
    const stagedCatalog = path.join(directory, CLONE_STAGED_CATALOG);
    if (existsSync(finalCatalog) && existsSync(stagedCatalog)) throw new CloneTransferError('conflict');
    const catalog = existsSync(finalCatalog) ? 'library.db' : CLONE_STAGED_CATALOG;
    const count = await verifyClonePackage(directory, catalog, this.options.safeStorage, signal);
    if ((await assertOrdinaryCloneSource(source, journal.root)) !== journal.sourceId) throw new CloneTransferError('source-changed');
    this.assertSourceRegistered(journal.sourceId, source.dataDir);
    signal?.throwIfAborted();
    if (!(await ownsClonePackage(journal))) throw new CloneTransferError('destination-changed');
    const identity = path.join(directory, 'library-id');
    if (existsSync(identity) && readStoredLibraryId(directory) !== journal.id) throw new CloneTransferError('conflict');
    writeLibraryId(directory, journal.id);
    writeLibraryDocumentSummary(directory, { version: 1, name: journal.name, itemCount: count, updatedAt: journal.createdAt });
    if (catalog === CLONE_STAGED_CATALOG) await rename(stagedCatalog, finalCatalog);
    await syncFileData(identity);
    await this.flushPackage(directory, 'library.db');
    this.options.checkpoint?.('published');
    signal?.throwIfAborted();
    if (!source.db.open || hasAppLockDiskEvidence(source.dataDir)) throw new CloneTransferError('source-changed');
    this.assertDestinationUnregistered(journal);
    const entry = this.options.registry.register({
      id: journal.id,
      name: journal.name,
      path: directory,
      createdAt: journal.createdAt,
      lastOpenedAt: null,
    });
    this.options.checkpoint?.('registered');
    await this.finishCommitted(journal);
    return entry;
  }

  async finishCommitted(journal: CloneJournal): Promise<LibraryEntry | undefined> {
    const entry = this.options.registry.get(journal.id);
    if (entry === undefined) return undefined;
    const directory = clonePackagePath(journal);
    if (entry.path !== directory || readStoredLibraryId(directory) !== journal.id || !existsSync(path.join(directory, 'library.db'))) {
      throw new CloneTransferError('conflict');
    }
    await this.options.syncRegistry();
    if (await ownsClonePackage(journal)) {
      await rm(path.join(directory, CLONE_PENDING_MARKER));
      await syncDirectoryEntry(directory);
    } else if (existsSync(path.join(directory, CLONE_PENDING_MARKER))) {
      throw new CloneTransferError('destination-changed');
    }
    await this.options.journals.clear(journal.id);
    return entry;
  }

  private assertDestinationUnregistered(journal: CloneJournal): void {
    const directory = clonePackagePath(journal);
    if (this.options.registry.list().some((entry) => entry.id === journal.id || path.resolve(entry.path) === directory)) {
      throw new CloneTransferError('conflict');
    }
  }

  private async removeUncommittedPackage(journal: CloneJournal): Promise<void> {
    this.assertDestinationUnregistered(journal);
    if (await ownsClonePackage(journal)) {
      await rm(clonePackagePath(journal), { recursive: true });
      await syncDirectoryEntry(journal.root);
    }
  }

  private async flushPackage(directory: string, catalog: string): Promise<void> {
    for (const file of [catalog, 'master.key', 'keys.json', 'settings.json', 'OverlookSummary.json']) {
      const target = path.join(directory, file);
      if (existsSync(target)) await syncFileData(target);
    }
    await syncDirectoryEntry(directory);
  }
}
