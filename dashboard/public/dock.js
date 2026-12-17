// The dock: a narrow strip of SYMBOLS at the right edge of the chat area (wide screens). Each symbol switches one thing on or off for the
// open chat (the dashboard, the chat beside it, the Agents panel) or opens a view (finished runs, orders). A panel that is switched off
// takes NO room at all: the only thing left of it is its symbol here. The dock itself is absent while there is nothing to switch.
// The words live in the tooltip and the accessible name, never as visible text.
const SVG = 'http://www.w3.org/2000/svg';
const SHAPES = {
  dashboard: [['path', 'M3 3h7v9H3zM14 3h7v5h-7zM14 12h7v9h-7zM3 16h7v5H3z']],
  chat: [['path', 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z']],
  agents: [['path', 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2'], ['circle', { cx: 9, cy: 7, r: 4 }], ['path', 'M22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8']],
  orders: [['path', 'M9 2h6a1 1 0 0 1 1 1v1H8V3a1 1 0 0 1 1-1zM16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2M12 11h4M12 16h4M8 11h.01M8 16h.01']],
  jobs: [['rect', { x: 2, y: 7, width: 20, height: 14, rx: 2 }], ['path', 'M16 7V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v2M2 13h20']],
  crons: [['circle', { cx: 12, cy: 12, r: 9 }], ['path', 'M12 7v5l3 2']],
  runs: [['path', 'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l4 2']],
  start: [['path', 'M7 4.5v15l12-7.5z']],
  stop: [['circle', { cx: 12, cy: 12, r: 9 }], ['rect', { x: 9, y: 9, width: 6, height: 6, rx: 1 }]],
  interrupt: [['rect', { x: 6, y: 6, width: 12, height: 12, rx: 2 }]],
  done: [['circle', { cx: 12, cy: 12, r: 9 }], ['path', 'm8 12.5 3 3 5-6']],
  maximize: [['path', 'M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7']],
  restore: [['path', 'M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7']],
  kanban: [['rect', { x: 3, y: 3, width: 18, height: 18, rx: 2 }], ['path', 'M8 7v7M12 7v3M16 7v10']],
  tasks: [['path', 'm9 11 3 3L22 4'], ['path', 'M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11']],
  sort: [['path', 'M3 6h13M3 12h9M3 18h5M17 8v11M17 19l-3-3M17 19l3-3']],
  side: [['path', 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM9 3v18']],
  'chevron-right': [['path', 'm10 6 6 6-6 6']],
  'chevron-left': [['path', 'm14 6-6 6 6 6']],
  'more-vertical': [['path', { d: 'M12 5h.01M12 12h.01M12 19h.01', 'stroke-width': 3 }]],
  plus: [['path', 'M5 12h14M12 5v14']],
};
export const DOCK_ICONS = Object.keys(SHAPES);

/** One symbol as an SVG element (decorative: the button around it carries the name). */
export function dockIcon(name) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('class', 'dock-icon'); svg.setAttribute('aria-hidden', 'true'); svg.dataset.icon = name;
  for (const [tag, spec] of SHAPES[name] ?? []) {
    const shape = document.createElementNS(SVG, tag);
    if (typeof spec === 'string') shape.setAttribute('d', spec); else for (const [attribute, value] of Object.entries(spec)) shape.setAttribute(attribute, String(value));
    svg.append(shape);
  }
  return svg;
}

/** Sets (or removes, for `null`) an attribute only when its value differs. */
const attribute = (node, name, value) => {
  if (value === null) { if (node.hasAttribute(name)) node.removeAttribute(name); }
  else if (node.getAttribute(name) !== value) node.setAttribute(name, value);
};

export function createDock() {
  const element = document.createElement('nav'); element.className = 'panel-dock'; element.hidden = true; element.setAttribute('aria-label', 'Panels');
  const buttons = new Map();
  const make = id => {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'panel-dock-button'; button.dataset.dock = id;
    const dot = document.createElement('span'); dot.className = 'panel-dock-dot'; dot.hidden = true;
    return { button, dot, click: undefined };
  };
  return {
    element,
    /** `items`: [{ id, icon, label, pressed?, status?, onClick }] in display order. `pressed` = the thing is shown now; `status` = a discreet dot. */
    set(items) {
      const list = Array.isArray(items) ? items : [];
      for (const [id, entry] of [...buttons]) if (!list.some(item => item.id === id)) { entry.button.remove(); buttons.delete(id); }
      list.forEach((item, position) => {
        let entry = buttons.get(item.id);
        if (!entry) { entry = make(item.id); entry.button.onclick = () => entry.click?.(); buttons.set(item.id, entry); }
        if (entry.icon !== item.icon) { entry.icon = item.icon; entry.button.replaceChildren(dockIcon(item.icon), entry.dot); }
        entry.click = item.onClick;
        // Avoid mutation records on unchanged stream frames while retaining status counts.
        attribute(entry.button, 'aria-label', item.label); attribute(entry.button, 'title', item.label);
        attribute(entry.button, 'aria-pressed', item.pressed === undefined ? null : String(item.pressed === true));
        const count = item.count ? String(item.count) : '';
        if (entry.dot.textContent !== count) entry.dot.textContent = count;
        if (entry.dot.hidden !== (!item.status && !item.count)) entry.dot.hidden = !item.status && !item.count;
        attribute(entry.dot, 'data-status', item.status ? item.status : null);
        // Move a node only when it is not already in place: moving drops keyboard focus.
        if (element.children[position] !== entry.button) element.insertBefore(entry.button, element.children[position] ?? null);
      });
      if (element.hidden !== !list.length) element.hidden = !list.length;
    },
  };
}
