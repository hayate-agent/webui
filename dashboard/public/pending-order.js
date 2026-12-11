// A message the operator just sent is shown IN the chat, where it was sent: as a row with a time, sorted with the rest, not as a special
// line behind the list. Output that arrives after sending then lands below it, live, exactly where a reload would put it.
import { timeOf } from './history-window.js';

/** When a receipt belongs: the moment of sending, but never before the newest message the chat already had then (the agent's clock rules
 * the list, so a browser clock that runs behind must not push the message above output that is already there). */
export const receiptOrder = receipt => Math.max(Number.isFinite(receipt?.sentAt) ? receipt.sentAt : 0, Number.isFinite(receipt?.floor) ? receipt.floor + 1 : 0);

export const receiptNote = receipt => receipt.refused ? 'Zustellung abgelehnt · nicht gesendet' : receipt.unconfirmed ? 'Zustellung unbestätigt · wird nicht automatisch erneut gesendet'
  : receipt.mode === 'followUp' ? 'Follow-up eingereiht · wartet auf PI' : receipt.mode === 'steer' ? 'Steuerung angenommen · wirkt nach dem laufenden Schritt' : 'Angenommen · wartet auf PI-Verlauf';

/** The receipts as list entries (never persisted, never sent anywhere): they carry `pendingReceipt` so the row renderer draws them. */
export const pendingMessages = receipts => (Array.isArray(receipts) ? receipts : []).map(receipt => ({
  id: `pending:${receipt.id}`, role: 'user', text: receipt.text ?? '', order: receiptOrder(receipt), pendingReceipt: { id: receipt.id, note: receiptNote(receipt), previews: receipt.previews ?? [], retryable: !!receipt.retryable && (receipt.unconfirmed || receipt.refused), retrying: !!receipt.retrying },
}));

/** The newest time among the messages the chat has now (what a receipt sent now must not precede). */
export const newestTime = messages => (Array.isArray(messages) ? messages : []).reduce((latest, message) => Math.max(latest, timeOf(message) ?? 0), 0);

/** A message sent while the agent was streaming text stands BEHIND the text that was already on screen, and later text continues below it:
 * the live text is one row outside the list, so such a receipt remembers how much of it existed (`liveAtSend`) and is drawn inside the live
 * rows. Everything else (no live text then, or the text is a different turn now) is sorted into the list by time. */
export const splitReceipts = (receipts, liveLength) => {
  const list = Array.isArray(receipts) ? receipts : [];
  const afterLive = list.filter(receipt => receipt.liveAtSend > 0 && receipt.liveAtSend <= liveLength).sort((a, b) => a.liveAtSend - b.liveAtSend);
  return { afterLive, sorted: list.filter(receipt => !afterLive.includes(receipt)) };
};

/** The live text cut into rows around the receipts that were sent while it streamed: [{ text } | { receipt }] in reading order. */
export const liveRows = (liveText, afterLive) => {
  const rows = []; let shown = 0;
  for (const receipt of afterLive) {
    const part = liveText.slice(shown, receipt.liveAtSend); if (part.trim()) rows.push({ text: part });
    rows.push({ receipt }); shown = receipt.liveAtSend;
  }
  const rest = liveText.slice(shown); if (rest.trim() || !rows.length && rest) rows.push({ text: rest });
  return rows;
};
