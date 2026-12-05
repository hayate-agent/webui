/** Protocol-backed management UI. The owner/transport is an injected agent id,
 * never a local/remote condition; the workspace owns navigation and snapshots. */
export function createAgentManagement({ formDialog, field, peerRequest, snapshot, refresh, confirmAction, popup, hideProject, newChat, createProject, showSync }) {
  function settings(kind, object, agentId) {
    formDialog(`${kind} settings`, (form, d) => {
      const values = kind === 'global' ? snapshot(agentId)?.settings ?? {} : object?.settings ?? {};
      const model = field(form, 'Model reference (empty = inherit)', values.model ?? '');
      const thinking = field(form, 'Reasoning value supported by selected model (empty = inherit)', values.thinking ?? '');
      const instructions = field(form, 'Instructions', values.instructions ?? '');
      return async () => {
        const settings = Object.fromEntries(Object.entries({ model: model.value, thinking: thinking.value, instructions: instructions.value }).filter(([, value]) => value));
        await peerRequest(agentId, kind === 'stream' ? 'streams' : 'projects', kind === 'global'
          ? { action: 'settings', settings }
          : kind === 'project' ? { action: 'update', projectId: object.id, patch: { settings } }
          : { action: 'settings', streamId: object.id, settings });
        d.close(); await refresh(agentId);
      };
    });
  }
  function projectMenu(project, event, agentId, source) {
    const update = async patch => { await peerRequest(agentId, 'projects', { action: 'update', projectId: project.id, patch }); await refresh(agentId); };
    const items = [];
    if (source.features?.includes('project-manage-v1')) items.push(
      ['Settings', () => settings('project', project, agentId)],
      ['Rename project', () => formDialog('Rename project', (form, d) => {
        const name = field(form, 'Project name', project.title); name.required = true;
        return async () => { await update({ title: name.value.trim() }); d.close(); };
      })],
      ['New chat', () => newChat(agentId, project.id)],
      ...(source.features.includes('project-create-v1') ? [['New subproject', () => createProject(agentId, project.id)]] : []),
      ['Archive', () => update({ archived: true })],
      ['Delete (recoverable)', async () => { if (await confirmAction({ title: 'Delete project', message: 'Hide this project without deleting history?', confirmLabel: 'Delete', destructive: true })) await update({ deleted: true }); }],
    );
    if (source.features?.includes('project-sync-v1')) items.push(['Share settings with agents', async () => {
      const answer = await peerRequest(agentId, 'projects', { action: 'sync', projectId: project.id }); showSync(answer.results);
    }]);
    items.push(['Hide project from sidebar', () => hideProject(agentId, project.id)]);
    popup(event, items);
  }
  return { settings, projectMenu };
}
