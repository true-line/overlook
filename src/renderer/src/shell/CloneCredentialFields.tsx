import { useId, type ReactElement } from 'react';
import { defineMessages, useIntl } from 'react-intl';

import type { CloneCredentialsRequest, CloneRequirements } from '../../../shared/library/clone.js';
import { Button } from '../components/Button';

type Requirement = Extract<CloneRequirements, { ok: true }>;
type Passwords = {
  readonly source?: string;
  readonly next?: string;
  readonly confirm?: string;
  readonly recovery?: string;
  readonly confirmRecovery?: string;
};
export interface CloneCredentialDraft {
  readonly lock: Passwords;
  readonly albums: Readonly<Record<string, Passwords>>;
  readonly recovery: { readonly path: string; readonly authorization: string } | null;
}

const messages = defineMessages({
  lock: { id: 'libswitch.clone.lock', defaultMessage: 'Library lock' },
  album: { id: 'libswitch.clone.album', defaultMessage: 'Protected album {number}' },
  source: { id: 'libswitch.clone.sourcePassword', defaultMessage: 'Source password' },
  next: { id: 'libswitch.clone.destinationPassword', defaultMessage: 'New clone password' },
  confirm: { id: 'libswitch.clone.confirmPassword', defaultMessage: 'Confirm new password' },
  recovery: { id: 'libswitch.clone.recoveryPassword', defaultMessage: 'Recovery key password' },
  confirmRecovery: { id: 'libswitch.clone.confirmRecovery', defaultMessage: 'Confirm recovery key password' },
  chooseRecovery: { id: 'libswitch.clone.chooseRecovery', defaultMessage: 'Choose where to save the recovery key…' },
  lockHelp: {
    id: 'libswitch.clone.lockHelp',
    defaultMessage:
      'The clone keeps the source’s lock policy. Save its own recovery key before it opens. Set up Touch ID for the clone after unlocking it.',
  },
  albumHelp: {
    id: 'libswitch.clone.albumHelp',
    defaultMessage:
      'Authorize each protected album by its position in the library’s protected album list. Choose a different new password for each.',
  },
});

export function cloneCredentialsRequest(requirements: Requirement, draft: CloneCredentialDraft): CloneCredentialsRequest | null {
  if (requirements.appLock === 'open-and-unlock') return null;
  const albums: CloneCredentialsRequest['albums'] = [];
  for (const albumId of requirements.albums) {
    const entry = draft.albums[albumId];
    if (!entry?.source || !entry.next || entry.next !== entry.confirm) return null;
    albums.push({ albumId, sourcePassword: entry.source, destinationPassword: entry.next });
  }
  if (requirements.appLock === 'ordinary') return { albums };
  const { source, next, confirm, recovery, confirmRecovery } = draft.lock;
  if (!source || !next || next !== confirm || !recovery || recovery !== confirmRecovery || draft.recovery === null) return null;
  return {
    albums,
    appLock: { sourcePassword: source, destinationPassword: next, recoveryPassword: recovery, recoveryGrant: draft.recovery.authorization },
  };
}

function PasswordFields({
  values,
  onChange,
  recovery = false,
}: {
  values: Passwords;
  onChange: (value: Passwords) => void;
  recovery?: boolean;
}): ReactElement {
  const intl = useIntl();
  const id = useId();
  const fields: readonly (keyof Passwords)[] = recovery
    ? ['source', 'next', 'confirm', 'recovery', 'confirmRecovery']
    : ['source', 'next', 'confirm'];
  return (
    <>
      {fields.map((field) => (
        <div key={field}>
          <label className="ovl-libswitch__label" htmlFor={`${id}-${field}`}>
            {intl.formatMessage(messages[field])}
          </label>
          <input
            id={`${id}-${field}`}
            className="ovl-libswitch__input"
            type="password"
            value={values[field] ?? ''}
            maxLength={1024}
            autoComplete={field === 'source' ? 'current-password' : 'new-password'}
            onChange={(event) => onChange({ ...values, [field]: event.currentTarget.value })}
          />
        </div>
      ))}
    </>
  );
}

export function CloneCredentialFields({
  requirements,
  draft,
  setDraft,
  onPickRecovery,
}: {
  requirements: Requirement;
  draft: CloneCredentialDraft;
  setDraft: (value: CloneCredentialDraft) => void;
  onPickRecovery: () => void;
}): ReactElement {
  const intl = useIntl();
  return (
    <>
      {requirements.appLock === 'authorize' ? (
        <fieldset>
          <legend>{intl.formatMessage(messages.lock)}</legend>
          <p className="prose-note">{intl.formatMessage(messages.lockHelp)}</p>
          <PasswordFields values={draft.lock} onChange={(lock) => setDraft({ ...draft, lock })} recovery />
          <Button size="sm" icon="folder" onClick={onPickRecovery}>
            {intl.formatMessage(messages.chooseRecovery)}
          </Button>
          {draft.recovery === null ? null : <p className="prose-note">{draft.recovery.path}</p>}
        </fieldset>
      ) : null}
      {requirements.albums.length > 0 ? <p className="prose-note">{intl.formatMessage(messages.albumHelp)}</p> : null}
      {requirements.albums.map((albumId, index) => (
        <fieldset key={albumId}>
          <legend>{intl.formatMessage(messages.album, { number: index + 1 })}</legend>
          <PasswordFields
            values={draft.albums[albumId] ?? {}}
            onChange={(value) => setDraft({ ...draft, albums: { ...draft.albums, [albumId]: value } })}
          />
        </fieldset>
      ))}
    </>
  );
}
