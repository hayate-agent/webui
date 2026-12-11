// The command parser separates identifiers on whitespace and treats the remainder
// as text; it does not implement shell quoting. Reject ambiguous identifiers.
const id = value => {
  if (typeof value !== 'string' || !value || /\s/.test(value)) throw new Error('Invalid job or question ID');
  return value;
};
const text = value => {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Text is required');
  return value.trim();
};

export function canBackgroundJobs(agentId, capabilities, features) {
  return agentId === 'local' ? capabilities?.['local-background-jobs-v1'] === 1 || features?.includes('background-jobs-v1') === true : features?.includes('background-jobs-v1') === true;
}

export function backgroundJobCommand(action, { jobId, questionId, value, minutes } = {}) {
  if (action === 'schedule') {
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 43200) throw new Error('Use 0–43200 whole minutes');
    return `/jobs schedule ${minutes} ${text(value)}`;
  }
  if (action === 'run') return `/jobs run ${text(value)}`;
  if (action === 'answer') return `/jobs answer ${id(jobId)} ${id(questionId)} ${text(value)}`;
  if (action === 'steer') return `/jobs steer ${id(jobId)} ${text(value)}`;
  if (['start', 'pause', 'resume', 'stop'].includes(action)) return `/jobs ${action} ${id(jobId)}`;
  throw new Error('Unknown background job action');
}
