// Local, explicit import. Never accept a source path from a relay request.
import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { loadConfig } from '../pi-adapter/config.mjs';
import { attachDocument } from '../pi-adapter/chat-documents.mjs';

const [session, message, href, source] = process.argv.slice(2);
if (!source || process.argv.length !== 6) throw Error('Usage: node scripts/pi-attach-document.mjs SESSION MESSAGE LINK_TARGET LOCAL_FILE');
const { bridgeDir } = await loadConfig();
const handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
try {
  const stat = await handle.stat();
  if (!stat.isFile() || stat.size > 5 * 1024 * 1024) throw Error('Expected a regular file up to 5 MiB');
  const bytes = await handle.readFile();
  console.log(await attachDocument(bridgeDir, session, message, href, bytes));
} finally { await handle.close(); }
