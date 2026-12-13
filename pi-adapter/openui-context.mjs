import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { OPENUI_GUIDE } from './openui-guide.mjs';

const guide = Buffer.from(OPENUI_GUIDE);
const filename = `openui-guide-${createHash('sha256').update(guide).digest('hex')}.md`;

export function isPrivateBridgeDirectory(directory) {
  const info = lstatSync(directory);
  return path.isAbsolute(directory) && info.isDirectory() && info.uid === process.getuid() && !(info.mode & 0o077);
}

// Like the Workspace path, keep the guide in the bundle and materialize it locally.
// This also works for installed connectors without a source checkout or Markdown sidecar.
export function openuiContext(directory) {
  try {
    if (!isPrivateBridgeDirectory(directory)) return OPENUI_GUIDE;
    const file = path.join(directory, filename);
    try { writeFileSync(file, guide, { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    // Re-check rather than caching the path: the bridge directory or guide may be
    // removed between turns. Never use a symlink, special file or altered guide.
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.uid !== process.getuid() || info.mode & 0o077 ||
          info.size !== guide.length || !readFileSync(fd).equals(guide)) return OPENUI_GUIDE;
    } finally { closeSync(fd); }
    return `The operator reads this conversation in the Hayate WebUI. A fenced code block with the language \`openui\` renders a live dashboard; a \`hayate-app\` block runs a custom React app. Use one when an interactive view is clearer than prose. Before writing either block, read the complete syntax, components, and tool guide at ${JSON.stringify(file)}. Use only its documented syntax. For live tool data, read how to write a Query; do not claim that dashboards cannot call tools or offer to build a separate interface.`;
  } catch { return OPENUI_GUIDE; }
}
