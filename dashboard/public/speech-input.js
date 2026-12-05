// One recording belongs to one draft generation. No chat/model requests here.
const API = '/api/webui/speech/v1';
export async function speechRequest(route, data, options = {}) {
  const response = await fetch(API + route, { ...options, ...(data === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hayate-WebUI': '1' }, body: JSON.stringify(data),
  }) });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw Error(body.error ?? `Speech input unavailable (HTTP ${response.status})`);
  return body;
}

export function installSpeechInput({ composer, input, send, button, status, key, notice, canStart = () => true }) {
  let settings, state = 'idle', generation = 0, stream, recorder, timer, upload;
  const tracksOff = () => { stream?.getTracks().forEach(track => track.stop()); stream = undefined; };
  let lastState;
  const announcement = document.createElement('span'); announcement.className = 'sr-only';
  announcement.setAttribute('role', 'status'); announcement.setAttribute('aria-live', 'polite');
  status.after(announcement);
  const paint = message => {
    button.hidden = !settings?.enabled;
    button.disabled = !canStart() || input.disabled || !navigator.mediaDevices?.getUserMedia || !globalThis.MediaRecorder || !globalThis.isSecureContext || !['idle', 'recording'].includes(state);
    button.setAttribute('aria-label', state === 'recording' ? 'Stop recording' : state === 'transcribing' ? 'Transcribing speech' : 'Record speech');
    button.title = button.disabled && state === 'idle' ? 'Microphone needs HTTPS and a supported browser' : state === 'recording' ? 'Aufnahme stoppen · Esc zum Verwerfen' : 'Sprache aufnehmen';
    button.setAttribute('aria-pressed', String(state === 'recording'));
    status.hidden = !message; status.textContent = message ?? '';
    composer.dataset.speechState = state;
    if (state !== lastState) {
      announcement.textContent = state === 'recording' ? 'Aufnahme läuft' : message || 'Spracheingabe bereit';
      lastState = state;
    }
    composer.dataset.speechBusy = String(state !== 'idle');
  };
  const reset = () => { clearInterval(timer); timer = undefined; tracksOff(); recorder = undefined; state = 'idle'; paint(''); };
  const abort = () => {
    generation++; upload?.abort(); upload = undefined;
    if (recorder?.state === 'recording') recorder.stop();
    reset();
  };
  const refresh = async () => {
    try { settings = await speechRequest('/settings'); if (!settings.enabled) abort(); paint(state === 'idle' ? '' : status.textContent); }
    catch { settings = undefined; abort(); }
  };
  button.onclick = async () => {
    if (state === 'recording') { state = 'stopping'; paint('Aufnahme wird beendet…'); clearInterval(timer); recorder.stop(); tracksOff(); return; }
    if (state !== 'idle' || !canStart()) return;
    const token = ++generation, draft = key();
    const recordingSettings = { ...settings };
    const current = () => token === generation && draft === key() && composer.isConnected && !composer.hidden;
    state = 'permission'; paint('Mikrofon wird freigegeben…');
    try {
      const acquired = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!current()) { acquired.getTracks().forEach(track => track.stop()); return; }
      stream = acquired;
      const mimeType = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/webm'].find(type => MediaRecorder.isTypeSupported(type));
      if (!mimeType) throw Error('This browser has no supported audio recording format');
      recorder = new MediaRecorder(stream, { mimeType });
      let chunks = [], bytes = 0;
      recorder.ondataavailable = event => {
        if (!current() || !event.data.size) return;
        bytes += event.data.size;
        if (bytes > recordingSettings.maxBytes) { abort(); notice('Aufnahme zu groß; bitte kürzer aufnehmen.'); return; }
        chunks.push(event.data);
      };
      recorder.onerror = () => { if (current()) { abort(); notice('Mikrofonaufnahme fehlgeschlagen.'); } };
      recorder.onstop = async () => {
        if (!current()) return;
        tracksOff(); clearInterval(timer); state = 'transcribing'; paint('Wird transkribiert…');
        upload = new AbortController();
        try {
          const audio = new Blob(chunks, { type: mimeType }); chunks = [];
          if (!audio.size) throw Error('Keine Aufnahme vorhanden.');
          const result = await speechRequest('/transcriptions', undefined, { method: 'POST', headers: { 'Content-Type': mimeType, 'X-Hayate-WebUI': '1' }, body: audio, signal: upload.signal });
          if (!current()) return;
          if (!result.text) { notice('Keine Sprache erkannt.'); return; }
          input.value += (input.value && !/\s$/.test(input.value) ? '\n' : '') + result.text;
          input.dispatchEvent(new Event('input', { bubbles: true })); input.focus();
        } catch (error) { if (current() && error.name !== 'AbortError') notice(error.message); }
        finally { if (current()) { upload = undefined; reset(); } }
      };
      recorder.start(250); state = 'recording';
      const started = Date.now(); paint('Aufnahme läuft · 0 s');
      timer = setInterval(() => {
        if (!current()) { abort(); return; }
        const seconds = Math.floor((Date.now() - started) / 1000);
        // Timer is visual; avoid announcing every second to assistive technology.
        status.textContent = `Aufnahme läuft · ${seconds} s`;
        if (seconds >= recordingSettings.maxSeconds) button.click();
      }, 1000);
    } catch (error) { if (current()) { reset(); notice(error.name === 'NotAllowedError' ? 'Mikrofonzugriff wurde nicht erlaubt.' : error.message); } }
  };
  const escape = event => {
    if (event.key === 'Escape' && state !== 'idle') { event.preventDefault(); event.stopPropagation(); abort(); button.focus(); }
  };
  composer.addEventListener('keydown', escape);
  const blockSend = event => { if (state !== 'idle') { event.preventDefault(); event.stopImmediatePropagation(); notice('Bitte Aufnahme am Mikrofon stoppen oder Transkription abwarten. Esc verwirft die Aufnahme.'); } };
  composer.addEventListener('submit', blockSend, true);
  const blockEnter = event => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) blockSend(event); };
  input.addEventListener('keydown', blockEnter, true);
  const hidden = () => { if (document.hidden) abort(); };
  document.addEventListener('visibilitychange', hidden);
  const changed = () => { abort(); void refresh(); };
  document.addEventListener('speech-settings-changed', changed);
  window.addEventListener('pagehide', abort);
  // Catches lock/hide changes without observing every rendered chat token.
  const observer = new MutationObserver(() => { if (input.disabled || composer.hidden) abort(); paint(status.textContent); });
  observer.observe(input, { attributes: true, attributeFilter: ['disabled'] });
  observer.observe(composer, { attributes: true, attributeFilter: ['hidden'] });
  const layoutObserver = new MutationObserver(() => {
    if (!composer.isConnected || composer.closest('[hidden]')) { if (state !== 'idle') abort(); }
  });
  layoutObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
  void refresh();
  return { cancel: abort, refresh, get busy() { return state !== 'idle'; }, destroy() {
    abort(); announcement.remove(); observer.disconnect(); layoutObserver.disconnect(); document.removeEventListener('visibilitychange', hidden); document.removeEventListener('speech-settings-changed', changed);
    window.removeEventListener('pagehide', abort); composer.removeEventListener('submit', blockSend, true); composer.removeEventListener('keydown', escape); input.removeEventListener('keydown', blockEnter, true);
  } };
}
