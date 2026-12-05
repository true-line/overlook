import { useEffect, useId, useState, type ReactElement } from 'react';
import { defineMessages, useIntl, type MessageDescriptor } from 'react-intl';

import type { CloudLibrary, CloudLibraryProgress, CloudLibrarySyncFailure } from '../../../shared/library/cloud-library.js';
import { Badge } from '../components/Badge.js';
import { Button } from '../components/Button.js';
import { Dialog } from '../components/Dialog.js';
import { ProgressBar } from '../components/ProgressBar.js';
import { WORD_SEPARATOR } from '../components/word-separator.js';
import { RecoveryKeyDropTarget } from '../restore/RecoveryKeyDropTarget.js';
import '../restore/restore.css';

const messages = defineMessages({
  name: { id: 'libswitch.cloud.name', defaultMessage: 'Library {id}' },
  remote: { id: 'libswitch.cloud.remote', defaultMessage: 'Remote' },
  hint: { id: 'libswitch.cloud.hint', defaultMessage: '{provider} · Sync to this device before opening' },
  unavailable: { id: 'libswitch.cloud.unavailable', defaultMessage: 'Cloud libraries are unavailable. Try again.' },
  retry: { id: 'libswitch.cloud.retry', defaultMessage: 'Retry cloud discovery' },
  title: { id: 'libswitch.cloud.title', defaultMessage: 'Open cloud library' },
  instruction: {
    id: 'libswitch.cloud.instruction',
    defaultMessage:
      'Choose the recovery key and enter its password to sync a local copy. The source backup stays read-only from this copy.',
  },
  password: { id: 'libswitch.cloud.password', defaultMessage: 'Recovery-key password' },
  confirm: { id: 'libswitch.cloud.confirm', defaultMessage: 'Sync & Open' },
  back: { id: 'libswitch.cloud.back', defaultMessage: 'Back to libraries' },
  cancel: { id: 'libswitch.cloud.cancel', defaultMessage: 'Cancel sync' },
  canceling: { id: 'libswitch.cloud.canceling', defaultMessage: 'Canceling sync…' },
  wrongKey: {
    id: 'libswitch.cloud.wrongKey',
    defaultMessage: 'Check that the recovery key and its password belong to this library.',
  },
  disconnected: { id: 'libswitch.cloud.disconnected', defaultMessage: 'Reconnect the cloud account in Settings and try again.' },
  offline: { id: 'libswitch.cloud.offline', defaultMessage: 'The cloud account could not be reached. Try again.' },
  diskSpace: { id: 'libswitch.cloud.diskSpace', defaultMessage: 'Free up disk space on this device and try again.' },
  busy: { id: 'libswitch.cloud.busy', defaultMessage: 'Wait for the active backup or restore to finish, then try again.' },
  cancelled: { id: 'libswitch.cloud.cancelled', defaultMessage: 'Sync canceled. You can try again.' },
  excluded: {
    id: 'libswitch.cloud.excluded',
    defaultMessage: 'This backup excludes originals. Include them in the backup on the source device and try again.',
  },
  openFailed: { id: 'libswitch.cloud.openFailed', defaultMessage: 'Sync finished. Open the local copy from the library list.' },
  failed: { id: 'libswitch.cloud.failed', defaultMessage: 'Overlook could not sync a complete copy of this library. Try again.' },
  discovering: { id: 'libswitch.cloud.discovering', defaultMessage: 'Checking cloud backup…' },
  verifying: { id: 'libswitch.cloud.verifying', defaultMessage: 'Verifying cloud backup…' },
  downloading: { id: 'libswitch.cloud.downloading', defaultMessage: 'Downloading and verifying files…' },
  rebuilding: { id: 'libswitch.cloud.rebuilding', defaultMessage: 'Rebuilding thumbnails and catalog…' },
  activating: { id: 'libswitch.cloud.activating', defaultMessage: 'Preparing local library…' },
  complete: { id: 'libswitch.cloud.complete', defaultMessage: 'Opening library…' },
  count: { id: 'libswitch.cloud.count', defaultMessage: '{done, number} / {total, number}' },
});

const failureCopy: Record<CloudLibrarySyncFailure, MessageDescriptor> = {
  auth: messages.disconnected,
  offline: messages.offline,
  'disk-space': messages.diskSpace,
  'wrong-key': messages.wrongKey,
  busy: messages.busy,
  cancelled: messages.cancelled,
  excluded: messages.excluded,
  'open-failed': messages.openFailed,
  corrupt: messages.failed,
  unsupported: messages.failed,
  'destructive-authorization': messages.failed,
  io: messages.failed,
};

