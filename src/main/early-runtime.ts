import { app, BrowserWindow, ipcMain, session } from 'electron';

import { configureAppProfile } from './app-profile.js';
import { registerSingleInstance } from './app-bootstrap.js';
import { isInspectorWindow } from './app-window.js';
import { registerDiagnosticsLifecycle } from './diagnostics/diagnostics-runtime.js';
import { processExists, processStartIdentity, startE2eOwnerWatchdog } from './e2e-owner-watchdog.js';
import { installIpcSenderGuard } from './ipc-sender-guard.js';
import { installDenyAllPermissionRequestHandler } from './permission-policy.js';
import { registerSchemePrivileges } from './protocol-privileges.js';
import { createExternalOpenRuntime, createHeadlessExternalOpenRuntime, type ExternalOpenRuntime } from './import/external-open-runtime.js';
import { nativeDragProbeProfileIfRequested } from './native-drag/native-drag-initiation-probe.js';
import { releaseImportSmokeProfileIfRequested } from './release-smoke.js';

export function configureStartupProfile(): { readonly userDataOverride: string | undefined; readonly nativeDragProbe: boolean } {
  const probeProfile = nativeDragProbeProfileIfRequested();
  const packagedProfile = probeProfile ?? releaseImportSmokeProfileIfRequested(app);
  return {
    userDataOverride: configureAppProfile(app, process.env['OVERLOOK_USER_DATA'], packagedProfile),
    nativeDragProbe: probeProfile !== undefined,
  };
}

export function registerStartupIntake(isolatedStartup: boolean, userDataOverride: string | undefined): ExternalOpenRuntime {
  if (isolatedStartup) return createHeadlessExternalOpenRuntime();
  const intake = createExternalOpenRuntime({ isolatedHarnessProfile: userDataOverride !== undefined && userDataOverride !== '' });
  registerSingleInstance();
  registerEarlyRuntime();
  return intake;
}

/** Pre-window process wiring that must be installed before app readiness. */
function registerEarlyRuntime(): void {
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
  registerDiagnosticsLifecycle();
  app.once('ready', () => {
    installDenyAllPermissionRequestHandler(session.defaultSession);
  });
}
