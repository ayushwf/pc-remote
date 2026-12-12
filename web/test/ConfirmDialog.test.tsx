import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ConfirmDialog } from '../src/components/ConfirmDialog.tsx';

function setup(props: Partial<Parameters<typeof ConfirmDialog>[0]> = {}) {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  const user = userEvent.setup();
  const view = render(
    <ConfirmDialog
      open
      title="Restart Office PC?"
      description="Unsaved work may be lost."
      confirmLabel="Restart"
      onConfirm={onConfirm}
      onCancel={onCancel}
      {...props}
    />,
  );
  return { ...view, user, onConfirm, onCancel };
}

describe('ConfirmDialog', () => {
  it('renders nothing while closed', () => {
    setup({ open: false });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('is an accessible modal whose safe choice has the focus', () => {
    setup();
    const dialog = screen.getByRole('dialog', { name: 'Restart Office PC?' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAccessibleDescription('Unsaved work may be lost.');
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
  });

  it('confirms only with the confirm button', async () => {
    const { user, onConfirm, onCancel } = setup();
    await user.click(screen.getByRole('button', { name: 'Restart' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('cancels with the Cancel button, Escape, or a tap outside', async () => {
    const { user, onConfirm, onCancel } = setup();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.keyboard('{Escape}');
    // The dialog is rendered into <body> (a portal), outside the render container.
    const backdrop = document.body.querySelector('.dialog-backdrop');
    if (!backdrop) throw new Error('no backdrop');
    await user.click(backdrop);
    expect(onCancel).toHaveBeenCalledTimes(3);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('renders into <body>, so a card with backdrop-filter cannot trap the backdrop', () => {
    const { container } = setup();
    const backdrop = document.body.querySelector('.dialog-backdrop');
    expect(backdrop?.parentElement).toBe(document.body);
    expect(container.contains(backdrop)).toBe(false);
  });

  it('does not cancel when the dialog itself is tapped', async () => {
    const { user, onCancel } = setup();
    await user.click(screen.getByRole('dialog'));
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('disables both buttons while busy', () => {
    setup({ busy: true });
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Working…' })).toBeDisabled();
  });
});
