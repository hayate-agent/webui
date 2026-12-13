import { createClient } from '../client.js';
const client = createClient(call);
let signingIn, accountAvailable = false;
let renewalEnabled = false, renewing = false, nextRenewal = 0;
let renewalTimer, pendingActivity = false;
function cancelPendingRenewal() {
  clearTimeout(renewalTimer); renewalTimer = undefined; pendingActivity = false;
}
function canRenew() {
  return document.visibilityState === 'visible' && renewalEnabled && !signingIn;
}
function schedulePendingRenewal() {
  if (!pendingActivity || renewing || renewalTimer !== undefined) return;
  renewalTimer = setTimeout(() => {
    renewalTimer = undefined;
    return renewPendingActivity();
  }, Math.max(0, nextRenewal - Date.now()));
}
async function renewPendingActivity() {
  if (!canRenew()) { cancelPendingRenewal(); return; }
  if (renewing || !pendingActivity) return;
  if (Date.now() < nextRenewal) { schedulePendingRenewal(); return; }
  pendingActivity = false; renewing = true; nextRenewal = Date.now() + 60000;
  try { await call('/api/auth/renew', {}); }
  catch { nextRenewal = Date.now() + 10000; /* No retry unless another real interaction was recorded. */ }
  finally { renewing = false; schedulePendingRenewal(); }
}
// A timer may flush recorded activity once; polling/SSE never record activity.
async function renewOnInteraction(event) {
  if (!event.isTrusted || !canRenew()) return;
  pendingActivity = true;
  return renewPendingActivity();
}
for (const type of ['pointerdown', 'keydown', 'wheel', 'input']) document.addEventListener(type, renewOnInteraction, { passive: true });
async function call(path, data) {
  const response = await fetch(path, data === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hayate-WebUI': '1' }, body: JSON.stringify(data) });
  const result = await response.json(); if (!response.ok) throw Error(result.error ?? 'Authentication failed'); return result;
}
export async function authenticate(force = false) {
  if (signingIn) return signingIn;
  const status = await client.auth();
  if (signingIn) return signingIn;
  if (!status.required) return;
  accountAvailable = true;
  renewalEnabled = status.authenticated && !force;
  if (renewalEnabled) return;
  cancelPendingRenewal();
  signingIn = new Promise(resolve => {
    document.body.classList.add('auth-locked');
    const dialog = document.createElement('dialog'); dialog.className = 'auth-dialog';
    const form = document.createElement('form'); const title = document.createElement('h2'); title.textContent = 'Operator sign in';
    const field = (label, type, autocomplete) => {
      const row = document.createElement('label'); row.textContent = label;
      const input = document.createElement('input'); input.type = type; input.autocomplete = autocomplete; input.required = true; row.append(input); form.append(row); return input;
    };
    form.append(title);
    const methods = Array.isArray(status.methods) ? status.methods : ['password'];
    const error = document.createElement('p'); error.setAttribute('role', 'alert');
    // Single sign-on (Keycloak or any OpenID Connect provider): a top-level navigation to the provider and back.
    const reason = new URLSearchParams(location.search).get('login');
    if (reason) { error.textContent = reason === 'forbidden' ? 'This account is not allowed to operate this agent.' : 'Single sign-on failed. Try again.'; history.replaceState(null, '', location.pathname); }
    if (methods.includes('oidc')) {
      const sso = document.createElement('button'); sso.type = 'button'; sso.className = ''; sso.dataset.sso = '1'; sso.textContent = 'Sign in with SSO';
      sso.onclick = () => { location.assign('/api/auth/oidc/start'); };
      form.append(sso);
    }
    if (!methods.includes('password')) { form.append(error); dialog.addEventListener('cancel', event => event.preventDefault()); dialog.append(form); document.body.append(dialog); dialog.showModal(); return; }
    const username = field('Username', 'text', 'username'); const password = field('Password', 'password', 'current-password');
    const submit = document.createElement('button'); submit.type = 'submit'; submit.textContent = 'Sign in'; form.append(error, submit);
    dialog.addEventListener('cancel', event => event.preventDefault());
    form.onsubmit = async event => {
      event.preventDefault(); submit.disabled = true; error.textContent = '';
      try {
        const secret = password.value; password.value = '';
        await client.login(username.value, secret);
        renewalEnabled = true; nextRenewal = Date.now() + 60000;
        dialog.close(); dialog.remove(); document.body.classList.remove('auth-locked'); resolve();
      } catch (failure) { error.textContent = failure.message; password.focus(); }
      finally { submit.disabled = false; }
    };
    dialog.append(form); document.body.append(dialog); dialog.showModal();
  }).finally(() => { signingIn = undefined; });
  return signingIn;
}
/** True once the server reported that sign-in is required, i.e. there is an account to manage. */
export function hasAccount() { return accountAvailable; }
/** Ends the session on the server and reloads. A failure is thrown to the caller (the menu shows it). */
export async function signOut() {
  renewalEnabled = false; cancelPendingRenewal();
  try {
    await client.logout();
    for (const key of Object.keys(sessionStorage)) if (key.startsWith('workspace.') || key.startsWith('hayate.webui.')) sessionStorage.removeItem(key);
    location.reload();
  } catch { renewalEnabled = true; throw Error('Sign out failed · try again'); }
}
export async function accountSettings() {
  const account = await call('/api/auth/account');
  const dialog = document.createElement('dialog'); dialog.className = 'account-dialog';
  const form = document.createElement('form');
  const title = document.createElement('h2'); title.textContent = 'Account settings'; form.append(title);
  const field = (label, type, autocomplete) => {
    const row = document.createElement('label'); row.textContent = label;
    const input = document.createElement('input'); input.type = type; input.autocomplete = autocomplete; row.append(input); form.append(row); return input;
  };
  const username = field('Login name', 'text', 'username'); username.value = account.username; username.required = true;
  const current = field('Current password', 'password', 'current-password'); current.required = true;
  const password = field('New password (leave empty to keep)', 'password', 'new-password');
  const confirmation = field('Confirm new password', 'password', 'new-password');
  const explanation = document.createElement('p'); explanation.textContent = 'Changes sign out all sessions. Credentials stay on the server and are never sent to a chat.';
  const error = document.createElement('p'); error.setAttribute('role', 'alert');
  const save = document.createElement('button'); save.type = 'submit'; save.textContent = 'Save account'; save.disabled = !account.editable;
  const cancel = document.createElement('button'); cancel.type = 'button'; cancel.textContent = 'Cancel'; cancel.onclick = () => dialog.close();
  form.append(explanation, error, save, cancel);
  form.onsubmit = async event => {
    event.preventDefault(); error.textContent = '';
    if (password.value !== confirmation.value) { error.textContent = 'New passwords do not match'; return; }
    save.disabled = true;
    const input = { username: username.value, currentPassword: current.value, newPassword: password.value };
    current.value = ''; password.value = ''; confirmation.value = '';
    try { await call('/api/auth/account', input); location.reload(); }
    catch (failure) { error.textContent = failure.message; save.disabled = false; current.focus(); }
  };
  dialog.append(form); dialog.onclose = () => dialog.remove(); document.body.append(dialog); dialog.showModal();
}
export async function checkIdentity() {
  const status = await client.auth();
  if (status.required && !status.authenticated) { await authenticate(); location.reload(); }
}
