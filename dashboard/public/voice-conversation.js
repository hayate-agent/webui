const PATH = '/api/webui/voice/v1';
const errors = { unavailable: 'Dieser Chat ist nicht bereit für ein Sprachgespräch.', 'session-ended': 'Sprachgespräch beendet. Bei Bedarf neu starten.', approval: 'Der Agent benötigt deine Bestätigung im Chat.', 'not-confirmed': 'Zustellung nicht bestätigt. Bitte prüfe den Chat. Es wird nichts erneut gesendet.', 'no-answer': 'Keine sicher zugeordnete Sprachantwort. Bitte prüfe den Chat.', input: 'Spracherkennung nicht verfügbar.', output: 'Sprachausgabe nicht verfügbar.', limit: 'Sprachbeitrag zu lang oder Verbindung überlastet.' };

// Three 20 ms frames qualify speech onset. Keep a short microphone preroll,
// tolerate brief thinking pauses, and never enqueue a second agent turn.
export function voiceActivity() {
  let consecutive = 0, quiet = 0, floor = 0.002;
  return (samples, active) => {
    let power = 0;
    for (const sample of samples) power += (sample / 32768) ** 2;
    const rms = Math.sqrt(power / samples.length);
    const speech = rms > Math.max(0.009, floor * 3);
    if (!active && !speech) floor = floor * 0.98 + rms * 0.02;
    consecutive = speech ? consecutive + 1 : 0;
    quiet = active && !speech ? quiet + 1 : 0;
    return active ? quiet === 38 ? 'end' : '' : consecutive === 3 ? 'start' : '';
  };
}

