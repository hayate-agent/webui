// An absent or unknown receipt does not prove that a send failed. Only replay
// exact input after a definite refusal; a positive receipt wins over either.
export async function retrySubmission({ payload, refused, lookup, send }) {
  const status = await lookup();
  if (status?.status === 'accepted') return { accepted: true };
  if (status?.status === 'queued') return { queued: true };
  if (!payload || (!refused && status?.status !== 'rejected')) {
    throw Error('Delivery is still unconfirmed. The message was not resent.');
  }
  return send(payload);
}
