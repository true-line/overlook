import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { SafeStorageLike } from '../crypto/keystore.js';
import { ProtectedBlobStore } from '../blobs/protected-blob-store.js';
import { CHUNK_SIZE } from '../crypto/envelope.js';
import { ENVELOPE_CHUNK_PREFIX_BYTES, MAX_ENVELOPE_HEADER_BYTES } from '../crypto/envelope-header.js';
import { queryGet } from '../db/sql.js';
import { publishStagedFile, syncDirectoryEntry, syncFileData } from '../filesystem/durability.js';
import { windowsVolumeFormat } from '../filesystem/windows-file-operations.js';
import { ulid } from '../import/ulid.js';
import { hasAppLockDiskEvidence } from '../crypto/app-lock-credentials.js';
import { libraryDisplayNameSchema, type LibraryEntry } from '../../shared/library/registry.js';
import {
  CLONE_PENDING_MARKER,
  cloneDestinationId,
  clonePackagePath,
  ownsClonePackage,
  type CloneJournal,
  type CloneJournalStore,
} from './clone-journal.js';
import { cloneDestinationIdentity } from './clone-destination.js';
import {
  CLONE_STAGED_CATALOG,
  assertCloneSource,
  stageOrdinaryLibraryClone,
  verifyClonePackage,
  type OrdinaryCloneStagingOptions,
} from './clone-staging.js';
import { writeLibraryDocumentSummary } from './library-document-summary.js';
import { readStoredLibraryId, writeLibraryId } from './library-id.js';
import type { LibraryRegistry } from './library-registry.js';
import { classifyVolume } from './volume-info.js';
import {
  defaultCloneAnchorStore,
  enrollCloneLock,
  validateCloneCredentials,
  type CloneAnchorStore,
  type CloneCredentials,
} from './clone-enrollment.js';
import { protectedCloneBytes } from './clone-protected.js';

export type CloneSource = OrdinaryCloneStagingOptions['source'];
type CloneProgress = OrdinaryCloneStagingOptions['progress'];

interface CloneEngineOptions {
  readonly registry: LibraryRegistry;
  readonly syncRegistry: () => Promise<void>;
  readonly journals: CloneJournalStore;
  readonly safeStorage: SafeStorageLike;
  readonly anchorStore?: CloneAnchorStore;
  readonly freeBytes?: (root: string) => Promise<number>;
  readonly windowsFormat?: (root: string) => Promise<string>;
  readonly recoveryIdentity?: typeof cloneDestinationIdentity;
  readonly checkpoint?: (phase: 'reserved' | 'verified' | 'published' | 'registered') => void;
}

type CloneFailure =
  | 'insufficient-space'
  | 'destination-file-too-large'
  | 'destination-filesystem'
  | 'destination-macos-filesystem'
  | 'conflict'
  | 'source-changed'
  | 'destination-changed'
  | 'source-authorization'
  | 'destination-custody';

const noCredentials: CloneCredentials = { albums: [] };
const FAT_FILE_MAX = 0xffffffff;

function envelopeBytes(plaintext: number): number {
  // The default writer always emits a final chunk, including after a full chunk.
  return plaintext + MAX_ENVELOPE_HEADER_BYTES + (Math.floor(plaintext / CHUNK_SIZE) + 1) * ENVELOPE_CHUNK_PREFIX_BYTES;
}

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

async function destinationIdentity(root: string): Promise<string> {
  try {
    if ((await realpath(root)) === root) {
      const directory = await stat(root, { bigint: true });
      if (directory.isDirectory()) return `${directory.dev}:${directory.ino}`;
    }
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
  }
  throw new CloneTransferError('destination-changed');
}

async function assertDestinationIdentity(root: string, expected: string): Promise<void> {
  if ((await destinationIdentity(root)) !== expected) throw new CloneTransferError('destination-changed');
}

