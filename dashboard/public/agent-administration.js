// Agent administration is loaded only when the operator opens it.
  export async function renderAgentAdministration({ revision, isCurrent, notice, body, node, button, request, capabilities, outboundInvitation, registrationForm, outboundEnrollment, confirmAction, refreshAgents, agentsDialog, connectionChecks, openChats, peerRequest, formDialog, field, forgetAgent, dialog }) {
    const [registry, relay, localLink, workItems] = await Promise.allSettled([
      request('/api/workspace/agents'),
      capabilities['agent-link-relay'] === 1 ? request('/api/workspace/agent-relay') : null,
      capabilities['agent-link-outbound'] === 1 ? request('/api/workspace/agent-outbound') : null,
      request('/api/work-items/v1/status'),
    ]);
    if (!isCurrent()) return;
    if (registry.status === 'rejected') {
      const error = node('p', 'Could not load registered agents.'); error.setAttribute('role', 'alert');
      body.replaceChildren(error, button('Retry', agentsDialog)); return;
    }
    const data = registry.value, incoming = relay.value, outbound = localLink.value;
    const pendingAgents = incoming?.agents.filter(agent => !agent.approved && !agent.revoked) ?? [];
    const workItemsById = new Map((workItems.value?.agents ?? []).map(agent => [agent.id, agent]));
    const content = node('section', undefined, 'agent-management');
    const controls = node('div', undefined, 'agent-actions');
    const direct = { ...data, adapters: data.adapters.filter(adapter => adapter !== 'hayate-wss') };
    if (incoming && data.adapters.includes('hayate-wss')) controls.append(button('Invite outbound agent', () => outboundInvitation(revision, incoming.agentTypes)));
    if (direct.adapters.length) controls.append(button('Register an agent', () => registrationForm(direct)));
    controls.append(button('Refresh incoming connections', agentsDialog));
    content.append(node('p', 'Invite an agent to connect to this dashboard, or register its HTTPS endpoint directly. Use one connection per agent.'), controls);
    if (relay.status === 'rejected') content.append(node('p', 'Incoming connections could not be loaded. Refresh to retry.'));
    if (localLink.status === 'rejected') content.append(node('p', 'This agent’s outbound status could not be loaded. Refresh to retry.'));
    if (outbound) {
      const local = node('article', undefined, 'agent-card'); local.setAttribute('aria-label', 'This agent outbound connection');
      local.append(node('h3', 'This agent → central dashboard'), node('p', outbound.endpoint ?? 'No outbound connection configured'), node('p', outbound.revoked ? 'Authorization revoked' : outbound.connected ? 'WSS connected; central approval is required for work' : 'Disconnected'));
      if (!outbound.id) local.append(button('Connect this agent outbound', () => outboundEnrollment(revision)));
      else local.append(button('Disconnect outbound link', async () => { if (!await confirmAction({ title: 'Disconnect outbound link', message: 'Revoke this outbound connection? Accepted work is not cancelled.', confirmLabel: 'Disconnect', destructive: true })) return; await request('/api/workspace/agent-outbound', { action: 'disconnect' }); if (isCurrent()) await agentsDialog(); }));
      content.append(local);
    }
    if (incoming) content.append(node('h2', `Awaiting approval (${pendingAgents.length})`));
    if (incoming && !pendingAgents.length) content.append(node('p', 'No incoming connections to approve.'));
    for (const pending of pendingAgents) {
      const card = node('article', undefined, 'agent-card'); card.setAttribute('aria-label', `Incoming agent ${pending.name}`);
      card.append(node('h3', pending.name), node('p', `Target identity: ${pending.remoteAgent}`), node('p', `Permissions: ${pending.capabilities.join(', ')}`), node('p', pending.connected ? 'Connected · awaiting your approval' : 'Disconnected · not registered'));
      const actions = node('div', undefined, 'agent-actions');
      const decide = approve => async () => {
        if (!approve && !await confirmAction({ title: 'Reject connection', message: `Reject the incoming connection from ${pending.name}?`, confirmLabel: 'Reject', destructive: true })) return;
        if (actions.querySelector('button:disabled')) return;
        for (const control of actions.querySelectorAll('button')) control.disabled = true;
        try {
          const registered = await request(`/api/workspace/agent-relay/${pending.id}/${approve ? 'accept' : 'reject'}`, {});
          if (approve) {
            await refreshAgents();
            // Agent registration succeeds independently; older/offline agents can be set up from their card.
            if (registered?.id) void request(`/api/work-items/v1/agents/${registered.id}/connect`, {}).catch(() => {});
          }
          if (isCurrent()) await agentsDialog();
        } finally { for (const control of actions.querySelectorAll('button')) control.disabled = false; }
      };
      actions.append(button('Approve and register', decide(true)), button('Reject connection', decide(false))); card.append(actions);
      content.append(card);
    }
    content.append(node('h2', `Registered agents (${data.agents.length})`));
    if (!data.adapters.length) content.append(node('p', 'Install and configure an agent transport adapter on this instance before registering an agent.'));
    if (workItems.status === 'rejected' && data.agents.length) content.append(node('p', 'Work Items status is unavailable. Agent registration and connection checks still work.'));
    if (!data.agents.length) content.append(node('p', 'No remote agents registered yet.'));
    for (const agent of data.agents) {
      const card = node('article', undefined, 'agent-card'); card.setAttribute('aria-label', `Registered agent ${agent.name}`);
      const title = node('h3', agent.name); if (/^#[a-f0-9]{6}$/i.test(agent.color ?? '')) title.style.borderLeft = `4px solid ${agent.color}`;
      const check = connectionChecks.get(agent.id) ?? agent.connection;
      const live = incoming?.agents.find(link => agent.adapter === 'hayate-wss' && agent.endpoint.endsWith(`/agents/${link.id}`));
      const status = agent.authorizationRevoked ? 'Target access revoked · local cleanup pending' : live ? live.connected ? 'Connected now' : 'Offline now' : check ? `${check.status}${check.checkedAt ? ' · checked ' + new Date(check.checkedAt).toLocaleString() : ''}` : 'Not checked yet';
      const details = node('details'); details.append(node('summary', 'Connection details'), node('p', agent.endpoint), node('p', `Identity: ${agent.remoteAgent} · Transport: ${agent.adapter}`), node('p', `Permissions: ${agent.capabilities.join(', ') || 'None'}`));
      card.append(title, node('p', status), details);
      const actions = node('div', undefined, 'agent-actions');
      const work = workItemsById.get(agent.id);
      if (work && !agent.authorizationRevoked) {
        const state = node('p', work.connected ? 'Work Items: connected' : 'Work Items: not connected'); state.setAttribute('role', 'status');
        card.append(state);
        if (!work.connected) {
          if (work.push) actions.append(button('Connect Work Items', async event => {
            const trigger = event.currentTarget ?? event.target; trigger.disabled = true; state.textContent = 'Connecting Work Items…';
            try {
              const result = await request(`/api/work-items/v1/agents/${agent.id}/connect`, {});
              if (result?.connected !== true) throw Error('Setup not confirmed');
              state.textContent = 'Work Items: connected'; trigger.remove();
            } catch { state.textContent = 'Work Items setup was not confirmed. Retry when the agent is online, or create a setup prompt.'; trigger.disabled = false; }
          }));
          actions.append(button('Create Work Items setup prompt', () => workItemsPrompt(agent)));
        }
      }
      if (agent.capabilities.includes('streams')) actions.append(button('Open chats', () => openChats(agent.id)));
      actions.append(button('Check connection', async event => {
        const trigger = event.target; trigger.disabled = true;
        try {
          let result;
          if (data.features?.includes('connection-check')) result = await request(`/api/workspace/agents/${agent.id}/check`, {});
          else {
            const capability = ['activity', 'streams', 'projects'].find(value => agent.capabilities.includes(value));
            result = { status: 'unsupported', checkedAt: Date.now() };
            if (capability) { try { await peerRequest(agent.id, capability, { action: 'list' }); result.status = 'connected'; } catch { result.status = 'unavailable'; } }
          }
          connectionChecks.set(agent.id, result); if (isCurrent()) await agentsDialog();
        } finally { trigger.disabled = false; }
      }));
      if (data.features?.includes('agent-presentation')) actions.append(button('Edit name and color', () => formDialog('Agent settings', (form, d) => {
        const name = field(form, 'Agent name', agent.name); name.required = true; name.maxLength = 160;
        const selectedColor = field(form, 'Optional color (#rrggbb)', agent.color ?? ''); selectedColor.pattern = '#[a-fA-F0-9]{6}';
        return async () => { await request(`/api/workspace/agents/${agent.id}`, { name: name.value, color: selectedColor.value || null }); d.close(); await refreshAgents(); if (isCurrent()) await agentsDialog(); };
      })));
      actions.append(button('Remove agent', async event => {
        if (!await confirmAction({ title: 'Remove agent', message: `Remove ${agent.name}? Target authorization must be revoked before the registration is removed. This does not stop its running work or delete its history.`, confirmLabel: 'Remove agent', destructive: true })) return;
        const trigger = event.target; trigger.disabled = true;
        try {
          await request(`/api/workspace/agents/${agent.id}`, {}, 'DELETE');
          forgetAgent(agent.id);
          await refreshAgents(); if (isCurrent()) await agentsDialog();
        } catch { notice('Removal was not confirmed. The registration is retained; restore connectivity and retry.'); }
        finally { trigger.disabled = false; }
      }));
      card.append(actions); content.append(card);
    }
    body.replaceChildren(content);

  async function workItemsPrompt(agent) {
    const { code, prompt, expiresAt } = await request(`/api/work-items/v1/agents/${agent.id}/enrollment`, {});
    if (!isCurrent()) return;
    if (typeof code !== 'string' || typeof prompt !== 'string' || !Number.isFinite(expiresAt)) throw Error('Could not generate the Work Items invitation.');
    dialog('Work Items setup', d => {
      d.append(node('p', `Paste the setup prompt into ${agent.name}. The code can be used once and expires at ${new Date(expiresAt).toLocaleTimeString()}.`));
      const promptField = node('textarea', undefined, 'enroll-prompt'); promptField.readOnly = true; promptField.rows = 7; promptField.value = prompt; promptField.setAttribute('aria-label', 'Work Items setup prompt');
      const codeField = node('input'); codeField.type = 'password'; codeField.value = code; codeField.readOnly = true; codeField.setAttribute('aria-label', 'Work Items enrollment code');
      const status = node('p'); status.setAttribute('role', 'status');
      const copy = async (value, label) => {
        if (Date.now() >= expiresAt) { status.textContent = 'This code has expired. Close this dialog and generate a new prompt.'; return; }
        try { await navigator.clipboard.writeText(value); status.textContent = `${label} copied.`; }
        catch { status.textContent = 'Clipboard unavailable. Select and copy the text manually.'; (label === 'Prompt' ? promptField : codeField).select(); }
      };
      const actions = node('div', undefined, 'agent-actions');
      actions.append(button('Copy prompt', () => copy(prompt, 'Prompt')), button('Show code', e => {
        codeField.type = codeField.type === 'password' ? 'text' : 'password'; e.target.textContent = codeField.type === 'text' ? 'Hide code' : 'Show code';
      }), button('Copy code', () => copy(code, 'Code')));
      d.append(promptField, codeField, actions, status);
    });
  }
  }
