// Renders one dashboard program (OpenUI Lang) with our component library and the tool policy.
import { useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import { Renderer } from '@openuidev/react-lang';
import { dashboardLibrary } from './library.jsx';
import { createToolProvider } from '../../dashboard-tools.js';
import { StartChatContext, cleanTask, taskTitle } from './start-chat.js';
import { openUrl } from './open-url.js';
import { assistantMessage } from './assistant-message.js';

// The library's default loader injects a <style> element, which our CSP (style-src 'self') blocks.
// This one is plain Tailwind (animate-spin) and pinned to the top-right like the original.
const queryLoader = <div role="status" aria-label="Loading data" className="absolute right-2 top-2 size-4 animate-spin rounded-full border-2 border-muted-foreground border-t-transparent" />;

export function DashboardView({ source, streaming = false, tools, call, audit, onError, startChat, sendMessage }) {
  const toolProvider = useMemo(() => createToolProvider({ tools, call, audit }), [tools, call, audit]);
  // Every OpenUI action reaches the page:
  // - `@StartChat("task")` (and the row buttons) open a NEW chat with that task;
  // - `@OpenUrl("https://…")` opens a plain web link in a new tab (open-url.js);
  // - `@ToAssistant(...)` and buttons without an action send a message into THIS chat (assistant-message.js).
  // `@Run`, `@Set` and `@Reset` are handled inside the renderer.
  const onAction = useMemo(() => event => {
    if (event?.type === 'open_url') { openUrl(event.params?.url); return; }
    if (event?.type === 'continue_conversation') {
      const text = assistantMessage(event);
      if (text && sendMessage) void Promise.resolve(sendMessage(text)).catch(() => {});
      return;
    }
    if (event?.type !== 'StartChat' || !startChat) return;
    const prompt = cleanTask(event.params?.prompt); if (prompt) void startChat({ prompt, title: taskTitle(prompt) }).catch(() => {});
  }, [startChat, sendMessage]);
  return <StartChatContext.Provider value={startChat}><Renderer library={dashboardLibrary} response={source} isStreaming={streaming} toolProvider={toolProvider} queryLoader={queryLoader} onError={onError} onAction={onAction} /></StartChatContext.Provider>;
}
export function mountDashboard(element, props) {
  const root = createRoot(element); root.render(<DashboardView {...props} />);
  return { update: next => root.render(<DashboardView {...next} />), unmount: () => root.unmount() };
}
