import path from 'node:path';

import { BrowserWindow, app } from 'electron';

import { createSwitchLibrary } from './switch-runtime.js';
import { describeStartupLockHold } from './library-lock.js';
import { recoverDesktopStartupLibrary } from './startup-library-recovery-runtime.js';
import type { AppLockHost } from '../crypto/app-lock-host.js';
import { LibraryRegistryError } from './library-registry.js';
import { recoverRelocations, type RelocationDeps } from './relocation-engine.js';
import { RelocationJournalStore } from './relocation-journal.js';
import { RelocationRuntime } from './relocation-runtime.js';
import { verifyStagedLibrary } from './relocation-verify.js';
import { classifyVolume } from './volume-info.js';
import type { LibraryRegistryRuntime } from './library-registry-runtime.js';
import type { SafeStorageLike } from '../crypto/keystore.js';
import { createEmitter } from '../../shared/ipc/registry.js';
import { events } from '../../shared/ipc/channels.js';
import type { ProviderRuntime } from '../backup/provider-runtime.js';
import type { LibraryParts } from './library-parts.js';
import { cloneFixtureEnabled, createCloneApplication } from './clone-application.js';
import { fixtureAppLockAnchor } from '../crypto/test-credential-anchor.js';
import { LibraryCredentialAnchorStore } from '../crypto/library-credential-anchor.js';
import { pickKeyFileDestination } from '../crypto/recovery-key-picker.js';
import { registerCloneIpc } from './clone-ipc.js';
import { pickLibraryDirectory } from './library-picker.js';

// Switch + relocation wiring (#385/#483), extracted from the composition root
// (index.ts sits at the 800-line budget). Both runtimes share the same
// closures — teardown, rebind, app-lock swap, renderer reload — so one deps
// bag builds both, and the relocation runtime's reactivate is composed from
// the switch's own tail sequence (ADR-0017 §4 / ADR-0022 §4).

export interface LibraryLifecycleDeps {
  readonly registryRuntime: LibraryRegistryRuntime;
  readonly instanceId: string;
  readonly safeStorage: () => SafeStorageLike;
  readonly activeId: () => string;
  readonly openLibraryParts: () => LibraryParts | undefined;
  readonly lockState: () => string | undefined;
  readonly providerBusy: () => boolean;
  /** Switch-mode ADR-0017 §4 teardown. */
  readonly closeLibrary: () => Promise<void>;
  /** Rebind settings to wherever the registry points. */
  readonly activateSettings: () => void;
  readonly providerRuntime: () => Pick<ProviderRuntime, 'provider' | 'resetLibraryBinding'>;
  /** The live host (undefined before the controller exists) + a fresh
   * dataDir-bound controller for the swap after a re-point. */
  readonly appLockHost: () => AppLockHost | undefined;
  readonly buildAppLockController: () => Parameters<AppLockHost['swap']>[0];
  readonly reloadWindows: () => Promise<void>;
  /** Harness env reader: OVERLOOK_SWITCH_FAULT (crash-mid-switch E2E),
   * OVERLOOK_RELOCATION_FAULT (#483 acceptance 6), and
   * OVERLOOK_RELOCATION_FORCE_COPY (exercise the copy path on one volume —
   * E2E cannot mount a second filesystem in CI). */
  readonly harnessEnv: (name: string) => string | undefined;
  readonly cloneBusy: (busy: boolean) => void;
}

export interface LibraryLifecycle {
  readonly switchLibrary: ReturnType<typeof createSwitchLibrary>;
  readonly getRelocationRuntime: () => RelocationRuntime;
  readonly getCloneRuntime: () => ReturnType<typeof createCloneApplication>;
  /** Settles relocation journals (ADR-0022 §2) — must run before anything
   * resolves or opens a library, because recovery may re-point the registry.
   * A corrupt registry is swallowed here: resolveFailure() reports it loud
   * immediately after. */
  readonly settleRelocationJournals: () => Promise<void>;
  /** Startup failure gate (§1, #1583): an unavailable selection offers
   * Open/Create/Retry; only explicit Quit or a damaged registry aborts.
   * A startup selection lock-held by another live instance
   * reports loud but boots on — the selection stays put and the switcher
   * stays available, so the user is never silently left in a different
   * library. */
  readonly reportStartupFailures: (showError: (title: string, message: string) => void) => Promise<boolean>;
}

