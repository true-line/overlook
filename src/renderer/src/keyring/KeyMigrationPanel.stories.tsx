import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, within } from 'storybook/test';
import { KeyMigrationPanel } from './KeyMigrationPanel';
import type { KeyringEntry } from './keyring-entry.js';
import type { OverlookApi } from '../../../shared/ipc/api.js';
import type { HeldKeyMigrationState } from '../../../shared/keyring/migration.js';

const key: KeyringEntry = {
  id: 2,
  keyRef: 'a'.repeat(32),
  version: 1,
  kind: 'library',
  origin: 'imported',
  label: null,
  fingerprint: '7C0A·11F4·9B2E·D6A3',
  createdAt: '2026-07-01T00:00:00.000Z',
  present: true,
  active: false,
  databaseKey: false,
  usage: { photos: 2, sidecars: 1, metadata: 0, bytes: 812000 },
};
const idle: HeldKeyMigrationState = {
  revision: 0,
  status: 'idle',
  sourceId: null,
  targetId: null,
  scanned: 0,
  migrated: 0,
  failed: 0,
  reason: null,
};
function installStub(refused: boolean): void {
  let listener: (state: HeldKeyMigrationState) => void = () => undefined;
  const api: OverlookApi['keyMigration'] = {
    status: () => Promise.resolve(idle),
    preflight: () =>
      Promise.resolve({
        allowed: !refused,
        reason: refused ? 'originals-not-local' : null,
        token: refused ? null : '00000000-0000-4000-8000-000000000000',
        sourceId: 2,
        targetId: 3,
        photos: 2,
        sidecars: 1,
      }),
    start: () => {
      const complete = { ...idle, revision: 2, status: 'complete' as const, sourceId: 2, targetId: 3, scanned: 4, migrated: 4 };
      listener(complete);
      return Promise.resolve({ ...complete, revision: 1, status: 'running' });
    },
    cancel: () => Promise.resolve({ ...idle, revision: 3, status: 'cancelled' }),
    onProgress: (callback) => {
      listener = callback;
      return () => undefined;
    },
  };
  (globalThis as { overlook?: Partial<OverlookApi> }).overlook = { keyMigration: api };
}
const meta: Meta<typeof KeyMigrationPanel> = {
  title: 'App/KeyMigrationPanel',
  component: KeyMigrationPanel,
  args: { keys: [key], refresh: () => undefined },
  decorators: [
    (Story, context) => {
      installStub(context.name === 'Restore Required');
      return <Story />;
    },
  ],
};
export default meta;
type Story = StoryObj<typeof KeyMigrationPanel>;

export const OneTimeMigration: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const body = within(canvasElement.ownerDocument.body);
    await userEvent.click(canvas.getByTestId('keyring-migrate-2'));
    await expect(body.getByRole('dialog')).toHaveTextContent('KEY #2 → KEY #3: 2 photos and 1 sidecar reference.');
    await userEvent.click(body.getByTestId('keyring-migration-start'));
    await expect(body.getByRole('status')).toHaveTextContent('4 files migrated. Back up to update remote custody.');
    await userEvent.click(body.getByTestId('keyring-migration-close'));
  },
};
export const RestoreRequired: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const body = within(canvasElement.ownerDocument.body);
    await userEvent.click(canvas.getByTestId('keyring-migrate-2'));
    await expect(body.getByRole('alert')).toHaveTextContent('Restore the affected photos’ offloaded originals before migrating.');
    await expect(body.queryByTestId('keyring-migration-start')).not.toBeInTheDocument();
    await userEvent.click(body.getByTestId('keyring-migration-close'));
  },
};