async function assertMacClonePublication(root: string, expected?: string): Promise<void> {
  if (process.platform !== 'darwin') return;

  const identity = await destinationIdentity(root);
  if (expected !== undefined && identity !== expected) throw new CloneTransferError('destination-changed');
  // Probe the mounted volume using the same publication operation as the blob
  // store. A filesystem name alone cannot prove support for this operation.
  const directory = await mkdtemp(path.join(root, '.overlook-clone-probe-'));
  try {
    const stage = path.join(directory, 'stage');
    await writeFile(stage, '', { flag: 'wx', mode: 0o600 });
    try {
      await publishStagedFile(stage, path.join(directory, 'published'));
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'ENOSYS') {
        throw new CloneTransferError('destination-macos-filesystem');
      }
      throw error;
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  await assertDestinationIdentity(root, identity);
}

export class CloneEngine {
  constructor(private readonly options: CloneEngineOptions) {}

  private assertSourceRegistered(sourceId: string, directory: string): void {
    const entry = this.options.registry.get(sourceId);
    if (entry === undefined || path.resolve(entry.path) !== path.resolve(directory)) throw new CloneTransferError('source-changed');
  }

  private async fileLimit(root: string): Promise<number> {
    const windowsFormat = this.options.windowsFormat ?? (process.platform === 'win32' ? windowsVolumeFormat : undefined);
    if (windowsFormat === undefined) {
      if (classifyVolume(root).blocked) {
        throw new CloneTransferError(process.platform === 'darwin' ? 'destination-macos-filesystem' : 'destination-filesystem');
      }
      return Infinity;
    }
    let format: string;
    try {
      format = (await windowsFormat(root)).toUpperCase();
    } catch {
      throw new CloneTransferError('destination-filesystem');
    }
    if (format === 'FAT' || format === 'FAT32') return FAT_FILE_MAX;
    if (format !== 'NTFS' && format !== 'EXFAT') throw new CloneTransferError('destination-filesystem');
    return Infinity;
  }

  async probe(source: CloneSource, requestedRoot: string): Promise<{ requiredBytes: number; availableBytes: number }> {
    const root = await realpath(requestedRoot);
    const space = await this.capacity(source, root, await this.fileLimit(root));
    await assertMacClonePublication(root);
    await this.newDestinationIdentity(root, await destinationIdentity(root));
    return space;
  }

  private async capacity(source: CloneSource, root: string, fileLimit: number): Promise<{ requiredBytes: number; availableBytes: number }> {
    const id = await assertCloneSource(source, root, true);
    this.assertSourceRegistered(id, source.dataDir);
    for (const entry of this.options.registry.list()) {
      if (!existsSync(entry.path)) continue;
      if (isWithin(root, await realpath(entry.path))) throw new CloneTransferError('destination-changed');
    }
    const { page_count: pages } = queryGet<{ page_count: number }>(source.db, 'PRAGMA page_count') ?? { page_count: 0 };
    const { page_size: size } = queryGet<{ page_size: number }>(source.db, 'PRAGMA page_size') ?? { page_size: 0 };
    const payload = queryGet<{ total: number; largest: number }>(
      source.db,
      `
      SELECT coalesce((SELECT sum(bytes) FROM (SELECT max(bytes) AS bytes FROM photos GROUP BY content_hash)), 0)
           + coalesce((SELECT sum(bytes) FROM photo_sidecars), 0) AS total,
             max(coalesce((SELECT max(bytes) FROM photos), 0), coalesce((SELECT max(bytes) FROM photo_sidecars), 0)) AS largest
    `,
    ) ?? { total: 0, largest: 0 };
    if (envelopeBytes(payload.largest) > fileLimit || pages * size > fileLimit) {
      throw new CloneTransferError('destination-file-too-large');
    }
    // Allow space for the encrypted catalog and its WAL, envelope overhead, and settings.
    const requiredBytes = Math.ceil(1.02 * payload.total + 3 * pages * size + 4 * 1024 * 1024);
    return { requiredBytes, availableBytes: await (this.options.freeBytes ?? freeBytes)(root) };
  }

  async start(
    source: CloneSource,
    requestedRoot: string,
    name: string,
    signal?: AbortSignal,
    progress?: CloneProgress,
    credentials: CloneCredentials = noCredentials,
  ): Promise<LibraryEntry> {
    const root = await realpath(requestedRoot);
    const destination = await destinationIdentity(root);
    const fileLimit = await this.fileLimit(root);
    const { id, protectedBytes } = await this.authorizeTransfer(source, root, credentials, fileLimit, signal);
    await this.assertTransferCapacity(source, root, fileLimit, protectedBytes);
    signal?.throwIfAborted();
    await assertMacClonePublication(root, destination);
    signal?.throwIfAborted();
    return this.begin(source, root, destination, id, name, credentials, signal, progress);
  }

  private async authorizeTransfer(
    source: CloneSource,
    root: string,
    credentials: CloneCredentials,
    fileLimit: number,
    signal?: AbortSignal,
  ): Promise<{ id: string; protectedBytes: number }> {
    const id = await assertCloneSource(source, root, true);
    this.assertSourceRegistered(id, source.dataDir);
    validateCloneCredentials(credentials, source.lockPolicy);
    if (credentials.appLock !== undefined && source.ownerAuthorized?.() !== true) {
      throw new CloneTransferError('source-authorization');
    }
    const protectedSize = await protectedCloneBytes(
      { db: source.db, libraryId: id, blobs: new ProtectedBlobStore(source.dataDir) },
      credentials.albums,
      signal,
    );
    if (protectedSize.largest > fileLimit) throw new CloneTransferError('destination-file-too-large');
    signal?.throwIfAborted();
    return { id, protectedBytes: protectedSize.total };
  }

  private async assertTransferCapacity(source: CloneSource, root: string, fileLimit: number, protectedBytes = 0): Promise<void> {
    const capacity = await this.capacity(source, root, fileLimit);
    if (capacity.availableBytes < capacity.requiredBytes + protectedBytes) throw new CloneTransferError('insufficient-space');
  }

  private async begin(
    source: CloneSource,
    root: string,
    destination: string,
    sourceId: string,
    name: string,
    credentials: CloneCredentials,
    signal?: AbortSignal,
    progress?: CloneProgress,
  ): Promise<LibraryEntry> {
    const recoveryIdentity = await this.newDestinationIdentity(root, destination);
    const journal: CloneJournal = {
      version: 1,
      id: ulid(),
      sourceId,
      root,
      destinationIdentity: recoveryIdentity,
      name: libraryDisplayNameSchema.parse(name),
      createdAt: new Date().toISOString(),
      state: 'copying',
      protectedCopy: credentials.albums.length > 0,
      lockedCopy: source.lockPolicy !== undefined,
      restartPending: true,
    };
    await this.options.journals.save(journal);
    return this.copy(journal, source, destination, credentials, signal, progress);
  }

  private async newDestinationIdentity(root: string, live: string): Promise<string> {
    let stable: string;
    try {
      stable = await (this.options.recoveryIdentity ?? cloneDestinationIdentity)(root, live);
    } catch {
      throw new CloneTransferError('destination-filesystem');
    }
    await assertDestinationIdentity(root, live);
    return stable;
  }

  async resume(
    journal: CloneJournal,
    source: CloneSource,
    signal?: AbortSignal,
    progress?: CloneProgress,
    credentials: CloneCredentials = noCredentials,
  ): Promise<LibraryEntry> {
    const destination = await this.assertJournalDestination(journal);
    const sourceId = await assertCloneSource(source, journal.root, true);
    this.assertSourceRegistered(sourceId, source.dataDir);
    if (sourceId !== journal.sourceId) throw new CloneTransferError('source-changed');
    const committed = await this.finishCommitted(journal);
    if (committed !== undefined) return committed;
    if (!(await ownsClonePackage(journal)) && (!journal.restartPending || existsSync(clonePackagePath(journal)))) {
      throw new CloneTransferError('destination-changed');
    }
    const fileLimit = await this.fileLimit(journal.root);
    await assertMacClonePublication(journal.root, destination);
    if (journal.protectedCopy === true || journal.lockedCopy === true || credentials.albums.length > 0 || source.lockPolicy !== undefined) {
      const { protectedBytes } = await this.authorizeTransfer(source, journal.root, credentials, fileLimit, signal);
      // Protected resumes require fresh authorizations and a fresh identity.
      // No decrypted key or credential survives in the journal.
      return this.restart(journal, source, destination, ulid(), fileLimit, protectedBytes, credentials, signal, progress);
    }
    await protectedCloneBytes({ db: source.db, libraryId: sourceId, blobs: new ProtectedBlobStore(source.dataDir) }, [], signal);
    if (journal.state === 'verified') return this.activate(journal, source, destination, credentials, signal);
    return this.restart(journal, source, destination, cloneDestinationId(journal), fileLimit, 0, credentials, signal, progress);
  }

  private async assertJournalDestination(journal: CloneJournal): Promise<string> {
    const live = await destinationIdentity(journal.root);
    let stable: string;
    try {
      stable = await (this.options.recoveryIdentity ?? cloneDestinationIdentity)(journal.root, live);
    } catch {
      throw new CloneTransferError('destination-changed');
    }
    if (stable !== journal.destinationIdentity) throw new CloneTransferError('destination-changed');
    await assertDestinationIdentity(journal.root, live);
    return live;
  }

  private async restart(
    journal: CloneJournal,
    source: CloneSource,
    destination: string,
    destinationId: string,
    fileLimit: number,
    protectedBytes: number,
    credentials: CloneCredentials,
    signal?: AbortSignal,
    progress?: CloneProgress,
  ): Promise<LibraryEntry> {
    // Keep the operation journal address stable while replacing its package.
    // A restart can reclaim staging space and still be retried after a refusal.
    const restarting = { ...journal, state: 'copying', restartPending: true } as const;
    await this.options.journals.save(restarting);
    await this.removeUncommittedPackage(restarting, destination);
    await this.assertTransferCapacity(source, journal.root, fileLimit, protectedBytes);
    signal?.throwIfAborted();
    const fresh = {
      ...restarting,
      destinationId,
      protectedCopy: credentials.albums.length > 0,
      lockedCopy: source.lockPolicy !== undefined,
      anchorWritePending: false,
    };
    await this.options.journals.save(fresh);
    return this.copy(fresh, source, destination, credentials, signal, progress);
  }

  async discard(journal: CloneJournal): Promise<void> {
    if ((await this.finishCommitted(journal)) !== undefined) return;
    const destination = await this.assertJournalDestination(journal);
    await this.removeUncommittedPackage(journal, destination);
    await this.options.journals.clear(journal.id);
  }

  private async copy(
    journal: CloneJournal,
    source: CloneSource,
    destination: string,
    credentials: CloneCredentials,
    signal?: AbortSignal,
    progress?: CloneProgress,
  ): Promise<LibraryEntry> {
    const directory = clonePackagePath(journal);
    const destinationId = cloneDestinationId(journal);
    let current = journal;
    try {
      signal?.throwIfAborted();
      await assertDestinationIdentity(journal.root, destination);
      await mkdir(directory, { mode: 0o700 });
      const marker = path.join(directory, CLONE_PENDING_MARKER);
      await writeFile(marker, journal.id, { flag: 'wx', mode: 0o600 });
      await syncFileData(marker);
      await syncDirectoryEntry(directory);
      await syncDirectoryEntry(journal.root);
      current = { ...current, restartPending: false };
      await this.options.journals.save(current);
      this.options.checkpoint?.('reserved');
      const appLock = credentials.appLock;
      const policy = source.lockPolicy;
      await stageOrdinaryLibraryClone({
        source,
        destinationParent: journal.root,
        safeStorage: this.options.safeStorage,
        signal,
        progress,
        protectedAccess: credentials.albums,
        enroll:
          appLock === undefined || policy === undefined
            ? undefined
            : async (directory, libraryId, master) => {
                await enrollCloneLock({
                  directory,
                  libraryId,
                  master,
                  policy,
                  sourceDir: source.dataDir,
                  credentials: appLock,
                  safeStorage: this.options.safeStorage,
                  anchorStore: this.options.anchorStore ?? defaultCloneAnchorStore,
                  beforeAnchorWrite: async () => {
                    const writing = { ...current, anchorWritePending: true };
                    await this.options.journals.save(writing);
                    current = writing;
                  },
                });
              },
        reservation: { libraryId: destinationId, directory },
      });
      await this.flushPackage(directory, CLONE_STAGED_CATALOG);
      const verified = { ...current, state: 'verified' } as const;
      await this.options.journals.save(verified);
      this.options.checkpoint?.('verified');
      return await this.activate(verified, source, destination, credentials, signal);
    } catch (error) {
      if (signal?.aborted === true && this.options.registry.get(destinationId) === undefined) await this.discard(current);
      throw error;
    }
  }

  private async activate(
    journal: CloneJournal,
    source: CloneSource,
    destination: string,
    credentials: CloneCredentials,
    signal?: AbortSignal,
  ): Promise<LibraryEntry> {
    signal?.throwIfAborted();
    const directory = clonePackagePath(journal);
    const destinationId = cloneDestinationId(journal);
    if (!(await ownsClonePackage(journal))) throw new CloneTransferError('destination-changed');
    this.assertDestinationUnregistered(journal);
    const finalCatalog = path.join(directory, 'library.db');
    const stagedCatalog = path.join(directory, CLONE_STAGED_CATALOG);
    if (existsSync(finalCatalog) && existsSync(stagedCatalog)) throw new CloneTransferError('conflict');
    const catalog = existsSync(finalCatalog) ? 'library.db' : CLONE_STAGED_CATALOG;
    const count = await verifyClonePackage(directory, catalog, this.options.safeStorage, signal, {
      libraryId: destinationId,
      policy: source.lockPolicy,
      credentials,
      anchorStore: this.options.anchorStore ?? defaultCloneAnchorStore,
    });
    if ((await assertCloneSource(source, journal.root, true)) !== journal.sourceId) throw new CloneTransferError('source-changed');
    this.assertSourceRegistered(journal.sourceId, source.dataDir);
    signal?.throwIfAborted();
    if (!(await ownsClonePackage(journal))) throw new CloneTransferError('destination-changed');
    const identity = path.join(directory, 'library-id');
    if (existsSync(identity) && readStoredLibraryId(directory) !== destinationId) throw new CloneTransferError('conflict');
    writeLibraryId(directory, destinationId);
    writeLibraryDocumentSummary(directory, {
      version: 1,
      name: journal.name,
      itemCount: journal.lockedCopy === true ? 0 : count,
      updatedAt: journal.createdAt,
    });
    if (catalog === CLONE_STAGED_CATALOG) await rename(stagedCatalog, finalCatalog);
    await syncFileData(identity);
    await this.flushPackage(directory, 'library.db');
    this.options.checkpoint?.('published');
    await assertDestinationIdentity(journal.root, destination);
    signal?.throwIfAborted();
    if (!source.db.open || hasAppLockDiskEvidence(source.dataDir) !== (source.lockPolicy !== undefined))
      throw new CloneTransferError('source-changed');
    if (source.lockPolicy !== undefined && source.ownerAuthorized?.() !== true) throw new CloneTransferError('source-authorization');
    this.assertDestinationUnregistered(journal);
    const entry = this.options.registry.register({
      id: destinationId,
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
    const destinationId = cloneDestinationId(journal);
    const entry = this.options.registry.get(destinationId);
    if (entry === undefined) return undefined;
    const destination = await this.assertJournalDestination(journal);
    const directory = clonePackagePath(journal);
    if (entry.path !== directory || readStoredLibraryId(directory) !== destinationId || !existsSync(path.join(directory, 'library.db'))) {
      throw new CloneTransferError('conflict');
    }
    await this.options.syncRegistry();
    await assertDestinationIdentity(journal.root, destination);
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
    if (this.options.registry.list().some((entry) => entry.id === cloneDestinationId(journal) || path.resolve(entry.path) === directory)) {
      throw new CloneTransferError('conflict');
    }
  }

  private async removeUncommittedPackage(journal: CloneJournal, destination: string): Promise<void> {
    await assertDestinationIdentity(journal.root, destination);
    this.assertDestinationUnregistered(journal);
    if (await ownsClonePackage(journal)) {
      const directory = clonePackagePath(journal);
      if (journal.anchorWritePending === true) {
        if (readStoredLibraryId(directory) !== cloneDestinationId(journal)) throw new CloneTransferError('destination-custody');
        try {
          (this.options.anchorStore ?? defaultCloneAnchorStore)(directory).clear();
        } catch {
          throw new CloneTransferError('destination-custody');
        }
      }
      await assertDestinationIdentity(journal.root, destination);
      await rm(directory, { recursive: true });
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
