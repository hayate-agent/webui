/** Canonical version of the WebUI bundle: `<package.json version>+<short revision>`.
 * Git history depth is diagnostic metadata, never part of build identity: a source
 * archive, shallow checkout and full checkout at the same revision have the same label. Inputs, in order: HAYATE_WEBUI_REVISION/HAYATE_WEBUI_COMMITS (image builds
 * from a git-less archive), then the local git checkout, else an explicit `unknown`. */
export function webuiVersion({ git, pkg, env = {}, archived = '', notes }) {
  const base = /^\d+\.\d+\.\d+$/.test(pkg?.version ?? '') ? pkg.version : '0.0.0';
  let revision = /^[a-f0-9]{40}$/.test(env.HAYATE_WEBUI_REVISION ?? '') ? env.HAYATE_WEBUI_REVISION : undefined;
  let commits = /^[1-9]\d{0,8}$/.test(env.HAYATE_WEBUI_COMMITS ?? '') ? Number(env.HAYATE_WEBUI_COMMITS) : undefined;
  // `git archive` expands $Format:%H$ in scripts/revision.txt: a git-less build still knows its commit.
  if (revision === undefined && /^[a-f0-9]{40}$/.test(archived.trim())) revision = archived.trim();
  try {
    revision ??= git('rev-parse', 'HEAD');
    if (commits === undefined && git('rev-parse', '--is-shallow-repository') === 'false') commits = Number(git('rev-list', '--count', 'HEAD'));
  } catch { /* no git metadata: fall through to the explicit label */ }
  if (!/^[a-f0-9]{40}$/.test(revision ?? '')) return { version: `${base}+unknown`, revision: null, commits: null };
  const variant = /^[a-f0-9]{64}$/.test(env.HAYATE_WEBUI_VARIANT ?? '') ? env.HAYATE_WEBUI_VARIANT : undefined;
  const short = revision.slice(0, 7);
  const validNotes = notes?.schema === 1 && notes.component === 'webui' && notes.revision === revision && notes.variant === variant &&
    Array.isArray(notes.notes) && notes.notes.length > 0 && notes.notes.length <= 8 && notes.notes.every(line => typeof line === 'string' && line.trim() && line.length <= 220 && !/[\x00-\x1f\x7f]/.test(line));
  const from = validNotes && /^[a-f0-9]{40}$/.test(notes.fromRevision ?? '') ? { fromRevision: notes.fromRevision } : {};
  return { version: `${base}+${short}${variant ? '.' + variant.slice(0, 12) : ''}`, revision, ...(variant ? { variant } : {}), commits: Number.isSafeInteger(commits) && commits > 0 ? commits : null, ...(validNotes ? { notes: notes.notes, ...from } : {}) };
}
