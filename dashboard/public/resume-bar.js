// A SAVED PI session (no PI process has it open) cannot take messages: its composer is locked. Instead of a silent, disabled field
// the chat shows why and offers one button that continues it in a PI process of its own. Only for agents that announce `resume-saved-v1`.
import { stageButtonClass } from './ui/button-class.js';

export const RESUME_FEATURE = 'resume-saved-v1';
/** The agent names its refusal with a fixed word; the wording is ours. */
export const RESUME_REFUSALS = {
  'needs-confirmation': 'Confirm first that no terminal has this session open.',
  'recently-written': 'This session was written to a moment ago - it may be open in a terminal. Try again in a minute.',
  limit: 'Too many PI sessions are running on that host. Close one and try again.',
  'folder-missing': 'The folder of this session no longer exists on that host.',
  busy: 'This session is being continued already. Wait a moment.',
  default: 'PI could not continue this session.',
};
/** PI refused a message BEFORE taking it (nothing was sent; the text stays in the field). */
export const SEND_REFUSALS = {
  busy: 'PI is working and did not take the message. Choose "Steer" or "Follow up", or wait until it is idle.',
  'slash-command': 'PI commands (starting with /) have to be typed in the terminal.',
  'invalid-mode': 'PI did not understand the delivery mode. Choose another one.',
  'idle-unsupported': 'Hermes cannot safely send when idle. Nothing was sent; choose another delivery mode.',
  'idle-reload': 'Reload the Pi connector in its terminal to enable Send when idle. Nothing was sent.',
  'idle-capacity': 'The Pi idle queue is full. Nothing was sent; wait and try again.',
  'idle-unavailable': 'The Pi idle queue is unavailable. Nothing was sent; check the session before retrying.',
  rejected: 'PI did not take the message. Nothing was sent - try again.',
};
export function createResumeBar({ resume }) {
  const element = document.createElement('div'); element.className = 'resume-bar'; element.hidden = true; element.setAttribute('role', 'status');
  const text = document.createElement('span'); text.className = 'resume-bar-text';
  const button = document.createElement('button'); button.type = 'button'; button.className = stageButtonClass; button.textContent = 'Continue here';
  const hint = document.createElement('span'); hint.className = 'resume-bar-hint'; hint.textContent = 'Only if no terminal has this session open - two PIs writing to one session corrupt its history.';
  element.append(text, button, hint);
  let busy = false, current;
  button.onclick = async () => {
    if (busy || !current) return; busy = true; button.disabled = true; text.textContent = 'Starting PI for this session…'; hint.hidden = true;
    try { await resume(current); }
    catch (error) { text.textContent = String(error?.message ?? 'PI could not continue this session').slice(0, 200); button.textContent = 'Try again'; hint.hidden = false; }
    finally { busy = false; button.disabled = false; }
  };
  return {
    element,
    /** `locked`: the open chat is a saved one that can be continued. */
    show(locked, key) {
      current = locked ? key : undefined; if (element.hidden !== !locked) element.hidden = !locked;
      // Called on every refresh of the open chat: identical texts are not written again.
      if (locked && !busy) { if (text.textContent !== 'Saved session · read-only') text.textContent = 'Saved session · read-only'; if (button.textContent !== 'Continue here') button.textContent = 'Continue here'; if (hint.hidden) hint.hidden = false; }
    },
  };
}
