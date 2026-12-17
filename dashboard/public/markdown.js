import { isOpenUIFence, mountOpenUIBlock } from './openui-block.js';
import { isAppFence, APP_MARK } from './agent-app-marks.js';
import { loadDashboard } from './dashboard-loader.js';
import { mountDiagram, linkDocuments } from './markdown-vendor.js';
import { getDashboardContext } from './dashboard-context.js';
import { mountBeautifulCode } from './ui/beautiful-code.jsx';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
// An agent app is loaded on demand like the dashboard bundle: the page only recognises the fence here. The context (which agent) is read NOW,
// synchronously inside markdown(), exactly as openui blocks do; the lazy bundle has its own copy of the module state.
function mountAgentAppLazily(pre, source, { showCode }) {
  const holder = document.createElement('div'); holder.className = 'agent-app'; holder.dataset.agentApp = 'loading';
  pre.replaceWith(holder);
  const context = getDashboardContext();
  loadDashboard().then(bundle => { if (holder.isConnected) bundle.mountAgentApp(holder, source, { showCode, context }); }).catch(() => { holder.dataset.agentApp = 'error'; holder.textContent = 'The app could not be loaded.'; });
}
// `live: false` (user text) keeps ```openui as plain code: only assistant output may become live UI.
// `chip(source)`: in a chat with a dashboard stage the openui program is not drawn here but replaced by a small chip (see dashboard-stage.js).
function markdown(text, { live = true, chip, documents, documentContext, preview = false } = {}) {
  const body = element('div', undefined, 'body');
  // No raw HTML, images, SVG, styles, event handlers or model-defined UI controls.
  // Bind only exact, adapter-backed targets. Never pass file: URLs through the
  // sanitizer or turn an arbitrary relative link into a browser navigation.
  const targets = new WeakMap();
  const options = { async: false };
  let prefix;
  if (live && Array.isArray(documents) && documents.length) {
    prefix = '#chat-document-' + crypto.getRandomValues(new Uint32Array(2)).join('-') + '-';
    const renderer = new marked.Renderer();
    const link = renderer.link;
    renderer.link = function(token) {
      const index = documents.findIndex(doc => doc?.path === token.href && !/^(?:https?:|mailto:|\/\/)/i.test(token.href));
      return link.call(this, index < 0 ? token : { ...token, href: prefix + index });
    };
    options.renderer = renderer;
  }
  const html = marked.parse(text, options);
  body.innerHTML = DOMPurify.sanitize(html, {
    ALLOWED_TAGS: ['p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'em', 'del', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'a'],
    ALLOWED_ATTR: ['href', 'title', 'class', 'start'],
    ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false,
  });
  for (const link of body.querySelectorAll('a')) {
    const href = link.getAttribute('href');
    if (prefix && href?.startsWith(prefix)) targets.set(link, documents[Number(href.slice(prefix.length))]);
    try {
      const url = new URL(href);
      if (!['https:', 'http:', 'mailto:'].includes(url.protocol)) throw Error();
      link.rel = 'noopener noreferrer'; link.target = '_blank';
    } catch { link.removeAttribute('href'); }
  }
  for (const pre of body.querySelectorAll('pre')) {
    const code = pre.querySelector('code');
    if ((live || preview) && code?.classList.contains('language-mermaid')) {
      mountDiagram(pre, code.textContent, mountBeautifulCode);
      continue;
    }
    if (live && chip && isOpenUIFence(code)) { pre.replaceWith(chip(code.textContent)); continue; }
    if (live && chip && isAppFence(code)) { pre.replaceWith(chip(APP_MARK + code.textContent)); continue; }
    if (live && isAppFence(code)) {
      mountAgentAppLazily(pre, code.textContent, { showCode: (host, source) => { const stand = document.createElement('pre'); const inner = document.createElement('code'); inner.textContent = source; stand.append(inner); host.append(stand); mountBeautifulCode(stand, 'tsx'); } });
      continue;
    }
    if (live && isOpenUIFence(code)) {
      mountOpenUIBlock(pre, code.textContent, { showCode: (host, source) => { const stand = document.createElement('pre'); const inner = document.createElement('code'); inner.textContent = source; stand.append(inner); host.append(stand); mountBeautifulCode(stand, 'openui'); } });
      continue;
    }
    mountBeautifulCode(pre, code?.className.replace(/^language-/, '') || 'Code');
  }
  if (live && documents?.length) linkDocuments(body, documents, documentContext ?? getDashboardContext(), source => markdown(source, { live: false, preview: true }), targets);
  return body;
}

export { markdown };
