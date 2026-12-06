import type { AppAction } from '../../../shared/library/app-state.js';
type PendingToast = Extract<AppAction, { type: 'toast/shown' }>['toast'];

export function backupIndexPendingToast(cloudConflict?: boolean): PendingToast {
  return {
    title: cloudConflict === true ? 'Cloud changes need review before syncing' : 'Backup index pending — will retry',
    tone: 'red',
    action: 'retry-backup',
  };
}
