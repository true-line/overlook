import { useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, MouseEvent, PointerEvent, ReactElement, ReactNode } from 'react';
import { defineMessages, useIntl } from 'react-intl';

import { IconButton } from '../components/IconButton';

export type ControlBarPosition = 'top' | 'bottom' | { readonly x: number; readonly y: number };

const SNAP_DISTANCE = 24;
const KEYBOARD_STEP = 32;
const DRAG_THRESHOLD = 4;
const dockLayout = {
  '--lightbox-dock-limit': 'max(0px, calc((100cqh - var(--control-h-lg) - var(--space-7)) / 2))',
  '--lightbox-dock-top': 'min(calc(var(--lightbox-toolbar-inset) - var(--lightbox-top-height)), var(--lightbox-dock-limit))',
  '--lightbox-dock-bottom': 'min(calc(var(--lightbox-toolbar-inset) - var(--lightbox-strip-height)), var(--lightbox-dock-limit))',
} as CSSProperties;
const keyMoves = new Map([
  ['ArrowLeft', { x: -KEYBOARD_STEP, y: 0 }],
  ['ArrowRight', { x: KEYBOARD_STEP, y: 0 }],
  ['ArrowUp', { x: 0, y: -KEYBOARD_STEP }],
  ['ArrowDown', { x: 0, y: KEYBOARD_STEP }],
]);

const messages = defineMessages({
  move: { id: 'lightbox.controls.move', defaultMessage: 'Move Lightbox controls' },
  instructions: {
    id: 'lightbox.controls.move.instructions',
    defaultMessage: 'Drag or click to move. Use the arrow keys to move, Home to dock at the top, or End to dock at the bottom.',
  },
  place: { id: 'lightbox.controls.place', defaultMessage: 'Place Lightbox controls' },
  placeHint: { id: 'lightbox.controls.place.hint', defaultMessage: 'Click where you want to place the controls.' },
});

export function isControlBarMoveKey({
  key,
  altKey,
  ctrlKey,
  metaKey,
  shiftKey,
}: Pick<KeyboardEvent, 'key' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'>): boolean {
  return !(altKey || ctrlKey || metaKey || shiftKey) && (key === 'Home' || key === 'End' || keyMoves.has(key));
}

interface Drag {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly grabX: number;
  readonly grabY: number;
  readonly position: ControlBarPosition;
  moved: boolean;
}

interface BarLayout {
  readonly lane: DOMRect;
  readonly bar: DOMRect;
  readonly topDock: number;
  readonly bottomDock: number;
}

function fraction(offset: number, travel: number): number {
  return travel <= 0 ? 0 : Math.max(0, Math.min(1, offset / travel));
}

function positionAt(x: number, y: number, { lane, bar, topDock, bottomDock }: BarLayout, snap: boolean): ControlBarPosition {
  if (snap) {
    const snapBand = Math.min(SNAP_DISTANCE, (bottomDock - topDock) / 3);
    if (y <= topDock + snapBand) return 'top';
    if (y >= bottomDock - snapBand) return 'bottom';
  }
  return { x: fraction(x, lane.width - bar.width), y: fraction(y, lane.height - bar.height) };
}

function placement(position: ControlBarPosition): CSSProperties {
  if (position === 'top') return { left: '50%', top: 'var(--lightbox-dock-top)', translate: '-50% 0' };
  if (position === 'bottom') return { left: '50%', bottom: 'var(--lightbox-dock-bottom)', translate: '-50% 0' };
  // Matching percentages of the lane and bar put each axis at a fraction
  // of its free travel. Resizing or wrapping keeps a floating bar in bounds.
  const x = position.x * 100;
  const y = position.y * 100;
  return { left: `${String(x)}%`, top: `${String(y)}%`, translate: `${String(-x)}% ${String(-y)}%` };
}

interface LightboxControlBarProps {
  readonly position: ControlBarPosition;
  readonly onPositionChange: (position: ControlBarPosition) => void;
  readonly chromeClass: string;
  readonly hint: ReactNode;
  readonly children: ReactNode;
}

