const key = (scope, name) => `workspace.folder.${name}:${scope}`;

function read(scope, name) {
  try { return JSON.parse(localStorage.getItem(key(scope, name))); } catch { return null; }
}

function write(scope, name, value) {
  try { localStorage.setItem(key(scope, name), JSON.stringify(value)); return true; } catch { return false; }
}

export function recentFolders(scope) {
  const value = read(scope, 'recent');
  return Array.isArray(value) ? [...new Set(value.filter(path => typeof path === 'string' && path))].slice(0, 5) : [];
}

export function rememberFolder(scope, path) {
  if (path) write(scope, 'recent', [path, ...recentFolders(scope).filter(item => item !== path)].slice(0, 5));
}

export function startFolder(scope) {
  const value = read(scope, 'start');
  return typeof value === 'string' ? value : '';
}

export function setStartFolder(scope, path) {
  return write(scope, 'start', path);
}
