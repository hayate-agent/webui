/** Lines of a JSONL file, split ONLY at "\n" (a trailing "\r" is dropped).
 * Node's readline also splits at U+2028 / U+2029 and a lone "\r" - all legal INSIDE a JSON string - which cut records in two
 * (a session with a U+2028 in a tool output failed to open, and the half lines were silently skipped by the streaming readers).
 * Reads from an open file handle in chunks; one line at a time is held in memory. */
export async function* jsonlLines(handle, { chunkBytes = 1024 * 1024 } = {}) {
  const chunk = Buffer.allocUnsafe(chunkBytes);
  let carry = [], position = 0;
  for (;;) {
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
    if (!bytesRead) break;
    position += bytesRead;
    let from = 0;
    for (;;) {
      const newline = chunk.indexOf(10, from);
      if (newline < 0 || newline >= bytesRead) break;
      carry.push(chunk.subarray(from, newline)); // consumed by finish() before the buffer is read again
      yield finish(carry); carry = []; from = newline + 1;
    }
    if (from < bytesRead) carry.push(Buffer.from(chunk.subarray(from, bytesRead))); // copy: the buffer is overwritten by the next read
  }
  if (carry.length) yield finish(carry); // a last line without newline (possibly half written)
}
function finish(parts) {
  const bytes = parts.length === 1 ? parts[0] : Buffer.concat(parts);
  return bytes.toString('utf8', 0, bytes.length && bytes[bytes.length - 1] === 13 ? bytes.length - 1 : bytes.length);
}
