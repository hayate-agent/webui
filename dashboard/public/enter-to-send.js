// Enter in the composer: on a computer it sends (Shift + Enter = new line). On a touch-only device (phone, tablet
// without keyboard/trackpad) the on-screen keyboard's Return key makes a new line and the send button sends, as in
// native messengers: a stray Return must not send a half-written message. The keyboard's Return key is labelled
// accordingly (`enterkeyhint`). The decision follows the device live (a tablet that gets a keyboard/trackpad).
const TOUCH_ONLY = '(hover: none) and (pointer: coarse) and (not (any-pointer: fine))';

export const touchOnly = () => typeof matchMedia === 'function' && matchMedia(TOUCH_ONLY).matches;

/** Whether this keydown should submit the composer. */
export function sendsOnEnter(event, isTouchOnly = touchOnly()) {
  return event.key === 'Enter' && !event.shiftKey && !event.isComposing && !event.altKey && !isTouchOnly;
}

/** Labels the on-screen Return key ("send" on a computer is never shown; "enter" = new line on touch). */
export function labelEnterKey(textarea) {
  if (!textarea) return;
  const apply = () => { textarea.enterKeyHint = touchOnly() ? 'enter' : 'send'; };
  apply();
  if (typeof matchMedia === 'function') matchMedia(TOUCH_ONLY).addEventListener?.('change', apply);
}
