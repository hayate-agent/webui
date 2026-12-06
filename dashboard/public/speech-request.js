// Bound fetch and response-body reads independently of provider/proxy timeouts.
export async function speechRequest(route, data, options = {}) {
  const deadline = AbortSignal.timeout(route === '/transcriptions' ? 60000 : 15000);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  try {
    const response = await fetch('/api/webui/speech/v1' + route, { ...options, signal, ...(data === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hayate-WebUI': '1' }, body: JSON.stringify(data),
    }) });
    const body = await response.json().catch(error => { if (signal.aborted) throw error; return {}; });
    if (!response.ok) throw Error(body.error ?? `Speech input unavailable (HTTP ${response.status})`);
    return body;
  } catch (error) {
    if (deadline.aborted) throw Error('Transkription abgebrochen: Zeitlimit. Entwurf bleibt erhalten.');
    throw error;
  }
}