export function installVoiceConversation({ composer, button, panel, identity, status, finish, selection, canStart, notice, onStop, onStart }) {
  let installed, checking = false, lastCheck = 0, current;
  const supported = () => globalThis.isSecureContext && !!globalThis.AudioContext && !!globalThis.AudioWorkletNode && !!navigator.mediaDevices?.getUserMedia;
  const unavailable = target => !supported() ? 'Der Browser unterstützt das benötigte Audio nicht.'
    : installed === undefined ? 'Sprachdienst wird geprüft.'
    : !installed ? 'Sprachdienst auf dieser WebUI nicht erreichbar oder nicht eingerichtet.'
    : target?.reason || (!canStart() ? 'Warte, bis der Chat bereit ist.' : '');
  const paint = () => {
    const target = selection(), active = !!current, hidden = !active && !target;
    const reason = active || hidden ? '' : unavailable(target);
    if (button.hidden !== hidden) button.hidden = hidden;
    if (button.getAttribute('aria-disabled') !== String(!!reason)) button.setAttribute('aria-disabled', String(!!reason));
    const title = reason ? 'Sprachgespräch: ' + reason : 'Sprachgespräch';
    if (button.title !== title) button.title = title;
    if (hidden) button.removeAttribute('aria-pressed');
    else if (button.getAttribute('aria-pressed') !== String(active)) button.setAttribute('aria-pressed', String(active));
    if (panel.hidden === active) panel.hidden = !active;
  };
  const valid = session => current === session && selection()?.key === session.target.key && !selection()?.reason && !document.hidden && composer.isConnected && !composer.closest('[hidden]');
  function quiet(session) {
    for (const node of session.audio) { try { node.stop(); } catch { /* already stopped */ } node.disconnect(); }
    session.audio.clear(); session.nextAudio = 0; session.playing = undefined;
  }
  function stop(message, focus = false) {
    const session = current;
    if (!session) return;
    current = undefined; clearTimeout(session.timer);
    session.socket?.close(); session.worklet?.disconnect(); session.source?.disconnect();
    session.stream?.getTracks().forEach(track => track.stop()); quiet(session);
    if (session.ctx.state !== 'closed') void session.ctx.close().catch(() => {});
    paint(); onStop?.();
    if (message) notice(message);
    if (focus && !button.hidden && !button.disabled) button.focus();
  }
  const label = (session, text) => { if (valid(session)) status.textContent = text; };
  function send(session, frame) {
    if (!valid(session)) return false;
    if (session.socket?.readyState !== 1 || session.socket.bufferedAmount > 64000) { stop('Sprachverbindung unterbrochen.'); return false; }
    session.socket.send(frame instanceof ArrayBuffer ? frame : JSON.stringify(frame)); return true;
  }
  function capture(session, frame) {
    if (!valid(session) || !session.ready || session.muted) return;
    session.preroll.push(frame); if (session.preroll.length > 10) session.preroll.shift();
    const action = session.vad(new Int16Array(frame), session.capture);
    if (session.waiting) return;
    if (!session.capture) {
      if (action !== 'start') return;
      if (session.playing !== undefined || session.audio.size) {
        quiet(session); if (!send(session, { type: 'interrupt' })) return;
      }
      session.id++; session.capture = true; session.frames = 0;
      if (!send(session, { type: 'start', id: session.id })) return;
      for (const previous of session.preroll) if (!send(session, previous)) return;
      label(session, 'Hört zu …'); return;
    }
    if (!send(session, frame)) return;
    if (action !== 'end' && ++session.frames < 3000) return;
    session.capture = false; session.waiting = true; session.preroll.length = 0;
    if (send(session, { type: 'end', id: session.id })) label(session, 'Versteht deinen Beitrag …');
  }
  function playback(session, frame) {
    if (!valid(session) || frame.byteLength < 6 || (frame.byteLength - 4) % 2) return;
    const view = new DataView(frame);
    if (view.getUint32(0, true) !== session.playing) return;
    const buffer = session.ctx.createBuffer(1, (frame.byteLength - 4) / 2, 24000);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = view.getInt16(4 + i * 2, true) / 32768;
    const source = session.ctx.createBufferSource(); source.buffer = buffer; source.connect(session.ctx.destination);
    // Schedule no more than one short Voice reply; all these sources are
    // stopped locally on interruption, independent of WebSocket latency.
    const start = Math.max(session.nextAudio, session.ctx.currentTime + 0.025);
    if (start - session.ctx.currentTime > 15) return stop('Sprachausgabe überschritt das Zeitlimit.');
    session.audio.add(source);
    source.onended = () => {
      source.disconnect(); session.audio.delete(source);
      if (!session.audio.size && session.playing === undefined && !session.capture && !session.waiting) label(session, 'Bereit · sprich einfach');
    };
    source.start(start); session.nextAudio = start + buffer.duration;
  }
  async function begin() {
    if (current) { stop('', true); return; }
    const target = selection(); if (!target) return;
    const reason = unavailable(target); if (reason) { notice(reason); return; }
    let ctx; try { ctx = new AudioContext(); } catch { notice('Sprachausgabe wird von diesem Browser nicht unterstützt.'); return; }
    const session = current = { ctx, target, id: 0, audio: new Set(), preroll: [], nextAudio: 0, vad: voiceActivity() };
    paint(); onStart?.(); identity.textContent = target.label; label(session, 'Sprachgespräch wird verbunden …'); finish.focus();
    session.timer = setTimeout(() => { if (valid(session)) stop('Sprachgespräch konnte nicht gestartet werden.'); }, 25000);
    const fail = message => { if (current === session) stop(message); };
    try {
      // Begin the resume on the actual click, before a network or permission await.
      void ctx.resume().catch(() => fail('Browser hat die Sprachausgabe blockiert.'));
      const url = new URL(PATH, location.href); url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const socket = session.socket = new WebSocket(url, 'hayate.voice.v1'); socket.binaryType = 'arraybuffer';
      socket.onopen = () => send(session, { type: 'bind', agentId: target.agentId, streamId: target.streamId });
      socket.onclose = () => fail('Sprachverbindung beendet. Es wird nichts erneut gesendet.');
      socket.onmessage = async ({ data }) => {
        if (!valid(session)) return;
        if (typeof data !== 'string') { playback(session, data); return; }
        let event; try { event = JSON.parse(data); } catch { fail('Sprachverbindung ungültig.'); return; }
        if (event.type === 'error') { fail(errors[event.code] ?? 'Sprachgespräch beendet.'); return; }
        if (event.type === 'ready' && !session.requestedMic) {
          session.requestedMic = true; label(session, 'Mikrofon wird freigegeben …');
          try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
            if (!valid(session)) { stream.getTracks().forEach(track => track.stop()); return; }
            session.stream = stream;
            stream.getAudioTracks().forEach(track => { track.onended = () => fail('Mikrofonverbindung beendet.'); });
            await ctx.audioWorklet.addModule('/voice-capture.js');
            if (!valid(session)) return;
            if (ctx.state !== 'running') return fail('Browser hat die Sprachausgabe blockiert.');
            session.worklet = new AudioWorkletNode(ctx, 'hayate-voice-capture', { numberOfOutputs: 0 });
            session.worklet.port.onmessage = ({ data: frame }) => capture(session, frame);
            session.source = ctx.createMediaStreamSource(stream); session.source.connect(session.worklet);
            session.ready = true; clearTimeout(session.timer); label(session, 'Bereit · sprich einfach');
          } catch (error) { fail(error.name === 'NotAllowedError' ? 'Mikrofonzugriff wurde nicht erlaubt.' : 'Mikrofon oder AudioWorklet nicht verfügbar.'); }
          return;
        }
        if (event.id !== session.id) return;
        if (event.type === 'accepted') label(session, 'Agent antwortet …');
        if (event.type === 'ignored') { session.waiting = false; label(session, 'Bereit · sprich einfach'); }
        if (event.type === 'audio-start' && session.waiting) { session.waiting = false; session.playing = event.id; label(session, 'Spricht · du kannst reinsprechen'); }
        if (event.type === 'audio-end' && session.playing === event.id) { session.playing = undefined; if (!session.audio.size) label(session, 'Bereit · sprich einfach'); }
      };
    } catch { fail('Sprachgespräch konnte nicht gestartet werden.'); }
  }
  button.onclick = () => { void begin(); };
  finish.onclick = () => stop('', true);
  composer.addEventListener('keydown', event => { if (current && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); stop('', true); } });
  composer.addEventListener('submit', event => { if (current) { stop(); } }, true);
  document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); });
  window.addEventListener('offline', () => stop('Sprachverbindung beendet.'));
  window.addEventListener('pagehide', () => stop());
  function refresh() {
    if (current && !valid(current)) stop();
    if (!checking && installed !== true && Date.now() - lastCheck > 5000 && supported() && selection()) {
      checking = true; lastCheck = Date.now();
      void fetch(PATH, { cache: 'no-store', credentials: 'same-origin' }).then(response => { installed = response.status === 204; }, () => { installed = false; })
        .finally(() => { checking = false; paint(); });
    }
    paint();
  }
  refresh();
  return { refresh, stop, get active() { return !!current; } };
}
