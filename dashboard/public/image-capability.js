// New drafts have no stream ID; the target validates capability when uploading.
// Existing streams must continue to respect their own advertised capabilities.
export function supportsImageDraft({ remoteSelection, browsingAgent, streamId, state, agentSnapshots }) {
  if (remoteSelection) return !!agentSnapshots.get(remoteSelection.agentId)?.streams?.find(stream => stream.id === remoteSelection.streamId)?.features?.includes('image-prompt-v1');
  if (browsingAgent || !streamId) return true;
  return !!state?.streams?.find(stream => stream.id === streamId)?.features?.includes('image-prompt-v1');
}
