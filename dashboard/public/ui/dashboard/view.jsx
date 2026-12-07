// Renders one dashboard program (OpenUI Lang) with our component library and the tool policy.
import { useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import { Renderer } from '@openuidev/react-lang';
import { dashboardLibrary } from './library.jsx';
import { createToolProvider } from '../../dashboard-tools.js';
import { StartChatContext, cleanTask, taskTitle } from './start-chat.js';
import { openUrl } from './open-url.js';

// The library's default loader injects a <style> element, which our CSP (style-src 'self') blocks.
// This one is plain Tailwind (animate-spin) and pinned to the top-right like the original.
const queryLoader = <div role="status" aria-label="Loading data" className="absolute right-2 top-2 size-4 animate-spin rounded-full border-2 border-muted-foreground border-t-transparent" />;

export function DashboardView({ source, streaming = false, tools, call, audit, onError, startChat }) {
  const toolProvider = useMemo(() => createToolProvider({ tools, call, audit }), [tools, call, audit]);
  // `@StartChat("task")` reaches the same function as the row buttons; anything that is not a plain task is ignored.
  // `@OpenUrl("https://…")` opens a plain web link in a new tab (open-url.js); every other action stays ignored.
  const onAction = useMemo(() => event => {
    if (event?.type === 'open_url') { openUrl(event.params?.url); return; }
    if (event?.type !== 'StartChat' || !startChat) return;
    const prompt = cleanTask(event.params?.prompt); if (prompt) void startChat({ prompt, title: taskTitle(prompt) }).catch(() => {});
  }, [startChat]);
  return <StartChatContext.Provider value={startChat}><Renderer library={dashboardLibrary} response={source} isStreaming={streaming} toolProvider={toolProvider} queryLoader={queryLoader} onError={onError} onAction={onAction} /></StartChatContext.Provider>;
}
export function mountDashboard(element, props) {
  const root = createRoot(element); root.render(<DashboardView {...props} />);
  return { update: next => root.render(<DashboardView {...next} />), unmount: () => root.unmount() };
}
