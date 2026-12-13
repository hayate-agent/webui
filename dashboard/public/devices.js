import QR from 'qrcode';
import { createClient } from '../client.js';

export async function devices() {
  const client = createClient(async (path, body) => {
    const response = await fetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hayate-WebUI': '1' }, body: JSON.stringify(body) } : {});
    if (!response.ok) throw Error(`Device management unavailable (${response.status})`);
    return response.json();
  });
  const dialog = document.createElement('dialog');
  dialog.className = 'auth-dialog';
  const list = document.createElement('div'), secret = document.createElement('div'), error = document.createElement('p');
  function button(label, action) {
    const b = document.createElement('button'); b.textContent = label;
    b.onclick = async () => {
      b.disabled = true; error.textContent = '';
      try { await action(); } catch (e) { error.textContent = e.message; } finally { b.disabled = false; }
    };
    return b;
  }
  async function refresh() {
    const { devices } = await client.devices();
    list.replaceChildren(...devices.map(({ device }) => button(`Revoke device ${device.slice(-8)}`, async () => { await client.revoke(device); await refresh(); })));
  }
  let timer;
  await refresh();
  dialog.append('Connected devices', list, button('Refresh', refresh), button('Pair phone', async () => {
    const { code } = await client.pair();
    const canvas = document.createElement('canvas');
    await QR.toCanvas(canvas, JSON.stringify({ origin: location.origin, code }), { width: 240 });
    if (!dialog.open) return;
    secret.replaceChildren(canvas, document.createElement('br'), code, document.createElement('br'), 'Operator access. Scan privately within 60 seconds.');
    clearTimeout(timer); timer = setTimeout(() => secret.replaceChildren(), 60000);
  }), secret, error, button('Close', () => dialog.close()));
  dialog.onclose = () => { clearTimeout(timer); dialog.remove(); };
  document.body.append(dialog); dialog.showModal();
}
