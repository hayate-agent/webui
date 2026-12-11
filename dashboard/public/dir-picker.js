import { openWorkspaceDialog } from './ui/dialog.jsx';
import { styleControl } from './ui/control-class.js';

// list(path) returns shared roots, or a validated directory and its children.
// A confirmed folder returns its path; '' selects the agent default, undefined cancels.
export function pickDirectory(list, { title = 'Choose working directory', start, create, recents = [], useDefault = true, preference } = {}) {
  return new Promise(resolve => {
    let chosen, epoch = 0, selected = '', creating = false, saved = preference?.path ?? '';
    const make = (tag, text, className) => { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; if (className) e.className = className; return e; };
    const button = (text, action, className) => { const e = styleControl(make('button', text, className)); e.type = 'button'; e.onclick = action; return e; };
    const content = openWorkspaceDialog(title, d => { d.classList.add('dir-picker'); }, {
      description: 'Browse folders shared by this agent. Opening a folder does not select it.',
      onClose: () => resolve(chosen), initialFocus: '.dir-picker-roots',
    });
    const finish = path => { chosen = path; content.close(); };
    const nav = make('div', undefined, 'dir-picker-actions');
    const roots = button('Shared folders', () => void show(undefined, false, true), 'dir-picker-roots');
    const parent = button('↑ Parent', () => {}); parent.hidden = true;
    nav.append(roots, parent);
    const current = make('p', 'Shared folders', 'dir-picker-current'); current.tabIndex = -1;
    const status = make('p', '', 'dir-picker-status'); status.setAttribute('role', 'status');
    const error = make('p', '', 'workspace-error'); error.hidden = true; error.setAttribute('role', 'alert');
    const fail = message => { error.textContent = message; error.hidden = false; };
    const retry = button('Try again', () => {}); retry.hidden = true;
    const rows = make('div', undefined, 'dir-picker-list');
    const recent = make('details', undefined, 'dir-picker-recent');
    recent.append(make('summary', 'Recent folders'));
    const recentRows = make('div', undefined, 'dir-picker-list'); recent.append(recentRows);
    recent.open = recents.length > 0;
    for (const path of recents) recentRows.append(button(path, () => void show(path, false, true), 'dir-picker-row'));
    if (!recents.length) recentRows.append(make('p', 'No recently used folders yet.', 'dir-picker-empty'));
    const actions = make('div', undefined, 'dir-picker-actions dir-picker-footer');
    const standard = button('Use agent default', () => finish(''), 'dir-picker-default');
    const use = button('Use this folder', () => { if (selected) finish(selected); }, 'dir-picker-use');
    const save = button('Save as start folder', () => updatePreference(selected));
    const reset = button('Reset start folder', () => updatePreference(''));
    const savedPath = make('p', '', 'dir-picker-current'); savedPath.setAttribute('role', 'status');
    function updatePreference(path) {
      if (!preference.save(path)) { fail('The browser could not save the start folder.'); return; }
      saved = path;
      error.hidden = true;
      refresh();
      (path ? use : roots).focus();
    }
    function refresh() {
      use.disabled = !selected || creating;
      save.disabled = use.disabled || selected === saved;
      reset.hidden = !saved;
      roots.disabled = parent.disabled = standard.disabled = reset.disabled = creating;
      for (const control of [...rows.querySelectorAll('button'), ...recentRows.querySelectorAll('button')]) control.disabled = creating;
      if (preference) savedPath.textContent = saved ? `Start folder: ${saved}` : 'Start folder: agent default';
    }
    actions.append(...(useDefault ? [standard] : []), use);
    const made = make('form', undefined, 'dir-picker-new'); made.hidden = true;
    const nameInput = styleControl(make('input', undefined, 'dir-picker-name'));
    nameInput.type = 'text'; nameInput.maxLength = 128; nameInput.placeholder = 'New folder name'; nameInput.setAttribute('aria-label', 'New folder name'); nameInput.autocomplete = 'off';
    const makeIt = styleControl(make('button', 'Create folder', 'dir-picker-create')); makeIt.type = 'submit';
    made.append(nameInput, makeIt);
    const reasons = { exists: 'A folder with this name already exists.', 'not-allowed': 'The agent does not allow a folder here.', 'invalid-name': 'Use a name without slashes or a leading dot.' };
    made.onsubmit = async event => {
      event.preventDefault();
      const name = nameInput.value.trim();
      if (!name || !selected || creating) return;
      if (/[\\/]/.test(name) || name.startsWith('.')) { fail(reasons['invalid-name']); return; }
      creating = makeIt.disabled = true; error.hidden = true; refresh();
      try {
        const answer = await create(selected, name);
        if (answer?.error || !answer?.directory) { fail(reasons[answer?.error] ?? 'The folder could not be created.'); return; }
        nameInput.value = ''; await show(answer.directory, false, true);
      } catch (failure) { fail(failure?.message ?? 'The folder could not be created.'); }
      finally { creating = makeIt.disabled = false; refresh(); }
    };
    const settings = make('details', undefined, 'dir-picker-settings');
    settings.append(make('summary', 'Start folder for this agent'), savedPath, make('p', 'Applies to new chats without a project in this browser.'), save, reset);
    content.append(nav, current, status, error, retry, recent, rows, ...(create ? [made] : []), ...(preference ? [settings] : []), actions);
    async function show(path, autoEnter = false, moveFocus = false) {
      const request = ++epoch;
      selected = ''; error.hidden = retry.hidden = parent.hidden = made.hidden = true;
      current.textContent = path || 'Shared folders';
      rows.replaceChildren(); status.textContent = 'Loading folders…';
      refresh();
      if (moveFocus) current.focus();
      try {
        const response = await list(path);
        if (request !== epoch || !content.open) return;
        if (Array.isArray(response?.roots)) {
          if (autoEnter && response.roots.length === 1) return show(response.roots[0], false, moveFocus);
          for (const root of response.roots) rows.append(button(root, () => void show(root, false, true), 'dir-picker-row'));
          status.textContent = response.roots.length ? '' : 'No folders are shared by this agent.';
        } else if (response?.directory && Array.isArray(response.entries)) {
          current.textContent = selected = response.directory;
          parent.hidden = !response.parent;
          parent.onclick = () => void show(response.parent, false, true);
          made.hidden = !create;
          for (const entry of response.entries) rows.append(button(entry.name + '/', () => void show(entry.path, false, true), 'dir-picker-row'));
          status.textContent = response.entries.length ? `${response.entries.length} subfolders` : 'No subfolders.';
        } else throw Error('This folder is unavailable.');
        refresh();
      } catch (failure) {
        if (request !== epoch || !content.open) return;
        status.textContent = ''; fail(failure?.message || 'Folders could not be read.');
        retry.onclick = () => void show(path, autoEnter, true); retry.hidden = false;
      }
    }
    void show(start, !start);
  });
}
