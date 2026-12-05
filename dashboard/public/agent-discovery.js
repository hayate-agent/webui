// Independent discovery projection: a failed capability must not hide successful results.
export async function discoverAgent(request) {
  const [streams, projects] = await Promise.allSettled([
    request('streams', { action: 'list' }), request('projects', { action: 'list' })
  ]);
  return {
    ...(streams.status === 'fulfilled' ? streams.value : { streams: [] }),
    projects: projects.status === 'fulfilled' ? projects.value.projects ?? [] : [],
    unavailable: streams.status === 'rejected' && projects.status === 'rejected',
    incomplete: streams.status !== projects.status,
    streamsFailed: streams.status === 'rejected', projectsFailed: projects.status === 'rejected'
  };
}

// A stream list from a PI agent carries no `projects`. Keep what is known and never leave
// the lists undefined: the sidebar filters them.
export function mergeSnapshot(previous, snapshot) {
  return { ...previous, ...snapshot, projects: snapshot?.projects ?? previous?.projects ?? [], streams: snapshot?.streams ?? previous?.streams ?? [] };
}

// What an agent announced earlier is not forgotten because ONE answer was missing or empty (a loaded agent, a timeout): the features
// decide whether the Agents panel, the model picker or the Orders entry exist at all. A non-empty answer always wins.
export function keepKnown(previous, snapshot) {
  const features = Array.isArray(snapshot?.features) && snapshot.features.length ? snapshot.features : previous?.features ?? snapshot?.features;
  // A list that could not be read is not an empty list: the chats and projects known so far stay in the sidebar.
  const kept = { ...snapshot, ...(snapshot?.streamsFailed && previous?.streams ? { streams: previous.streams } : {}), ...(snapshot?.projectsFailed && previous?.projects ? { projects: previous.projects } : {}) };
  if (!kept.lifecycle && previous?.lifecycle) kept.lifecycle = previous.lifecycle;
  return features === undefined ? kept : { ...kept, features };
}

// A snapshot for an agent that did not answer: keep the lists and features known so far, mark it unavailable.
export function failedSnapshot(previous) {
  return { projects: previous?.projects ?? [], streams: previous?.streams ?? [], ...(previous?.features ? { features: previous.features } : {}), ...(previous?.lifecycle ? { lifecycle: previous.lifecycle } : {}), unavailable: true };
}
