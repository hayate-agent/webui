/** Bounded secret input for agent execution tools. Never accepts codes in argv/env/files. */
export async function readPairingCode(input = process.stdin) {
 let size = 0; const chunks = [];
 const wasRaw = input.isRaw;
 if (input.isTTY && input.setRawMode) input.setRawMode(true);
 if (input === process.stdin) console.log('Ready for invitation input (not echoed).');
 const timeout = setTimeout(() => input.destroy(Error('Pairing input timed out')), 30000); timeout.unref?.();
 try {
  for await (const chunk of input) {
   const bytes = Buffer.from(chunk); size += bytes.length;
   if (size > 1024) throw Error('Invalid invitation input');
   if (bytes.includes(3)) throw Error('Pairing cancelled');
   chunks.push(bytes);
   if (bytes.includes(10) || bytes.includes(13)) break;
  }
  const code = Buffer.concat(chunks).toString('utf8').trim();
  if (!/^[A-Za-z0-9_-]{1,1024}$/.test(code)) throw Error('Invalid invitation input');
  return code;
 } finally { clearTimeout(timeout); if (input.isTTY && input.setRawMode) { input.setRawMode(!!wasRaw); input.pause(); } }
}
