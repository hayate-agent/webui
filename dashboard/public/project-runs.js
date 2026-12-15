import { account } from '../../pi-adapter/project-pricing.mjs';

export function statement(usage) {
  const ledger=usage?.ledger;
  // A session's last model cannot attribute aggregate tokens to a tariff.
  const rows=ledger?.rows ?? account(null,{...usage?.totals,model:'unknown',costUsd:usage?.totals?.cost},true).rows;
  const known=rows.filter(r=>['reported','catalog'].includes(r.source) && Number.isSafeInteger(r.nanos) && r.nanos>=0);
  const estimated=known.some(r=>r.source==='catalog');
  const amount=known.reduce((s,r)=>s+r.nanos,0)/1e9;
  // Aggregate totals do not establish that every turn reported a cost.
  const partial=!ledger || !!ledger.incompleteCounters?.length || !!ledger.legacy || known.length!==rows.length || !known.length;
  const label=known.length ? `${amount.toFixed(6)} USD · ${estimated ? (ledger?'Katalog':'Schätzung zum Basistarif') : 'gemeldet'}${partial?' · unvollständig':''}` : usageLabel(ledger ? usage?.model : undefined,usage?.totals);
  return {amount,partial,label,rows};
}

// Stream model is the last observed model, not proof of price or routing for every turn.
export function usageLabel(model, usage) {
  if (!usage) return 'Keine Verbrauchsdaten';
  if (Number.isFinite(usage.cost) && usage.cost > 0) return `${usage.cost.toFixed(5)} USD gemeldet`;
  const id = String(model ?? '').toLowerCase().replace(/^homelab\//, '');
  if (/^glm-5\.3-flash(-single)?$/.test(id)) return 'Lokal · Betriebskosten nicht gemessen';
  if (/^gpt-[\d.]+-sol$/.test(id)) return 'Kostenpflichtig · Sol-Tarif fehlt';
  return 'Preis nicht gemeldet';
}

// Read authoritative snapshots on demand. Never add cumulative counters twice.
export async function inspectRuns(cards, peer) {
  const seen = new Set(),
    runs = [];
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  let missing = 0;
  for (const card of cards)
    for (const session of card.sessions ?? []) {
      const { agent, stream: streamId, current } = session;
      const key = JSON.stringify([agent, streamId]);
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        const snap = await peer(agent, 'messages', { action: 'read', streamId });
        const usage = snap.usage?.totals;
        const bill=statement(snap.usage);
        const counters=['input','output','cacheRead','cacheWrite'];
        if (bill.partial || counters.some(k=>!Number.isSafeInteger(usage?.[k]) || usage[k]<0)) missing++;
        for (const k of counters) if (Number.isSafeInteger(usage?.[k]) && usage[k]>=0) totals[k]+=usage[k];
        totals.cost+=bill.amount;
        const run = { agent, streamId, card: card.id, model:snap.usage?.model, usage, bill, orders: [], session };
        runs.push(run);
        if (current && ['in_progress', 'blocked', 'review'].includes(card.lane)) {
          try { run.orders = await resumable(peer, run, snap); } catch { run.recoveryUnavailable = true; }
        }
      } catch {
        missing++;
        runs.push({ agent, streamId, card: card.id, readFailed: true, orders: [], session });
      }
    }
  return { runs, totals, missing };
}
async function resumable(peer, { agent, streamId, session }, snapshot) {
  if (!session.messageId || !session.expectedPrefix) return [];
  const snap = snapshot ?? (await peer(agent, 'messages', { action: 'read', streamId }));
  if (snap.busy || snap.activity || ['running','queued','pending'].includes(snap.phase)) return [];
  const users = snap.messages?.filter((m) => m.role === 'user') ?? [];
  if (
    users.length !== 1 ||
    users[0].id !== session.messageId ||
    !users[0].text?.startsWith(session.expectedPrefix)
  )
    return [];
  const { records } = await peer(agent, 'messages', { action: 'work', streamId });
  if (records.some((r) => ['active','queued','pending'].includes(r.state) || r.actions?.includes('stop'))) return [];
  const orders = records.filter((r) => r.orderId && r.state === 'open');
  const order = orders[0];
  if (orders.length !== 1 || !order.actions?.includes('start') || order.backgroundJob) return [];
  const expected = users[0].text.replace(/\s+/g, ' ').trim().slice(0, 300);
  return order.goal === expected ? [order.orderId] : [];
}
export async function recoverOrder(peer, run, orderId) {
  if (!run.orders.includes(orderId) || !(await resumable(peer, run)).includes(orderId))
    throw Error('Auftrag ist nicht mehr startbereit');
  return peer(run.agent, 'messages', { action: 'order', streamId: run.streamId, orderId, op: 'start' });
}
