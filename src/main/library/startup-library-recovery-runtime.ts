import { dialog } from 'electron';
import { writeFileSync } from 'node:fs';

import { pickLibraryCreateLocation, pickLibraryDirectory } from './library-picker.js';
import { recoverStartupLibrary, type StartupLibraryAction, type StartupLibraryRecoveryOptions } from './startup-library-recovery.js';
import { chooseStartupLibraryAction } from './startup-library-dialog.js';
import { verifyStartupLibrary } from './startup-library-probe.js';

export function recoverDesktopStartupLibrary(
  options: Pick<StartupLibraryRecoveryOptions, 'registry' | 'open' | 'safeStorage' | 'registryFailure'>,
  harnessEnv: (name: string) => string | undefined,
): Promise<boolean> {
  // Like the existing picker fixtures, these choices are never read in a
  // packaged app. Consume them once so an invalid target cannot spin a test.
  const fixture = harnessEnv('OVERLOOK_STARTUP_LIBRARY_ACTION');
  const actions = fixture?.split(',');
  const choices: readonly StartupLibraryAction[] = ['open', 'create', 'retry', 'quit'];
  return recoverStartupLibrary({
    ...options,
    validate: (directory) => verifyStartupLibrary(directory, options.safeStorage()),
    registryFailure: (message) => {
      const report = harnessEnv('OVERLOOK_STARTUP_ERROR_REPORT');
      if (report !== undefined) writeFileSync(report, JSON.stringify({ message }));
      else options.registryFailure(message);
    },
    choose: async ({ name, message }) => {
      if (actions !== undefined) {
        const next = actions.shift();
        return choices.find((choice) => choice === next) ?? 'quit';
      }
      return chooseStartupLibraryAction({ name, message }, (settings) => dialog.showMessageBox(settings));
    },
    pickDirectory: () => pickLibraryDirectory(harnessEnv('OVERLOOK_PICK_LIBRARY_DIR')),
    pickCreateLocation: () => pickLibraryCreateLocation(harnessEnv('OVERLOOK_PICK_LIBRARY_CREATE_LOCATION')),
  });
}
