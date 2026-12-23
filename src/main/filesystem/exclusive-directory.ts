import { execFile } from 'node:child_process';
import { chmod, lstat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type koffiBindings from 'koffi';

import { makeWindowsDirectoryPrivate } from './windows-file-operations.js';

const exec = promisify(execFile);

export async function makeDirectoryPrivate(directory: string): Promise<void> {
  if (process.platform === 'win32') {
    await makeWindowsDirectoryPrivate(directory);
    return;
  }
  if (process.platform === 'darwin') await exec('/bin/chmod', ['-N', directory]);
  await chmod(directory, 0o700);
  if (((await lstat(directory)).mode & 0o777) !== 0o700) throw new Error('The destination cannot keep extracted files private');
}

async function loadBindings(): Promise<typeof koffiBindings> {
  return (await import('koffi')).default;
}

/** An atomic same-volume move with a kernel-level no-replace condition. */
export async function publishStagedDirectory(
  source: string,
  target: string,
  admit: () => void = () => undefined,
  load = loadBindings,
): Promise<void> {
  const windows = process.platform === 'win32';
  const mac = process.platform === 'darwin';
  if (!windows && !mac && process.platform !== 'linux') {
    throw new Error('Atomic extraction is unavailable on this platform');
  }
  admit();
  const koffi = await load();
  admit();
  const library = koffi.load(windows ? 'kernel32.dll' : mac ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6');
  try {
    if (windows) {
      const move = library.func('__stdcall', 'MoveFileExW', 'int', ['str16', 'str16', 'uint']);
      admit();
      // MOVEFILE_WRITE_THROUGH, without replace or cross-volume copy.
      if (move(path.toNamespacedPath(source), path.toNamespacedPath(target), 8) !== 0) return;
      throw new Error('The destination could not publish the extracted directory without replacing it');
    }
    admit();
    const result: unknown = mac
      ? library.func('int renamex_np(const char *, const char *, unsigned int)')(source, target, 0x4)
      : library.func('int renameat2(int, const char *, int, const char *, unsigned int)')(-100, source, -100, target, 1);
    if (result !== 0) {
      if (koffi.errno() === 17) throw Object.assign(new Error('An extraction with this name already exists'), { code: 'EEXIST' });
      throw new Error('The destination does not support atomic extraction');
    }
  } finally {
    library.unload();
  }
}
