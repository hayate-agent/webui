// Pure logic of the "due tasks" settings form (backend: GET/PUT /api/workspace/work-items/due, operator only).
// The backend merges a patch over the stored settings and validates it, so the form only has to shape the patch.
export const DUE_ROUTE = '/api/workspace/work-items/due';
export const PERMISSIONS = [['full', 'full – agent executes the task'], ['notify', 'notify – agent only reports it'], ['ignore', 'ignore – nothing happens']];
export const MODES = [['invisible', 'invisible – no chat is shown'], ['visible', 'visible – a chat per task']];

/** One entry per line (commas also separate); trimmed, empty lines dropped, duplicates removed. */
export const toList = text => [...new Set(String(text ?? '').split(/[\r\n,]+/).map(value => value.trim()).filter(Boolean))];
export const fromList = list => (Array.isArray(list) ? list : []).join('\n');

/**
 * Form values -> patch. `groups` is always sent whole (the backend replaces arrays, it does not merge them),
 * `self` is never sent so it stays untouched. An empty timezone/principal is left out: the backend cannot
 * clear a stored value through a patch, and an empty string would be rejected there.
 */
export function duePatch(values) {
  const patch = {
    enabled: values.enabled === true,
    mode: values.mode,
    time: String(values.time ?? '').trim(),
    pollSeconds: Number(values.pollSeconds),
    defaultGroup: values.defaultGroup,
    allow: toList(values.allow),
    deny: toList(values.deny),
    groups: (values.groups ?? []).map(group => ({
      id: String(group.id ?? '').trim(),
      ...(group.label ? { label: String(group.label).trim() } : {}),
      permission: group.permission,
      authors: toList(group.authors),
    })),
  };
  const timezone = String(values.timezone ?? '').trim(); if (timezone) patch.timezone = timezone;
  const principal = String(values.principal ?? '').trim(); if (principal) patch.principal = principal;
  return patch;
}

/**
 * Friendly message for the statuses the backend uses for this route. A 409 has two different causes that the
 * backend tells apart by its text: the service is not registered at all on THIS dashboard (e.g. the shared
 * dashboard, where work-items runs on the agents), or it is registered but predates the due settings.
 */
export function dueError(error) {
  const text = String(error?.message ?? '');
  if (error?.status === 409) {
    if (/^Install backend plugin work-items\b/.test(text)) return 'Dieses Dashboard hat keinen Work-Items-Dienst (Backend-Plugin „work-items“ ist hier nicht geladen). Die Einstellungen gibt es nur auf einem Dashboard, auf dem das Plugin läuft – beim zentralen Dashboard liegt es auf den Agenten.';
    if (/^Update the work-items plugin\b/.test(text)) return 'Das Work-Items-Plugin ist installiert, aber zu alt: es kennt die Einstellungen für fällige Aufgaben noch nicht. Bitte das Plugin aktualisieren.';
    return `Die Einstellungen sind hier nicht verfügbar: ${text || 'Konflikt (409)'}`;
  }
  if (error?.status === 401) return 'Nur für angemeldete Operatoren.';
  return error?.message || 'Die Einstellungen sind nicht verfügbar.';
}