export function LightboxControlBar({ position, onPositionChange, chromeClass, hint, children }: LightboxControlBarProps): ReactElement {
  const intl = useIntl();
  const laneRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const topRef = useRef<HTMLSpanElement>(null);
  const bottomRef = useRef<HTMLSpanElement>(null);
  const dragRef = useRef<Drag | null>(null);
  const suppressClick = useRef(false);
  const [dragging, setDragging] = useState(false);
  const [placing, setPlacing] = useState(false);

  const readLayout = (): BarLayout | null => {
    const bar = barRef.current?.getBoundingClientRect();
    const lane = laneRef.current?.getBoundingClientRect();
    const top = topRef.current?.getBoundingClientRect();
    const bottom = bottomRef.current?.getBoundingClientRect();
    if (bar === undefined || lane === undefined || top === undefined || bottom === undefined) return null;
    return { bar, lane, topDock: top.top - lane.top, bottomDock: bottom.top - lane.top - bar.height };
  };

  const beginDrag = (event: PointerEvent<HTMLButtonElement>): void => {
    const bar = barRef.current;
    if (bar === null || !event.isPrimary || event.button !== 0) return;
    suppressClick.current = false;
    const bounds = bar.getBoundingClientRect();
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      grabX: event.clientX - bounds.left,
      grabY: event.clientY - bounds.top,
      position,
      moved: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
  };

  const moveDrag = (event: PointerEvent<HTMLButtonElement>): void => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    drag.moved ||= Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) >= DRAG_THRESHOLD;
    if (!drag.moved) return;
    const layout = readLayout();
    if (layout === null) return;
    setPlacing(false);
    onPositionChange(positionAt(event.clientX - layout.lane.left - drag.grabX, event.clientY - layout.lane.top - drag.grabY, layout, true));
  };

  const finishDrag = (event: PointerEvent<HTMLButtonElement>, canceled: boolean): void => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    if (canceled) onPositionChange(drag.position);
    else moveDrag(event);
    suppressClick.current = drag.moved;
    dragRef.current = null;
    setDragging(false);
  };

  const moveByKey = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (!isControlBarMoveKey(event) && !(placing && event.key === 'Escape')) return;
    event.preventDefault();
    event.stopPropagation();
    setPlacing(false);
    if (event.key === 'Escape') return;
    if (event.key === 'Home' || event.key === 'End') {
      onPositionChange(event.key === 'Home' ? 'top' : 'bottom');
      return;
    }
    const delta = keyMoves.get(event.key);
    const layout = readLayout();
    if (delta === undefined || layout === null) return;
    const { bar, lane } = layout;
    onPositionChange(positionAt(bar.left - lane.left + delta.x, bar.top - lane.top + delta.y, layout, delta.y !== 0));
  };

  const placeAtClick = (event: MouseEvent<HTMLButtonElement>): void => {
    const layout = readLayout();
    if (layout === null) return;
    const { bar, lane } = layout;
    onPositionChange(positionAt(event.clientX - lane.left - bar.width / 2, event.clientY - lane.top - bar.height / 2, layout, true));
    setPlacing(false);
  };

  return (
    <div className="ovl-lightbox__control-lane" ref={laneRef} style={dockLayout}>
      <span className="ovl-lightbox__dock-guide ovl-lightbox__dock-guide--top" ref={topRef} aria-hidden="true" />
      <span className="ovl-lightbox__dock-guide ovl-lightbox__dock-guide--bottom" ref={bottomRef} aria-hidden="true" />
      {placing ? (
        <button
          className={`ovl-lightbox__placement-target ovl-lightbox__chrome${chromeClass}`}
          type="button"
          tabIndex={-1}
          aria-label={intl.formatMessage(messages.place)}
          onPointerDown={(event) => event.preventDefault()}
          onClick={placeAtClick}
        />
      ) : null}
      <div
        className="ovl-lightbox__control-bar"
        ref={barRef}
        style={placement(position)}
        data-testid="lightbox-control-bar"
        data-dock={typeof position === 'string' ? position : 'floating'}
      >
        <IconButton
          icon="grip-vertical"
          label={intl.formatMessage(messages.move)}
          active={placing}
          aria-description={intl.formatMessage(messages.instructions)}
          aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown Home End"
          className={`ovl-lightbox__control-grip ovl-lightbox__chrome${chromeClass}`}
          data-testid="lightbox-control-grip"
          data-dragging={dragging}
          data-placing={placing}
          onPointerDown={beginDrag}
          onPointerMove={moveDrag}
          onPointerUp={(event) => finishDrag(event, false)}
          onPointerCancel={(event) => finishDrag(event, true)}
          onLostPointerCapture={(event) => finishDrag(event, true)}
          onKeyDown={moveByKey}
          onBlur={() => setPlacing(false)}
          onClick={(event) => {
            if (event.detail === 0 || !suppressClick.current) setPlacing((active) => !active);
          }}
        />
        <div className={`ovl-lightbox__control-groups${chromeClass}`}>{children}</div>
        {placing ? (
          <div className="ovl-lightbox__gesture-hint prose-note" role="status">
            {intl.formatMessage(messages.placeHint)}
          </div>
        ) : (
          hint
        )}
      </div>
    </div>
  );
}
