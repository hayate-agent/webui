import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { Button } from './shadcn/button';
import { createSelect } from './select.jsx';

// Uncontrolled editor deliberately retains browser selection/IME and the existing
// per-conversation draft controller. React owns the component structure.
export function createComposer() {
  const host = document.createElement('div'); host.className = 'ui-composer-host';
  const refs = {};
  flushSync(() => createRoot(host).render(<>
    <form className="workspace-composer ui-composer bui-composer" ref={element => { refs.composer = element; }}>
      <div className="bui-composer-caption"><span>Nachricht verfassen</span><span>PI · Hayate</span><span className="speech-recording-status" hidden ref={element => { refs.speechStatus = element; }} aria-live="off" /></div>
      <section className="voice-conversation" aria-label="Sprachgespräch" hidden ref={element => { refs.voicePanel = element; }}>
        <div><strong ref={element => { refs.voiceIdentity = element; }} /><div role="status" ref={element => { refs.voiceStatus = element; }} /></div>
        <Button type="button" variant="outline" ref={element => { refs.voiceFinish = element; }}>Beenden</Button>
      </section>
      <div className="ui-reply-bar" hidden ref={element => { refs.replyBar = element; }}>
        <div className="ui-reply-bar-body"><span className="ui-reply-bar-label" ref={element => { refs.replyLabel = element; }} /><span className="ui-reply-bar-text" ref={element => { refs.replyText = element; }} /></div>
        <Button variant="ghost" size="icon" type="button" ref={element => { refs.replyCancel = element; }} aria-label="Cancel reply" title="Reply verwerfen"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg></Button>
      </div>
      <div ref={element => { refs.attachments = element; }} aria-label="Attached images" />
      <input type="file" accept="image/png,image/jpeg,image/webp" multiple hidden ref={element => { refs.files = element; }} />
      <div className="slash-completion-anchor">
        <ul id="workspace-slash-commands" className="slash-completion" role="listbox" aria-label="Slash commands" hidden ref={element => { refs.slashList = element; }} />
        <textarea ref={element => { refs.input = element; }} rows={3} aria-label="Next project step" placeholder="Message your agent…" />
      </div>
      <div className="ui-composer-toolbar">
        <label className="ui-delivery-label" ref={element => { refs.modeLabel = element; }}>
          <span className="sr-only">Delivery</span>
          <span className="ui-delivery-select" ref={element => { refs.modeSlot = element; }} />
        </label>
        <Button variant="outline" size="icon" type="button" ref={element => { refs.attach = element; }} aria-label="Attach images" title="Bild anhängen"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" /></svg></Button>
        <span className="ui-composer-hint">Enter to send · Shift + Enter for a new line</span>
        <div className="ui-composer-actions">
        <Button variant="outline" size="icon" type="button" ref={element => { refs.piStop = element; }} aria-label="Stop PI" title="PI stoppen"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" /></svg></Button>
        <Button variant="outline" size="icon" type="button" hidden ref={element => { refs.speech = element; }} aria-label="Record speech" title="Sprache aufnehmen"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M8 22h8"/></svg></Button>
        <Button variant="outline" size="icon" type="button" hidden ref={element => { refs.voice = element; }} aria-label="Sprachgespräch" title="Sprachgespräch"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M3 10v4m4-8v12m5-16v20m5-16v12m4-8v4" /></svg></Button>
        <Button type="submit" ref={element => { refs.send = element; }} aria-label="Send ↑" title="Senden (Enter)"><span className="ui-send-label">Senden</span><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7" /></svg></Button>
        </div>
      </div>
    </form>
    <footer className="ui-app-footer"><span data-webui-version="">WebUI version …</span></footer>
  </>));
  // shadcn Select with the same surface as the <select> it replaced (value / change / hidden).
  refs.piMode = createSelect({ label: 'PI delivery mode', value: 'steer', options: [{ value: 'steer', label: 'Steer current work' }, { value: 'followUp', label: 'Follow up' }, { value: 'idle', label: 'Send when idle' }] });
  refs.modeSlot.append(refs.piMode.element);
  refs.piMode.hidden = true; refs.piStop.hidden = true;
  return { host, ...refs };
}
