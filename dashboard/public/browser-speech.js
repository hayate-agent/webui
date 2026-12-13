// Device preference only. No audio, transcripts or credentials in browser storage.
export const speechKey = 'hayate.speech.input.v1';
export const recognitionClass = () => globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition;
export function browserPreference() {
  try {
    const saved = JSON.parse(localStorage.getItem(speechKey));
    if (['browser','device'].includes(saved?.provider)) return { provider: saved.provider, enabled: saved.enabled === true, lang: saved.lang || navigator.language };
  } catch { /* no saved preference */ }
}
export function saveSpeechPreference(value) {
  if (value) localStorage.setItem(speechKey, JSON.stringify(value));
  else localStorage.removeItem(speechKey);
}
export function browserSupport(provider) {
  const Recognition = recognitionClass();
  if (!globalThis.isSecureContext || !Recognition) return 'Browser-Spracherkennung benötigt HTTPS und einen unterstützten Browser.';
  if (provider === 'device' && !('processLocally' in Recognition.prototype)) return 'Dieser Browser unterstützt keine garantierte Erkennung auf dem Gerät.';
  return '';
}
export function startRecognition(settings, complete, fail) {
  const issue = browserSupport(settings.provider);
  if (issue) throw Error(issue);
  const Recognition = recognitionClass(), session = new Recognition();
  session.lang = settings.lang || navigator.language;
  session.continuous = true;
  session.interimResults = false;
  if (settings.provider === 'device') {
    session.processLocally = true;
    if (session.processLocally !== true) throw Error('Lokale Erkennung ist nicht verfügbar.');
  }
  const parts = new Map();
  let ended = false;
  session.onresult = event => {
    if (ended) return;
    for (let i = event.resultIndex ?? 0; i < event.results.length; i++) {
      const item = event.results[i];
      if (item.isFinal) parts.set(i, item[0].transcript.trim());
    }
  };
  session.onerror = event => {
    if (ended) return;
    ended = true;
    fail(({ 'not-allowed': 'Mikrofonzugriff wurde nicht erlaubt.', 'no-speech': 'Keine Sprache erkannt.',
      'language-not-supported': 'Sprachpaket nicht verfügbar. Bitte im Browser installieren oder die Sprache wechseln.',
      network: 'Browser-Sprachdienst nicht erreichbar.' })[event.error] ?? 'Browser-Spracherkennung fehlgeschlagen.');
  };
  session.onend = () => { if (!ended) { ended = true; complete([...parts.values()].join(' ').trim()); } };
  session.start();
  return { stop: () => session.stop(), abort() { ended = true; session.abort(); } };
}
