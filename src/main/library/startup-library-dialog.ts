import type { MessageBoxOptions } from 'electron';
import type { StartupLibraryAction } from './startup-library-recovery.js';

/** Electron reports Escape and window dismissal as cancelId, not as a
 * separate rejection. Keep dismissal in recovery; Quit needs its own click. */
export async function chooseStartupLibraryAction(
  failure: { name: string; message: string },
  show: (options: MessageBoxOptions) => Promise<{ response: number }>,
): Promise<StartupLibraryAction> {
  const result = await show({
    type: 'warning',
    title: 'Library unavailable',
    message: `Unable to open “${failure.name}”`,
    detail: `${failure.message}\n\nReconnect its storage and retry, open another library, or create a new one. Your existing library will not be replaced.`,
    buttons: ['Open another library…', 'Create new library…', 'Retry', 'Quit'],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  });
  const choices: readonly StartupLibraryAction[] = ['open', 'create', 'retry', 'quit'];
  return choices[result.response] ?? 'retry';
}
