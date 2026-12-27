import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react';
import { createPortal } from 'react-dom';
import { useIntl } from 'react-intl';

import {
  ALBUM_REVIEW_PAGE_SIZE,
  type AlbumRecommendation,
  type AlbumRecommendationResult,
  type AlbumRecommendationScope,
} from '../../../shared/ipc/album-recommendation-channels.js';
import { Button } from '../components/Button';
import { Dialog } from '../components/Dialog';
import { useAppDispatch, useAppState } from '../state/app-state-context.js';
import { useAnnouncer } from '../components/LiveAnnouncer';
import { recommendationMessages as messages, recommendationReason } from './messages.js';
import './album-recommendations.css';

interface ReviewRow {
  readonly photoId: string;
  readonly fileName: string;
  readonly match: AlbumRecommendation;
}

interface Group {
  readonly match: AlbumRecommendation;
  readonly rows: ReviewRow[];
}

function groupRows(rows: readonly ReviewRow[]): Group[] {
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const id = row.match.albumId;
    const existing = groups.get(id);
    if (existing === undefined) groups.set(id, { match: row.match, rows: [row] });
    else existing.rows.push(row);
  }
  return [...groups.values()];
}

function topMatches(results: readonly AlbumRecommendationResult[]): ReviewRow[] {
  return results.flatMap(({ photoId, fileName, matches }) => {
    const match = matches[0];
    return match === undefined ? [] : [{ photoId, fileName, match }];
  });
}

