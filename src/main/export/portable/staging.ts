import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, rmdir, statfs, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

import { publishStagedFile, syncDirectoryEntry, syncFileData } from '../../filesystem/durability.js';
import { makeDirectoryPrivate, publishStagedDirectory } from '../../filesystem/exclusive-directory.js';
import { cloneDestinationIdentity } from '../../library/clone-destination.js';

const recordSchema = z
  .object({
    id: z.uuid(),
    parent: z.string().min(1),
    volume: z.string().min(1),
    stageIdentity: z.string().nullable(),
  })
  .strict();

type StageRecord = z.output<typeof recordSchema>;

export interface PortableDirectory {
  readonly path: string;
  readonly identity: string;
  readonly device: string;
}

async function directoryIdentity(directory: string): Promise<string> {
  const stat = await lstat(directory, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Portable export destination changed');
  return `${stat.dev}:${stat.ino}`;
}

export async function identifyPortableDirectory(directory: string): Promise<PortableDirectory> {
  const canonical = await realpath(directory);
  const live = await directoryIdentity(canonical);
  return {
    path: canonical,
    identity: await cloneDestinationIdentity(canonical, live),
    device: live.slice(0, live.indexOf(':')),
  };
}

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

export async function assertPortableDestination(directory: PortableDirectory, excluded: readonly string[]): Promise<void> {
  if ((await identifyPortableDirectory(directory.path)).identity !== directory.identity) {
    throw new Error('Portable export destination changed');
  }
  for (const location of excluded) {
    const protectedRoot = await realpath(location).catch(() => path.resolve(location));
    if (isWithin(protectedRoot, directory.path)) throw new Error('Choose a destination outside the library and its internal storage');
  }
}

export class PortableSpaceError extends Error {
  constructor() {
    super('The portable export destination has insufficient space');
  }
}

export async function requirePortableSpace(directory: string, bytes: number): Promise<void> {
  const fs = await statfs(directory, { bigint: true });
  if (!Number.isSafeInteger(bytes) || bytes < 0 || fs.bavail * fs.bsize < BigInt(bytes)) {
    throw new PortableSpaceError();
  }
}

function stagingPath(parent: string, id: string): string {
  return path.join(parent, `.overlook-portable-${id}`);
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

export interface PortableStage {
  readonly directory: string;
  assertOwned(): Promise<void>;
  dispose(): Promise<void>;
}

export class PortableStages {
  private recovery: Promise<void> | undefined;

  constructor(private readonly journal: string) {}

  recover(): Promise<void> {
    this.recovery ??= this.recoverOnce();
    return this.recovery;
  }

  async open(parent: PortableDirectory, privateContents: boolean): Promise<PortableStage> {
    await this.recover();
    await assertPortableDestination(parent, []);
    let record: StageRecord = { id: randomUUID(), parent: parent.path, volume: parent.identity, stageIdentity: null };
    const directory = stagingPath(parent.path, record.id);
    await this.persist(record);
    try {
      await mkdir(directory, { mode: 0o700 });
      record = { ...record, stageIdentity: await directoryIdentity(directory) };
      await this.persist(record);
      if (privateContents) await makeDirectoryPrivate(directory);
      await this.assertOwned(record);
      await syncDirectoryEntry(parent.path);
      return {
        directory,
        assertOwned: () => this.assertOwned(record),
        dispose: () => this.clean(record),
      };
    } catch (error) {
      await this.clean(record).catch(() => undefined);
      throw error;
    }
  }

  private async recoverOnce(): Promise<void> {
    await mkdir(this.journal, { recursive: true, mode: 0o700 });
    for (const name of await readdir(this.journal)) {
      if (!name.endsWith('.json')) continue;
      try {
        const recordPath = path.join(this.journal, name);
        const info = await lstat(recordPath);
        if (!info.isFile() || info.size > 24 * 1024) continue;
        const raw: unknown = JSON.parse(await readFile(recordPath, 'utf8'));
        const record = recordSchema.parse(raw);
        if (name === `${record.id}.json`) await this.clean(record);
      } catch {
        // A disconnected or changed volume is retried next launch.
      }
    }
  }

  private pathFor(id: string): string {
    return path.join(this.journal, `${id}.json`);
  }

  private async persist(record: StageRecord): Promise<void> {
    const final = this.pathFor(record.id);
    const stage = `${final}.${randomUUID()}.tmp`;
    try {
      await writeFile(stage, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
      await syncFileData(stage);
      await rename(stage, final);
      await syncDirectoryEntry(this.journal);
    } finally {
      await rm(stage, { force: true });
    }
  }

  private async sameParent(record: StageRecord): Promise<void> {
    const parent = await identifyPortableDirectory(record.parent);
    if (parent.path !== record.parent || parent.identity !== record.volume) throw new Error('Portable export volume changed');
  }

  private async assertOwned(record: StageRecord): Promise<void> {
    await this.sameParent(record);
    if (record.stageIdentity === null || (await directoryIdentity(stagingPath(record.parent, record.id))) !== record.stageIdentity) {
      throw new Error('Portable export staging changed');
    }
  }

  private async clean(record: StageRecord): Promise<void> {
    await this.sameParent(record);
    const target = stagingPath(record.parent, record.id);
    try {
      if (record.stageIdentity === null) {
        // An interruption before ownership is recorded cannot have written data.
        await rmdir(target);
      } else {
        await this.assertOwned(record);
        await rm(target, { recursive: true });
      }
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    await syncDirectoryEntry(record.parent);
    await rm(this.pathFor(record.id), { force: true });
    await syncDirectoryEntry(this.journal);
  }
}

export async function publishPortableFile(
  stage: PortableStage,
  name: string,
  parent: PortableDirectory,
  target: string,
  signal: AbortSignal,
): Promise<void> {
  await stage.assertOwned();
  await assertPortableDestination(parent, []);
  const source = path.join(stage.directory, name);
  await syncFileData(source);
  await stage.assertOwned();
  signal.throwIfAborted();
  await publishStagedFile(source, target);
  await syncDirectoryEntry(parent.path);
}

export async function publishPortableDirectory(
  stage: PortableStage,
  parent: PortableDirectory,
  target: string,
  admit: () => void,
): Promise<void> {
  await stage.assertOwned();
  await syncDirectoryEntry(stage.directory);
  await assertPortableDestination(parent, []);
  await publishStagedDirectory(stage.directory, target, admit);
  await syncDirectoryEntry(parent.path);
}
