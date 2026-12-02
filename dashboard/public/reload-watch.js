// After "/reload" the native PI owner is admitted, not finished: it disconnects and registers again.
// The notice must end by itself when the chat is back, never stay in the alert box.
// Done = the chat is listed and not `unavailable`, and either a gap was seen (it went away and came back)
// or SETTLE_MS passed (the reload was faster than one poll). Gives up after GIVE_UP_MS.
export const POLL_MS = 1000, SETTLE_MS = 8000, GIVE_UP_MS = 45000;

/** @returns {Promise<'back'|'gone'|'cancelled'>} */
export async function watchReload({ list, streamId, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), cancelled = () => false, onState }) {
  const started = now();
  let sawGap = false;
  for (;;) {
    if (cancelled()) return 'cancelled';
    let present = false;
    try { const stream = (await list())?.streams?.find(item => item.id === streamId); present = !!stream && stream.unavailable !== true; } catch { present = false; }
    if (!present) { sawGap = true; onState?.('waiting'); }
    else if (sawGap || now() - started >= SETTLE_MS) return 'back';
    if (now() - started >= GIVE_UP_MS) return 'gone';
    await sleep(POLL_MS);
  }
}
