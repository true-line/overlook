import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { lstatSync } from 'node:fs';
import path from 'node:path';

import { z } from 'zod';

import { libraryDisplayNameSchema, libraryIdSchema } from '../../shared/library/registry.js';
import { ensureLibraryDocumentPath } from '../../shared/library/library-document.js';
import { syncDirectoryEntry, syncFileData } from '../filesystem/durability.js';

export const CLONE_PENDING_MARKER = '.overlook-clone-pending';

export function isClonePending(directory: string): boolean {
  try {
    lstatSync(path.join(directory, CLONE_PENDING_MARKER));
    return true;
  } catch (error) {
    return !missing(error);
  }
}

const cloneJournalSchema = z
  .object({
    version: z.literal(1),
    id: libraryIdSchema,
    sourceId: libraryIdSchema,
    root: z.string().refine((root) => path.isAbsolute(root)),
    destinationIdentity: z.string().min(1).optional(),
    destinationId: libraryIdSchema.optional(),
    name: libraryDisplayNameSchema,
    createdAt: z.string().datetime(),
    state: z.enum(['copying', 'verified']),
    protectedCopy: z.boolean().optional(),
    lockedCopy: z.boolean().optional(),
    restartPending: z.boolean().optional(),
    anchorWritePending: z.boolean().optional(),
  })
  .strict()
  .refine(({ id, sourceId, destinationId }) => id !== sourceId && destinationId !== sourceId);

export type CloneJournal = z.output<typeof cloneJournalSchema>;

export function cloneDestinationId(journal: CloneJournal): string {
  return journal.destinationId ?? journal.id;
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

export function clonePackagePath(journal: CloneJournal): string {
  return ensureLibraryDocumentPath(path.join(journal.root, `Library-${cloneDestinationId(journal)}`));
}

/** Never infer ownership from the reserved name alone. */
export async function ownsClonePackage(journal: CloneJournal): Promise<boolean> {
  const directory = clonePackagePath(journal);
  const marker = path.join(directory, CLONE_PENDING_MARKER);
  try {
    return (await lstat(directory)).isDirectory() && (await lstat(marker)).isFile() && (await readFile(marker, 'utf8')) === journal.id;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

export class CloneJournalStore {
  constructor(private readonly directory: string) {}

  private file(id: string): string {
    return path.join(this.directory, `${libraryIdSchema.parse(id)}.json`);
  }

  async load(id: string): Promise<CloneJournal | null> {
    try {
      const journal = cloneJournalSchema.parse(JSON.parse(await readFile(this.file(id), 'utf8')) as unknown);
      if (journal.id !== id) throw new Error('Clone journal identity does not match its filename.');
      return journal;
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  }

  async save(journal: CloneJournal): Promise<void> {
    const value = cloneJournalSchema.parse(journal);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await syncDirectoryEntry(path.dirname(this.directory));
    const target = this.file(value.id);
    const temporary = `${target}.tmp`;
    await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    await syncFileData(temporary);
    await rename(temporary, target);
    await syncDirectoryEntry(this.directory);
  }

  async clear(id: string): Promise<void> {
    await rm(this.file(id), { force: true });
    await syncDirectoryEntry(this.directory);
  }

  async list(): Promise<{ entries: CloneJournal[]; unreadable: number }> {
    let names: string[];
    try {
      names = await readdir(this.directory);
    } catch (error) {
      if (missing(error)) return { entries: [], unreadable: 0 };
      throw error;
    }
    const entries: CloneJournal[] = [];
    let unreadable = 0;
    for (const name of names.filter((value) => value.endsWith('.json'))) {
      try {
        const journal = await this.load(name.slice(0, -5));
        if (journal !== null) entries.push(journal);
      } catch {
        unreadable += 1;
      }
    }
    return { entries, unreadable };
  }
}
