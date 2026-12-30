import { defineMessages, type IntlShape } from 'react-intl';
import type { AppAction } from '../../../shared/library/app-state.js';
import type { BackupCheckFailure } from '../../../shared/backup/backup-check-failure.js';
type PendingToast = Extract<AppAction, { type: 'toast/shown' }>['toast'];

const messages = defineMessages({
  conflict: { id: 'backup.cloudChangesNeedReview', defaultMessage: 'Cloud changes need review before syncing' },
  pending: { id: 'backup.indexPending', defaultMessage: 'Backup index pending — will retry' },
});

const checkFailureMessages = defineMessages({
  auth: { id: 'backup.cloudCheck.auth', defaultMessage: 'Check the backup provider connection in Settings' },
  quota: { id: 'backup.cloudCheck.quota', defaultMessage: 'Cloud backup storage is full' },
  unavailable: { id: 'backup.cloudCheck.unavailable', defaultMessage: 'Could not check cloud backup' },
});

export function backupIncompleteToast(
  intl: Pick<IntlShape, 'formatMessage'>,
  {
    cloudConflict,
    cloudCheckFailure,
  }: {
    readonly cloudConflict?: boolean | undefined;
    readonly cloudCheckFailure?: BackupCheckFailure | undefined;
  },
): PendingToast {
  const message =
    cloudCheckFailure === undefined
      ? cloudConflict === true
        ? messages.conflict
        : messages.pending
      : checkFailureMessages[cloudCheckFailure];
  return {
    title: intl.formatMessage(message),
    tone: 'red',
    action: 'retry-backup',
  };
}
