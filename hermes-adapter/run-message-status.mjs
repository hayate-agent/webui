import { createHash } from 'node:crypto';
import { hermesRowId, hermesTurnStatus } from './projection.mjs';

export const messageDigest = text => createHash('sha256').update(text.trim()).digest('hex');

// Native /v1/runs versions without a row receipt: the connector owns prompt
// writes in its created chats. Reconcile only an unambiguous suffix of the
// same transcript, never the latest row with matching text anywhere in it.
// A moved cursor, another prompt, or an incomplete window disables fallback.
export function runMessageId(receipt, rows, { nativeRow, terminal, more = false } = {}) {
 const exact = hermesRowId(nativeRow);
 if (exact) return rows.some(row => row.role === 'user' && row.id === exact) ? exact : undefined;
 if (!receipt) return;
 // A previously correlated row stays definitive even if a later page has a new suffix.
 if (receipt.messageId) return rows.some(row => row.role === 'user' && row.id === receipt.messageId) ? receipt.messageId : undefined;
 if (!terminal || !Object.hasOwn(receipt, 'floor')) return;
 const anchor = receipt.floor === null ? -1 : rows.findIndex(row => row.id === receipt.floor);
 if (anchor < 0 && (receipt.floor !== null || more)) return;
 const users = rows.slice(anchor + 1).filter(row => row.role === 'user');
 if (users.length === 1 && !users[0].truncated && messageDigest(users[0].text) === receipt.digest) return users[0].id;
}

export function nativeRunMessageStatus(status) {
 return hermesTurnStatus(status) ?? (['started', 'running', 'waiting_for_approval'].includes(status) ? 'processing'
  : status === 'queued' ? 'accepted' : ['unknown', 'abandoned'].includes(status) ? 'unknown' : undefined);
}
