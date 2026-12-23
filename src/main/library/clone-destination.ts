import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { windowsVolumeFormat, windowsVolumeIdentity } from '../filesystem/windows-file-operations.js';

const run = promisify(execFile);

/** Drive letters and kernel device numbers can change when media reconnects. */
export async function cloneDestinationIdentity(directory: string, liveIdentity: string): Promise<string> {
  if (process.platform === 'win32') {
    const [volume, format] = await Promise.all([windowsVolumeIdentity(directory), windowsVolumeFormat(directory)]);
    if (volume === '') throw new Error('The destination volume has no identity.');
    // NTFS file identifiers persist across ordinary remounts. FAT directory
    // identifiers may be synthesized from the current mount by Windows.
    return format.toUpperCase() === 'NTFS' ? `${volume.toLowerCase()}:${liveIdentity.split(':')[1]}` : volume.toLowerCase();
  }
  if (process.platform === 'darwin') {
    const { stdout: mounts } = await run('/bin/df', ['-P', directory]);
    const device = mounts.split('\n')[1]?.trim().split(/\s+/u)[0];
    if (device === undefined || !/^\/dev\/disk\d+(?:s\d+)*$/u.test(device)) {
      throw new Error('The destination is not a recognizable local volume.');
    }
    const { stdout: info } = await run('/usr/sbin/diskutil', ['info', '-plist', device]);
    const uuid = /<key>VolumeUUID<\/key>\s*<string>([0-9a-f-]{36})<\/string>/iu.exec(info)?.[1];
    if (uuid === undefined) throw new Error('The destination volume has no identity.');
    return `${uuid.toLowerCase()}:${liveIdentity.split(':')[1]}`;
  }
  return liveIdentity;
}
