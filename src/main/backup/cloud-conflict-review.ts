import type { MessageBoxOptions, MessageBoxReturnValue } from 'electron';
import type { CloudChoice } from '../../shared/backup/cloud-sync-merge.js';
import type { CloudReview } from './cloud-sync-state.js';
import { raceWithAbort } from './provider.js';
import { disclosureConflictPages } from './cloud-disclosure-review.js';

/** Decisions stay in main and are revalidated after all IO and dialogs.
 * Opaque protected records are never printed or exposed to the renderer. */
export async function reviewCloudChanges(
  review: CloudReview,
  signal: AbortSignal,
  show: (options: MessageBoxOptions) => Promise<MessageBoxReturnValue>,
): Promise<Readonly<Record<string, CloudChoice>> | null> {
  const choices: Record<string, CloudChoice> = {};
  if (review.conflicts.length === 0) {
    const result = await raceWithAbort(
      show({
        type: 'question',
        title: 'Sync this cloud library',
        message: 'Combine this device with the cloud library?',
        detail:
          'The original common version is unavailable. Both versions are preserved, and missing items are kept rather than treated as deletions. Conflicting changes require a choice.',
        buttons: ['Cancel', 'Combine libraries'],
        defaultId: 0,
        cancelId: 0,
        signal,
      }),
      signal,
    );
    return result.response === 1 ? choices : null;
  }
  for (const conflict of review.conflicts) {
    signal.throwIfAborted();
    if (conflict.path[0] === 'disclosureConfiguration') {
      const pages = disclosureConflictPages(conflict);
      for (const [index, detail] of pages.entries()) {
        const final = index === pages.length - 1;
        const result = await raceWithAbort(
          show({
            type: 'question',
            title: 'Review disclosure changes',
            message: `Disclosure differences (${String(index + 1)}/${String(pages.length)})`,
            detail: `${detail}\n\nThe final choice keeps one complete disclosure policy and its overrides. Both published versions remain recoverable.`,
            buttons: final ? ['Cancel', 'Keep this device', 'Use cloud change'] : ['Cancel', 'Continue review'],
            defaultId: 0,
            cancelId: 0,
            signal,
          }),
          signal,
        );
        signal.throwIfAborted();
        if ((!final && result.response !== 1) || (final && result.response !== 1 && result.response !== 2)) return null;
        if (final) choices[conflict.id] = result.response === 1 ? 'local' : 'cloud';
      }
      continue;
    }
    const protectedRecord = conflict.path[0]?.startsWith('protected') === true || conflict.path[0] === 'scopedFamilies';
    const summary = (value: unknown, present: boolean): string =>
      !present ? '(removed)' : protectedRecord ? '(encrypted records; choose the complete version)' : JSON.stringify(value).slice(0, 1500);
    const result = await raceWithAbort(
      show({
        type: 'question',
        title: 'Review cloud changes',
        message: 'Choose which conflicting change to keep',
        detail: `${conflict.path.join(' / ')}\n\nThis device: ${summary(conflict.local, conflict.localPresent)}\n\nCloud library: ${summary(conflict.cloud, conflict.cloudPresent)}\n\nOther nonconflicting changes will be combined. Both published versions remain recoverable.`,
        buttons: ['Cancel', 'Keep this device', 'Use cloud change'],
        defaultId: 0,
        cancelId: 0,
        signal,
      }),
      signal,
    );
    if (result.response === 0) return null;
    choices[conflict.id] = result.response === 1 ? 'local' : 'cloud';
  }
  return choices;
}