export function AlbumRecommendationReview({
  photoIds,
  libraryId,
  onClose,
}: {
  readonly photoIds: readonly string[];
  readonly libraryId: string;
  readonly onClose: () => void;
}): ReactElement {
  const intl = useIntl();
  const dispatch = useAppDispatch();
  const { albumReviewOpen } = useAppState();
  const wasOpenRef = useRef(false);
  const { announce } = useAnnouncer();
  const scopeRef = useRef<AlbumRecommendationScope | null>(null);
  const mountedRef = useRef(true);
  const focusRef = useRef<HTMLParagraphElement>(null);
  const focusAfterActionRef = useRef(false);
  const [start, setStart] = useState(0);
  const [scanned, setScanned] = useState(0);
  const [rows, setRows] = useState<readonly ReviewRow[]>([]);
  const [checked, setChecked] = useState<ReadonlySet<string>>(() => new Set());
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [shownMatches, setShownMatches] = useState(false);
  const [feedback, setFeedback] = useState<{ readonly text: string; readonly undoId: string | null } | null>(null);

  useLayoutEffect(() => {
    dispatch({ type: 'dialog/set', dialog: 'albumReview', open: true });
    return () => dispatch({ type: 'dialog/set', dialog: 'albumReview', open: false });
  }, [dispatch]);
  useEffect(() => {
    if (albumReviewOpen) wasOpenRef.current = true;
    else if (wasOpenRef.current) onClose();
  }, [albumReviewOpen, onClose]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    let cancelled = false;
    async function load(): Promise<void> {
      let cursor = start;
      while (cursor < photoIds.length && !cancelled) {
        const next = photoIds.slice(cursor, cursor + ALBUM_REVIEW_PAGE_SIZE);
        const expected = scopeRef.current ?? undefined;
        const result = await window.overlook.albums.recommendations({
          libraryId,
          photoIds: [...next],
          ...(expected === undefined ? {} : { scope: expected }),
        });
        if (cancelled) return;
        if (result.scope === null) {
          setFailed(true);
          setLoading(false);
          return;
        }
        scopeRef.current = result.scope;
        cursor += next.length;
        setScanned(cursor);
        const matches = topMatches(result.results);
        if (matches.length === 0) continue;
        setRows(matches);
        setChecked(new Set(matches.map(({ photoId }) => photoId)));
        setShownMatches(true);
        setLoading(false);
        return;
      }
      if (!cancelled) setLoading(false);
    }
    void load().catch(() => {
      if (cancelled) return;
      setFailed(true);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [libraryId, photoIds, start]);

  useEffect(() => {
    if (loading || pending || !focusAfterActionRef.current) return;
    focusAfterActionRef.current = false;
    focusRef.current?.focus();
  }, [loading, pending]);

  function report(text: string, undoId: string | null = null): void {
    if (!mountedRef.current) return;
    setFeedback({ text, undoId });
    announce(text, 'polite', 'album-review');
  }

  function act(action: (current: AlbumRecommendationScope) => Promise<void>): void {
    const current = scopeRef.current;
    if (current === null || pending) return;
    setPending(true);
    focusAfterActionRef.current = true;
    void action(current)
      .catch(() => report(intl.formatMessage(messages.unavailable)))
      .finally(() => {
        if (mountedRef.current) setPending(false);
      });
  }

  function add(match: AlbumRecommendation, ids: string[]): void {
    act(async (current) => {
      const { added, skipped, undoId } = await window.overlook.albums.addRecommendation({
        scope: current,
        mode: 'review',
        albumId: match.albumId,
        name: match.name,
        photoIds: ids,
      });
      if (!mountedRef.current) return;
      setRows((previous) => previous.filter(({ photoId }) => !ids.includes(photoId)));
      const text = intl.formatMessage(messages.added, { count: added, name: match.name });
      report(skipped === 0 ? text : [text, intl.formatMessage(messages.skipped, { count: skipped })].join(' '), undoId);
    });
  }

  function undo(recordId: string): void {
    act(async (current) => {
      const { applied } = await window.overlook.albums.undoRecommendation({ scope: current, recordId });
      report(intl.formatMessage(applied ? messages.undone : messages.undoUnavailable));
    });
  }

  const groups = groupRows(rows);
  const hasMore = scanned < photoIds.length && !failed;
  const progress = intl.formatMessage(messages.reviewProgress, { count: scanned, total: photoIds.length });
  return createPortal(
    <Dialog
      open
      title={intl.formatMessage(messages.reviewTitle)}
      onClose={onClose}
      width={640}
      bodyClassName="ovl-recommendation-review"
      footer={
        <>
          {hasMore && !loading ? (
            <Button
              disabled={pending}
              onClick={() => {
                setRows([]);
                setLoading(true);
                focusAfterActionRef.current = true;
                setStart(scanned);
              }}
            >
              {intl.formatMessage(messages.reviewNext)}
            </Button>
          ) : null}
          <Button onClick={onClose}>{intl.formatMessage(messages.reviewClose)}</Button>
        </>
      }
    >
      <p ref={focusRef} tabIndex={-1} role="status" aria-live={loading ? 'off' : 'polite'}>
        {progress}
      </p>
      {failed ? <p>{intl.formatMessage(messages.unavailable)}</p> : null}
      {!loading && !failed && groups.length === 0 && !hasMore ? (
        <p>{intl.formatMessage(shownMatches ? messages.reviewDone : messages.reviewEmpty)}</p>
      ) : null}
      {feedback === null ? null : (
        <div className="ovl-recommendations__receipt">
          <p>{feedback.text}</p>
          {feedback.undoId === null ? null : (
            <Button
              size="sm"
              disabled={pending}
              onClick={() => {
                if (feedback.undoId !== null) undo(feedback.undoId);
              }}
            >
              {intl.formatMessage(messages.undo)}
            </Button>
          )}
        </div>
      )}
      {groups.map(({ match, rows: group }) => {
        const selected = group.filter(({ photoId }) => checked.has(photoId)).map(({ photoId }) => photoId);
        return (
          <fieldset key={match.albumId} disabled={pending}>
            <legend>{match.name}</legend>
            {match.path.length === 0 ? null : <p>{match.path.join(' › ')}</p>}
            {group.map(({ photoId, fileName, match: photoMatch }) => (
              <label key={photoId}>
                <input
                  type="checkbox"
                  checked={checked.has(photoId)}
                  aria-label={intl.formatMessage(messages.reviewPhoto, { fileName, name: match.name })}
                  aria-describedby={'album-review-reason-' + photoId}
                  onChange={(event) => {
                    const include = event.currentTarget.checked;
                    setChecked((previous) => {
                      const next = new Set(previous);
                      if (include) next.add(photoId);
                      else next.delete(photoId);
                      return next;
                    });
                  }}
                />
                <span>
                  <strong>{fileName}</strong>
                  <span className="ovl-recommendation-review__reason" id={'album-review-reason-' + photoId}>
                    {recommendationReason(intl, photoMatch.reason)}
                  </span>
                </span>
              </label>
            ))}
            <Button variant="primary" size="sm" disabled={selected.length === 0 || pending} onClick={() => add(match, selected)}>
              {intl.formatMessage(messages.reviewAdd, { count: selected.length, name: match.name })}
            </Button>
          </fieldset>
        );
      })}
    </Dialog>,
    document.body,
  );
}
