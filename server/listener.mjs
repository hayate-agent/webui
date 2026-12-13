export const canonical = value => {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw Error('Canonical origin required');
  return url;
};
export const loopback = host => ['127.0.0.1', '[::1]', 'localhost'].includes(host);

export function requireListenerTLS(publicURL, host, tls) {
  if (publicURL.protocol === 'https:' && !tls || publicURL.protocol === 'http:' && (!loopback(host) || !loopback(publicURL.hostname))) throw Error('Network dashboard requires TLS');
}
