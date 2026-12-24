import { useCallback, useEffect, useState, type ReactElement } from 'react';
import { defineMessages, useIntl } from 'react-intl';

import type { PortableCredentialProblem } from '../../../shared/ipc/portable-channels';
import { Button } from '../components/Button';
import { CopyableValue } from '../components/CopyableValue';
import { Dialog } from '../components/Dialog';
import { PasswordField } from '../components/PasswordField';
import { Segmented } from '../components/Segmented';

const messages = defineMessages({
  title: { id: 'portable.keyring.title', defaultMessage: 'Encrypted photo exports' },
  open: { id: 'portable.keyring.open', defaultMessage: 'Open encrypted export…' },
  remember: { id: 'portable.keyring.remember', defaultMessage: 'Import package key…' },
  rememberTitle: { id: 'portable.keyring.rememberTitle', defaultMessage: 'Import package key' },
  openTitle: { id: 'portable.keyring.openTitle', defaultMessage: 'Open encrypted export' },
  verify: { id: 'portable.keyring.verify', defaultMessage: 'Verify package' },
  extract: { id: 'portable.keyring.extract', defaultMessage: 'Extract files…' },
  importAction: { id: 'portable.keyring.importAction', defaultMessage: 'Choose key and package…' },
  importHint: {
    id: 'portable.keyring.importHint',
    defaultMessage: 'Choose the saved key file and a package it opens to remember this key on this device.',
  },
  hybridDowngrade: {
    id: 'portable.keyring.hybridDowngrade',
    defaultMessage:
      'Older Overlook versions cannot list or forget a remembered hybrid key. Forget it before downgrading or return to a compatible version to remove it.',
  },
  key: { id: 'portable.keyring.key', defaultMessage: 'Portable export key' },
  unsupportedKey: { id: 'portable.keyring.unsupportedKey', defaultMessage: 'Unsupported portable key' },
  credential: { id: 'portable.keyring.credential', defaultMessage: 'Open with' },
  passwordMode: { id: 'portable.keyring.passwordMode', defaultMessage: 'Package password' },
  keyMode: { id: 'portable.keyring.keyMode', defaultMessage: 'Key file' },
  keyPassword: { id: 'portable.keyring.keyPassword', defaultMessage: 'Key file password' },
  forget: { id: 'portable.keyring.forget', defaultMessage: 'Forget…' },
  cancel: { id: 'portable.keyring.cancel', defaultMessage: 'Cancel' },
  cancelling: { id: 'portable.keyring.cancelling', defaultMessage: 'Cancelling…' },
  work: { id: 'portable.keyring.work', defaultMessage: 'Checking encrypted package…' },
  close: { id: 'portable.keyring.close', defaultMessage: 'Close' },
  verified: { id: 'portable.keyring.verified', defaultMessage: 'The encrypted package and its contents verified successfully.' },
  extracted: { id: 'portable.keyring.extracted', defaultMessage: 'Verified files were extracted.' },
  imported: { id: 'portable.keyring.imported', defaultMessage: 'The verified package key is available in Keyring.' },
  error: { id: 'portable.keyring.error', defaultMessage: 'The package, credential, or destination could not be verified.' },
  unsupported: {
    id: 'portable.keyring.unsupported',
    defaultMessage: 'This package or key uses an unsupported encryption profile. Check which Overlook version supports it.',
  },
  mismatch: {
    id: 'portable.keyring.mismatch',
    defaultMessage: 'Choose a password or key file that matches this package.',
  },
  invalid: {
    id: 'portable.keyring.invalid',
    defaultMessage: 'The package or credential could not be verified. Check the files and password and try again.',
  },
  rememberedUnusable: {
    id: 'portable.keyring.rememberedUnusable',
    defaultMessage:
      'Remembered key {keyId} is invalid. Open the package with your saved key file and password. To remember it again, choose Forget for key {keyId}, then import it again.',
  },
  keyStoreUnavailable: {
    id: 'portable.keyring.keyStoreUnavailable',
    defaultMessage:
      'The operating system could not unlock the key store or open the remembered key. Unlock the key store and retry, or open the package with your saved key file and password.',
  },
  space: {
    id: 'portable.keyring.space',
    defaultMessage: 'There is not enough free space to extract this package. Free up space or choose another folder.',
  },
  extractedPath: { id: 'portable.keyring.extractedPath', defaultMessage: 'extracted files folder' },
});

