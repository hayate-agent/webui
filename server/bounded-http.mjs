import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

const fail = (status, message) => Object.assign(Error(message), { status });

export async function readLimited(stream, max) {
  const chunks = []; let size = 0;
  for await (const chunk of stream) { size += chunk.length; if (size > max) throw fail(413, 'Audio or response exceeds the size limit'); chunks.push(chunk); }
  return Buffer.concat(chunks);
}

// Native requests allow pinning the checked DNS result; redirects are never followed.
export async function boundedRequest(url, { method = 'GET', headers = {}, body, signal, ca, servername, address, timeout = 10000, max = 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, { method, headers, ca, servername, signal,
      ...(address ? { lookup: (_host, _opts, done) => done(null, [{ address: address.address, family: address.family }]) } : {}) }, res => {
      readLimited(res, max).then(bytes => resolve({ status: res.statusCode, bytes }), reject);
    });
    const timer = setTimeout(() => req.destroy(fail(504, 'Speech request timed out')), timeout);
    req.once('close', () => clearTimeout(timer)); req.once('error', reject); req.end(body);
  });
}
