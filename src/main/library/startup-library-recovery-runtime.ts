import { dialog } from 'electron';

import { pickLibraryCreateLocation, pickLibraryDirectory } from './library-picker.js';
import { recoverStartupLibrary, type StartupLibraryAction, type StartupLibraryRecoveryOptions } from './startup-library-recovery.js';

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
    choose: async ({ name, message }) => {
      if (actions !== undefined) {
        const next = actions.shift();
        return choices.find((choice) => choice === next) ?? 'quit';
      }
      const result = await dialog.showMessageBox({
        type: 'warning',
        title: 'Library unavailable',
        message: `Unable to open “${name}”`,
        detail: `${message}\n\nReconnect its storage and retry, open another library, or create a new one. Your existing library will not be replaced.`,
        buttons: ['Open another library…', 'Create new library…', 'Retry', 'Quit'],
        defaultId: 0,
        cancelId: 3,
        noLink: true,
      });
      return choices[result.response] ?? 'quit';
    },
    pickDirectory: () => pickLibraryDirectory(harnessEnv('OVERLOOK_PICK_LIBRARY_DIR')),
    pickCreateLocation: () => pickLibraryCreateLocation(harnessEnv('OVERLOOK_PICK_LIBRARY_CREATE_LOCATION')),
  });
}
