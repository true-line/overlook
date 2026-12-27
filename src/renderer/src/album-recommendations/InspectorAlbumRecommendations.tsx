import { useContext, useEffect, useId, useRef, useState, type ReactElement } from 'react';
import { useIntl } from 'react-intl';

import type { AlbumRecommendation, AlbumRecommendationScope } from '../../../shared/ipc/album-recommendation-channels.js';
import { Button } from '../components/Button';
import { useAnnouncer } from '../components/LiveAnnouncer';
import { AlbumRecommendationLibraryContext } from './library-scope.js';
import { recommendationMessages as messages, recommendationReason } from './messages.js';
import './album-recommendations.css';

interface Status {
  readonly text: string;
  readonly undo?: { readonly scope: AlbumRecommendationScope; readonly recordId: string; readonly albumId: string } | undefined;
  readonly restore?: { readonly scope: AlbumRecommendationScope; readonly albumId: string } | undefined;
}

export function InspectorAlbumRecommendations({ photoId }: { readonly photoId: string }): ReactElement | null {
  const libraryId = useContext(AlbumRecommendationLibraryContext);
  const intl = useIntl();
  const { announce } = useAnnouncer();
  const headingId = useId();
  const sectionRef = useRef<HTMLElement>(null);
  const needsFocusRef = useRef(false);
  const mountedRef = useRef(true);
  const [scope, setScope] = useState<AlbumRecommendationScope | null>(null);
  const [matches, setMatches] = useState<readonly AlbumRecommendation[]>([]);
  const [more, setMore] = useState(false);
  const [pending, setPending] = useState(false);
  const [revision, setRevision] = useState(0);
  const [status, setStatus] = useState<Status | null>(null);
  const [undone, setUndone] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    if (libraryId === null) return;
    let alive = true;
    let sequence = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = (): void => {
      const request = ++sequence;
      void window.overlook.albums.recommendations({ libraryId, photoIds: [photoId] }).then(
        (result) => {
          if (!alive || sequence !== request) return;
          setScope(result.scope);
          setMatches(result.results[0]?.matches ?? []);
        },
        () => {
          if (!alive || sequence !== request) return;
          setScope(null);
          setMatches([]);
        },
      );
    };
    refresh();
    const unsubscribe = window.overlook.library.onChanged(({ derivativeOnly }) => {
      if (derivativeOnly === true) return;
      clearTimeout(timer);
      timer = setTimeout(refresh, 100);
    });
    return () => {
      alive = false;
      clearTimeout(timer);
      unsubscribe();
    };
  }, [libraryId, photoId, revision]);

  useEffect(() => {
    if (pending || !needsFocusRef.current) return;
    needsFocusRef.current = false;
    (sectionRef.current?.querySelector<HTMLButtonElement>('button:not([disabled])') ?? sectionRef.current)?.focus();
  }, [pending, status, matches]);

  function report(next: Status): void {
    if (!mountedRef.current) return;
    setStatus(next);
    announce(next.text, 'polite', 'album-recommendation');
    setRevision((value) => value + 1);
  }

  function perform(action: () => Promise<void>): void {
    if (pending) return;
    needsFocusRef.current = sectionRef.current?.contains(document.activeElement) === true;
    setPending(true);
    void action()
      .catch(() => report({ text: intl.formatMessage(messages.unavailable) }))
      .finally(() => {
        if (mountedRef.current) setPending(false);
      });
  }

  function add(match: AlbumRecommendation, requestScope: AlbumRecommendationScope): void {
    perform(async () => {
      const { added, undoId } = await window.overlook.albums.addRecommendation({
        scope: requestScope,
        albumId: match.albumId,
        name: match.name,
        photoIds: [photoId],
      });
      if (added === 0) {
        report({ text: intl.formatMessage(messages.unavailable) });
        return;
      }
      setMatches((current) => current.filter((item) => item.albumId !== match.albumId));
      report({
        text: intl.formatMessage(messages.added, { count: added, name: match.name }),
        undo: undoId === null ? undefined : { scope: requestScope, recordId: undoId, albumId: match.albumId },
      });
    });
  }

  function dismiss(match: AlbumRecommendation, requestScope: AlbumRecommendationScope): void {
    perform(async () => {
      const { changed } = await window.overlook.albums.dismissRecommendation({
        scope: requestScope,
        albumId: match.albumId,
        photoId,
        dismissed: true,
      });
      if (changed) setMatches((current) => current.filter((item) => item.albumId !== match.albumId));
      report(
        changed
          ? { text: intl.formatMessage(messages.dismissed), restore: { scope: requestScope, albumId: match.albumId } }
          : { text: intl.formatMessage(messages.unavailable) },
      );
    });
  }

  function undoAdd(command: NonNullable<Status['undo']>): void {
    perform(async () => {
      const { applied } = await window.overlook.albums.undoRecommendation({ scope: command.scope, recordId: command.recordId });
      if (applied) setUndone((previous) => new Set([...previous, command.albumId]));
      report({ text: intl.formatMessage(applied ? messages.undone : messages.undoUnavailable) });
    });
  }

  function undoDismissal(restore: NonNullable<Status['restore']>): void {
    perform(async () => {
      const { changed } = await window.overlook.albums.dismissRecommendation({ ...restore, photoId, dismissed: false });
      report({ text: intl.formatMessage(changed ? messages.restored : messages.undoUnavailable) });
    });
  }

  const visible = matches.filter(({ albumId }) => !undone.has(albumId));
  if (libraryId === null || (visible.length === 0 && status === null)) return null;
  return (
    <section ref={sectionRef} className="ovl-inspector__section ovl-recommendations" aria-labelledby={headingId} tabIndex={-1}>
      <h3 id={headingId} className="ovl-inspector__sectionTitle">
        {intl.formatMessage(messages.heading)}
      </h3>
      {status === null ? null : (
        <div className="ovl-recommendations__receipt">
          <p>{status.text}</p>
          {status.undo === undefined ? null : (
            <Button
              size="sm"
              disabled={pending}
              onClick={() => {
                if (status.undo !== undefined) undoAdd(status.undo);
              }}
            >
              {intl.formatMessage(messages.undo)}
            </Button>
          )}
          {status.restore === undefined ? null : (
            <Button
              size="sm"
              disabled={pending}
              onClick={() => {
                if (status.restore !== undefined) undoDismissal(status.restore);
              }}
            >
              {intl.formatMessage(messages.undoDismissal)}
            </Button>
          )}
        </div>
      )}
      {scope === null
        ? null
        : visible.slice(0, more ? 2 : 1).map((match, index) => (
            <div className="ovl-recommendations__match" key={match.albumId}>
              <strong>{match.name}</strong>
              {match.path.length === 0 ? null : <p>{match.path.join(' › ')}</p>}
              <p id={headingId + '-reason-' + String(index)}>{recommendationReason(intl, match.reason)}</p>
              <div className="ovl-recommendations__actions">
                <Button
                  size="sm"
                  disabled={pending}
                  aria-describedby={headingId + '-reason-' + String(index)}
                  onClick={() => add(match, scope)}
                >
                  {intl.formatMessage(messages.add, { name: match.name })}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={pending}
                  aria-label={intl.formatMessage(messages.dismissLabel, { name: match.name })}
                  onClick={() => dismiss(match, scope)}
                >
                  {intl.formatMessage(messages.dismiss)}
                </Button>
              </div>
            </div>
          ))}
      {visible.length < 2 ? null : (
        <Button size="sm" variant="ghost" aria-expanded={more} onClick={() => setMore(!more)}>
          {intl.formatMessage(more ? messages.fewer : messages.more)}
        </Button>
      )}
    </section>
  );
}
