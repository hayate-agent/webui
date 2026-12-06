/** Match the native Hermes parser; a filesystem path is not a command. */
export const isSlashCommand = text => /^\/[^\s/]+(?:\s|$)/.test(text);

/** Same dispatch protocol as Hermes' own TUI. Only an explicit not-owned
 * response permits fallback: never replay a mutating command after a timeout. */
export async function executeSlash(request, sessionId, text, depth = 0) {
 if (depth > 8) throw Error('Hermes command alias cycle');
 const [, name, rest] = /^\/(\S+)([\s\S]*)$/.exec(text);
 let result;
 try { result = await request('slash.exec', { session_id: sessionId, command: text.slice(1) }); }
 catch (error) {
  if (error.code !== 4018 || !/^skill command: use command\.dispatch for \/|use command\.dispatch for \/snapshot restore/.test(error.nativeError ?? '')) throw error;
  result = await request('command.dispatch', { session_id: sessionId, name: name.toLowerCase(), arg: rest.trim() });
 }
 if (result?.type === 'alias' && typeof result.target === 'string') return executeSlash(request, sessionId, '/' + result.target + rest, depth + 1);
 if (!result || typeof result !== 'object') throw Error('Invalid Hermes command response');
 return result;
}
