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

export function linkDocuments(body, documents, context, render, targets) {
  if (!context?.request || !Array.isArray(documents)) return;
  for (const doc of documents) {
    if (typeof doc?.path !== 'string' || !doc.path || !(doc.callId || doc.snapshotId)) continue;
    if (doc.snapshotId && (typeof doc.snapshotId !== 'string' || !/^[a-f0-9]{64}\.(md|pdf)$/.test(doc.snapshotId) ||
        !doc.path.toLowerCase().endsWith(doc.snapshotId.slice(64)))) continue;
    const references = [...body.querySelectorAll('code, a')].filter(node =>
      !node.closest('pre, .bui-code-block') && (targets?.get(node) === doc ||
        !node.closest('a') && (node.textContent === doc.path || node.textContent.endsWith('/' + doc.path))));
    if (!references.length && !doc.snapshotId) references.push(null);
    for (const reference of references) {
      const link = el('button', reference?.textContent || doc.path);
      link.type = 'button'; link.className = 'chat-document-link';
      link.setAttribute('aria-haspopup', 'dialog');
      link.onclick = () => openDocument(doc, context, render);
      if (reference) reference.replaceWith(link);
      else body.append(link);
    }
  }
}

async function snapshot(doc, context, dialog) {
  const parts = [];
  let size, version, offset = 0;
  do {
    const chunk = await context.request('messages', { action: 'document-read', streamId: context.streamId, snapshotId: doc.snapshotId, offset });
    if (!dialog.open) return;
    if (!offset) { size = chunk.size; version = chunk.version; }
    if (!Number.isSafeInteger(size) || size < 1 || size > 5 * 1024 * 1024 || chunk.size !== size ||
        chunk.version !== version || chunk.offset !== offset || typeof chunk.data !== 'string' || chunk.data.length > 80000) throw Error();
    const bytes = Uint8Array.from(atob(chunk.data), c => c.charCodeAt(0));
    if (bytes.length !== Math.min(size - offset, 60000)) throw Error();
    parts.push(bytes);
    offset += bytes.length;
  } while (offset < size);
  const pdf = doc.snapshotId.endsWith('.pdf');
  if (pdf && String.fromCharCode(...parts[0].subarray(0, 5)) !== '%PDF-') throw Error();
  return new Blob(parts, { type: pdf ? 'application/pdf' : 'text/markdown;charset=utf-8' });
}

async function openDocument(doc, context, render) {
  const dialog = el('dialog'), title = el('strong', doc.path), close = el('button', 'Close');
  dialog.className = 'chat-document';
  if (doc.snapshotId?.endsWith('.pdf')) dialog.classList.add('chat-document-pdf');
  dialog.setAttribute('aria-label', doc.path);
  const header = el('header'), status = el('div', 'Loading document…');
  status.setAttribute('role', 'status');
  header.append(title, el('span', doc.snapshotId ? 'Chat attachment' : 'Snapshot at write time'), close); dialog.append(header, status);
  close.onclick = () => {
    if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close();
  };
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog); dialog.showModal();
  try {
    let text;
    if (doc.snapshotId) {
      const blob = await snapshot(doc, context, dialog);
      if (!dialog.open || !blob) return;
      const download = el('a', 'Download');
      const url = URL.createObjectURL(blob);
      dialog.addEventListener('close', () => URL.revokeObjectURL(url), { once: true });
      download.href = url;
      download.download = doc.path.split('/').pop().replace(/[\u0000-\u001f\\\u202a-\u202e\u2066-\u2069]/g, '_');
      header.insertBefore(download, close);
      if (blob.type === 'application/pdf') {
        const open = el('a', 'Open PDF');
        open.href = url; open.target = '_blank'; open.rel = 'noopener noreferrer';
        status.replaceChildren(open);
        open.focus();
        return;
      }
      text = await blob.text();
    } else {
      const step = await context.request('messages', { action: 'work-step', streamId: context.streamId, runId: 'tools', callId: doc.callId });
      if (step.document?.path !== doc.path || typeof step.document.text !== 'string') throw Error();
      text = step.document.text;
    }
    if (!dialog.open) return;
    const original = text.replace(/\r\n?/g, '\n');
    if (!context.sendMessage) {
      const view = el('section');
      view.append(render(original)); status.remove(); dialog.append(view);
      return;
    }
    const preview = el('section'), editor = el('textarea'), note = el('textarea');
    const toggle = el('button', 'Edit Markdown'), send = el('button', 'Send changes to agent');
    header.insertBefore(toggle, close);
    editor.setAttribute('aria-label', 'Markdown'); editor.value = original; editor.hidden = true;
    note.setAttribute('aria-label', 'Comment'); note.placeholder = 'Add a comment for the agent…'; note.rows = 2;
    dialog.append(preview, editor, note, send); preview.append(render(original));
    status.textContent = (doc.snapshotId ? 'Attached version.' : 'Version written in this chat.') + ' Sending feedback does not overwrite the file.';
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
