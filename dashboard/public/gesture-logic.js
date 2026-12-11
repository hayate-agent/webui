// Pure decisions of the touch gestures (touch-gestures.js), kept apart so they are unit-testable without a DOM.
export const EDGE = 28;          // px from the left edge where an "open drawer" swipe may start
export const SLOP = 12;          // px before a movement counts as a gesture at all
export const COMMIT = 0.35;      // part of the drawer width (or the reply distance) needed to commit
export const REPLY_DISTANCE = 72;
export const FLING = 0.5;        // px/ms: a quick flick commits regardless of distance

/** Decides what a touch movement is: undefined while still undecided, 'scroll' for vertical, or 'horizontal'. */
export function classify(dx, dy, slop = SLOP) {
  if (Math.hypot(dx, dy) < slop) return undefined;
  return Math.abs(dx) > Math.abs(dy) * 1.2 ? 'horizontal' : 'scroll';
}

/** Whether a finished horizontal drag commits: far enough, or flicked quickly in the right direction. */
export function commits(distance, needed, velocity) {
  return distance >= needed || (velocity >= FLING && distance > SLOP);
}

