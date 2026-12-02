import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, waitFor, within } from 'storybook/test';

import { AlbumDisclosureDialog } from './DisclosureOverrides';
import { disclosureStoryFixture } from './disclosure-story-fixture';
import type { OverlookApi } from '../../../shared/ipc/api.js';

const meta: Meta<typeof AlbumDisclosureDialog> = {
  title: 'Privacy/Album disclosure',
  component: AlbumDisclosureDialog,
  args: { id: 'A1', onClose: () => undefined },
  decorators: [
    (Story) => {
      (globalThis as { overlook?: Partial<OverlookApi> }).overlook = { disclosure: disclosureStoryFixture() };
      return <Story />;
    },
  ],
};
export default meta;
type Story = StoryObj<typeof AlbumDisclosureDialog>;

export const NarrowAndInherit: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByTestId('disclosure-override-title');
    const row = () => canvas.getByTestId('disclosure-override-title');
    await waitFor(() => expect(row()).toHaveAttribute('data-class', 'shared'));
    await userEvent.click(within(row()).getByRole('radio', { name: 'Inherit' }));
    await userEvent.keyboard('{ArrowRight}');
    await waitFor(() => expect(row()).toHaveAttribute('data-class', 'private'));
    await userEvent.click(within(row()).getByRole('radio', { name: 'Inherit' }));
    await expect(canvas.getByRole('group', { name: 'Confirm widening' })).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: 'Cancel' }));
    await expect(row()).toHaveAttribute('data-class', 'private');
    await userEvent.click(within(row()).getByRole('radio', { name: 'Inherit' }));
    await userEvent.click(canvas.getByRole('button', { name: 'Confirm widening' }));
    await waitFor(() => expect(row()).toHaveAttribute('data-class', 'shared'));
  },
};
