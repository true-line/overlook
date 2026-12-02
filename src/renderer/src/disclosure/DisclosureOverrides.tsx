import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import { useIntl } from 'react-intl';

import { Button } from '../components/Button';
import { Segmented } from '../components/Segmented';
import { Dialog } from '../components/Dialog';
import {
  DISCLOSURE_FIELDS,
  isWiderThan,
  type DisclosureClass,
  type DisclosureField,
  type DisclosureOverrideScope,
} from '../../../shared/disclosure/policy.js';
import type { DisclosureScopeField } from '../../../shared/ipc/disclosure-channels.js';
import { classLabel, disclosureMessages as messages, fieldLabel } from './disclosure-messages.js';
import './disclosure.css';

type Choice = DisclosureClass | 'inherit';
interface ScopeProps {
  readonly scope: DisclosureOverrideScope;
  readonly id: string;
}

/** Key scope changes so an old read/save can never populate the new selection. */
export function DisclosureOverrides(props: ScopeProps): ReactElement {
  return <ScopeEditor key={`${props.scope}:${props.id}`} {...props} />;
}

function ScopeEditor({ scope, id }: ScopeProps): ReactElement {
  const intl = useIntl();
  const [fields, setFields] = useState<DisclosureScopeField[] | null>(null);
  const [pending, setPending] = useState<{ field: DisclosureScopeField; choice: Choice } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const rootRef = useRef<HTMLElement>(null);
  const inFlightRef = useRef(false);
  const focusField = (field: DisclosureField): void => {
    window.requestAnimationFrame(() => {
      const target =
        rootRef.current?.querySelector<HTMLButtonElement>(`[data-testid="disclosure-override-${field}"] [aria-checked="true"]`) ??
        rootRef.current?.querySelector<HTMLButtonElement>('[role="alert"] button');
      target?.focus();
    });
  };
  const generationRef = useRef(0);
  const mountedRef = useRef(false);
  const load = useCallback(async () => {
    const request = ++generationRef.current;
    setFields(null);
    setPending(null);
    setError(false);
    try {
      const result = await window.overlook.disclosure.overrides({ scope, id });
      if (!mountedRef.current || generationRef.current !== request) return;
      if (
        result.fields?.length !== DISCLOSURE_FIELDS.length ||
        new Set(result.fields.map((field) => field.field)).size !== DISCLOSURE_FIELDS.length
      ) {
        throw new Error('Disclosure projection unavailable');
      }
      setFields(result.fields);
    } catch {
      if (mountedRef.current && generationRef.current === request) setError(true);
    }
  }, [scope, id]);
  useEffect(() => {
    mountedRef.current = true;
    queueMicrotask(() => {
      if (mountedRef.current) void load();
    });
    const unsubscribe = window.overlook.library?.onChanged?.((event) => {
      const librarySwitch = event.membership === 'library' && event.photoIds.length === 0;
      const scopeMembership =
        scope === 'photo' && event.photoIds.includes(id) && (event.membership === 'album' || event.membership === 'library');
      if (event.disclosurePolicyChanged === true || librarySwitch || scopeMembership) void load();
    });
    const unsubscribeLock = window.overlook.appLock?.onChanged?.(() => {
      void load();
    });
    return () => {
      unsubscribeLock?.();
      mountedRef.current = false;
      generationRef.current += 1;
      unsubscribe?.();
    };
  }, [load, scope, id]);
  const save = async (field: DisclosureField, choice: Choice): Promise<void> => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setBusy(true);
    setPending(null);
    setError(false);
    try {
      await window.overlook.disclosure.setOverride({ scope, id, field, class: choice === 'inherit' ? null : choice });
      if (mountedRef.current) await load();
    } catch {
      if (mountedRef.current) {
        setFields(null);
        setError(true);
      }
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) {
        setBusy(false);
        focusField(field);
      }
    }
  };
  const choose = (field: DisclosureScopeField, choice: Choice): void => {
    if (busy || pending !== null) return;
    const next = choice === 'inherit' ? field.inherited : choice;
    if (choice === (field.override ?? 'inherit') && next === field.resolved) return;
    if (isWiderThan(next, field.resolved) || isWiderThan(next, field.inherited)) setPending({ field, choice });
    else void save(field.field, choice);
  };
  const confirmation =
    pending === null ? null : (
      <div className="ovl-disclosure__note prose-note" role="group" aria-label={intl.formatMessage(messages.scopeConfirm)}>
        <p>
          {intl.formatMessage(messages.scopeWiden, {
            field: fieldLabel(intl, pending.field.field),
            from: classLabel(intl, pending.field.resolved),
            to: classLabel(intl, pending.choice === 'inherit' ? pending.field.inherited : pending.choice),
          })}
        </p>
        <Button
          autoFocus
          onClick={() => {
            const field = pending.field.field;
            setPending(null);
            focusField(field);
          }}
        >
          {intl.formatMessage(messages.scopeCancel)}
        </Button>
        <Button
          variant="primary"
          onClick={() => {
            void save(pending.field.field, pending.choice);
          }}
        >
          {intl.formatMessage(messages.scopeConfirm)}
        </Button>
      </div>
    );
  const options = [
    { value: 'inherit' as const, label: intl.formatMessage(messages.inherit) },
    ...(['private', 'shared', 'public'] as const).map((value) => ({ value, label: classLabel(intl, value) })),
  ];
  return (
    <section
      ref={rootRef}
      className="ovl-disclosure"
      data-testid="disclosure-overrides"
      aria-label={intl.formatMessage(scope === 'photo' ? messages.scopePhoto : messages.scopeAlbum)}
      aria-busy={busy}
    >
      <h3 className="ovl-disclosure__title">{intl.formatMessage(scope === 'photo' ? messages.scopePhoto : messages.scopeAlbum)}</h3>
      <p className="ovl-disclosure__hint prose-note">{intl.formatMessage(messages.scopeHint)}</p>
      {error ? (
        <div role="alert">
          <p>{intl.formatMessage(messages.scopeError)}</p>
          <Button
            onClick={() => {
              void load();
            }}
            disabled={busy}
          >
            {intl.formatMessage(messages.scopeReload)}
          </Button>
        </div>
      ) : null}
      {fields === null && !error ? <p className="prose-note">{intl.formatMessage(messages.scopeLoading)}</p> : null}
      <ul className="ovl-disclosure__rows">
        {fields?.map((field) => (
          <li
            className="ovl-disclosure__row ovl-disclosure__row--override"
            key={field.field}
            data-testid={`disclosure-override-${field.field}`}
            data-class={field.resolved}
          >
            <span className="ovl-disclosure__field">{fieldLabel(intl, field.field)}</span>
            <Segmented<Choice>
              label={intl.formatMessage(messages.classFor, { field: fieldLabel(intl, field.field) })}
              options={options}
              value={field.override ?? 'inherit'}
              disabled={busy || pending !== null}
              onChange={(choice) => choose(field, choice)}
            />
            <p className="ovl-disclosure__hint prose-note">
              {intl.formatMessage(messages.scopeResolution, {
                library: classLabel(intl, field.library),
                inherited: classLabel(intl, field.inherited),
                resolved: classLabel(intl, field.resolved),
              })}
            </p>
            {pending?.field.field === field.field ? confirmation : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function PhotoDisclosureSection({ id }: { readonly id: string }): ReactElement {
  const intl = useIntl();
  const [open, setOpen] = useState(false);
  return (
    <details className="ovl-disclosure" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{intl.formatMessage(messages.scopePhoto)}</summary>
      {open ? <DisclosureOverrides scope="photo" id={id} /> : null}
    </details>
  );
}

export function AlbumDisclosureDialog({ id, onClose }: { readonly id: string; readonly onClose: () => void }): ReactElement {
  const intl = useIntl();
  return (
    <Dialog
      open
      title={intl.formatMessage(messages.scopeAlbum)}
      width={640}
      onClose={onClose}
      footer={<Button onClick={onClose}>{intl.formatMessage(messages.scopeClose)}</Button>}
    >
      <DisclosureOverrides scope="collection" id={id} />
    </Dialog>
  );
}
