import { app, BrowserWindow, ipcMain, session } from 'electron';

import { configureAppProfile } from './app-profile.js';
import { registerSingleInstance } from './app-bootstrap.js';
import { isInspectorWindow } from './app-window.js';
import { nativeDragProbeIncluded } from './build-config.js';
import { registerDiagnosticsLifecycle } from './diagnostics/diagnostics-runtime.js';
import { processExists, processStartIdentity, startE2eOwnerWatchdog } from './e2e-owner-watchdog.js';
import { installIpcSenderGuard } from './ipc-sender-guard.js';
import { installDenyAllPermissionRequestHandler } from './permission-policy.js';
import { registerSchemePrivileges } from './protocol-privileges.js';
import { createExternalOpenRuntime, createHeadlessExternalOpenRuntime, type ExternalOpenRuntime } from './import/external-open-runtime.js';
import { nativeDragProbeProfileIfRequested, type NativeDragProbeProfile } from './native-drag/native-drag-probe-profile.js';
import { releaseImportSmokeProfileIfRequested } from './release-smoke.js';
import { portableCustodyProfileIfRequested } from './export/portable/custody-probe-profile.js';
import { startIntake, type StartupMode } from './startup-intake.js';

export function configureStartupProfile(): {
  readonly userDataOverride: string | undefined;
  readonly nativeDragProbe: NativeDragProbeProfile | undefined;
} {
  let nativeDragProbe: NativeDragProbeProfile | undefined;
  try {
    nativeDragProbe = nativeDragProbeProfileIfRequested({
      argv: process.argv,
      platform: process.platform,
      packaged: app.isPackaged,
      included: nativeDragProbeIncluded(),
    });
  } catch (error) {
    console.error(String(error));
    process.exit(1);
  }
  if (nativeDragProbe !== undefined) app.once('quit', nativeDragProbe.dispose);
  const portableCustodyProbe = portableCustodyProfileIfRequested(app);
  const packagedProfile = portableCustodyProbe?.profile ?? nativeDragProbe?.path ?? releaseImportSmokeProfileIfRequested(app);
  return {
    userDataOverride: configureAppProfile(app, process.env['OVERLOOK_USER_DATA'], packagedProfile),
    nativeDragProbe,
  };
}

export function registerStartupIntake(mode: StartupMode, userDataOverride: string | undefined): ExternalOpenRuntime {
  return startIntake(mode, userDataOverride, {
    createExternalOpenRuntime,
    createHeadlessExternalOpenRuntime,
    registerSingleInstance,
    registerEarlyRuntime: () => registerEarlyRuntime(mode),
  });
}

/** Pre-window process wiring that must be installed before app readiness. */
function registerEarlyRuntime(mode: StartupMode): void {
  // A hard-killed E2E run must not orphan this instance (and its helpers) forever.
  startE2eOwnerWatchdog({
    packaged: app.isPackaged,
    env: process.env,
    parentPid: () => process.ppid,
    isAlive: (pid) => processExists(pid),
    startIdentity: (pid) => processStartIdentity(pid),
    exit: () => app.exit(1),
    schedule: (tick, intervalMs) => setInterval(tick, intervalMs),
  });
  installIpcSenderGuard(ipcMain, {
    isInspectorSender: (event) => {
      const win = event.sender ? BrowserWindow.fromWebContents(event.sender) : null;
      return win !== null && isInspectorWindow(win);
    },
  });
  registerSchemePrivileges();
  // Desktop diagnostics reads scoped settings, so its registration waits for
  // the startup registry gate. The isolated probe has no desktop bootstrap.
  if (mode === 'drag-probe') registerDiagnosticsLifecycle();
  app.once('ready', () => {
    installDenyAllPermissionRequestHandler(session.defaultSession);
  });
}
