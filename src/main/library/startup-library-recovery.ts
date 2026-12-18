import { statSync } from 'node:fs';
import path from 'node:path';

import { recoverInterruptedActivation, restorePaths } from '../backup/restore-staging.js';
import type { SafeStorageLike } from '../crypto/keystore.js';
import { isLibraryDocumentPath } from '../../shared/library/library-document.js';
import { truncateLibraryDisplayName, type LibraryEntry } from '../../shared/library/registry.js';
import { LibraryDocumentRouter, readLibraryDocumentIdentity } from './library-document-router.js';
import { LibraryRegistryError } from './library-registry.js';
import type { LibraryRegistryRuntime } from './library-registry-runtime.js';
import type { SwitchOutcome } from './switch-runtime.js';

export type StartupLibraryAction = 'open' | 'create' | 'retry' | 'quit';

export interface StartupLibraryRecoveryOptions {
  readonly registry: LibraryRegistryRuntime;
  readonly choose: (failure: { name: string; message: string }) => Promise<StartupLibraryAction>;
  readonly pickDirectory: () => Promise<string | null>;
  readonly pickCreateLocation: () => Promise<string | null>;
  readonly safeStorage: () => SafeStorageLike;
  readonly open: (id: string) => Promise<SwitchOutcome>;
  readonly validate: (directory: string) => void | Promise<void>;
  readonly registryFailure: (message: string) => void;
}

function requireAvailableLibrary(directory: string): void {
  try {
    const database = statSync(path.join(directory, 'library.db'));
    if (statSync(directory).isDirectory() && database.isFile() && database.size > 0) return;
  } catch {
    // Missing files and inaccessible storage share the same recovery actions.
  }
  throw new Error('The library folder or its database is missing or unavailable.');
}

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'The library could not be opened.';
}

async function openExisting(options: StartupLibraryRecoveryOptions, directory: string): Promise<void> {
  requireAvailableLibrary(directory);
  if (isLibraryDocumentPath(directory) && readLibraryDocumentIdentity(directory) === null) {
    throw new Error('This item is not a valid Overlook library.');
  }
  await options.validate(directory);
  if (isLibraryDocumentPath(directory)) {
    let failure: string | undefined;
    await new LibraryDocumentRouter({
      registry: options.registry.getRegistry(),
      open: options.open,
      failure: (message) => {
        failure = message;
      },
    }).open(directory);
    if (failure !== undefined) throw new Error(failure);
    return;
  }
  let entry = options.registry
    .getRegistry()
    .list()
    .find((item) => path.resolve(item.path) === path.resolve(directory));
  if (entry === undefined) {
    const added = options.registry.addExisting(directory, null);
    if (!added.ok) throw new Error('This library could not be added. It may already be registered at another location.');
    entry = added.library;
  }
  await openSelected(options, entry.id);
}

async function openSelected(options: StartupLibraryRecoveryOptions, id: string): Promise<void> {
  const result = await options.open(id);
  if (!result.ok) {
    throw new Error(
      result.reason === 'locked-elsewhere'
        ? `The library is open on ${result.host ?? 'another computer'}.`
        : 'The library is unavailable. Choose another library or retry.',
    );
  }
}

/** Before any content bootstrap, recover only an explicitly chosen library.
 * A missing selection is never a fresh profile and its entry stays intact. */
export async function recoverStartupLibrary(options: StartupLibraryRecoveryOptions): Promise<boolean> {
  let actionFailure: string | undefined;
  for (;;) {
    let entry: LibraryEntry;
    try {
      entry = options.registry.resolveActive();
    } catch (error) {
      if (!(error instanceof LibraryRegistryError)) throw error;
      options.registryFailure(options.registry.resolveFailure() ?? error.message);
      return false;
    }
    let unavailable: string;
    try {
      // Retain the existing activation rollback before classifying a missing
      // DB/directory. An interrupted rename is not a request for a new library.
      await recoverInterruptedActivation(restorePaths(entry.path));
      if (options.registry.getRegistry().get(entry.id) !== undefined) {
        requireAvailableLibrary(entry.path);
        if (options.registry.probeSwitchTarget(entry.id)?.reason !== 'locked-elsewhere') await options.validate(entry.path);
      }
      if (actionFailure === undefined) return true;
      unavailable = actionFailure;
    } catch (error) {
      unavailable = failureMessage(error);
    }
    const action = await options.choose({ name: entry.name, message: actionFailure ?? unavailable });
    if (action === 'quit') return false;
    if (action === 'retry') {
      actionFailure = undefined;
      continue;
    }
    try {
      if (action === 'open') {
        const directory = await options.pickDirectory();
        if (directory === null) continue;
        await openExisting(options, directory);
      } else {
        const directory = await options.pickCreateLocation();
        if (directory === null) continue;
        const name = truncateLibraryDisplayName(path.basename(directory, path.extname(directory))) || 'New Library';
        const created = options.registry.create({ name, path: directory, safeStorage: options.safeStorage() });
        await openSelected(options, created.id);
      }
      actionFailure = undefined;
    } catch (error) {
      actionFailure = failureMessage(error);
    }
  }
}
