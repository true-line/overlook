import { useCallback, useEffect, useState, type ReactElement } from 'react';
import { defineMessages, useIntl } from 'react-intl';
import { Button } from '../components/Button';
import { Dialog } from '../components/Dialog';
import type { KeyringEntry } from './keyring-entry.js';
import type { HeldKeyMigrationPreflight, HeldKeyMigrationState } from '../../../shared/keyring/migration.js';

const messages = defineMessages({
  action: { id: 'keyMigration.action', defaultMessage: 'Migrate KEY #{id}…' },
  title: { id: 'keyMigration.title', defaultMessage: 'Migrate imported key custody' },
  note: {
    id: 'keyMigration.note',
    defaultMessage:
      'Move these files to this device’s write key. Library work pauses during migration. The imported key stays on this device.',
  },
  plan: {
    id: 'keyMigration.plan',
    defaultMessage:
      'KEY #{source} → KEY #{target}: {photos, plural, one {# photo} other {# photos}} and {sidecars, plural, one {# sidecar reference} other {# sidecar references}}.',
  },
  start: { id: 'keyMigration.start', defaultMessage: 'Start migration' },
  stop: { id: 'keyMigration.stop', defaultMessage: 'Stop migration' },
  close: { id: 'keyMigration.close', defaultMessage: 'Close' },
  running: { id: 'keyMigration.running', defaultMessage: '{migrated} files migrated; {scanned} checked.' },
  cancelling: { id: 'keyMigration.cancelling', defaultMessage: 'Stopping after the current file is safe.' },
  complete: {
    id: 'keyMigration.complete',
    defaultMessage: '{migrated} files migrated. Back up to update remote custody. The imported key remains on this device.',
  },
  partial: { id: 'keyMigration.partial', defaultMessage: '{migrated} files migrated; {failed} files need attention. Try again to resume.' },
  cancelled: { id: 'keyMigration.cancelled', defaultMessage: 'Stopped after {migrated} files. Completed files remain migrated.' },
  unavailable: { id: 'keyMigration.unavailable', defaultMessage: 'This key is not available for migration.' },
  busy: { id: 'keyMigration.busy', defaultMessage: 'Wait for current library work to finish.' },
  stale: { id: 'keyMigration.stale', defaultMessage: 'The library or keys changed. Close and try again.' },
  domain: { id: 'keyMigration.domain', defaultMessage: 'Protected and scoped items require their own custody migration.' },
  provider: {
    id: 'keyMigration.provider',
    defaultMessage: 'This backup provider cannot preserve the required ciphertext generations. The migration did not start.',
  },
  offloaded: { id: 'keyMigration.offloaded', defaultMessage: 'Restore the affected photos’ offloaded originals before migrating.' },
  io: { id: 'keyMigration.io', defaultMessage: 'Migration encountered a file error. Completed files stay migrated; try again to resume.' },
  recovery: {
    id: 'keyMigration.recovery',
    defaultMessage: 'Key custody needs recovery. Reopen this library to reconcile the interrupted migration.',
  },
});

const IDLE: HeldKeyMigrationState = {
  revision: 0,
  status: 'idle',
  sourceId: null,
  targetId: null,
  scanned: 0,
  migrated: 0,
  failed: 0,
  reason: null,
};

