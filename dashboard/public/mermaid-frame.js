// Opaque-origin frame. Only the parent supplies source, never a URL or HTML.
window.addEventListener('message', async event => {
  if (event.source !== parent || !event.ports[0]) return;
  const port = event.ports[0];
  try {
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', htmlLabels: false, suppressErrorRendering: true });
    const { svg } = await mermaid.render('diagram', event.data);
    document.body.innerHTML = svg;
    document.body.inert = true;
    const diagram = document.querySelector('svg');
    if (!diagram) throw Error();
    new ResizeObserver(() => port.postMessage(diagram.getBoundingClientRect().height)).observe(diagram);
  } catch { port.postMessage(false); }
}, { once: true });
