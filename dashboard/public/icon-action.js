// ONE look for the controls of an Agents card and of the Orders view: a small quiet icon button, no visible words (the words are the
// accessible name and the tooltip). Start / Stop work / Close order of an order and Interrupt of the running turn all come from here,
// so they can never look different from each other again.
import { dockIcon } from './dock.js';
import { iconActionClass } from './ui/button-class.js';

/** `icon` is one of start | stop | done | interrupt; `label` is the accessible name, `help` the tooltip. */
export function iconAction(icon, label, help = label) {
  const button = document.createElement('button');
  button.type = 'button'; button.className = `${iconActionClass} icon-action`; button.dataset.icon = icon;
  button.setAttribute('aria-label', label); button.title = help;
  button.append(dockIcon(icon));
  return button;
}