export function KeyMigrationPanel({
  keys,
  refresh,
}: {
  readonly keys: readonly KeyringEntry[];
  readonly refresh: () => void;
}): ReactElement | null {
  const intl = useIntl();
  const api = window.overlook.keyMigration;
  const [state, setState] = useState<HeldKeyMigrationState>(IDLE);
  const [plan, setPlan] = useState<HeldKeyMigrationPreflight | null>(null);
  const [error, setError] = useState(false);
  const [starting, setStarting] = useState(false);
  const active = state.status === 'running' || state.status === 'cancelling';
  const receive = useCallback((next: HeldKeyMigrationState) => {
    setState((current) => (next.revision > current.revision ? next : current));
  }, []);
  useEffect(() => {
    if (api === undefined) return;
    let live = true;
    const update = (next: HeldKeyMigrationState): void => {
      if (!live) return;
      receive(next);
      if (next.status !== 'running' && next.status !== 'cancelling' && next.status !== 'idle') refresh();
    };
    void api
      .status()
      .then(update)
      .catch(() => {
        if (live) setError(true);
      });
    const off = api.onProgress(update);
    return () => {
      live = false;
      off();
    };
  }, [api, refresh, receive]);
  if (api === undefined) return null;
  const eligible = keys.filter(
    (key) =>
      key.present &&
      !key.active &&
      !key.databaseKey &&
      key.kind === 'library' &&
      (key.origin === 'imported' || key.origin === 'received') &&
      key.usage.photos + key.usage.sidecars > 0,
  );
  const reason = plan?.allowed === false ? plan.reason : state.reason;
  const explanation =
    reason === null
      ? null
      : intl.formatMessage(
          {
            unavailable: messages.unavailable,
            busy: messages.busy,
            'stale-plan': messages.stale,
            'unsupported-domain': messages.domain,
            'provider-versioning': messages.provider,
            'originals-not-local': messages.offloaded,
            io: messages.io,
            'recovery-required': messages.recovery,
          }[reason],
        );
  const summary = (() => {
    switch (state.status) {
      case 'idle':
        return null;
      case 'running':
        return intl.formatMessage(messages.running, { migrated: state.migrated, scanned: state.scanned });
      case 'cancelling':
        return intl.formatMessage(messages.cancelling);
      case 'complete':
        return intl.formatMessage(messages.complete, { migrated: state.migrated });
      case 'partial':
        return intl.formatMessage(messages.partial, { migrated: state.migrated, failed: state.failed });
      case 'cancelled':
        return intl.formatMessage(messages.cancelled, { migrated: state.migrated });
      case 'failed':
        return intl.formatMessage(messages.io);
    }
  })();
  const stop = (): void => {
    void api
      .cancel()
      .then(receive)
      .catch(() => setError(true));
  };
  const close = (): void => {
    if (active) stop();
    else {
      setPlan(null);
      setError(false);
    }
  };
  return (
    <>
      {eligible.map((key) => (
        <Button
          key={key.id}
          variant="secondary"
          disabled={active || starting}
          data-testid={`keyring-migrate-${String(key.id)}`}
          onClick={() => {
            setError(false);
            setStarting(true);
            void api
              .preflight({ id: key.id })
              .then((next) => {
                setPlan(next);
                setState((current) => ({ ...IDLE, revision: current.revision }));
              })
              .catch(() => setError(true))
              .finally(() => setStarting(false));
          }}
        >
          {intl.formatMessage(messages.action, { id: key.id })}
        </Button>
      ))}
      {plan !== null || active ? (
        <Dialog
          open
          title={intl.formatMessage(messages.title)}
          icon="key-round"
          width={440}
          onClose={close}
          footer={
            <>
              <Button variant="secondary" data-testid="keyring-migration-close" onClick={close} disabled={state.status === 'cancelling'}>
                {intl.formatMessage(active ? messages.stop : messages.close)}
              </Button>
              {plan?.allowed && state.status === 'idle' ? (
                <Button
                  disabled={starting || error}
                  data-testid="keyring-migration-start"
                  onClick={() => {
                    if (plan.token === null) return;
                    setStarting(true);
                    setError(false);
                    void api
                      .start({ token: plan.token })
                      .then(receive)
                      .catch(() => setError(true))
                      .finally(() => setStarting(false));
                  }}
                >
                  {intl.formatMessage(messages.start)}
                </Button>
              ) : null}
            </>
          }
        >
          <p className="prose-note">{intl.formatMessage(messages.note)}</p>
          {plan?.allowed ? (
            <p>
              {intl.formatMessage(messages.plan, {
                source: plan.sourceId,
                target: plan.targetId,
                photos: plan.photos,
                sidecars: plan.sidecars,
              })}
            </p>
          ) : null}
          <div role="status" aria-live="polite" data-testid="keyring-migration-status">
            {summary}
          </div>
          {explanation !== null || error ? <div role="alert">{explanation ?? intl.formatMessage(messages.stale)}</div> : null}
        </Dialog>
      ) : null}
    </>
  );
}
