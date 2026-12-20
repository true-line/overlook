import { expect, waitFor } from 'storybook/test';

// #1337: zoom intent can commit before ResizeObserver sizes the fitted image.
export async function waitForImageOverflow(viewport: HTMLElement, image: HTMLElement): Promise<void> {
  await waitFor(async () => {
    await expect(viewport).toHaveAttribute('data-mode', 'custom');
    await expect(viewport).toHaveAttribute('data-zoom', '1.250');
    const frame = viewport.getBoundingClientRect();
    const rendered = image.getBoundingClientRect();
    await expect(frame.width).toBeGreaterThan(0);
    await expect(frame.height).toBeGreaterThan(0);
    await expect(rendered.width).toBeGreaterThan(frame.width + 1);
    await expect(rendered.height).toBeGreaterThan(frame.height + 1);
  });
}
