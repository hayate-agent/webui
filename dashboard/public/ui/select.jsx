import React, { useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { SelectRoot, SelectTrigger, SelectContent, SelectItem, SelectValue } from './shadcn/select';

// A shadcn Select that the imperative workspace code can use like the <select> it replaces:
// `.value` (get/set), `.onchange`, `addEventListener('change')`, `setOptions`, `hidden`, `options`.
// `onchange` fires for user choices only, never for programmatic `.value` writes (same as <select>).
export function createSelect({ label, options = [], value = '', className = '' } = {}) {
  let state = { label, options: options.map(o => ({ ...o })), value: String(value), disabled: false };
  const listeners = new Set(), changeHandlers = new Set();
  const store = { subscribe: l => { listeners.add(l); return () => listeners.delete(l); }, get: () => state };
  const sameOptions = (a, b) => a.length === b.length && a.every((option, i) => option.value === b[i].value && option.label === b[i].label && option.disabled === b[i].disabled);
  const set = patch => {
    // Streaming refreshes call setOptions/value/disabled even when unchanged.
    // Do not schedule React work for these no-op imperative writes.
    if (Object.entries(patch).every(([key, value]) => key === 'options' ? sameOptions(state.options, value) : state[key] === value)) return;
    state = { ...state, ...patch }; for (const l of listeners) l();
  };
  const element = document.createElement('div'); element.className = 'ui-select-host' + (className ? ' ' + className : '');
  const choose = next => {
    if (next === null || next === undefined || next === state.value) return;
    set({ value: String(next) });
    for (const handler of changeHandlers) handler({ target: api });
  };
  function View() {
    const current = useSyncExternalStore(store.subscribe, store.get);
    const labels = Object.fromEntries(current.options.map(o => [o.value, o.label]));
    return <SelectRoot value={current.value} onValueChange={choose} disabled={current.disabled} items={current.options.map(({ value: v, label: l }) => ({ value: v, label: l }))}>
      <SelectTrigger aria-label={current.label} className={className}><SelectValue>{labels[current.value] ?? ''}</SelectValue></SelectTrigger>
      <SelectContent>{current.options.map(o => <SelectItem key={o.value} value={o.value} disabled={o.disabled}>{o.label}</SelectItem>)}</SelectContent>
    </SelectRoot>;
  }
  flushSync(() => createRoot(element).render(<View />));
  const api = {
    element,
    get value() { return state.value; },
    set value(next) { set({ value: String(next ?? '') }); },
    get options() { return state.options.map(o => ({ ...o })); },
    setOptions(next) { set({ options: next.map(o => ({ ...o })) }); },
    /** Rename one option label (e.g. mark an agent unavailable) without touching the selection. */
    setOptionLabel(optionValue, text) { set({ options: state.options.map(o => o.value === optionValue ? { ...o, label: text } : o) }); },
    get hidden() { return element.hidden; },
    set hidden(flag) { element.hidden = !!flag; },
    get disabled() { return state.disabled; },
    set disabled(flag) { set({ disabled: !!flag }); },
    set onchange(handler) { changeHandlers.delete(api.onchange); if (handler) { api._onchange = handler; changeHandlers.add(handler); } },
    get onchange() { return api._onchange; },
    addEventListener(type, handler) { if (type === 'change') changeHandlers.add(handler); },
  };
  return api;
}
