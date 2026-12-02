// Notices that are not blocking go away by themselves. A notice stays only when it is a STATUS that ends on its own
// (connection lost, reload running): `sticky`. While the pointer or keyboard focus is on a notice it is not removed
// (so it can be read and its text selected); it leaves a few seconds after the pointer has left.
export const NOTICE_SECONDS = 8;
export function createTransientNotice({ apply, schedule = (fn, ms) => setTimeout(fn, ms), cancel = id => clearTimeout(id), seconds = NOTICE_SECONDS }) {
  let timer, current = '', sticky = false, held = false;
  const stop = () => { if (timer !== undefined) { cancel(timer); timer = undefined; } };
  const arm = () => {
    stop();
    if (!current || sticky || held) return;
    // Longer messages need longer to read: 8 s plus about 1 s per 25 characters beyond the first 80.
    const extra = Math.max(0, Math.ceil((current.length - 80) / 25));
    timer = schedule(() => { timer = undefined; current = ''; apply(''); }, (seconds + extra) * 1000);
  };
  return {
    show(message, { sticky: keep = false } = {}) { current = message ?? ''; sticky = keep; apply(current); arm(); },
    hold() { held = true; stop(); },
    release() { held = false; arm(); },
    get text() { return current; },
  };
}
