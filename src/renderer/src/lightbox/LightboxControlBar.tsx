import { useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent, ReactElement, ReactNode } from 'react';
import { defineMessages, useIntl } from 'react-intl';

import { IconButton } from '../components/IconButton';

export type ControlBarPosition = 'top' | 'bottom' | { readonly x: number; readonly y: number };

const DOCK_INSET = 100;
const SNAP_DISTANCE = 24;
const KEYBOARD_STEP = 32;
const DRAG_THRESHOLD = 4;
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
    defaultMessage: 'Drag to move. Use the arrow keys to move, Home to dock at the top, or End to dock at the bottom.',
  },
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

function fraction(offset: number, travel: number): number {
  return travel <= 0 ? 0 : Math.max(0, Math.min(1, offset / travel));
}

function positionAt(x: number, y: number, width: number, height: number, snap: boolean): ControlBarPosition {
  const bottomGap = height - y;
  const snapBand = Math.max(0, Math.min(DOCK_INSET + SNAP_DISTANCE, (height - SNAP_DISTANCE) / 2));
  if (snap && Math.min(y, bottomGap) <= snapBand) {
    return y < bottomGap ? 'top' : 'bottom';
  }
  return { x: fraction(x, width), y: fraction(y, height) };
}

function placement(position: ControlBarPosition): CSSProperties {
  if (position === 'top') return { left: '50%', top: DOCK_INSET, translate: '-50% 0' };
  if (position === 'bottom') return { left: '50%', bottom: DOCK_INSET, translate: '-50% 0' };
  // Matching percentages of the viewport and bar put each axis at a fraction
  // of its free travel. Resizing or wrapping keeps a floating bar in bounds.
  const x = position.x * 100;
  const y = position.y * 100;
  return { left: `${String(x)}%`, top: `${String(y)}%`, translate: `${String(-x)}% ${String(-y)}%` };
}

interface LightboxControlBarProps {
  readonly position: ControlBarPosition;
  readonly onPositionChange: (position: ControlBarPosition) => void;
  readonly chromeClass: string;
  readonly children: ReactNode;
}

export function LightboxControlBar({ position, onPositionChange, chromeClass, children }: LightboxControlBarProps): ReactElement {
  const intl = useIntl();
  const barRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<Drag | null>(null);
  const [dragging, setDragging] = useState(false);

  const beginDrag = (event: PointerEvent<HTMLButtonElement>): void => {
    const bar = barRef.current;
    if (bar === null || !event.isPrimary || event.button !== 0) return;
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
    const bar = barRef.current;
    const viewport = bar?.parentElement?.getBoundingClientRect();
    if (drag === null || drag.pointerId !== event.pointerId || bar === null || viewport === undefined) return;
    drag.moved ||= Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) >= DRAG_THRESHOLD;
    if (!drag.moved) return;
    const bounds = bar.getBoundingClientRect();
    onPositionChange(
      positionAt(
        event.clientX - viewport.left - drag.grabX,
        event.clientY - viewport.top - drag.grabY,
        viewport.width - bounds.width,
        viewport.height - bounds.height,
        true,
      ),
    );
  };

  const finishDrag = (event: PointerEvent<HTMLButtonElement>, canceled: boolean): void => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    if (canceled) onPositionChange(drag.position);
    else moveDrag(event);
    dragRef.current = null;
    setDragging(false);
  };

  const moveByKey = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (!isControlBarMoveKey(event)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Home' || event.key === 'End') {
      onPositionChange(event.key === 'Home' ? 'top' : 'bottom');
      return;
    }
    const delta = keyMoves.get(event.key);
    const bar = barRef.current?.getBoundingClientRect();
    const viewport = barRef.current?.parentElement?.getBoundingClientRect();
    if (delta === undefined || bar === undefined || viewport === undefined) return;
    onPositionChange(
      positionAt(
        bar.left - viewport.left + delta.x,
        bar.top - viewport.top + delta.y,
        viewport.width - bar.width,
        viewport.height - bar.height,
        false,
      ),
    );
  };

  return (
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
        aria-description={intl.formatMessage(messages.instructions)}
        aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown Home End"
        className={`ovl-lightbox__control-grip ovl-lightbox__chrome${chromeClass}`}
        data-testid="lightbox-control-grip"
        data-dragging={dragging}
        onPointerDown={beginDrag}
        onPointerMove={moveDrag}
        onPointerUp={(event) => finishDrag(event, false)}
        onPointerCancel={(event) => finishDrag(event, true)}
        onLostPointerCapture={(event) => finishDrag(event, true)}
        onKeyDown={moveByKey}
      />
      {children}
    </div>
  );
}
