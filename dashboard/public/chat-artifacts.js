const el = (tag, text) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
};

export function mountDiagram(pre, source, showCode) {
  if (source.length > 50000) return showCode(pre, 'mermaid');
  const box = el('div'), details = el('details'), frame = el('iframe');
  box.className = 'chat-diagram';
  details.append(el('summary', 'Mermaid source'));
  pre.replaceWith(box); details.append(pre); box.append(details);
  // Debounce partial fences while streaming. Keep the original text for parse and load failures.
  details.open = true;
  setTimeout(() => {
    if (!box.isConnected) return;
    frame.loading = 'lazy';
    frame.title = 'Mermaid diagram';
    frame.sandbox = 'allow-scripts';
    frame.referrerPolicy = 'no-referrer';
    frame.height = '0';
    frame.onload = () => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = ({ data }) => {
        if (!frame.isConnected || data === false) { port1.close(); frame.remove(); return; }
        if (!Number.isFinite(data) || data <= 0) return;
        if (!frame.hasAttribute('data-ready')) details.open = false;
        frame.dataset.ready = 'true';
        frame.height = String(Math.min(2400, Math.ceil(data) + 2));
      };
      frame.contentWindow.postMessage(source, '*', [port2]);
    };
    frame.src = '/mermaid.html';
    box.prepend(frame);
  }, 250);
}

export function linkDocuments(body, documents, context, render) {
  if (!context?.request || !Array.isArray(documents)) return;
  for (const doc of documents) {
    if (!doc?.path || !doc.callId) continue;
    const link = el('button', doc.path);
    link.type = 'button'; link.className = 'chat-document-link';
    link.setAttribute('aria-haspopup', 'dialog');
    link.onclick = () => openDocument(doc, context, render);
    const reference = [...body.querySelectorAll('code, a')].find(node => !node.closest('pre, .bui-code-block') && (node.textContent === doc.path || node.textContent.endsWith('/' + doc.path)));
    if (reference) {
      link.textContent = reference.textContent;
      (reference.closest('a') ?? reference).replaceWith(link);
    } else body.append(link);
  }
}

async function openDocument(doc, context, render) {
  const dialog = el('dialog'), title = el('strong', doc.path), close = el('button', 'Close');
  dialog.className = 'chat-document'; dialog.setAttribute('aria-label', doc.path);
  const header = el('header'), status = el('div', 'Loading document…');
  status.setAttribute('role', 'status');
  header.append(title, el('span', 'Snapshot at write time'), close); dialog.append(header, status);
  close.onclick = () => {
    if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close();
  };
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog); dialog.showModal();
  try {
    const step = await context.request('messages', { action: 'work-step', streamId: context.streamId, runId: 'tools', callId: doc.callId });
    if (!dialog.open) return;
    if (step.document?.path !== doc.path || typeof step.document.text !== 'string') throw Error();
    const original = step.document.text.replace(/\r\n?/g, '\n');
    const preview = el('section'), editor = el('textarea'), note = el('textarea');
    const toggle = el('button', 'Edit Markdown'), send = el('button', 'Send changes to agent');
    header.insertBefore(toggle, close);
    editor.setAttribute('aria-label', 'Markdown'); editor.value = original; editor.hidden = true;
    note.setAttribute('aria-label', 'Comment'); note.placeholder = 'Add a comment for the agent…'; note.rows = 2;
    dialog.append(preview, editor, note, send); preview.append(render(original));
    status.textContent = 'Version written in this chat. Sending feedback does not overwrite the file.';
    toggle.onclick = () => {
      editor.hidden = !editor.hidden; preview.hidden = !editor.hidden;
      toggle.textContent = editor.hidden ? 'Edit Markdown' : 'Preview';
      if (editor.hidden) preview.replaceChildren(render(editor.value)); else editor.focus();
    };
    const dirty = () => editor.value !== original || !!note.value.trim();
    dialog.oncancel = event => {
      if (editor.disabled || (dirty() && !confirm('Discard unsent changes?'))) event.preventDefault();
    };
    send.disabled = true;
    editor.oninput = note.oninput = () => { send.disabled = !dirty(); };
    send.onclick = async () => {
      const text = ['Feedback on ' + doc.path, note.value.trim(), editor.value !== original ? 'Proposed Markdown revision:\n' + editor.value : ''].filter(Boolean).join('\n\n');
      if (new TextEncoder().encode(JSON.stringify(text)).length > 100000) { status.textContent = 'Revision too large. Send a shorter change.'; return; }
      send.disabled = editor.disabled = note.disabled = true;
      try { await context.sendMessage(text); dialog.close(); }
      catch {
        status.textContent = 'Delivery not confirmed. Check the chat before retrying.';
        send.disabled = editor.disabled = note.disabled = false;
      }
    };
  } catch { status.textContent = 'The document is unavailable from this session.'; }
}
