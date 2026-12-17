// Sidebar identity depends on navigation metadata, not transcript/tool payloads.
// Streaming text can be megabytes; never stringify it merely to compare a tree.
export function sidebarState(source = {}) {
  return {
    agent: source.agent, unavailable: source.unavailable, incomplete: source.incomplete,
    features: source.features,
    projects: (source.projects ?? []).map(({ id, title, parentId, deleted, archived, importSource, settings, updatedAt }) => ({ id, title, parentId, deleted, archived, importSource, hasSettings: !!Object.keys(settings ?? {}).length, updatedAt })),
    streams: (source.streams ?? []).map(({ id, title, projectId, deleted, archived, unread, updatedAt, createdAt, command }) => ({ id, title, projectId, deleted, archived, unread, updatedAt, createdAt, command })),
  };
}
