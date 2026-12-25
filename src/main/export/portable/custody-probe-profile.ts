import { realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

declare const __OVERLOOK_PORTABLE_CUSTODY_PROBE__: boolean;

export interface PortableCustodyProbe {
  readonly profile: string;
  readonly phase: 'remember' | 'reopen';
  readonly runtime: 'packaged-executable' | 'pinned-electron-archive';
}

function isPackagedArchive(appPath: string): boolean {
  if (path.basename(appPath) !== 'app.asar') return false;
  const previous = process.noAsar;
  process.noAsar = true;
  try {
    return statSync(realpathSync.native(appPath)).isFile();
  } finally {
    process.noAsar = previous;
  }
}

interface ProbeEnvironment {
  readonly included: boolean;
  readonly argv: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
}

type ProbeApp = { readonly isPackaged: boolean; getAppPath?(): string };

export function portableCustodyProfileIfRequested(app: ProbeApp): PortableCustodyProbe | undefined {
  if (typeof __OVERLOOK_PORTABLE_CUSTODY_PROBE__ !== 'boolean' || !__OVERLOOK_PORTABLE_CUSTODY_PROBE__) return undefined;
  return readPortableCustodyProbe(app, { included: true, argv: process.argv, env: process.env, platform: process.platform });
}

export function readPortableCustodyProbe(
  app: ProbeApp,
  { included, argv, env, platform }: ProbeEnvironment,
): PortableCustodyProbe | undefined {
  if (!included || !argv.includes('--overlook-portable-custody-probe')) return undefined;
  if (env['GITHUB_ACTIONS'] !== 'true' || env['RUNNER_ENVIRONMENT'] !== 'github-hosted') {
    throw new Error('Portable custody probe requires a disposable GitHub-hosted runner');
  }
  const archive = platform === 'win32' && env['OVERLOOK_PORTABLE_CUSTODY_ARCHIVE'] === '1';
  if ((platform !== 'win32' && platform !== 'darwin') || (!app.isPackaged && !(archive && isPackagedArchive(app.getAppPath?.() ?? '')))) {
    throw new Error('Portable custody probe requires a native macOS or Windows application package');
  }
  const requested = env['OVERLOOK_PORTABLE_CUSTODY_PROFILE'] ?? '';
  const phase = env['OVERLOOK_PORTABLE_CUSTODY_PHASE'];
  if (!path.isAbsolute(requested) || (phase !== 'remember' && phase !== 'reopen'))
    throw new Error('Invalid portable custody probe request');
  const profile = realpathSync.native(requested);
  if (
    path.dirname(profile) !== realpathSync.native(tmpdir()) ||
    !path.basename(profile).startsWith('overlook-portable-custody-') ||
    !statSync(profile).isDirectory()
  )
    throw new Error('Portable custody probe requires its own temporary profile');
  return { profile, phase, runtime: app.isPackaged ? 'packaged-executable' : 'pinned-electron-archive' };
}
