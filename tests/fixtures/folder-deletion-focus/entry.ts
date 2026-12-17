import { composeStory } from '@storybook/react-vite';
import meta, { FolderDeletionSelection } from '../../../src/renderer/src/shell/Sidebar.stories';
import preview from '../../../.storybook/preview';

const story = composeStory(FolderDeletionSelection, meta, preview, 'FolderDeletionSelection');

// Vary only when the real queued focus callback runs. Rendering, styles,
// pointer checks and the five deletion/selection cases come from the actual story.
function lateFocusSchedule(events: string[]): () => void {
  const nativeFrame = window.requestAnimationFrame.bind(window);
  const nativeStyle = window.getComputedStyle.bind(window);
  let pending: FrameRequestCallback | null = null;
  let timer: number | undefined;
  const release = (): void => {
    if (pending === null) return;
    const callback = pending;
    pending = null;
    window.clearTimeout(timer);
    events.push('late All Photos focus');
    callback(performance.now());
  };
  window.requestAnimationFrame = (callback) => {
    if (!callback.toString().includes('allPhotosRef')) return nativeFrame(callback);
    if (pending !== null) throw new Error('Unexpected overlapping focus callbacks');
    pending = callback;
    events.push('focus callback queued after deletion');
    // A correct story waits for this release; a premature style check below
    // forces the failing interleaving instead. No delay is added to the story.
    timer = window.setTimeout(release, 100);
    return timer;
  };
  window.getComputedStyle = (element, pseudo) => {
    const style = nativeStyle(element, pseudo);
    if (element.getAttribute('aria-label') === 'Actions for Trips' && style.pointerEvents === 'auto' && pending !== null) {
      events.push('Actions observed clickable before late focus');
      queueMicrotask(release);
    }
    return style;
  };
  return () => {
    window.clearTimeout(timer);
    window.requestAnimationFrame = nativeFrame;
    window.getComputedStyle = nativeStyle;
  };
}

Object.assign(window, {
  runCase: async (fault: boolean) => {
    const events: string[] = [];
    const restore = fault ? lateFocusSchedule(events) : () => undefined;
    try {
      await story.run({ canvasElement: document.getElementById('storybook-root')! });
      return { ok: true, events };
    } catch (error) {
      return { ok: false, error: String(error), events };
    } finally {
      restore();
    }
  },
});
