// PI RPC uses disposition, whereas the other adapters use accepted. Native
// steer/follow-up queue admission is final for transport, not an idle ticket.
export function deliveryReceipt(value) {
  if (value?.refused || value?.accepted === false) return { refused: value.refused || 'rejected' };
  if (value?.queued === true || value?.accepted === true) return value;
  if (['started', 'handled', 'queued'].includes(value?.disposition)) return { ...value, accepted: true };
  throw Error('Delivery is still unconfirmed. The message was not resent.');
}

// A durable receipt can outlive the agent process. Never infer a refusal from
// a missing journal row, a lost response, or an arbitrary HTTP error.
export async function resolveSubmission({ operation, lookup }) {
  const entry = await operation?.().catch(() => undefined);
  if (entry?.state === 'running') return { status: 'pending' };
  if (entry?.state === 'completed' && entry.ok) {
    let result;
    try { result = deliveryReceipt(entry.result); }
    catch { return lookup(); } // Legacy/opaque replies are not authoritative.
    if (result.accepted && !result.queued) return { ...result, status: 'accepted' };
    if (result.refused) return { status: 'rejected' };
    // An idle queue ACK is not proof of final dispatch. Ask the owner below.
  }
  if (entry?.executed === false) return { status: 'rejected' };
  return lookup();
}

// An absent or unknown receipt does not prove that a send failed. Only replay
// exact input after a definite refusal; a positive receipt wins over either.
export async function retrySubmission({ payload, refused, lookup, send }) {
  const status = await lookup();
  if (status?.status === 'accepted') return { ...status, accepted: true };
  if (status?.status === 'queued') return { queued: true };
  if (!payload || status?.status === 'pending' || (!refused && status?.status !== 'rejected')) {
    throw Error('Delivery is still unconfirmed. The message was not resent.');
  }
  return deliveryReceipt(await send(payload));
}
