// Variable-height history window: only nearby messages own DOM nodes.
// Message data and measured heights are separate from the rendered window.
// `guard` ({ holds(node), defer(key, isHeld, repaint) }) keeps a row the reader is selecting untouched until the selection ends.
export function createHistoryViewport({ render, scroller, onEarlier, onEnd, guard, windowSize = 32, maxRows = 120 }) {
  const element = document.createElement('div');
  element.className = 'history-viewport';
  const top = document.createElement('div'), rows = document.createElement('div'), bottom = document.createElement('div');
  top.setAttribute('aria-hidden', 'true'); bottom.setAttribute('aria-hidden', 'true');
  element.append(top, rows, bottom);
  const heights = new Map(), nodes = new Map(), disclosures = new Map(), signatures = new WeakMap();
  const signatureOf = message => { let value = signatures.get(message); if (value === undefined) { value = JSON.stringify(message); signatures.set(message, value); } return value; };
  // The browser's own scroll anchoring would double-compensate our manual correction.
  scroller.style.overflowAnchor = 'none';
  let messages = [], ownList, start = -1, end = -1, frame, disposed = false, loading = false, userScrolled = false, measuring = false;
  // `liveHeight` = height of the rows right after a live row was measured in place: the observer's echo of exactly that change is not
  // measured a second time (it would measure every mounted row again on every delta of a streaming answer).
  let liveHeight;
  const resize = new ResizeObserver(entries => {
    if (disposed) return;
    const echo = liveHeight !== undefined && entries.every(entry => entry.target === rows && Math.abs(entry.contentRect.height - liveHeight) < 0.5);
    liveHeight = undefined;
    if (!echo) { measuring = true; schedule(); }
  });
  resize.observe(rows); resize.observe(scroller);
  const markInteraction = event => {
    if (event.type === 'wheel' && event.deltaY < 0 || event.type === 'touchmove' || event.type === 'keydown' && ['ArrowUp', 'PageUp', 'Home'].includes(event.key)) { userScrolled = true; letGo?.(); schedule(); }
  };
  for (const name of ['wheel', 'touchmove', 'keydown']) scroller.addEventListener(name, markInteraction, { passive: true });
  // Unmeasured rows use the mean of measured ones, so spacers stay close to reality
  // (a fixed guess far from the real height shows as blank space while scrolling).
  let measuredSum = 0, measuredCount = 0;
  const estimate = () => measuredCount ? Math.max(24, measuredSum / measuredCount) : 120;
  const height = message => heights.get(message.id) ?? estimate();
  const offset = () => element.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
  function paint(force = false) {
    if (disposed || !element.isConnected) return;
    paintOnce(force);
    // A spacer that is still visible after measuring is blank screen: settle at once.
    for (let i = 0; i < 4 && blankVisible(); i++) paintOnce(true);
  }
  function blankVisible() {
    const box = scroller.getBoundingClientRect();
    const covers = el => { const r = el.getBoundingClientRect(); return r.height > 1 && Math.min(r.bottom, box.bottom) - Math.max(r.top, box.top) > 1; };
    return (start > 0 && covers(top)) || (end < messages.length && covers(bottom));
  }
  function paintOnce(force) {
    const y = Math.max(0, scroller.scrollTop - offset());
    let position = 0, first = 0;
    while (first < messages.length - 1 && position + height(messages[first]) < y) position += height(messages[first++]);
    const nextStart = Math.max(0, Math.min(first - 6, messages.length - windowSize));
    // The window always covers the visible area plus one screen of overscan, however
    // small the rows are; the DOM stays bounded by `maxRows`, not by a fixed 32.
    const reach = y + scroller.clientHeight * 2;
    let nextEnd = Math.min(messages.length, nextStart + windowSize), covered = 0;
    for (let i = 0; i < nextStart; i++) covered += height(messages[i]);
    for (let i = nextStart; i < nextEnd; i++) covered += height(messages[i]);
    while (nextEnd < messages.length && nextEnd - nextStart < maxRows && covered < reach) covered += height(messages[nextEnd++]);
    if (!force && nextStart === start && nextEnd === end) return;
    // Rows above the viewport are measured only once they were mounted. When a
    // row turns out taller than its estimate the spacer grows; without correcting
    // scrollTop the content under the finger jumps ("display suddenly speeds up").
    const scrollerTop = scroller.getBoundingClientRect().top;
    const anchorNode = [...rows.children].find(node => node.getBoundingClientRect().bottom > scrollerTop);
    const anchorId = anchorNode?.dataset.historyId, anchorOffset = anchorNode ? anchorNode.getBoundingClientRect().top - scrollerTop : 0;
    start = nextStart; end = nextEnd;
    const visible = messages.slice(start, end), active = new Set(visible.map(message => message.id));
    for (const [id, cached] of nodes) if (!active.has(id)) {
      for (const details of cached.node.querySelectorAll('details[data-disclosure-id]')) disclosures.set(details.dataset.disclosureId, details.open);
      nodes.delete(id);
    }
    let nextNode = rows.firstChild;
    for (const message of visible) {
      const signature = signatureOf(message);
      let cached = nodes.get(message.id);
      // A row the reader is selecting stays as it is (its repaint is postponed until the selection ends): a replaced node loses the selection.
      if (guard && cached && cached.signature !== signature && guard.holds(cached.node)) guard.defer(`row:${message.id}`, () => !!nodes.get(message.id) && guard.holds(nodes.get(message.id).node), () => paint(true));
      else if (!cached || cached.signature !== signature) {
        if (cached) for (const details of cached.node.querySelectorAll('details[data-disclosure-id]')) disclosures.set(details.dataset.disclosureId, details.open);
        const node = render(message); node.dataset.historyId = message.id;
        for (const details of node.querySelectorAll('details[data-disclosure-id]')) if (disclosures.has(details.dataset.disclosureId)) details.open = disclosures.get(details.dataset.disclosureId);
        cached = { node, signature }; nodes.set(message.id, cached);
      }
      // Keep unchanged rows attached: detaching the whole window loses hover/focus
      // while live events arrive, hiding a message action under the pointer.
      if (cached.node !== nextNode) rows.insertBefore(cached.node, nextNode);
      nextNode = cached.node.nextSibling;
    }
    while (nextNode) { const stale = nextNode; nextNode = nextNode.nextSibling; stale.remove(); }
    // Row pitch = distance to the next row's top (adjacent margins collapse, so adding
    // both margins would overstate the height and shift every later position).
    const mounted = visible.map(message => nodes.get(message.id).node);
    mounted.forEach((node, index) => {
      const id = visible[index].id, box = node.getBoundingClientRect(), next = mounted[index + 1]?.getBoundingClientRect();
      const pitch = Math.max(1, next ? next.top - box.top : box.height + (parseFloat(getComputedStyle(node).marginBottom) || 0));
      if (heights.has(id)) measuredSum -= heights.get(id); else measuredCount++;
      heights.set(id, pitch); measuredSum += pitch;
    });
    top.style.height = `${messages.slice(0, start).reduce((sum, message) => sum + height(message), 0)}px`;
    bottom.style.height = `${messages.slice(end).reduce((sum, message) => sum + height(message), 0)}px`;
    const kept = anchorId === undefined ? undefined : nodes.get(anchorId)?.node;
    if (kept?.isConnected) {
      const drift = kept.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchorOffset;
      if (Math.abs(drift) > 0.5) scroller.scrollTop += drift;
    }
  }
  // At the end the view STAYS at the end while rows are measured, images load or live text grows (content that grows does not fire a scroll
  // event, so only the reader scrolling away ends this). Without it a chat opened at the end ended up some rows short of the last message.
  const gapToEnd = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
  // Following is strict: only a view that REALLY is at the end (<= 2 px) follows. Any move of the reader upwards (finger, wheel, keys) ends it at
  // once, and a scroll event never pulls the view back: only content that GREW (rows measured, images, live text) moves it, and only while
  // following. (A wide zone that snapped back on every frame made a short swipe up on a phone jump back down.)
  let following = false, seenHeight = 0;
  const trackEnd = () => { following = gapToEnd() <= 2; onEnd?.(following); };
  const letGo = () => { following = false; onEnd?.(false); };
  scroller.addEventListener('scroll', trackEnd, { passive: true });
  scroller.addEventListener('touchstart', letGo, { passive: true });
  function scrollToEnd() {
    following = true; onEnd?.(true);
    for (let i = 0; i < 4; i++) {
      const before = scroller.scrollHeight;
      scroller.scrollTop = scroller.scrollHeight; paint(true);
      if (scroller.scrollHeight === before) break;
    }
    scroller.scrollTop = scroller.scrollHeight;
  }
  // Following the end with the end window mounted and no spacer above it in view: a scroll that only followed the growing live row needs no
  // new window (paintOnce would walk the history from its first message just to find the same window again). Real scrolls (the reader moved
  // away: not following), resizes and measurements (force) and a visible spacer gap still paint.
  const endWindowShown = () => following && end === messages.length && start >= 0 && (start === 0 || top.getBoundingClientRect().bottom <= scroller.getBoundingClientRect().top + 1);
  function schedule() {
    if (frame || disposed) return;
    frame = requestAnimationFrame(() => {
      frame = undefined; const force = measuring; measuring = false;
      if (force || !endWindowShown()) paint(force);
      const grown = scroller.scrollHeight !== seenHeight; seenHeight = scroller.scrollHeight;
      if (following && grown && gapToEnd() > 1) scroller.scrollTop = scroller.scrollHeight;
      if (userScrolled && scroller.scrollTop < 100 && onEarlier && !loading) {
        loading = true; userScrolled = false;
        Promise.resolve().then(onEarlier).finally(() => { loading = false; }).catch(() => {});
      }
    });
  }
  scroller.addEventListener('scroll', schedule, { passive: true });
  // A streaming answer changes only the live row at the end: that row alone is drawn again and measured; the rows above it, the spacers
  // and the reading position stay as they are. A row that is not mounted (the reader is further up) costs nothing at all.
  function liveRow(message) {
    const cached = nodes.get(message.id);
    if (!cached || !cached.node.isConnected) return;
    if (guard?.holds(cached.node)) { guard.defer(`row:${message.id}`, () => !!nodes.get(message.id) && guard.holds(nodes.get(message.id).node), () => paint(true)); return; }
    for (const details of cached.node.querySelectorAll('details[data-disclosure-id]')) disclosures.set(details.dataset.disclosureId, details.open);
    const node = render(message); node.dataset.historyId = message.id;
    for (const details of node.querySelectorAll('details[data-disclosure-id]')) if (disclosures.has(details.dataset.disclosureId)) details.open = disclosures.get(details.dataset.disclosureId);
    cached.node.replaceWith(node); nodes.set(message.id, { node, signature: signatureOf(message) });
    const pitch = Math.max(1, node.getBoundingClientRect().height + (parseFloat(getComputedStyle(node).marginBottom) || 0));
    if (heights.has(message.id)) measuredSum -= heights.get(message.id); else measuredCount++;
    heights.set(message.id, pitch); measuredSum += pitch;
    liveHeight = rows.getBoundingClientRect().height;
  }
  return {
    element,
    /** Returns false when `next` holds the same messages (same ids, same content) as before, or only the live answer at the end grew
     * (its row was redrawn in place): nothing above it was measured or moved. Live answers re-render the chat on every delta. */
    update(next) {
      // ONE pass over the list finds the first message that differs (mostly by identity; a copy is compared by its cached signature).
      // Nothing differs: nothing to do. Only the live answer at the end differs: only its row (see liveRow). Else the whole history pass.
      if (messages.length && next.length === messages.length) {
        const same = index => next[index] === messages[index] || (next[index].id === messages[index].id && signatureOf(next[index]) === signatureOf(messages[index]));
        let index = 0; while (index < next.length && same(index)) index++;
        // The same messages again: a private copy (see updateLive) is kept - adopting `next` would force a new copy on the next live delta.
        if (index === next.length) { if (messages !== ownList) messages = next; return false; }
        const last = next.length - 1;
        // (Not mounted - the reader is further up: its estimate is kept by id, the row is drawn when it comes into view.)
        if (index === last && next[last].live && messages[last].live && next[last].id === messages[last].id) {
          if (messages === ownList) messages[last] = next[last]; else messages = next;
          if (end === next.length) liveRow(next[last]);
          return false;
        }
      }
      const usingActions = rows.querySelector('.message-actions:hover, .message-actions:focus-within');
      // Strict: a reader who moved up even a little is NOT at the bottom, so a live update never pulls them back down.
      const atBottom = !usingActions && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 8;
      // Preserve an actual visible row across prepends and changed estimates.
      const anchor = [...rows.children].find(node => node.getBoundingClientRect().bottom > scroller.getBoundingClientRect().top);
      const anchorId = anchor?.dataset.historyId, anchorTop = anchor?.getBoundingClientRect().top;
      const previous = messages;
      messages = next;
      const valid = new Set(messages.map(message => message.id));
      for (const [id, value] of heights) if (!valid.has(id)) { heights.delete(id); measuredSum -= value; measuredCount--; }
      if (anchorId && previous[0]?.id !== next[0]?.id) {
        const index = messages.findIndex(message => message.id === anchorId);
        if (index >= 0) scroller.scrollTop = offset() + messages.slice(0, index).reduce((sum, message) => sum + height(message), 0);
      }
      paint(true);
      // Following the newest message wins over keeping an anchor: a reader at the
      // bottom (or one who just sent a message) must see the answer arrive.
      if (atBottom) scrollToEnd();
      else if (anchorId) {
        const current = nodes.get(anchorId)?.node;
        if (current) scroller.scrollTop += current.getBoundingClientRect().top - anchorTop;
      }
      return true;
    },
    /** The caller VERIFIED that only the live answer at the end changed (the same history otherwise): swap that one message and redraw its
     * row, without looking at the history in front of it. Returns undefined when that does not hold (no live answer at the end, another id):
     * the caller then runs the full update() with its whole list. */
    updateLive(message) {
      const last = messages.length - 1;
      if (last < 0 || !message?.live || !messages[last].live || messages[last].id !== message.id) return undefined;
      if (messages[last] === message || signatureOf(messages[last]) === signatureOf(message)) return false;
      // The list given to update() belongs to the caller: copy it once, then later deltas only swap the last entry (constant work per delta).
      if (messages !== ownList) messages = ownList = [...messages];
      messages[last] = message;
      if (end === messages.length) liveRow(message);
      return false;
    },
    /** Stay at the end without measuring rows again (the rows did not change; content below them, the live answer, grew). */
    followEnd() {
      following = true; onEnd?.(true);
      if (gapToEnd() > 1) scroller.scrollTop = scroller.scrollHeight;
    },
    refresh: () => paint(true),
    // Id of the first row that is at least partly visible (the reader's position in the history).
    firstVisibleId() { const top = scroller.getBoundingClientRect().top; return [...rows.children].find(node => node.getBoundingClientRect().bottom > top)?.dataset.historyId; },
    // Brings one loaded message to the top of the view and settles while rows are measured.
    // Returns false when the message is not in the loaded window.
    scrollToMessage(id) {
      const index = messages.findIndex(message => message.id === id);
      if (index < 0) return false;
      userScrolled = false;
      for (let i = 0; i < 6; i++) {
        scroller.scrollTop = offset() + messages.slice(0, index).reduce((sum, message) => sum + height(message), 0);
        paint(true);
        const node = nodes.get(id)?.node;
        if (!node) continue;
        const drift = node.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        if (Math.abs(drift) < 1) break;
        scroller.scrollTop += drift;
      }
      const node = nodes.get(id)?.node;
      if (node) { node.classList.add('history-jump-target'); setTimeout(() => node.classList.remove('history-jump-target'), 1600); }
      return true;
    },
    // Scrolls to the newest row and repeats until measured heights settle, so the
    // view never lands in the middle because unmeasured rows were estimated.
    scrollToEnd,
    atEnd: () => gapToEnd() <= 8,
    destroy() { disposed = true; resize.disconnect(); scroller.removeEventListener('scroll', schedule); scroller.removeEventListener('scroll', trackEnd); scroller.removeEventListener('touchstart', letGo); for (const name of ['wheel', 'touchmove', 'keydown']) scroller.removeEventListener(name, markInteraction); if (frame) cancelAnimationFrame(frame); nodes.clear(); heights.clear(); disclosures.clear(); },
  };
}
