import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Popover } from '@base-ui/react/popover';
import { filterModels, levelsOf, chooseModel, chooseLevel } from '../model-choice.js';

// The chat header's model and reasoning picker (shadcn popover look): a search field, the models, then
// the reasoning levels of the chosen model. It applies to this chat only; the agent confirms what is current.
function Picker({ load, apply, onDone, anchor }) {
  const [state, setState] = useState({ phase: 'loading', models: [], current: {}, error: '' });
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const search = useRef(null);
  useEffect(() => {
    let live = true;
    load().then(result => { if (live) setState({ phase: 'ready', models: result.models ?? [], current: result.current ?? {}, error: '' }); },
      error => { if (live) setState(previous => ({ ...previous, phase: 'failed', error: error?.message || 'The list is not available' })); });
    return () => { live = false; };
  }, [load]);
  useEffect(() => { if (state.phase === 'ready') search.current?.focus(); }, [state.phase]);
  const shown = useMemo(() => filterModels(state.models, query, state.current.model), [state.models, query, state.current.model]);
  const levels = levelsOf(state.models, state.current.model);
  const send = async choice => {
    if (!choice || busy) return;
    setBusy(true);
    try { const result = await apply(choice); setState(previous => ({ ...previous, current: result?.current ?? previous.current, error: '' })); }
    catch (error) { setState(previous => ({ ...previous, error: error?.message || 'The change was refused' })); }
    finally { setBusy(false); }
  };
  return <Popover.Root open onOpenChange={open => { if (!open) onDone(); }}>
    <Popover.Portal>
      <Popover.Positioner anchor={anchor} sideOffset={6} align="start" collisionPadding={8} style={{ zIndex: 120 }}>
        <Popover.Popup className="model-picker" aria-label="Model and reasoning" finalFocus={() => anchor}>
          {state.phase === 'loading' ? <p className="model-picker-note">Loading models…</p> : null}
          {state.phase === 'failed' ? <p className="model-picker-note model-picker-error" role="alert">{state.error}</p> : null}
          {state.phase === 'ready' ? <>
            <input ref={search} className="model-picker-search" type="search" placeholder="Search models" aria-label="Search models" value={query} onChange={event => setQuery(event.target.value)} />
            <div className="model-picker-list" role="listbox" aria-label="Models">
              {shown.length ? shown.map(item => <button key={item.ref} type="button" role="option" aria-selected={item.ref === state.current.model} disabled={busy}
                className="model-picker-item" data-current={item.ref === state.current.model ? '' : undefined} onClick={() => send(chooseModel(state.models, item.ref, state.current.thinking))}>
                <span className="model-picker-ref">{item.ref}</span>{item.reasoning.length > 1 ? <span className="model-picker-tag">reasoning</span> : null}
              </button>) : <p className="model-picker-note">No model matches.</p>}
            </div>
            <div className="model-picker-levels" role="radiogroup" aria-label="Reasoning">
              <span className="model-picker-label">Reasoning</span>
              {levels.length > 1 ? levels.map(level => <button key={level} type="button" role="radio" aria-checked={level === state.current.thinking} disabled={busy}
                className="model-picker-level" onClick={() => send(chooseLevel(state.models, state.current.model, level, state.current.thinking))}>{level}</button>)
                : <span className="model-picker-note">This model has no reasoning levels.</span>}
            </div>
            {state.error ? <p className="model-picker-note model-picker-error" role="alert">{state.error}</p> : null}
          </> : null}
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>;
}
let closeCurrent;
/** Opens the picker under `anchor`. load() -> {models, current}; apply({model?, thinking?}) -> {current}. */
export function openModelPicker(anchor, { load, apply, onChanged }) {
  closeCurrent?.();
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host); let done = false;
  const close = () => { if (done) return; done = true; queueMicrotask(() => { root.unmount(); host.remove(); }); if (closeCurrent === close) closeCurrent = undefined; };
  closeCurrent = close;
  root.render(<Picker load={load} apply={async choice => { const result = await apply(choice); onChanged?.(result); return result; }} onDone={close} anchor={anchor} />);
  return close;
}
