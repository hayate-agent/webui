import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const limit = 5 * 1024 * 1024;
const hash = data => createHash('sha256').update(data).digest('hex');
const key = (messageId, href) => hash(JSON.stringify([messageId, href]));
const valid = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
export const validDocumentId = id => typeof id === 'string' && /^[a-f0-9]{64}\.(pdf|md)$/.test(id);

async function folder(directory, session, create = false) {
  if (!valid(session)) throw Error('Invalid session');
  const root = path.join(await realpath(directory), 'chat-documents', session);
  if (create) await mkdir(root, { recursive: true, mode: 0o700 });
  if (await realpath(root) !== root) throw Error('Invalid document directory');
  return root;
}

// Local import only. Neither the browser nor an assistant link may choose a file to read.
// The caller supplies the finished bytes, including any edits after a tool write.
export async function attachDocument(directory, session, messageId, href, bytes) {
  if (!valid(messageId) || typeof href !== 'string' || !/^(?:file:\/\/\/|(?![a-z]+:|\/\/))[^\s()]{1,500}\.(pdf|md)$/i.test(href)) throw Error('Invalid document reference');
  const pdf = /\.pdf$/i.test(href);
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > limit || (pdf && bytes.toString('latin1', 0, 5) !== '%PDF-')) throw Error('Invalid document');
  if (!pdf) new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const root = await folder(directory, session, true);
  const id = key(messageId, href) + (pdf ? '.pdf' : '.md');
  const temp = path.join(root, randomUUID());
  try {
    await writeFile(temp, bytes, { flag: 'wx', mode: 0o600 });
    await rename(temp, path.join(root, id));
  } finally { await rm(temp, { force: true }); }
  return id;
}

export async function withDocuments(directory, session, messages) {
  if (!valid(session) || !messages.length) return messages;
  if (!messages.some(message => message.role === 'assistant' && message.text?.includes(']('))) return messages;
  const files = await folder(directory, session).then(dir => readdir(dir)).catch(() => []);
  if (!files.length) return messages;
  const ids = new Set(files.filter(validDocumentId));
  let budget = 12000;
  return messages.map(message => {
    if (message.role !== 'assistant' || !valid(message.id) || typeof message.text !== 'string') return message;
    const docs = new Map();
    for (const [, href, ext] of message.text.matchAll(/\]\(([^\s()]{1,512}\.(md|pdf))\)/gi)) {
      const snapshotId = key(message.id, href) + '.' + ext.toLowerCase();
      if (!ids.has(snapshotId) || docs.has(href)) continue;
      const doc = { path: href, snapshotId };
      budget -= Buffer.byteLength(JSON.stringify(doc)) + 1;
      if (budget < 0) break;
      docs.set(href, doc);
      if (docs.size === 8) break;
    }
    if (!docs.size) return message;
    const rest = (message.documents ?? []).filter(doc => !docs.has(doc.path));
    return { ...message, documents: [...docs.values(), ...rest] };
  });
}

export async function documentChunk(directory, session, id, offset) {
  if (!validDocumentId(id) || !Number.isSafeInteger(offset) || offset < 0) throw Error('Invalid document request');
  const root = await folder(directory, session);
  const file = await open(path.join(root, id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || offset >= stat.size) throw Error('Invalid document');
    const buffer = Buffer.alloc(Math.min(60000, stat.size - offset));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
    if (bytesRead !== buffer.length) throw Error('Incomplete document');
    return { offset, size: stat.size, version: hash(stat.ino + ':' + stat.mtimeMs), data: buffer.toString('base64') };
  } finally { await file.close(); }
}