export function CloudLibraryRow({ library, onSelect }: { library: CloudLibrary; onSelect: () => void }): ReactElement {
  const intl = useIntl();
  return (
    <li className="ovl-libswitch__row" data-cloud-library-id={library.id}>
      <button type="button" className="ovl-libswitch__rowbtn" onClick={onSelect}>
        <span className="ovl-libswitch__rowmain">
          <span className="ovl-libswitch__name ovl-libswitch__cloud-label">
            <span className="mono-data">
              {intl.formatMessage(messages.name, { id: library.id })}
              {WORD_SEPARATOR}
            </span>
            <Badge tone="cyan">{intl.formatMessage(messages.remote)}</Badge>
          </span>
          {WORD_SEPARATOR}
          <span className="ovl-libswitch__hint">{intl.formatMessage(messages.hint, { provider: library.providerLabel })}</span>
        </span>
      </button>
    </li>
  );
}

export function CloudLibraryListError({ onRetry }: { onRetry: () => void }): ReactElement {
  const intl = useIntl();
  return (
    <li>
      <p className="prose-note" role="status">
        {intl.formatMessage(messages.unavailable)}
      </p>
      <Button size="sm" onClick={onRetry}>
        {intl.formatMessage(messages.retry)}
      </Button>
    </li>
  );
}

export function CloudLibraryDialog({
  library,
  onBack,
  onOpen,
}: {
  readonly library: CloudLibrary;
  readonly onBack: () => void;
  readonly onOpen: () => void;
}): ReactElement {
  const intl = useIntl();
  const formId = useId();
  const [keyPath, setKeyPath] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [running, setRunning] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [failure, setFailure] = useState<CloudLibrarySyncFailure | null>(null);
  const [progress, setProgress] = useState<CloudLibraryProgress | null>(null);

  useEffect(
    () =>
      window.overlook.libraries.onRemoteSyncProgress((next) => {
        if (next.id === library.id) setProgress(next);
      }),
    [library.id],
  );

  const sync = async (): Promise<void> => {
    if (running || keyPath === null || password === '') return;
    setRunning(true);
    setFailure(null);
    setProgress(null);
    setPassword('');
    try {
      const result = await window.overlook.libraries.syncRemote({ id: library.id, providerId: library.providerId, keyPath, password });
      if (result.failure === null) onOpen();
      else setFailure(result.failure);
    } catch {
      setFailure('io');
    } finally {
      setRunning(false);
      setCanceling(false);
    }
  };

  const cancel = (): void => {
    setCanceling(true);
    void window.overlook.libraries.cancelRemoteSync({ id: library.id }).catch(() => setCanceling(false));
  };
  const canSync = failure !== 'open-failed';
  const stage = intl.formatMessage(messages[canceling ? 'canceling' : (progress?.stage ?? 'discovering')]);
  return (
    <Dialog
      open
      title={intl.formatMessage(messages.title)}
      icon="cloud"
      onClose={running ? undefined : onBack}
      footer={
        running ? (
          <Button disabled={canceling || progress?.stage === 'complete'} onClick={cancel}>
            {intl.formatMessage(messages.cancel)}
          </Button>
        ) : (
          <>
            <Button onClick={onBack}>{intl.formatMessage(messages.back)}</Button>
            {canSync ? (
              <Button variant="primary" type="submit" form={formId} disabled={keyPath === null || password === ''}>
                {intl.formatMessage(messages.confirm)}
              </Button>
            ) : null}
          </>
        )
      }
    >
      <p className="mono-data ovl-libswitch__cloud-label">{intl.formatMessage(messages.name, { id: library.id })}</p>
      {failure === null ? null : (
        <p className="prose-note" role="alert">
          {intl.formatMessage(failureCopy[failure])}
        </p>
      )}
      {running ? (
        <div role="status">
          {progress === null || progress.total === 0 || canceling ? (
            <p className="prose-note">{stage}</p>
          ) : (
            <ProgressBar
              value={progress.done}
              max={progress.total}
              label={stage}
              detail={intl.formatMessage(messages.count, { done: progress.done, total: progress.total })}
            />
          )}
        </div>
      ) : canSync ? (
        <form
          id={formId}
          onSubmit={(event) => {
            event.preventDefault();
            void sync();
          }}
        >
          <p className="prose-note">{intl.formatMessage(messages.instruction)}</p>
          <RecoveryKeyDropTarget path={keyPath} onPathChange={setKeyPath} />
          <label className="ovl-restore__field">
            <span>{intl.formatMessage(messages.password)}</span>
            <input
              type="password"
              autoComplete="off"
              maxLength={1024}
              value={password}
              onChange={(event) => setPassword(event.currentTarget.value)}
            />
          </label>
        </form>
      ) : null}
    </Dialog>
  );
}
