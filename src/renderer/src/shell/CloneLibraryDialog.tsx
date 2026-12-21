import { useEffect, useState, type ReactElement } from 'react';
import { defineMessages, useIntl } from 'react-intl';

import type { CloneFailure, CloneStatus } from '../../../shared/library/clone.js';
import { libraryDisplayNameSchema, truncateLibraryDisplayName } from '../../../shared/library/registry.js';
import { Button } from '../components/Button';
import { Dialog } from '../components/Dialog';
import { useFormats } from '../i18n/use-formats';

const messages = defineMessages({
  title: { id: 'libswitch.clone.title', defaultMessage: 'Clone library' },
  defaultName: { id: 'libswitch.clone.defaultName', defaultMessage: 'Copy of {name}' },
  name: { id: 'libswitch.clone.name', defaultMessage: 'Display name' },
  choose: { id: 'libswitch.clone.choose', defaultMessage: 'Choose destination…' },
  space: { id: 'libswitch.clone.space', defaultMessage: '{required} required · {available} available' },
  start: { id: 'libswitch.clone.start', defaultMessage: 'Clone' },
  close: { id: 'libswitch.clone.close', defaultMessage: 'Close' },
  cancel: { id: 'libswitch.clone.cancel', defaultMessage: 'Cancel clone' },
  resume: { id: 'libswitch.clone.resume', defaultMessage: 'Resume clone' },
  discard: { id: 'libswitch.clone.discard', defaultMessage: 'Discard staging' },
  interrupted: { id: 'libswitch.clone.interrupted', defaultMessage: 'Interrupted clone of {name}' },
  copied: { id: 'libswitch.clone.completed', defaultMessage: 'Created {name}.' },
  open: { id: 'libswitch.clone.open', defaultMessage: 'Open clone' },
  copying: { id: 'libswitch.clone.copying', defaultMessage: 'Copying library…' },
  copiedOriginals: { id: 'libswitch.clone.copiedOriginals', defaultMessage: '{copied} of {total} originals verified' },
  verifying: { id: 'libswitch.clone.verifying', defaultMessage: 'Verifying and registering the clone…' },
  openFailed: { id: 'libswitch.clone.openFailed', defaultMessage: 'The clone was created. It could not be opened now.' },
  'insufficient-space': { id: 'libswitch.clone.noSpace', defaultMessage: 'The destination needs more free space.' },
  'source-custody': { id: 'libswitch.clone.custody', defaultMessage: 'This library’s content or custody cannot be transferred safely.' },
  'source-changed': { id: 'libswitch.clone.sourceChanged', defaultMessage: 'The original library is missing or has changed.' },
  'destination-changed': { id: 'libswitch.clone.destinationChanged', defaultMessage: 'Reconnect or choose the destination again.' },
  cancelled: { id: 'libswitch.clone.cancelled', defaultMessage: 'Cloning was cancelled.' },
  failed: {
    id: 'libswitch.clone.failed',
    defaultMessage: 'Cloning could not finish. Check the destination, then resume or discard any remaining staging.',
  },
  busy: { id: 'libswitch.clone.busy', defaultMessage: 'A clone operation is already running.' },
  conflict: { id: 'libswitch.clone.conflict', defaultMessage: 'Resolve the existing clone operation before trying again.' },
  disabled: { id: 'libswitch.clone.disabled', defaultMessage: 'Library cloning is unavailable.' },
});

type CloneDialogTarget =
  | { readonly source: { id: string; name: string }; readonly pending?: never }
  | { readonly source?: never; readonly pending: CloneStatus['pending'][number] };

