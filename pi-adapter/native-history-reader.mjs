import { readdir, realpath, open } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { jsonlLines } from './jsonl-lines.mjs';
import path from 'node:path';
import { historyPage, meaningful } from './history-page.mjs';

/** Read-only compatibility for already-running pre-pagination connectors.
 * No SessionManager, migration or write access. Only configured roots are read.
 * Keep one bounded parsed source, invalidated by file identity/size/mtime.
 */
export class NativeHistoryReader {
 constructor(roots) { this.roots = roots; this.cache = undefined; }
 async page(id, cwd, before) {
  const loaded = await this.load(id, cwd);
  return loaded ? historyPage(loaded.entries, loaded.leafId, before) : null;
 }
 /** Bounded, read-only: one image block of one message, never the whole file in a response. */
 async entries(id, cwd) { return (await this.load(id, cwd))?.entries ?? null; }
 /** Light entries for the outline of a chat whose live process cannot answer it (an older connector): the file is READ AS A STREAM,
  * line by line, and only what the outline needs is kept (id, parent, role, time, the first 400 characters of what the operator wrote).
  * A session file of any size works; it is never held in memory. Read-only, same root and header checks as load(). */
 async outlineEntries(id, cwd, { maxBytes = 1024 * 1024 * 1024 } = {}) {
  for (const configured of this.roots) {
   let root;
   try { root = await realpath(configured); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
   const visit = async (directory, depth) => {
    if (depth > 2) return;
    for (const item of await readdir(directory, { withFileTypes: true })) {
     if (item.isSymbolicLink()) continue;
     const candidate = path.join(directory, item.name);
     if (item.isDirectory()) { const found = await visit(candidate, depth + 1); if (found) return found; continue; }
     if (!item.isFile() || !item.name.endsWith('.jsonl') || !item.name.includes(id)) continue;
     const file = await realpath(candidate), relative = path.relative(root, file);
     if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
     const handle = await open(file, 'r');
     try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > maxBytes) throw Error('Native history exceeds compatibility read budget');
      const entries = []; let header, first = true;
      const lines = jsonlLines(handle);
      for await (const line of lines) {
       if (!line.trim()) continue;
       let record; try { record = JSON.parse(line); } catch { continue; }
       if (first) { first = false; header = record; if (header?.type !== 'session' || header.id !== id || header.cwd !== cwd || ![2, 3].includes(header.version)) break; continue; }
       if (typeof record.id !== 'string') continue;
       const source = record.message, role = record.type === 'message' ? source?.role : undefined;
       const text = role === 'user' ? (typeof source.content === 'string' ? source.content : (Array.isArray(source.content) ? source.content : []).filter(block => block?.type === 'text').map(block => block.text ?? '').join('\n')).slice(0, 400) : '';
       // An answer keeps only whether it is something a person reads (see meaningful()): one character stands for its text, reasoning or image.
       const kept = role === 'assistant' ? (meaningful({ type: 'message', message: { ...source, stopReason: undefined } }) ? '.' : '') : text;
       entries.push({ id: record.id, parentId: record.parentId, type: record.type, timestamp: record.timestamp, ...(role ? { message: { role, content: kept, ...(role === 'assistant' && (source.stopReason === 'error' || source.stopReason === 'aborted') ? { stopReason: source.stopReason } : {}), ...(Number.isFinite(source.timestamp) ? { timestamp: source.timestamp } : {}) } } : {}) });
      }
      if (header?.type !== 'session' || header.id !== id || header.cwd !== cwd || ![2, 3].includes(header.version)) continue;
      return { entries, leafId: entries.at(-1)?.id };
     } finally { await handle.close(); }
    }
   };
   const found = await visit(root, 0); if (found) return found;
  }
  return null;
 }
 /** One entry (e.g. a message with an image) of a session file of ANY size: the file is read as a stream, line by line, and only the
  * wanted record is parsed and kept. Same root and header checks as load(); read-only. */
 async entry(id, cwd, entryId, { maxBytes = 1024 * 1024 * 1024 } = {}) {
  if (typeof entryId !== 'string' || !entryId) return null;
  const needle = new RegExp(`"id"\\s*:\\s*${JSON.stringify(entryId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
  for (const configured of this.roots) {
   const root = await realpath(configured);
   const visit = async (directory, depth) => {
    if (depth > 2) return;
    for (const item of await readdir(directory, { withFileTypes: true })) {
     if (item.isSymbolicLink()) continue;
     const candidate = path.join(directory, item.name);
     if (item.isDirectory()) { const found = await visit(candidate, depth + 1); if (found) return found; continue; }
     if (!item.isFile() || !item.name.endsWith('.jsonl') || !item.name.includes(id)) continue;
     const file = await realpath(candidate), relative = path.relative(root, file);
     if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
     const handle = await open(file, 'r');
     try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > maxBytes) throw Error('Native history exceeds compatibility read budget');
      let header, first = true, found = null;
      const lines = jsonlLines(handle);
      for await (const line of lines) {
       if (first) { if (!line.trim()) continue; first = false; try { header = JSON.parse(line); } catch { break; } if (header?.type !== 'session' || header.id !== id || header.cwd !== cwd || ![2, 3].includes(header.version)) break; continue; }
       if (!needle.test(line)) continue;
       try { const record = JSON.parse(line); if (record.id === entryId) { found = record; break; } } catch { /* half-written line */ }
      }
      if (header?.type !== 'session' || header.id !== id || header.cwd !== cwd || ![2, 3].includes(header.version)) continue;
      return { entries: found ? [found] : [] };
     } finally { await handle.close(); }
    }
   };
   const hit = await visit(root, 0); if (hit) return hit;
  }
  return null;
 }
 /** One tool call of a session file and what it answered, found by the call id: the file is read as a STREAM, line by line, and only the two
  * matching records are parsed (the assistant message holding the call, the tool result). Same root and header checks as load(); read-only;
  * a file of any size. `step` is bounded by the caller. Returns undefined when the call is not in the file. */
 async toolStep(id, cwd, callId, { maxBytes = 1024 * 1024 * 1024 } = {}) {
  if (typeof callId !== 'string' || !callId || callId.length > 200) return undefined;
  const quoted = JSON.stringify(callId), needle = line => line.includes(quoted);
  for (const configured of this.roots) {
   const root = await realpath(configured);
   const visit = async (directory, depth) => {
    if (depth > 2) return;
    for (const item of await readdir(directory, { withFileTypes: true })) {
     if (item.isSymbolicLink()) continue;
     const candidate = path.join(directory, item.name);
     if (item.isDirectory()) { const found = await visit(candidate, depth + 1); if (found) return found; continue; }
     if (!item.isFile() || !item.name.endsWith('.jsonl') || !item.name.includes(id)) continue;
     const file = await realpath(candidate), relative = path.relative(root, file);
     if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
     const handle = await open(file, 'r');
     try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > maxBytes) throw Error('Native history exceeds compatibility read budget');
      let header, first = true, call, result;
      for await (const line of jsonlLines(handle)) {
       if (first) { if (!line.trim()) continue; first = false; try { header = JSON.parse(line); } catch { break; } if (header?.type !== 'session' || header.id !== id || header.cwd !== cwd || ![2, 3].includes(header.version)) break; continue; }
       if (!needle(line)) continue;
       let record; try { record = JSON.parse(line); } catch { continue; }
       const message = record?.type === 'message' ? record.message : undefined;
       if (message?.role === 'assistant' && Array.isArray(message.content)) { const block = message.content.find(item => item?.type === 'toolCall' && item.id === callId); if (block) call = { name: block.name, arguments: block.arguments }; }
       else if (message?.role === 'toolResult' && message.toolCallId === callId) { result = { content: message.content, isError: message.isError === true }; if (call) break; }
      }
      if (header?.type !== 'session' || header.id !== id || header.cwd !== cwd || ![2, 3].includes(header.version)) continue;
      return call || result ? { call, result } : undefined;
     } finally { await handle.close(); }
    }
   };
   const hit = await visit(root, 0); if (hit) return hit;
  }
  return undefined;
 }
 async load(id, cwd) {
  for (const configured of this.roots) {
   let root;
   try { root = await realpath(configured); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
   const visit = async (directory, depth) => {
    if (depth > 2) return;
    for (const item of await readdir(directory, { withFileTypes: true })) {
     if (item.isSymbolicLink()) continue;
     const candidate = path.join(directory, item.name);
     if (item.isDirectory()) { const found = await visit(candidate, depth + 1); if (found) return found; continue; }
     if (!item.isFile() || !item.name.endsWith('.jsonl')) continue;
     // Native filenames include the session UUID. Header validation below is
     // authoritative; filename filtering only avoids scanning unrelated content.
     if (!item.name.includes(id)) continue;
     const file = await realpath(candidate), relative = path.relative(root, file);
     if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
     const handle = await open(file, 'r');
     try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > 32 * 1024 * 1024) throw Error('Native history exceeds compatibility read budget');
      const key = `${file}:${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`;
      if (this.cache?.key === key && this.cache.id === id && this.cache.cwd === cwd) return { entries: this.cache.entries, leafId: this.cache.leafId };
      const bytes = Buffer.alloc(info.size);
      let offset = 0;
      while (offset < bytes.length) { const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset); if (!bytesRead) break; offset += bytesRead; }
      const lines = bytes.subarray(0, offset).toString('utf8').split('\n'), records = [];
      for (let i = 0; i < lines.length; i++) {
       if (!lines[i].trim()) continue;
       try { records.push(JSON.parse(lines[i])); } catch (error) { if (i !== lines.length - 1) throw error; }
      }
      const header = records.shift();
      if (header?.type !== 'session' || header.id !== id || header.cwd !== cwd || ![2, 3].includes(header.version)) continue;
      const entries = records.filter(entry => typeof entry.id === 'string');
      const leafId = entries.at(-1)?.id;
      this.cache = { key, id, cwd, entries, leafId };
      return { entries, leafId };
     } finally { await handle.close(); }
    }
   };
   const found = await visit(root, 0); if (found) return found;
  }
  return null;
 }
}
