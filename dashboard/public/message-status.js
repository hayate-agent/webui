// Presentation only: these are connector receipts, not operator emoji reactions.
const badges = {
  sending: ['📤', 'Wird gesendet'],
  accepted: ['👀', 'Vom Agenten angenommen'],
  'steer-queued': ['🕒', 'Steer wartet auf den nächsten Arbeitsschritt'],
  'follow-up-queued': ['🕒', 'Follow-up wartet auf Zustellung'],
  'idle-queued': ['⏳', 'Wartet, bis der Agent frei ist (Send when idle)'],
  processing: ['⚙️', 'Der Agent verarbeitet die Nachricht'],
  completed: ['✅', 'Der Agent meldet die Verarbeitung als abgeschlossen'],
  incomplete: ['⏸️', 'Verarbeitung unterbrochen oder noch nicht abgeschlossen'],
  failed: ['❌', 'Die Verarbeitung ist fehlgeschlagen'],
  rejected: ['❌', 'Zustellung abgelehnt – nicht gesendet'],
  cancelled: ['⏹️', 'Verarbeitung abgebrochen'],
  unknown: ['❔', 'Zustellung unbestätigt – kein automatischer Neuversuch'],
};

export const messageStatusBadge = state => Object.hasOwn(badges, state) ? badges[state] : undefined;
export const messageStatus = message => message.role !== 'user' ? undefined
  : messageStatusBadge(message.deliveryStatus) ? message.deliveryStatus
  : message.accepted === false ? 'unknown' : message.accepted === true ? 'accepted' : undefined;

export function pendingMessageStatus(receipt) {
  if (receipt.refused) return 'rejected';
  if (receipt.queued) return 'idle-queued';
  if (receipt.sending) return 'sending';
  if (receipt.unconfirmed) return 'unknown';
  return messageStatusBadge(receipt.deliveryStatus) ? receipt.deliveryStatus : 'accepted';
}

export function renderMessageStatus(state) {
  const badge = messageStatusBadge(state);
  if (!badge) return;
  const element = document.createElement('span');
  element.className = 'message-status';
  element.dataset.messageStatus = state;
  element.textContent = badge[0];
  element.setAttribute('role', 'img');
  element.setAttribute('aria-label', badge[1]);
  element.title = badge[1];
  return element;
}
