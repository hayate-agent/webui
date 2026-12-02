// The page is a single-page app: after a deployment the open tab keeps running the OLD code until it is reloaded, and the
// operator then looks for features that are already live. This watches the served build and says so (once) when it changed.
const INTERVAL_MS = 60000;
/** `fetchInfo` resolves the served build info; `onNewer(info)` runs once when its revision differs from the one this page started with. */
export function createVersionWatch({ fetchInfo, onNewer, visible = () => document.visibilityState === 'visible', intervalMs = INTERVAL_MS, timers = { set: (fn, ms) => setInterval(fn, ms), clear: id => clearInterval(id) } }) {   // timers wrapped: a bare setInterval called as a method is an Illegal invocation in browsers
  let started, announced = false, busy = false, timer;
  const revisionOf = info => typeof info?.revision === 'string' && info.revision ? info.revision : undefined;
  const check = async () => {
    if (announced || busy || !visible()) return;
    busy = true;
    try {
      const revision = revisionOf(await fetchInfo());
      if (!revision) return;                                  // unreadable answer: no conclusion
      if (started === undefined) started = revision;
      else if (revision !== started) { announced = true; onNewer({ revision }); }
    } catch { /* offline or restarting: ask again later */ }
    finally { busy = false; }
  };
  return {
    check,
    /** The revision this page runs is the one served NOW, at start. */
    start(initial) { if (initial !== undefined) started = revisionOf({ revision: initial }); timer = timers.set(() => { void check(); }, intervalMs); return this; },
    stop() { timers.clear(timer); },
  };
}
