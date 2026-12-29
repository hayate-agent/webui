import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { MAX_PCM } from './voice-audio.mjs';

export const VOICE_PROTOCOL = 'hayate.voice.v1';
const targetId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
// An owner may return its own opaque run identifier or attest the exact
// submission UUID as its receipt. A generic accepted flag is not enough.
const ownsAdmission = (receipt, id) => receipt?.accepted === true &&
  (receipt.admissionId === id || typeof receipt.admissionId === 'string' && /^run_[0-9a-f]{32}$/.test(receipt.admissionId));
const FALLBACK = 'Die ausführliche Antwort steht im Chat.';

// Refuse ambiguous rich content or truncation, rather than reciting a misleading excerpt.
export function briefVoiceText(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  const text = value.trim();
  if (text.length > 240 || /[\r\n\x00-\x1f<>`*\[\]#|/\\_]/u.test(text) || /www\.|[\w.+-]+@[\w.-]+/iu.test(text)) return FALLBACK;
  if (!/[\p{L}\p{N}]/u.test(text)) return '';
  const words = text.split(/\s+/u);
  const sentences = [...new Intl.Segmenter('de', { granularity: 'sentence' }).segment(text)];
  return words.length <= 35 && sentences.length <= 2 && words.every(word => word.length <= 40) ? text : FALLBACK;
}

export function createVoiceSockets({ worker, authorize, peer, max = 4 }) {
  const ws = new WebSocketServer({ noServer: true, clientTracking: true, maxPayload: 4096, perMessageDeflate: false });
  let opening = 0, closed = false;
  function upgrade(req, socket, head) {
    if (closed || opening + ws.clients.size >= max) return socket.destroy();
    opening++;
    socket.on('error', () => socket.destroy());
    const deadline = setTimeout(() => socket.destroy(), 5000);
    void Promise.resolve().then(() => authorize(req)).then(() => {
      if (!socket.destroyed && !closed) ws.handleUpgrade(req, socket, head, client => serve(client, req));
    }).catch(() => socket.destroy()).finally(() => { opening--; clearTimeout(deadline); });
  }
  function serve(client, req) {
    const lifetime = new AbortController(); let target, checking = false, turn, output, sequence = 0;
    const alive = () => client.readyState === 1 && !lifetime.signal.aborted;
    const send = frame => { if (alive()) client.send(JSON.stringify(frame)); };
    const request = input => peer(req, target.agentId, { ...input, streamId: target.streamId }, lifetime.signal);
    const stopOutput = () => { output?.abort(); output = undefined; };
    const abortTurn = () => { turn?.abort.abort(); turn = undefined; };
    const cleanup = () => { lifetime.abort(); abortTurn(); stopOutput(); clearInterval(authTimer); clearTimeout(limit); clearTimeout(bindTimer); };
    const fail = code => { send({ type: 'error', code }); cleanup(); client.close(1008); };
    const authTimer = setInterval(() => { void authorize(req).catch(() => fail('session-ended')); }, 15000);
    const limit = setTimeout(() => fail('session-ended'), 10 * 60000);
    const bindTimer = setTimeout(() => { if (!target || checking) fail('unavailable'); }, 10000);
    client.on('close', cleanup); client.on('error', () => { cleanup(); client.terminate(); });

    async function play(text, id) {
      if (!alive()) return;
      const abort = new AbortController(); output = abort;
      const timer = setTimeout(() => abort.abort(), 12000);
      try {
        send({ type: 'audio-start', id });
        for await (const bytes of worker.speak(text, abort.signal)) {
          if (!alive() || output !== abort) return;
          if (client.bufferedAmount > 64000) throw Error();
          const frame = Buffer.allocUnsafe(4 + bytes.length); frame.writeUInt32LE(id); bytes.copy(frame, 4);
          client.send(frame);
        }
        if (output === abort) send({ type: 'audio-end', id });
      } catch { if (output === abort) fail('output'); }
      finally { clearTimeout(timer); if (output === abort) output = undefined; }
    }

    async function final(state, raw) {
      if (!alive() || turn !== state || state.phase !== 'ending') return;
      clearTimeout(state.timer); state.abort.abort();
      const text = raw.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
      if (!/[\p{L}\p{N}]/u.test(text) || text.startsWith('/')) { turn = undefined; send({ type: 'ignored', id: state.id }); return; }
      state.phase = 'waiting';
      try {
        await authorize(req);
        if (!alive() || turn !== state) return;
        const id = randomUUID();
        const receipt = await request({ action: 'send', id, text, responseStyle: 'voice-brief' });
        if (!alive() || turn !== state) return;
        if (!ownsAdmission(receipt, id)) return fail('not-confirmed');
        send({ type: 'accepted', id: state.id });
        // Observe only the owner-attested submission, never the latest chat
        // answer. Admission is never retried, even on timeout.
        const deadline = Date.now() + 85000;
        while (alive() && turn === state && Date.now() < deadline) {
          const result = await request({ action: 'submission-status', id, runId: receipt.admissionId, voice: true });
          if (!alive() || turn !== state) return;
          if (result?.status === 'approval') return fail('approval');
          if (result?.status === 'completed' && typeof result.messageId === 'string' && result.messageId) {
            const brief = briefVoiceText(result.text);
            turn = undefined;
            if (brief) void play(brief, state.id); else send({ type: 'ignored', id: state.id });
            return;
          }
          if (result?.status !== 'pending') return fail('no-answer');
          await sleep(600, undefined, { signal: lifetime.signal });
        }
        if (alive() && turn === state) fail('no-answer');
      } catch { if (alive() && turn === state) fail(state.phase === 'waiting' ? 'not-confirmed' : 'unavailable'); }
    }

    client.on('message', (bytes, binary) => {
      if (!alive()) return;
      if (binary) {
        if (!turn || turn.phase !== 'input' || !bytes.length || bytes.length % 2 || bytes.length > 2048) return fail('protocol');
        turn.size += bytes.length;
        if (turn.size > MAX_PCM || turn.size > (Date.now() - turn.started) * 40 + 24000) return fail('limit');
        try { turn.stream.write(bytes); } catch { fail('input'); }
        return;
      }
      let frame; try { frame = JSON.parse(bytes.toString()); } catch { return fail('protocol'); }
      if (!frame || Array.isArray(frame)) return fail('protocol');
      if (frame.type === 'bind' && !target && targetId(frame.agentId) && targetId(frame.streamId)) {
        target = { agentId: frame.agentId, streamId: frame.streamId }; checking = true;
        void request({ action: 'read' }).then(page => {
          if (!alive()) return;
          if (page?.voiceAvailable !== true || page.id !== target.streamId || page.readOnly || page.busy || page.busyUnknown || page.stale || page.dialogs?.length) return fail('unavailable');
          checking = false; clearTimeout(bindTimer); send({ type: 'ready' });
        }).catch(() => fail('unavailable'));
        return;
      }
      if (!target || checking) return fail('protocol');
      if (frame.type === 'interrupt') { stopOutput(); return; }
      if (frame.type === 'start' && !turn && frame.id === sequence + 1) {
        stopOutput(); sequence = frame.id;
        const abort = new AbortController();
        const state = turn = { id: sequence, phase: 'input', abort, started: Date.now(), size: 0 };
        state.timer = setTimeout(() => { if (turn === state) fail('limit'); }, 71000);
        abort.signal.addEventListener('abort', () => clearTimeout(state.timer), { once: true });
        try { state.stream = worker.listen({ signal: abort.signal, onFinal: text => void final(state, text), onError: () => { if (turn === state && !abort.signal.aborted) fail('input'); } }); }
        catch { fail('input'); }
        return;
      }
      if (frame.type === 'end' && turn?.phase === 'input' && turn.id === frame.id && turn.size >= 320) {
        turn.phase = 'ending'; clearTimeout(turn.timer);
        turn.timer = setTimeout(() => fail('input'), 8000); turn.stream.end(); return;
      }
      return fail('protocol');
    });
  }
  return { upgrade, stop() { closed = true; for (const client of ws.clients) client.terminate(); ws.close(); } };
}
