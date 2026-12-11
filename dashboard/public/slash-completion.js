const commandName = /^[\p{L}\p{N}_:.-]+$/u;
const token = /^\/([\p{L}\p{N}_:.-]*)$/u;

export function matchingCommands(commands, text) {
  const match = token.exec(text);
  if (!match || match[0] !== text) return [];
  const prefix = match[1].toLowerCase();
  const seen = new Set();
  return (Array.isArray(commands) ? commands : []).filter(item => {
    if (typeof item?.name !== 'string' || !commandName.test(item.name) || !item.name.toLowerCase().startsWith(prefix) || seen.has(item.name)) return false;
    seen.add(item.name);
    return true;
  }).sort((a, b) => Number(b.name === match[1]) - Number(a.name === match[1]) || a.name.localeCompare(b.name));
}

export function mountSlashCompletion({ input, list, load }) {
  let scope, generation = 0, commands, pending = false, dismissed = false, items = [], active = 0;
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', list.id);
  function resetCatalog() {
    generation++; pending = false; commands = undefined;
  }
  function draw() {
    list.replaceChildren();
    list.hidden = items.length === 0;
    input.removeAttribute('aria-activedescendant');
    items.forEach((item, index) => {
      const option = document.createElement('li');
      option.id = `${list.id}-${index}`;
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', String(index === active));
      const name = document.createElement('code'); name.textContent = `/${item.name}`;
      option.append(name);
      if (item.kind === 'skill') {
        const kind = document.createElement('span'); kind.className = 'slash-completion-kind'; kind.textContent = 'Skill'; option.append(kind);
      }
      if (typeof item.description === 'string' && item.description) {
        const description = document.createElement('span'); description.textContent = item.description; option.append(description);
      }
      option.addEventListener('pointerdown', event => event.preventDefault());
      option.addEventListener('click', () => accept(index));
      list.append(option);
    });
    highlight();
  }
  function highlight(scroll = false) {
    if (!items.length) return;
    const option = list.children[active];
    input.setAttribute('aria-activedescendant', option.id);
    Array.from(list.children).forEach((child, index) => child.setAttribute('aria-selected', String(index === active)));
    if (scroll) option.scrollIntoView({ block: 'nearest' });
  }
  function update() {
    const eligible = scope && !dismissed && document.activeElement === input && token.test(input.value) && !/\s/.test(input.value);
    items = eligible ? matchingCommands(commands, input.value) : [];
    active = 0; draw();
    if (!eligible || pending || commands !== undefined) return;
    const request = ++generation;
    pending = true;
    Promise.resolve().then(() => request === generation ? load(scope) : null).then(result => {
      if (request !== generation) return;
      pending = false; commands = result?.commands ?? []; update();
    }, () => {
      if (request !== generation) return;
      pending = false; commands = []; update();
    });
  }
  function accept(index) {
    if (!items[index]) return;
    input.value = `/${items[index].name} `;
    input.focus(); input.setSelectionRange(input.value.length, input.value.length);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  input.addEventListener('input', () => {
    dismissed = false;
    if (!token.test(input.value) || /\s/.test(input.value)) resetCatalog();
    update();
  });
  input.addEventListener('focus', () => { dismissed = false; resetCatalog(); update(); });
  input.addEventListener('blur', () => { dismissed = true; resetCatalog(); update(); });
  return {
    setScope(next) {
      if (JSON.stringify(next) === JSON.stringify(scope)) return;
      scope = next; resetCatalog(); dismissed = false; update();
    },
    keydown(event) {
      if (!items.length || event.isComposing || event.keyCode === 229 || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return false;
      switch (event.key) {
        case 'Escape': dismissed = true; resetCatalog(); update(); break;
        case 'ArrowDown': active = (active + 1) % items.length; highlight(true); break;
        case 'ArrowUp': active = (active + items.length - 1) % items.length; highlight(true); break;
        case 'Enter': case 'Tab': accept(active); break;
        default: return false;
      }
      event.preventDefault(); return true;
    },
  };
}