type CredentialMode = 'password' | 'file';
type DialogMode = { readonly kind: 'open'; readonly id?: string } | { readonly kind: 'remember' };
type PortableState = Awaited<ReturnType<typeof window.overlook.portable.keys>>;
type PackageProblem = PortableCredentialProblem | 'insufficient-space';
const problemStatus = {
  'unsupported-profile': 'unsupported',
  'credential-profile-mismatch': 'mismatch',
  'invalid-package-or-credential': 'invalid',
  'key-store-unavailable': 'keyStoreUnavailable',
  'remembered-key-unusable': 'rememberedUnusable',
  'insufficient-space': 'space',
} as const satisfies Record<PackageProblem, keyof typeof messages>;

export function PortableKeyringSection(): ReactElement | null {
  const intl = useIntl();
  const api = window.overlook.portable;
  const [data, setData] = useState<PortableState | null>(null);
  const [dialog, setDialog] = useState<DialogMode | null>(null);
  const refresh = useCallback(() => {
    if (api !== undefined)
      void api
        .keys()
        .then(setData)
        .catch(() => setData(null));
  }, [api]);
  useEffect(refresh, [refresh]);

  if (api === undefined) return null;
  return (
    <section className="ovl-keyring">
      <div className="ovl-settings__keytitle">{intl.formatMessage(messages.title)}</div>
      <div className="ovl-settings__keyactions">
        <Button variant="secondary" onClick={() => setDialog({ kind: 'open' })}>
          {intl.formatMessage(messages.open)}
        </Button>
        <Button variant="secondary" disabled={data?.available !== true} onClick={() => setDialog({ kind: 'remember' })}>
          {intl.formatMessage(messages.remember)}
        </Button>
      </div>
      {data === null || data.keys.length === 0 ? null : (
        <ul className="ovl-keyring__list">
          {data.keys.map((key) => (
            <li className="ovl-keyring__row" key={key.id}>
              <div className="ovl-keyring__body">
                <span className="ovl-keyring__title">
                  {key.profile === 'unsupported' ? intl.formatMessage(messages.unsupportedKey) : key.label}
                </span>
                <span className="ovl-keyring__meta mono-data">{key.id.slice(0, 12)}</span>
              </div>
              {key.profile === 'unsupported' ? null : (
                <Button variant="ghost" disabled={!data.available} onClick={() => setDialog({ kind: 'open', id: key.id })}>
                  {intl.formatMessage(messages.open)}
                </Button>
              )}
              <Button
                variant="ghost"
                onClick={() => {
                  void api.forget({ id: key.id }).then(refresh).catch(refresh);
                }}
              >
                {intl.formatMessage(messages.forget)}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {dialog === null ? null : (
        <PortablePackageDialog
          mode={dialog}
          onClose={() => {
            setDialog(null);
            refresh();
          }}
        />
      )}
    </section>
  );
}

function PortablePackageDialog({ mode, onClose }: { readonly mode: DialogMode; readonly onClose: () => void }): ReactElement {
  const intl = useIntl();
  const [method, setMethod] = useState<CredentialMode>('password');
  const [password, setPassword] = useState('');
  type ProblemStatus = (typeof problemStatus)[PackageProblem];
  const [status, setStatus] = useState<'idle' | 'busy' | 'cancelling' | 'verified' | 'extracted' | 'imported' | 'error' | ProblemStatus>(
    'idle',
  );
  const [path, setPath] = useState<string | null>(null);
  const [problemKeyId, setProblemKeyId] = useState<string | undefined>();
  const remembered = mode.kind === 'open' ? mode.id : undefined;
  const busy = status === 'busy' || status === 'cancelling';
  const complete = status === 'verified' || status === 'extracted' || status === 'imported';
  const ready = !busy && !complete && (remembered !== undefined || password.length > 0);

  const start = (extract: boolean): void => {
    setStatus('busy');
    const api = window.overlook.portable;
    const run = async (): Promise<void> => {
      if (mode.kind === 'remember') {
        const result = await api.remember({ password, label: intl.formatMessage(messages.key) });
        setProblemKeyId(result.keyId);
        setStatus(result.problem === undefined ? (result.remembered ? 'imported' : 'idle') : problemStatus[result.problem]);
        return;
      }
      const credential = remembered === undefined ? { kind: method, password } : { kind: 'remembered' as const, id: remembered };
      const result = await api.open({ credential, extract });
      setProblemKeyId(result.keyId);
      setPath(result.path);
      setStatus(
        result.problem !== undefined
          ? problemStatus[result.problem]
          : !result.verified
            ? 'idle'
            : result.path === null
              ? 'verified'
              : 'extracted',
      );
    };
    setPassword('');
    void run().catch(() => setStatus((current) => (current === 'cancelling' ? 'idle' : 'error')));
  };

  const cancel = (): void => {
    if (!busy) onClose();
    else {
      setStatus('cancelling');
      void window.overlook.portable.cancel().catch(() => undefined);
    }
  };

  const title = intl.formatMessage(mode.kind === 'remember' ? messages.rememberTitle : messages.openTitle);
  const passwordLabel = intl.formatMessage(mode.kind === 'remember' || method === 'file' ? messages.keyPassword : messages.passwordMode);
  return (
    <Dialog
      open
      title={title}
      icon="key-round"
      width={440}
      onClose={busy ? undefined : onClose}
      footer={
        <>
          <Button variant="ghost" onClick={cancel} disabled={status === 'cancelling'}>
            {intl.formatMessage(complete ? messages.close : status === 'cancelling' ? messages.cancelling : messages.cancel)}
          </Button>
          {complete ? null : mode.kind === 'remember' ? (
            <Button variant="primary" disabled={!ready} onClick={() => start(false)}>
              {intl.formatMessage(messages.importAction)}
            </Button>
          ) : (
            <>
              <Button variant="secondary" disabled={!ready} onClick={() => start(false)}>
                {intl.formatMessage(messages.verify)}
              </Button>
              <Button variant="primary" disabled={!ready} onClick={() => start(true)}>
                {intl.formatMessage(messages.extract)}
              </Button>
            </>
          )}
        </>
      }
    >
      <div className="ovl-key__form">
        {busy ? <p role="status">{intl.formatMessage(messages.work)}</p> : null}
        {!busy && !complete && remembered === undefined ? (
          <>
            {mode.kind === 'remember' ? (
              <>
                <p className="prose-note">{intl.formatMessage(messages.importHint)}</p>
                <p className="prose-note">{intl.formatMessage(messages.hybridDowngrade)}</p>
              </>
            ) : (
              <Segmented
                label={intl.formatMessage(messages.credential)}
                value={method}
                onChange={(value) => {
                  setMethod(value);
                  setPassword('');
                }}
                options={[
                  { value: 'password', label: intl.formatMessage(messages.passwordMode) },
                  { value: 'file', label: intl.formatMessage(messages.keyMode) },
                ]}
              />
            )}
            <div className="ovl-key__label">{passwordLabel}</div>
            <PasswordField value={password} onChange={setPassword} label={passwordLabel} />
          </>
        ) : null}
        {complete ? <p role="status">{intl.formatMessage(messages[status])}</p> : null}
        {path === null ? null : <CopyableValue value={path} label={intl.formatMessage(messages.extractedPath)} />}
        {status === 'error' ||
        status === 'space' ||
        status === 'unsupported' ||
        status === 'invalid' ||
        status === 'mismatch' ||
        status === 'keyStoreUnavailable' ||
        status === 'rememberedUnusable' ? (
          <p role="alert">
            {status === 'rememberedUnusable' && problemKeyId === undefined
              ? intl.formatMessage(messages.error)
              : intl.formatMessage(messages[status], { keyId: problemKeyId?.slice(0, 12) ?? '' })}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}
