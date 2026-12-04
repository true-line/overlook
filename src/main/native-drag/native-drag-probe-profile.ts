import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface NativeDragProbeProfile {
  readonly path: string;
  readonly dispose: () => void;
}

export function nativeDragProbeProfileIfRequested(options: {
  readonly argv: readonly string[];
  readonly platform: NodeJS.Platform;
  readonly packaged: boolean;
  readonly included: boolean;
}): NativeDragProbeProfile | undefined {
  if (!options.argv.includes('--overlook-native-drag-probe')) return undefined;
  if (options.platform !== 'darwin' || !options.packaged || !options.included) {
    throw new Error('The native drag initiation probe requires the signed macOS probe package.');
  }
  const path = mkdtempSync(join(tmpdir(), 'overlook-native-drag-probe-'));
  return { path, dispose: () => rmSync(path, { recursive: true, force: true }) };
}
