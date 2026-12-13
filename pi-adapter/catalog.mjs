import { readdir, realpath, stat, readFile, open } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { jsonlLines } from './jsonl-lines.mjs';
import { constants } from 'node:fs';

const MAX_OPEN_BYTES = 256 * 1024 * 1024, CHUNK = 1024 * 1024, MAX_LINE = 4 * 1024 * 1024;

/** Read-only discovery. Never opens SessionManager (which may migrate/rewrite).
 * Browser identifiers are opaque; arbitrary paths cannot be requested. */
export class SessionCatalog {
  cache = new Map(); entries = new Map(); times = new Map(); paths = new Map(); loaded = undefined;
  constructor(roots = [], { chunk = CHUNK, maxLine = MAX_LINE, maxOpen = MAX_OPEN_BYTES } = {}) { this.roots = roots; this.chunk = chunk; this.maxLine = maxLine; this.maxOpen = maxOpen; }
  refresh() {
    if (!this.refreshing) this.refreshing = this.scan().finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }
  async scan() {
    // Conservative aggregate input budget; JSON parsing may expand severalfold. The budget is spent on the NEWEST
    // sessions first: files are only stat-ed to find them, then read newest to oldest. (Reading in directory order
    // used the budget up on old sessions and dropped the newest ones from the list.)
    const found = new Map(), candidates = [];
    for (const configured of this.roots) {
      let root;
      try { root = await realpath(configured); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      const visit = async (directory, depth) => {
        if (depth > 2 || candidates.length >= 20000) return;
        for (const dirent of await readdir(directory, { withFileTypes: true })) {
          if (candidates.length >= 20000) break;
          if (dirent.isSymbolicLink()) continue;
          const file = path.join(directory, dirent.name);
          if (dirent.isDirectory()) { await visit(file, depth + 1); continue; }
          if (!dirent.isFile() || !dirent.name.endsWith('.jsonl')) continue;
          try {
            const canonical = await realpath(file), relative = path.relative(root, canonical);
            if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
            candidates.push({ canonical, info: await stat(canonical) });
          } catch { /* A disappearing file does not break discovery. */ }
        }
      };
      await visit(root, 0);
    }
    // When each session was last written - for EVERY file, also those too large to read (a live session of 40 MB has no
    // catalog entry, but the list still shows when it was last active). PI names files `<timestamp>_<session id>.jsonl`.
    const times = new Map();
    for (const { canonical, info } of candidates) { const match = /_([A-Za-z0-9-]+)\.jsonl$/.exec(path.basename(canonical)); if (match) times.set(match[1], Math.max(times.get(match[1]) ?? 0, info.mtimeMs)); }
    this.times = times;
    candidates.sort((a, b) => b.info.mtimeMs - a.info.mtimeMs || (a.canonical < b.canonical ? -1 : 1));
    for (const { canonical, info } of candidates) {
      if (found.size >= 5000) break;
      try {
        const id = 'disk_' + createHash('sha256').update(canonical).digest('hex').slice(0, 32);
        // LISTING NEVER DEPENDS ON SIZE: a session is listed because its file exists and starts with a valid header.
        // (It used to be read whole under an 8 MiB / 16 MiB budget, so every session that grew past it silently vanished.)
        // The file is streamed once for header + name; later only the bytes appended since are read.
        const item = await this.describe(id, canonical, info, this.cache.get(id));
        if (item) { found.set(id, item); this.paths.set(id, canonical); }
      } catch { /* A malformed or disappearing file does not break discovery. */ }
    }
    this.entries = found;
    this.cache = new Map(found);
    return this.list();
  }
  /** Epoch ms of the last write to the session file of this native session id, or undefined when unknown. */
  activity(nativeId) { return this.times.get(nativeId); }
  list() { return [...this.entries.values()].map(({ header, headerBytes, scanned, size, ...metadata }) => ({ ...metadata, updatedAt: metadata.mtime })).sort((a, b) => b.mtime - a.mtime); }
  diskIdFor(nativeId) {
    let id;
    for (const item of this.entries.values()) {
      if (item.nativeId !== nativeId) continue;
      if (id) return undefined; // Never guess between copies with the same native identity.
      id = item.id;
    }
    return id;
  }
  /** Header + latest name of one session file. The file is read in 1 MiB chunks with EXACT byte offsets; a line is only
   * consumed once its newline has been seen (a line still being written is read again next time), and a line longer than
   * MAX_LINE (an inline image) is skipped without ever being held in memory - names live in short `session_info` lines.
   * When the file only grew, reading continues from the stored offset. */
  async describe(id, file, info, cached) {
    // Resume only when the file provably only GREW: it is not smaller, and its first bytes are still the header we read
    // (a rewrite or a replaced file of equal or greater size starts over).
    let resume = cached && cached.size <= info.size && cached.scanned > 0 && cached.headerBytes;
    if (resume) {
      const probe = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try { const buffer = Buffer.alloc(cached.headerBytes.length); const { bytesRead } = await probe.read(buffer, 0, buffer.length, 0); resume = bytesRead === buffer.length && buffer.equals(cached.headerBytes); }
      finally { await probe.close(); }
    }
    let headerBytes = resume ? cached.headerBytes : undefined, header = resume ? cached.header : undefined, name = resume ? cached.name : undefined, scanned = resume ? cached.scanned : 0;
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const chunk = Buffer.allocUnsafe(this.chunk);
      let position = scanned, carry = Buffer.alloc(0), skipping = false, skippedBytes = 0, lineStart = scanned, lineNumber = resume ? 1 : 0;
      const consume = (bytes, endOffset) => {
        // `bytes` is one complete line (without the newline), `endOffset` the offset just after its newline.
        lineNumber++;
        if (lineNumber === 1) {
          let first; try { first = JSON.parse(bytes.toString('utf8')); } catch { return false; }
          if (first?.type !== 'session' || typeof first.id !== 'string' || typeof first.cwd !== 'string' || ![1, 2, 3].includes(first.version ?? 1)) return false;
          header = first; headerBytes = Buffer.from(bytes);
        } else if (bytes.includes('"session_info"')) {
          try { const entry = JSON.parse(bytes.toString('utf8')); if (entry?.type === 'session_info' && typeof entry.name === 'string') name = entry.name; } catch { /* not a record */ }
        }
        scanned = endOffset;
        return true;
      };
      while (position < info.size) {
        const { bytesRead } = await handle.read(chunk, 0, Math.min(this.chunk, info.size - position), position);
        if (!bytesRead) break;
        let from = 0;
        for (;;) {
          const newline = chunk.indexOf(10, from);
          if (newline < 0 || newline >= bytesRead) break;
          const end = position + newline + 1;
          if (skipping) { skipping = false; skippedBytes = 0; scanned = end; lineNumber++; }
          else {
            const line = carry.length ? Buffer.concat([carry, chunk.subarray(from, newline)]) : chunk.subarray(from, newline);
            if (lineNumber === 0 && line.length > this.maxLine) return undefined; // a header is never that long
            if (!consume(line, end)) return undefined;
          }
          carry = Buffer.alloc(0); from = newline + 1;
        }
        if (from < bytesRead && !skipping) {
          const rest = chunk.subarray(from, bytesRead);
          if (carry.length + rest.length > this.maxLine) {
            if (lineNumber === 0) return undefined;
            skipping = true; carry = Buffer.alloc(0);
          } else carry = Buffer.concat([carry, rest]);
        }
        position += bytesRead;
      }
    } finally { await handle.close(); }
    if (!header) return undefined;
    return { id, nativeId: header.id, cwd: header.cwd, name: name ?? 'PI session', owner: 'disk', connected: false, readOnly: true, size: info.size, mtime: info.mtimeMs, header, headerBytes, scanned, legacy: (header.version ?? 1) < 2 };
  }
  /** The file of a listed session for a PI process of its own, checked AGAIN now (it may have been swapped since the scan):
   * still itself inside a configured root, no symlink, a regular file whose header is still this session. Returns the path and the
   * file's CURRENT write time, or undefined. */
  async verify(id) {
    const item = this.entries.get(id), file = this.paths.get(id);
    if (!item || !file) return undefined;
    try {
      const real = await realpath(file);
      let inside = false;
      for (const configured of this.roots) {
        let root;
        try { root = await realpath(configured); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        const relative = path.relative(root, real);
        if (real === file && relative && !relative.startsWith('..') && !path.isAbsolute(relative)) inside = true;
      }
      if (!inside) return undefined;
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const info = await handle.stat();
        if (!info.isFile()) return undefined;
        // The first record must still be byte for byte the header seen at the scan (the same session, not another file).
        const expected = item.headerBytes;
        if (!Buffer.isBuffer(expected) || !expected.length || info.size < expected.length) return undefined;
        const head = Buffer.alloc(expected.length); const { bytesRead } = await handle.read(head, 0, head.length, 0);
        if (bytesRead !== expected.length || !head.equals(expected)) return undefined;
        return { file, mtime: info.mtimeMs };
      } finally { await handle.close(); }
    } catch { return undefined; }
  }
  /** The entries of a listed session, read when it is OPENED (not for the list). Same root-bound, read-only checks. */
  async snapshot(id, { liveWorker = false } = {}) {
    const item = this.entries.get(id), file = this.paths.get(id);
    if (!item || !file) throw Error('Session not in allowed catalog');
    // Re-validate at open time (the file may have been swapped for a symlink since the scan): the path must still resolve
    // to itself inside a configured root, it is opened WITHOUT following a final symlink, and the bytes are read from that handle.
    const real = await realpath(file);
    let inside = false;
    for (const configured of this.roots) {
      let root;
      try { root = await realpath(configured); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      const relative = path.relative(root, real);
      if (real === file && relative && !relative.startsWith('..') && !path.isAbsolute(relative)) inside = true;
    }
    if (!inside) throw Error('Session not in allowed catalog');
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    let text, key; // `text` holds the parsed records
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw Error('Session not in allowed catalog');
      const expected = item.headerBytes;
      const head = Buffer.alloc(expected.length);
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      if (bytesRead !== head.length || !head.equals(expected)) throw Object.assign(Error('Session identity changed'), { code: 'history-identity-changed' });
      key = `${id}:${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
      // The full-open budget is for archived catalog reads. A live worker's
      // history must remain accessible after its session grows past that budget.
      if (!liveWorker && info.size > this.maxOpen) throw Error('Session file too large to open in full');
      if (this.loaded?.key === key) return this.loaded.value;
      // Parsed line by line from the open handle: the file is never held as one string (a 64 MB session needs ~100 MB of heap, not ~300).
      const records = [], reader = jsonlLines(handle);
      let pending;
      for await (const line of reader) {
        if (pending !== undefined) throw Error('Invalid session'); // only the LAST line may be unfinished
        if (!line.trim()) continue;
        try { records.push(JSON.parse(line)); } catch { pending = line; }
      }
      text = records;
    } finally { await handle.close(); }
    const records = text;
    const entries = records.slice(1).filter(entry => entry && typeof entry.id === 'string');
    const value = { entries, leafId: entries.at(-1)?.id ?? null, busy: false, readOnly: true, legacy: item.legacy };
    // Do not retain oversized live sessions in the catalog's full-snapshot cache.
    if (!liveWorker) this.loaded = { key, value };
    return value;
  }
}
