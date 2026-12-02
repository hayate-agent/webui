// A dashboard can start a task in a NEW chat of the same agent (a button per ticket row, or `@StartChat("task")`).
// The page provides the function; without it (tools off, no agent) the buttons are not shown at all.
import { createContext } from 'react';
export const StartChatContext = createContext(undefined);
/** One task text: a plain, bounded string. Anything else is not a task. */
export const MAX_TASK = 8000;
export function cleanTask(value) {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/\r\n?/g, '\n').trim();
  return text && text.length <= MAX_TASK ? text : undefined;
}
/** Short chat title from the task: first line, no markup noise, at most 72 characters. */
export function taskTitle(task) {
  const line = String(task).split('\n').find(part => part.trim()) ?? '';
  const plain = line.replace(/^#{1,6}\s+/, '').replace(/[`*_>]/g, '').replace(/\s+/g, ' ').trim();
  return plain.length > 72 ? plain.slice(0, 71) + '…' : plain || 'Task';
}
