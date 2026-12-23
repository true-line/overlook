import { execFile } from 'node:child_process';
import { chmod, lstat } from 'node:fs/promises';
import { promisify } from 'node:util';

import { makeWindowsDirectoryPrivate, moveWindowsFileExclusive } from './windows-file-operations.js';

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

/** An atomic same-volume move with a kernel-level no-replace condition. */
export async function publishStagedDirectory(source: string, target: string): Promise<void> {
  if (process.platform === 'win32') {
    await moveWindowsFileExclusive(source, target);
    return;
  }
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    throw new Error('Atomic extraction is unavailable on this platform');
  }
  const { default: koffi } = await import('koffi');
  const mac = process.platform === 'darwin';
  const libc = koffi.load(mac ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6');
  try {
    const result: unknown = mac
      ? libc.func('int renamex_np(const char *, const char *, unsigned int)')(source, target, 0x4)
      : libc.func('int renameat2(int, const char *, int, const char *, unsigned int)')(-100, source, -100, target, 1);
    if (result !== 0) {
      if (koffi.errno() === 17) throw Object.assign(new Error('An extraction with this name already exists'), { code: 'EEXIST' });
      throw new Error('The destination does not support atomic extraction');
    }
  } finally {
    libc.unload();
  }
}