export function createLibraryLifecycle(deps: LibraryLifecycleDeps): LibraryLifecycle {
  const openLibraryId = (): string | null => (deps.openLibraryParts() === undefined ? null : deps.activeId());
  const activateLibrary = (): void => {
    deps.activateSettings();
    deps.providerRuntime().resetLibraryBinding();
  };
  const swapAppLock = async (): Promise<void> => {
    const host = deps.appLockHost();
    if (host !== undefined) await host.swap(deps.buildAppLockController());
  };
  const switchLibrary = createSwitchLibrary({
    registry: deps.registryRuntime,
    activeId: deps.activeId,
    openLibraryId,
    lockState: deps.lockState,
    providerBusy: deps.providerBusy,
    probeTarget: (id) => deps.registryRuntime.probeSwitchTarget(id),
    closeLibrary: deps.closeLibrary,
    activateLibrary,
    swapAppLock,
    reloadWindows: deps.reloadWindows,
    fault: () => deps.harnessEnv('OVERLOOK_SWITCH_FAULT'),
    exit: (code) => app.exit(code),
  });

  // Journals live in the profile root so recovery still runs when the
  // destination volume is unplugged (ADR-0022 §2). The staged-custody probe
  // lives in relocation-verify.ts (covered; the runtime requires OVLK custody
  // to be actively authenticated before relocation).
  const engineDeps = (): RelocationDeps => ({
    journals: new RelocationJournalStore(path.join(app.getPath('userData'), 'relocations')),
    registry: deps.registryRuntime.getRegistry(),
    instanceId: deps.instanceId,
    verifyOpenable: (dir) => verifyStagedLibrary(deps.safeStorage, dir),
    // ADR-0022 §5 filesystem preflight: FAT32 blocks (4 GB cap); network
    // mounts warn-don't-block (ADR-0017 §5) via the probe channel.
    unsupportedFilesystem: (dir) => classifyVolume(dir).blocked,
    networkVolume: (dir) => classifyVolume(dir).network,
    fault: () => deps.harnessEnv('OVERLOOK_RELOCATION_FAULT'),
    // app.exit/process.exit route through Chromium's message loop in the
    // main process, and a fast microtask chain outruns the posted quit — the
    // "crash" would land several protocol steps late. SIGKILL to self is the
    // only deterministic boundary kill (#483 acceptance 6).
    exit: (code: number): never => {
      process.kill(process.pid, 'SIGKILL');
      return process.exit(code);
    },
    ...(deps.harnessEnv('OVERLOOK_RELOCATION_FORCE_COPY') === '1' ? { sameVolume: () => false } : {}),
  });

  const emitProgress = createEmitter(events.relocationProgress, (name, payload) => {
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send(name, payload);
  });

  let runtime: RelocationRuntime | undefined;
  let clone: ReturnType<typeof createCloneApplication> | undefined;
  const getCloneRuntime = () => {
    clone ??= createCloneApplication({
      fixture: cloneFixtureEnabled(deps.harnessEnv),
      registryRuntime: deps.registryRuntime,
      safeStorage: deps.safeStorage(),
      anchorStore: (dataDir) =>
        fixtureAppLockAnchor(deps.harnessEnv, app.getPath('userData'), dataDir).anchorStore ??
        new LibraryCredentialAnchorStore({ dataDir }),
      current: () => ({
        id: deps.activeId(),
        parts: deps.openLibraryParts(),
        ordinary: deps.lockState() === 'unconfigured-unlocked',
        lockPolicy: deps.lockState() === 'unlocked' ? deps.appLockHost()?.anchorPolicy() : undefined,
      }),
      authorizeSource: async (id, password) => {
        const host = deps.appLockHost();
        if (deps.activeId() !== id || host?.snapshot().state !== 'unlocked') return undefined;
        const epoch = host.authorizationEpoch();
        if (!(await host.authorize(password)).ok) return undefined;
        return () => deps.activeId() === id && host.authorizationEpoch() === epoch && host.snapshot().state === 'unlocked';
      },
      authorize: () => {
        const host = deps.appLockHost();
        if (host === undefined) throw new Error('Library authorization is not initialized.');
        host.requireContentAccess();
      },
      provider: (id) => deps.providerRuntime().provider(id),
      setBusy: deps.cloneBusy,
      checkpoint: (phase) => {
        if (deps.harnessEnv('OVERLOOK_E2E_CLONE_FAULT') === phase) process.kill(process.pid, 'SIGKILL');
      },
    });
    return clone;
  };

  const getRelocationRuntime = (): RelocationRuntime => {
    runtime ??= new RelocationRuntime({
      engineDeps: engineDeps(),
      active: {
        openLibraryId,
        lockState: deps.lockState,
        providerBusy: deps.providerBusy,
        closeLibrary: deps.closeLibrary,
        // The switch's own tail: re-point → rebind → swap app lock → reload.
        // The registry decides where the reopen lands (destination after a
        // commit, the untouched source after any refusal or failure).
        reactivate: async (id) => {
          deps.registryRuntime.select(id, null);
          activateLibrary();
          await swapAppLock();
          await deps.reloadWindows();
        },
      },
      emitProgress,
    });
    return runtime;
  };

  const settleRelocationJournals = async (): Promise<void> => {
    try {
      for (const report of await recoverRelocations(engineDeps())) {
        if (
          report.action !== 'cleanup-finished' &&
          report.action !== 'discarded' &&
          report.action !== 'commit-completed' &&
          report.action !== 'resume-available'
        ) {
          console.error('[overlook] relocation recovery', report.libraryId, report.action, report.detail ?? '');
        }
      }
    } catch (error) {
      if (!(error instanceof LibraryRegistryError)) throw error;
    }
    const cloneRuntime = getCloneRuntime();
    await cloneRuntime.recoverCommitted();
    registerCloneIpc(
      cloneRuntime,
      () => pickLibraryDirectory(deps.harnessEnv('OVERLOOK_PICK_LIBRARY_CLONE_DIR')),
      () => pickKeyFileDestination(deps.harnessEnv('OVERLOOK_PICK_CLONE_RECOVERY_KEY'), 'Overlook Clone Recovery.key'),
    );
  };

  const reportStartupFailures = async (showError: (title: string, message: string) => void): Promise<boolean> => {
    if (
      !(await recoverDesktopStartupLibrary(
        {
          registry: deps.registryRuntime,
          open: switchLibrary,
          safeStorage: deps.safeStorage,
          registryFailure: (message) => showError('Library registry is damaged', message),
        },
        deps.harnessEnv,
      ))
    )
      return false;
    const entry = deps.registryRuntime.resolveActive();
    const hold = describeStartupLockHold(entry.path, entry.name, deps.instanceId);
    if (hold !== null) showError('Library is locked', hold);
    return true;
  };

  return { switchLibrary, getRelocationRuntime, getCloneRuntime, settleRelocationJournals, reportStartupFailures };
}
