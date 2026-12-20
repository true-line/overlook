import { composeStory } from '@storybook/react-vite';
import meta, { KeyboardPanWhenZoomed } from '../../../src/renderer/src/lightbox/Lightbox.stories';
import preview from '../../../.storybook/preview';

const story = composeStory(KeyboardPanWhenZoomed, meta, preview, 'KeyboardPanWhenZoomed');
const state = () => {
  const viewport = document.querySelector<HTMLElement>('[data-testid="lightbox-viewport"]');
  const image = viewport?.querySelector('img')?.getBoundingClientRect();
  return {
    mode: viewport?.dataset.mode,
    zoom: viewport?.dataset.zoom,
    x: viewport?.dataset.panX,
    y: viewport?.dataset.panY,
    width: viewport?.clientWidth,
    height: viewport?.clientHeight,
    imageWidth: image?.width,
    imageHeight: image?.height,
  };
};
type Event = { kind: string; key?: string; state: ReturnType<typeof state> };

// Delay only native viewport measurements. The actual story, geometry, styles,
// focus and keyboard handlers are unchanged. After zoom, release in a microtask
// following either a viewport geometry read or the first arrow dispatch. The same
// schedule applies to both stories; no elapsed timer can let a slow mutant pass.
function delayedMeasurement(events: Event[]): () => void {
  const NativeObserver = window.ResizeObserver;
  const nativeBounds = Element.prototype.getBoundingClientRect;
  const pending = new Map<ResizeObserver, () => void>();
  let released = false;
  let queued = false;
  let active = true;
  const releaseAfter = (trigger: string): void => {
    if (released || queued || state().mode !== 'custom') return;
    queued = true;
    events.push({ kind: `release scheduled after ${trigger}`, state: state() });
    queueMicrotask(() => {
      if (!active) return;
      released = true;
      events.push({ kind: 'measurement released', state: state() });
      for (const deliver of pending.values()) deliver();
      pending.clear();
    });
  };
  Element.prototype.getBoundingClientRect = function (): DOMRect {
    const bounds = nativeBounds.call(this);
    if (this.getAttribute('data-testid') === 'lightbox-viewport') releaseAfter('viewport read');
    return bounds;
  };
  const afterArrow = (event: KeyboardEvent): void => {
    if (event.key.startsWith('Arrow')) releaseAfter(event.key);
  };
  window.addEventListener('keydown', afterArrow, true);
  window.ResizeObserver = class implements ResizeObserver {
    private readonly native: ResizeObserver;
    constructor(callback: ResizeObserverCallback) {
      this.native = new NativeObserver((entries) => {
        const delayed = entries.filter((entry) => entry.target.getAttribute('data-testid') === 'lightbox-viewport');
        const immediate = entries.filter((entry) => !delayed.includes(entry));
        if (immediate.length) callback(immediate, this);
        if (!delayed.length) return;
        if (released) callback(delayed, this);
        else {
          events.push({ kind: 'measurement queued', state: state() });
          pending.set(this, () => callback(delayed, this));
        }
      });
    }
    observe(target: Element, options?: ResizeObserverOptions): void {
      this.native.observe(target, options);
    }
    unobserve(target: Element): void {
      if (target.getAttribute('data-testid') === 'lightbox-viewport') pending.delete(this);
      this.native.unobserve(target);
    }
    disconnect(): void {
      pending.delete(this);
      this.native.disconnect();
    }
  };
  return () => {
    active = false;
    window.removeEventListener('keydown', afterArrow, true);
    Element.prototype.getBoundingClientRect = nativeBounds;
    pending.clear();
    window.ResizeObserver = NativeObserver;
  };
}

Object.assign(window, {
  runCase: async (fault: boolean) => {
    const events: Event[] = [];
    const record = (event: KeyboardEvent) => events.push({ kind: 'key', key: event.key, state: state() });
    window.addEventListener('keydown', record, true);
    const restore = fault ? delayedMeasurement(events) : () => undefined;
    try {
      await story.run({ canvasElement: document.getElementById('storybook-root')! });
      return { ok: true, events, state: state() };
    } catch (error) {
      return { ok: false, error: String(error), events, state: state() };
    } finally {
      restore();
      window.removeEventListener('keydown', record, true);
    }
  },
});
