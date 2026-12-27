import type { ReactElement } from 'react';
import { defineMessages, useIntl } from 'react-intl';

import { strengthOf } from '../../../shared/crypto/password-strength.js';
import type { PortableProtection } from '../../../shared/ipc/portable-channels.js';
import { PasswordField } from '../components/PasswordField';
import { Segmented } from '../components/Segmented';

const messages = defineMessages({
  protection: { id: 'export.portable.protection', defaultMessage: 'Package protection' },
  passwordMode: { id: 'export.portable.passwordMode', defaultMessage: 'Password' },
  keyMode: { id: 'export.portable.keyMode', defaultMessage: 'Generated key' },
  hybridKeyMode: { id: 'export.portable.hybridKeyMode', defaultMessage: 'Hybrid key' },
  packagePassword: { id: 'export.portable.password', defaultMessage: 'Package password' },
  keyPassword: { id: 'export.portable.keyPassword', defaultMessage: 'Key file password' },
  confirm: { id: 'export.portable.confirm', defaultMessage: 'Confirm password' },
  weak: { id: 'export.portable.weak', defaultMessage: 'Choose a stronger password before exporting.' },
  mismatch: { id: 'export.portable.mismatch', defaultMessage: 'The passwords do not match.' },
  share: {
    id: 'export.portable.share',
    defaultMessage: 'Save the key file separately. Anyone with the package, key file, and key file password can open it.',
  },
  hybridCompatibility: {
    id: 'export.portable.hybridCompatibility',
    defaultMessage: 'Recipients need a version of Overlook with hybrid recovery support or age v1.3.0 or later.',
  },
});

interface PortableExportCredentialsProps {
  readonly protection: PortableProtection;
  readonly changeProtection: (value: PortableProtection) => void;
  readonly password: string;
  readonly changePassword: (value: string) => void;
  readonly confirmation: string;
  readonly changeConfirmation: (value: string) => void;
}

export function PortableExportCredentials(props: PortableExportCredentialsProps): ReactElement {
  const intl = useIntl();
  const passwordLabel = intl.formatMessage(props.protection === 'password' ? messages.packagePassword : messages.keyPassword);
  const confirm = intl.formatMessage(messages.confirm);
  return (
    <div className="ovl-export__options">
      <Segmented
        label={intl.formatMessage(messages.protection)}
        value={props.protection}
        onChange={props.changeProtection}
        options={[
          { value: 'password', label: intl.formatMessage(messages.passwordMode) },
          { value: 'generated', label: intl.formatMessage(messages.keyMode) },
          { value: 'generated-hybrid', label: intl.formatMessage(messages.hybridKeyMode) },
        ]}
      />
      <PasswordField label={passwordLabel} placeholder={passwordLabel} value={props.password} onChange={props.changePassword} />
      <PasswordField label={confirm} placeholder={confirm} value={props.confirmation} onChange={props.changeConfirmation} />
      {props.password !== '' && (props.password.length < 8 || strengthOf(props.password).score < 3) ? (
        <p className="ovl-export__warning prose-note" role="status">
          {intl.formatMessage(messages.weak)}
        </p>
      ) : null}
      {props.confirmation !== '' && props.confirmation !== props.password ? (
        <p className="ovl-export__warning prose-note" role="status">
          {intl.formatMessage(messages.mismatch)}
        </p>
      ) : null}
      {props.protection !== 'password' ? <p className="prose-note">{intl.formatMessage(messages.share)}</p> : null}
      {props.protection === 'generated-hybrid' ? <p className="prose-note">{intl.formatMessage(messages.hybridCompatibility)}</p> : null}
    </div>
  );
}
