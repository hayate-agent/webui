import { openWorkspaceDialog } from './dialog.jsx';
import { buttonVariants } from './shadcn/button';

// Replaces window.confirm(): a shadcn dialog (Base UI Dialog: focus trap, Escape, labelled title).
// Resolves true only for the explicit confirm button; Escape, ×, backdrop and Cancel all resolve false.
export function confirmAction({ title = 'Please confirm', message, confirmLabel = 'Confirm', destructive = false }) {
  return new Promise(resolve => {
    let settled = false; const settle = value => { if (!settled) { settled = true; resolve(value); } };
    const content = openWorkspaceDialog(title, body => {
      const text = document.createElement('p'); text.className = 'ui-confirm-message'; text.textContent = message;
      const actions = document.createElement('div'); actions.className = 'ui-confirm-actions';
      const no = document.createElement('button'); no.type = 'button'; no.textContent = 'Cancel'; no.className = buttonVariants({ variant: 'outline' });
      const yes = document.createElement('button'); yes.type = 'button'; yes.textContent = confirmLabel; yes.className = buttonVariants({ variant: destructive ? 'destructive' : 'default' });
      no.addEventListener('click', () => { settle(false); body.close(); });
      yes.addEventListener('click', () => { settle(true); body.close(); });
      actions.append(no, yes); body.append(text, actions);
    });
    // Any other way of closing the dialog is a refusal.
    const close = content.close; content.close = () => { settle(false); close(); };
  });
}
