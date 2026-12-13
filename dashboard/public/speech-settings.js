import { openWorkspaceDialog } from './ui/dialog.jsx';
import { browserPreference, browserSupport, saveSpeechPreference } from './browser-speech.js';
import { speechRequest } from './speech-input.js';

export function openSpeechSettings(notice = () => {}) {
  return openWorkspaceDialog('Spracheingabe / Speech input', root => {
    const loading = document.createElement('p'); loading.textContent = 'Lade Einstellungen…'; root.append(loading);
    void (async () => {
      const stored = browserPreference();
      let backendError = '';
      let value = await speechRequest('/settings').catch(e => {
        backendError = e.message;
        return { enabled: false, provider: 'openai', models: [], baseUrl: '', model: '' };
      });
      if (!root.open) return;
      loading.remove();
      const form = document.createElement('form'); root.append(form);
      const text = document.createElement('p'); text.textContent = 'Das Ergebnis erscheint als bearbeitbarer Entwurf und wird nicht automatisch gesendet. Die Browser-Auswahl gilt nur auf diesem Gerät.'; form.append(text);
      const field = (label, type = 'text') => {
        const row = document.createElement('label'); row.textContent = label;
        const input = document.createElement('input'); input.type = type; row.append(input); form.append(row); return input;
      };
      const select = (label, options) => {
        const row = document.createElement('label'); row.textContent = label; const input = document.createElement('select');
        for (const [id, title] of options) { const option = document.createElement('option'); option.value = id; option.textContent = title; input.append(option); }
        row.append(input); form.append(row); return input;
      };
      const enabled = field('Spracheingabe aktivieren', 'checkbox'); enabled.checked = stored?.enabled ?? value.enabled;
      const provider = select('Provider', [['browser', 'Browser · Web Speech API'], ['device', 'Browser · nur auf diesem Gerät'], ['openai', 'OpenAI-kompatibel (lokal / remote)'], ['whispercpp', 'whisper.cpp Server'], ['local', 'CPU-Modell auf dem WebUI-Server']]); provider.value = stored?.provider ?? value.provider;
      const language = field('Browsersprache (z. B. de-DE)'); language.value = stored?.lang ?? navigator.language;
      const isBrowser = () => ['browser','device'].includes(provider.value);
      const base = field('API-Basis-URL'); base.value = value.baseUrl;
      const model = field('Modell'); model.value = value.model;
      const modelHelp = document.createElement('p'); modelHelp.textContent = 'Die Spracherkennung übernimmt das gewählte Modell automatisch. Keine Sprachumschaltung oder Sprachvorgabe. Passt die Erkennung nicht, Modell oder Provider wechseln.'; form.append(modelHelp);
      const secret = field('API-Schlüssel (leer = unverändert)', 'password'); secret.autocomplete = 'new-password'; secret.placeholder = value.apiKeyConfigured ? 'Schlüssel gespeichert' : 'Optional';
      const remove = field('Gespeicherten Schlüssel entfernen', 'checkbox');
      const help = document.createElement('p'); help.className = 'hint'; form.append(help);
      const error = document.createElement('p'); error.setAttribute('role', 'alert'); form.append(error);
      const save = document.createElement('button'); save.type = 'submit'; save.textContent = 'Speichern'; form.append(save);
      const local = document.createElement('section'); form.append(local);
      const title = document.createElement('h3'); title.textContent = 'Lokale Modelle'; local.append(title);
      const installInfo = document.createElement('p'); installInfo.textContent = value.localAvailable
        ? 'CPU-Modelle: large-v3-turbo (ca. 1,6 GB), small (ca. 500 MB), base (ca. 150 MB). Turbo benötigt mindestens 4 GiB freien Speicher und ist auf CPU langsamer. Erster Download benötigt Internet, danach offline nutzbar.'
        : 'Optionaler lokaler Worker ist nicht aktiviert. Einrichtung: docs/SPEECH.md (Python-Laufzeit und HAYATE_SPEECH_LOCAL=1). Externe lokale Provider funktionieren auch ohne diesen Worker.'; local.append(installInfo);
      const progress = document.createElement('p'); progress.setAttribute('role', 'status'); local.append(progress);
      const buttons = [];
      const action = (label, fn) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = label; b.onclick = () => fn().catch(e => { error.textContent = e.message; }); local.append(b); buttons.push(b); return b; };
      const update = () => {
        progress.textContent = value.job ? `Download ${value.job.model}: ${value.job.state}` : 'Kein Download aktiv.';
        for (const b of buttons) b.disabled = !value.localAvailable || value.job?.state === 'downloading';
        cancel.disabled = value.job?.state !== 'downloading';
      };
      for (const { id } of value.models) action(`${id} herunterladen / auswählen`, async () => {
        await speechRequest('/models/download', { model: id }); provider.value = 'local'; model.value = id; mode();
        value = await speechRequest('/settings'); update();
      });
      const cancel = action('Download abbrechen', async () => { await speechRequest('/models/cancel', {}); });
      const mode = () => {
        const browser = isBrowser();
        language.parentElement.hidden = !browser;
        for (const control of [base,model,secret,remove]) control.parentElement.hidden = browser;
        local.hidden = modelHelp.hidden = browser;
        const issue = browser ? browserSupport(provider.value) : backendError;
        save.disabled = !!issue && (!browser || enabled.checked);
        error.textContent = issue;
        if (browser) {
          help.textContent = provider.value === 'device' ? 'Nur auf diesem Gerät. Benötigt Browser-Unterstützung und ein installiertes Sprachpaket. Kein automatischer Wechsel zu einem Server.' : 'Kein Audio-Upload an Hayate. Je nach Browser kann der Browseranbieter Audio auf seinen Servern verarbeiten.';
          return;
        }
        const managed = provider.value === 'local';
        base.disabled = managed; secret.disabled = managed; remove.disabled = managed;
        help.textContent = managed ? 'Lokales Modell vor dem Aufnehmen herunterladen und Einstellungen speichern. large-v3-turbo bietet eine stärkere Alternative zu base; CPU-Transkription kann deutlich länger dauern.'
          : provider.value === 'whispercpp' ? 'Basis-URL ohne /inference. Der Server muss Browseraudio dekodieren können (z. B. whisper-server --convert).'
          : 'Basis-URL z. B. https://api.openai.com/v1. Private/HTTP-Provider müssen vom Deployment über HAYATE_SPEECH_ALLOWED_ORIGINS freigegeben sein.';
      };
      enabled.onchange = mode;
      provider.onchange = () => { if (provider.value === 'local' && value.provider !== 'local') model.value = 'large-v3-turbo'; else if (provider.value === value.provider) model.value = value.model; mode(); }; mode(); update();
      form.onsubmit = async event => {
        event.preventDefault(); save.disabled = true; error.textContent = '';
        try {
          if (isBrowser()) {
            if (enabled.checked && browserSupport(provider.value)) throw Error(browserSupport(provider.value));
            const lang = Intl.getCanonicalLocales(language.value.trim() || navigator.language)[0];
            saveSpeechPreference({ provider: provider.value, enabled: enabled.checked, lang });
            secret.value = ''; remove.checked = false;
            error.textContent = 'Gespeichert. Die Auswahl gilt für diesen Browser.';
            document.dispatchEvent(new Event('speech-settings-changed')); return;
          }
          if (backendError) throw Error(backendError);
          value = await speechRequest('/settings', { revision: value.revision, enabled: enabled.checked, provider: provider.value,
            baseUrl: base.value, model: model.value, ...(secret.value ? { apiKey: secret.value } : {}), removeKey: remove.checked });
          if (browserPreference()) saveSpeechPreference(null);
          secret.value = ''; remove.checked = false; secret.placeholder = value.apiKeyConfigured ? 'Schlüssel gespeichert' : 'Optional';
          error.textContent = 'Gespeichert. Mikrofonbutton am Chat verwenden, um die Transkription zu testen.';
          document.dispatchEvent(new Event('speech-settings-changed')); update();
        } catch (e) { error.textContent = e.message; } finally { save.disabled = false; }
      };
      let timer;
      const poll = async () => {
        if (!root.open) return;
        if (isBrowser() || backendError) { timer = setTimeout(poll, 2000); return; }
        try { const latest = await speechRequest('/settings'); value.job = latest.job; value.models = latest.models; update(); }
        catch (e) { error.textContent = e.message; }
        if (root.open) timer = setTimeout(poll, 2000);
      };
      timer = setTimeout(poll, 2000);
      const close = root.close; root.close = () => { clearTimeout(timer); secret.value = ''; close(); };
    })().catch(error => { loading.textContent = error.message; notice(error.message); });
  });
}
