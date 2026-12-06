import { defineMessages, type IntlShape } from 'react-intl';
import type { AppAction } from '../../../shared/library/app-state.js';
type PendingToast = Extract<AppAction, { type: 'toast/shown' }>['toast'];

const messages = defineMessages({
  conflict: { id: 'backup.cloudChangesNeedReview', defaultMessage: 'Cloud changes need review before syncing' },
  pending: { id: 'backup.indexPending', defaultMessage: 'Backup index pending — will retry' },
});

export function backupIndexPendingToast(intl: Pick<IntlShape, 'formatMessage'>, cloudConflict?: boolean): PendingToast {
  return {
    title: intl.formatMessage(cloudConflict === true ? messages.conflict : messages.pending),
    tone: 'red',
    action: 'retry-backup',
  };
}
