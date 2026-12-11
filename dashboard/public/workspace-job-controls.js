// The Agents panel uses the same card/details interaction for jobs and runs.
// Commands use the authenticated chat transport; an accepted send is not a job receipt.
export function jobOutcome(action, args, before, current, previousIds = new Set()) {
  const state = current?.jobState;
  if (!before) return current && !previousIds.has(current.id) && current.goal === args.value.replace(/\s+/g, ' ').trim().slice(0, 300)
    && ['scheduled', 'queued', 'running', 'waiting', 'finished'].includes(state) ? `A matching new job is visible: ${state}.` : undefined;
  if (!current) return undefined;
  if (action === 'pause' && state === 'paused') return 'Job paused.';
  if (action === 'stop' && state === 'ended') return 'Job ended.';
  if (action === 'start' && ['queued', 'running', 'waiting', 'finished'].includes(state) && state !== before.jobState) return `Job state: ${state}.`;
  if (action === 'resume' && ['scheduled', 'queued', 'running', 'waiting', 'finished', 'held'].includes(state) && before.jobState === 'paused') return `Job resumed: ${state}.`;
  if (action === 'answer' && before.questions?.some(q => q.id === args.questionId) && !current.questions?.some(q => q.id === args.questionId)) return 'Question no longer open. Check the chat for the answer receipt.';
}

export function renderJobControls(root, job, send) {
  const node = (tag, text) => { const element = document.createElement(tag); if (text) element.textContent = text; return element; };
  const section = node('section'); section.className = 'workspace-job-controls';
  const form = node('form');
  const status = node('p'); status.setAttribute('role', 'status');
  let pending = false;
  async function submit(action, args = {}) {
    if (pending) return;
    pending = true;
    const inputs = [...section.querySelectorAll('button, input, textarea')];
    inputs.forEach(input => { input.disabled = true; });
    status.textContent = 'Waiting for the job state to change…';
    try { status.textContent = await send(action, args); }
    catch (error) { status.textContent = error instanceof Error ? error.message : 'Job command could not be sent.'; }
    finally { pending = false; inputs.forEach(input => { input.disabled = false; }); }
  }
  const field = (label, input) => { const wrap = node('label', label); wrap.append(input); return wrap; };
  const button = (label, click) => { const control = node('button', label); control.type = click ? 'button' : 'submit'; if (click) control.onclick = click; return control; };
  if (!job) {
    const task = node('textarea'); task.required = true; task.maxLength = 4000;
    const delay = node('input'); delay.type = 'number'; delay.required = true; delay.min = '0'; delay.max = '43200'; delay.step = '1'; delay.value = '0';
    form.append(field('Task', task), field('Start after (minutes)', delay), button('Schedule job'));
    form.onsubmit = event => { event.preventDefault(); void submit('schedule', { minutes: delay.valueAsNumber, value: task.value }); };
    section.append(form);
  } else {
    const state = job.jobState;
    const edit = state === 'scheduled' || state === 'paused' || state === 'waiting' || state === 'held' || !state;
    const actions = node('div'); actions.className = 'work-card-actions';
    if (state === 'scheduled' || state === 'held' || !state) actions.append(button('Start now', () => void submit('start')));
    if (state === 'scheduled' || state === 'waiting' || state === 'held' || !state) actions.append(button('Pause', () => void submit('pause')));
    if (state === 'paused' || !state) actions.append(button('Resume', () => void submit('resume')));
    actions.append(button('End job', () => void submit('stop')));
    section.append(actions);
    if (edit) {
      const task = node('textarea'); task.required = true; task.maxLength = 4000;
      form.append(field('Updated instructions', task), button('Save instructions'));
      form.onsubmit = event => { event.preventDefault(); void submit('steer', { value: task.value }); };
      section.append(form);
    }
    for (const question of job.questions ?? []) {
      const answerForm = node('form'), answer = node('textarea'); answer.required = true; answer.maxLength = 8000;
      answerForm.append(field(question.text, answer), button('Answer'));
      answerForm.onsubmit = event => { event.preventDefault(); void submit('answer', { questionId: question.id, value: answer.value }); };
      section.append(answerForm);
    }
  }
  section.append(status); root.append(section);
}