export function CloneLibraryDialog({
  target,
  onClose,
  onOpened,
}: {
  readonly target: CloneDialogTarget;
  readonly onClose: () => void;
  readonly onOpened: () => void;
}): ReactElement {
  const intl = useIntl();
  const { formatBytes, formatCount } = useFormats();
  const [name, setName] = useState(
    () => target.pending?.name ?? truncateLibraryDisplayName(intl.formatMessage(messages.defaultName, { name: target.source?.name })),
  );
  const [destination, setDestination] = useState<{ root: string; authorization: string } | null>(null);
  const [space, setSpace] = useState<{ requiredBytes: number; availableBytes: number } | null>(null);
  const [working, setWorking] = useState<'choose' | 'clone' | 'discard' | 'open' | null>(null);
  const [error, setError] = useState<CloneFailure | 'openFailed' | null>(null);
  const [createdId, setCreatedId] = useState<string | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [progress, setProgress] = useState<CloneStatus['progress']>(null);
  const [cancelling, setCancelling] = useState(false);
  const sourceId = target.pending === undefined ? target.source.id : target.pending.sourceId;
  const parsedName = libraryDisplayNameSchema.safeParse(name);

  useEffect(() => {
    if (working !== 'clone') return;
    const poll = window.setInterval(() => {
      void window.overlook.libraryClone
        .status()
        .then(({ pending, progress: current }) => {
          setVerifying(pending.some((clone) => clone.sourceId === sourceId && clone.state === 'verified'));
          if (current?.sourceId === sourceId) setProgress(current);
        })
        .catch(() => undefined);
    }, 400);
    return () => window.clearInterval(poll);
  }, [sourceId, working]);

  const choose = async (): Promise<void> => {
    setWorking('choose');
    setError(null);
    try {
      const picked = await window.overlook.libraryClone.pick();
      if (picked === null) return;
      setDestination(picked);
      setSpace(null);
      const result = await window.overlook.libraryClone.probe({ id: sourceId, ...picked });
      if (result.ok) setSpace(result);
      else setError(result.reason);
    } catch {
      setError('failed');
    } finally {
      setWorking(null);
    }
  };

  const clone = async (): Promise<void> => {
    setWorking('clone');
    setError(null);
    setVerifying(target.pending?.state === 'verified');
    setProgress(null);
    try {
      const result =
        target.pending !== undefined
          ? await window.overlook.libraryClone.resume({ id: target.pending.id })
          : destination !== null && parsedName.success
            ? await window.overlook.libraryClone.start({ id: sourceId, name: parsedName.data, ...destination })
            : null;
      if (result?.ok === true) setCreatedId(result.id);
      else if (result !== null) setError(result.reason);
    } catch {
      setError('failed');
    } finally {
      setWorking(null);
      setCancelling(false);
    }
  };

  const discard = async (id: string): Promise<void> => {
    setWorking('discard');
    setError(null);
    try {
      const result = await window.overlook.libraryClone.discard({ id });
      if (result.ok) onClose();
      else setError(result.reason);
    } catch {
      setError('failed');
    } finally {
      setWorking(null);
    }
  };

  const open = async (id: string): Promise<void> => {
    setWorking('open');
    try {
      const result = await window.overlook.libraries.open({ id });
      if (result.ok) onOpened();
      else setError('openFailed');
    } catch {
      setError('openFailed');
    } finally {
      setWorking(null);
    }
  };

  const canStart = working === null && parsedName.success && space !== null && space.availableBytes >= space.requiredBytes;
  return (
    <Dialog
      open
      title={intl.formatMessage(messages.title)}
      icon="folder"
      width={460}
      {...(working === null ? { onClose } : {})}
      footer={
        <>
          {working === 'clone' ? (
            <Button
              variant="ghost"
              disabled={cancelling}
              onClick={() => {
                setCancelling(true);
                void window.overlook.libraryClone
                  .cancel({ id: sourceId })
                  .then(({ cancelled }) => {
                    if (!cancelled) setCancelling(false);
                  })
                  .catch(() => setCancelling(false));
              }}
            >
              {intl.formatMessage(messages.cancel)}
            </Button>
          ) : (
            <Button variant="ghost" disabled={working !== null} onClick={onClose}>
              {intl.formatMessage(messages.close)}
            </Button>
          )}
          {createdId !== null ? (
            <Button variant="primary" disabled={working !== null} onClick={() => void open(createdId)}>
              {intl.formatMessage(messages.open)}
            </Button>
          ) : null}
          {createdId === null && target.pending !== undefined && working !== 'clone' ? (
            <>
              <Button variant="ghost" disabled={working !== null} onClick={() => void discard(target.pending.id)}>
                {intl.formatMessage(messages.discard)}
              </Button>
              <Button variant="primary" disabled={working !== null} onClick={() => void clone()}>
                {intl.formatMessage(messages.resume)}
              </Button>
            </>
          ) : null}
          {createdId === null && target.source !== undefined && working !== 'clone' ? (
            <Button variant="primary" disabled={!canStart} onClick={() => void clone()}>
              {intl.formatMessage(messages.start)}
            </Button>
          ) : null}
        </>
      }
    >
      {createdId !== null ? <p role="status">{intl.formatMessage(messages.copied, { name })}</p> : null}
      {working === 'clone' ? <p role="status">{intl.formatMessage(verifying ? messages.verifying : messages.copying)}</p> : null}
      {working === 'clone' && progress !== null && progress.total > 0 ? (
        <p className="prose-note">
          {intl.formatMessage(messages.copiedOriginals, { copied: formatCount(progress.copied), total: formatCount(progress.total) })}
        </p>
      ) : null}
      {createdId === null && working !== 'clone' && target.pending !== undefined ? (
        <p>{intl.formatMessage(messages.interrupted, { name })}</p>
      ) : null}
      {createdId === null && working !== 'clone' && target.source !== undefined ? (
        <>
          <label className="ovl-libswitch__label" htmlFor="clone-name">
            {intl.formatMessage(messages.name)}
          </label>
          <input
            className="ovl-libswitch__input"
            id="clone-name"
            value={name}
            autoFocus
            aria-invalid={!parsedName.success}
            onChange={(event) => setName(event.currentTarget.value)}
          />
          <Button size="sm" icon="folder" disabled={working !== null} onClick={() => void choose()}>
            {intl.formatMessage(messages.choose)}
          </Button>
          {destination === null ? null : <p className="prose-note">{destination.root}</p>}
          {space === null ? null : (
            <p role="status">
              {intl.formatMessage(messages.space, {
                required: formatBytes(space.requiredBytes),
                available: formatBytes(space.availableBytes),
              })}
            </p>
          )}
        </>
      ) : null}
      {error === null ? null : (
        <p className="ovl-libswitch__error" role="alert">
          {intl.formatMessage(messages[error])}
        </p>
      )}
    </Dialog>
  );
}
