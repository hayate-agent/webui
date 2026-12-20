import { browserPreference, browserSupport, speechKey, startRecognition } from './browser-speech.js';
import { sendsOnEnter } from './enter-to-send.js';
// One recording belongs to one draft generation. No chat/model requests here.
export async function speechRequest(...args) {
  return (await import('/speech-request.js')).speechRequest(...args);
}

export function installSpeechInput({ composer, input, send, button, status, key, notice, canStart = () => true }) {
  let settings, state = 'idle', generation = 0, stream, recorder, timer, upload;
  let recognition, refreshId = 0;
  const append = text => {
    if (!text) return notice('Keine Sprache erkannt.');
    input.value += (input.value && !/\s$/.test(input.value) ? '\n' : '') + text;
    input.dispatchEvent(new Event('input', { bubbles: true })); input.focus();
  };
  const tracksOff = () => { stream?.getTracks().forEach(track => track.stop()); stream = undefined; };
  let lastState;
  const announcement = document.createElement('span'); announcement.className = 'sr-only';
  announcement.setAttribute('role', 'status'); announcement.setAttribute('aria-live', 'polite');
  status.after(announcement);
  const paint = message => {
    button.hidden = !settings?.enabled;
    const browser = ['browser','device'].includes(settings?.provider);
    const unavailable = browser ? browserSupport(settings.provider) : !navigator.mediaDevices?.getUserMedia || !globalThis.MediaRecorder || !globalThis.isSecureContext;
    button.disabled = !canStart() || input.disabled || !!unavailable || !['idle', 'recording'].includes(state);
    button.setAttribute('aria-label', state === 'recording' ? 'Stop recording' : state === 'transcribing' ? 'Transcribing speech' : 'Record speech');
    button.title = button.disabled && state === 'idle' ? 'Microphone needs HTTPS and a supported browser' : state === 'recording' ? 'Aufnahme stoppen · Esc zum Verwerfen' : 'Sprache aufnehmen';
    button.setAttribute('aria-pressed', String(state === 'recording'));
    status.hidden = !message; status.textContent = message ?? '';
    composer.dataset.speechState = state;
    if (state !== lastState) {
      announcement.textContent = state === 'recording' ? 'Aufnahme läuft' : message || 'Spracheingabe bereit';
      lastState = state;
    }
    const busy = String(state !== 'idle');
    if (composer.dataset.speechBusy !== busy) composer.dataset.speechBusy = busy;
  };
  const reset = () => { clearInterval(timer); timer = undefined; tracksOff(); recorder = undefined; state = 'idle'; paint(''); };
  const abort = () => {
    generation++; upload?.abort(); upload = undefined;
    try { recognition?.abort(); } catch { /* already stopped */ } recognition = undefined;
    if (recorder?.state === 'recording') recorder.stop();
    reset();
  };
  const refresh = async () => {
    const id = ++refreshId;
    try {
      const next = browserPreference() ?? await speechRequest('/settings');
      if (id !== refreshId) return;
      if (!next.enabled || settings?.provider !== next.provider) abort();
      settings = next; paint(state === 'idle' ? '' : status.textContent);
    } catch { if (id === refreshId) { settings = undefined; abort(); } }
  };
  button.onclick = async () => {
    if (state === 'recording') {
      state = 'stopping'; paint('Aufnahme wird beendet…'); clearInterval(timer);
      if (recognition) {
        timer = setTimeout(() => { abort(); notice('Spracherkennung antwortet nicht.'); }, 10000);
        try { recognition.stop(); } catch { abort(); notice('Spracherkennung wurde beendet.'); }
      } else { recorder.stop(); tracksOff(); }
      return;
    }
    if (state !== 'idle' || !canStart()) return;
    const token = ++generation, draft = key();
    const recordingSettings = { ...settings };
    const current = () => token === generation && draft === key() && composer.isConnected && !composer.hidden;
    state = 'permission'; paint('Mikrofon wird freigegeben…');
    try {
      if (['browser','device'].includes(recordingSettings.provider)) {
        const finish = (text, error) => {
          if (!current()) return;
          recognition = undefined; reset();
          if (error) notice(error); else append(text);
        };
        recognition = startRecognition(recordingSettings, text => finish(text), error => finish('', error));
        state = 'recording'; paint('Aufnahme läuft · Browser');
        timer = setTimeout(() => { if (current()) button.click(); else abort(); }, 120000);
        return;
      }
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
          append(result.text);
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
  const blockEnter = event => { if (sendsOnEnter(event)) blockSend(event); };
  input.addEventListener('keydown', blockEnter, true);
  const hidden = () => { if (document.hidden) abort(); };
  document.addEventListener('visibilitychange', hidden);
  const changed = () => { abort(); void refresh(); };
  const storage = event => { if (event.key === speechKey || event.key === null) changed(); };
  window.addEventListener('storage', storage);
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
  return { cancel: abort, refresh, repaint: () => paint(status.textContent), get busy() { return state !== 'idle'; }, destroy() {
    refreshId++; window.removeEventListener('storage', storage);
    abort(); announcement.remove(); observer.disconnect(); layoutObserver.disconnect(); document.removeEventListener('visibilitychange', hidden); document.removeEventListener('speech-settings-changed', changed);
    window.removeEventListener('pagehide', abort); composer.removeEventListener('submit', blockSend, true); composer.removeEventListener('keydown', escape); input.removeEventListener('keydown', blockEnter, true);
  } };
}
