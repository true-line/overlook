import { useCallback, useEffect, useRef, useState } from 'react';
import type { DragEvent, PointerEvent } from 'react';
import { useIntl } from 'react-intl';

import type { DisclosureField } from '../../../shared/disclosure/policy.js';
import type { PhotoDragPayload } from '../../../shared/library/photo-drag.js';
import { fieldLabel } from '../disclosure/disclosure-messages.js';
import { useAppDispatch } from '../state/app-state-context';
import { libraryGridMessages } from './library-grid-messages.js';
import { beginNativePhotoDrag, beginPhotoDrag, endNativePhotoDrag, endPhotoDrag } from './photo-drag-session.js';

export function useGridPhotoDrag(selection: ReadonlySet<string>, sourceAlbumId: string | null) {
  const dispatch = useAppDispatch();
  const intl = useIntl();
  const [mode, setMode] = useState<'unavailable' | 'pointer' | 'test'>('unavailable');
  const preparedRef = useRef<{ readonly photoId: string; readonly result: ReturnType<typeof window.overlook.nativeDrag.start> } | null>(
    null,
  );
  const showPrivacyNotice = useCallback(
    (fields: readonly DisclosureField[] | undefined, baked = false): void => {
      if (fields === undefined || fields.length === 0) return;
      dispatch({
        type: 'toast/shown',
        toast: {
          title: intl.formatMessage(baked ? libraryGridMessages.nativeDragBaked : libraryGridMessages.nativeDragWithheld, {
            fields: intl.formatList(fields.map((field) => fieldLabel(intl, field))),
          }),
          tone: 'neutral',
        },
      });
    },
    [dispatch, intl],
  );

  useEffect(() => {
    let mounted = true;
    void window.overlook.nativeDrag
      .status()
      .then(({ available, pointerDriven }) => {
        if (mounted && available) setMode(pointerDriven === true ? 'pointer' : 'test');
      })
      .catch(() => undefined);
    return () => {
      mounted = false;
    };
  }, []);

  useEffect(() => {
    if (mode === 'unavailable') return;
    let suppressReleaseClick = false;
    const unsubscribe = window.overlook.nativeDrag.onSession((session) => {
      if (session.phase === 'began') {
        suppressReleaseClick = true;
        beginNativePhotoDrag(session.token, { version: 1, photoIds: session.photoIds, sourceAlbumId: session.sourceAlbumId });
      } else if (session.phase === 'ended') {
        endNativePhotoDrag(session.token, session.acceptedInsideWindow);
      } else {
        showPrivacyNotice(session.fields, true);
      }
    });
    const resetOnPress = (): void => {
      suppressReleaseClick = false;
      endNativePhotoDrag();
    };
    const onClick = (event: MouseEvent): void => {
      if (!suppressReleaseClick || event.detail === 0) return;
      suppressReleaseClick = false;
      event.preventDefault();
      event.stopPropagation();
    };
    if (mode === 'pointer') {
      window.addEventListener('mousedown', resetOnPress, true);
      window.addEventListener('click', onClick, true);
    }
    return () => {
      unsubscribe();
      endNativePhotoDrag();
      window.removeEventListener('mousedown', resetOnPress, true);
      window.removeEventListener('click', onClick, true);
    };
  }, [mode, showPrivacyNotice]);

  const payloadFor = (photoId: string): PhotoDragPayload => ({
    version: 1,
    photoIds: selection.has(photoId) ? [...selection] : [photoId],
    sourceAlbumId,
  });

  return (photoId: string, enabled: boolean) => ({
    onPointerDown:
      !enabled || mode !== 'pointer'
        ? undefined
        : (event: PointerEvent<HTMLButtonElement>): void => {
            preparedRef.current = null;
            if (!event.isPrimary || event.pointerType !== 'mouse' || event.button !== 0 || event.ctrlKey) return;
            const { photoIds, sourceAlbumId } = payloadFor(photoId);
            if (photoIds.length > 100) return;
            const result = window.overlook.nativeDrag.start({
              photoIds: [...photoIds],
              sourceAlbumId,
              gesture: {
                screenX: event.screenX,
                screenY: event.screenY,
                // Use the current wall clock with the event's elapsed dispatch time.
                // A navigation-time origin can lag after sleep or clock adjustments.
                time: Date.now() - (performance.now() - event.timeStamp),
              },
            });
            void result.catch(() => undefined);
            preparedRef.current = { photoId, result };
          },
    onDragStart: enabled
      ? (event: DragEvent<HTMLButtonElement>): void => {
          const payload = payloadFor(photoId);
          beginPhotoDrag(event.dataTransfer, payload);
          if (mode === 'pointer') {
            const attempt = preparedRef.current;
            preparedRef.current = null;
            if (attempt?.photoId === photoId)
              void attempt.result.then(({ withheld }) => showPrivacyNotice(withheld)).catch(() => undefined);
          } else if (mode === 'test' && payload.photoIds.length <= 100) {
            void window.overlook.nativeDrag
              .start({ photoIds: [...payload.photoIds], sourceAlbumId })
              .then(({ started, withheld }) => {
                if (started) endPhotoDrag();
                showPrivacyNotice(withheld);
              })
              .catch(() => undefined);
          }
        }
      : undefined,
    onDragEnd: enabled ? endPhotoDrag : undefined,
  });
}
