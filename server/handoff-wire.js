import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const PEER_ROUTE = '/api/handoff/peer';
export const PROTOCOL = 1;
export const TOKEN = /^[a-f0-9]{64}$/;
const AUTH = /^Handoff ([a-f0-9]{64})\.([a-f0-9]{32})\.([a-f0-9]{64})$/;

export function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

export function endpoint(value) {
  let url;
  try { if (typeof value === 'string') url = new URL(value); } catch { /* Report the address format below. */ }
  if (!url) fail('Enter a loopback or Tailscale HTTPS address.');
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && url.protocol === 'http:' && Boolean(url.port);
  const tailnet = url.protocol === 'https:' && url.hostname.endsWith('.ts.net');
  if ((!loopback && !tailnet) || url.username || url.password || url.search || url.hash ||
    (url.pathname !== '/' && url.pathname !== PEER_ROUTE)) fail('Enter a loopback or Tailscale HTTPS address.');
  return url.origin + PEER_ROUTE;
}

export function advertisedEndpoint(value) {
  try { return endpoint(value); } catch { return ''; }
}

export function standaloneHandoffEndpoint(verifiedOrigin) {
  const address = advertisedEndpoint(verifiedOrigin);
  return address.startsWith('https:') ? address : '';
}

export const sameToken = (a, b) => typeof a === 'string' && typeof b === 'string' && TOKEN.test(a) && TOKEN.test(b) &&
  timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
export const peerAuthorization = value => AUTH.test(value || '') || /^Bearer [a-f0-9]{64}$/.test(value || '');
export const signedAuthorization = value => AUTH.test(value);

function mac(token, domain, nonce, body) {
  return createHmac('sha256', Buffer.from(token, 'hex'))
    .update(JSON.stringify(['app-ai/handoff/v1', domain, nonce, body])).digest('hex');
}

export function signRequest(token, body) {
  const nonce = randomBytes(16).toString('hex');
  return { nonce, authorization: 'Handoff ' + mac(token, 'key-id', '', '') + '.' + nonce + '.' + mac(token, 'request', nonce, body) };
}

export const permitsToken = (token, authorization) => {
  if (typeof token !== 'string' || !TOKEN.test(token)) return false;
  const [, keyId] = AUTH.exec(authorization) || [];
  return sameToken(keyId, keyId && mac(token, 'key-id', '', '')) ||
    sameToken(authorization.replace(/^Bearer /, ''), token);
};

export function verifiedNonce(token, authorization, body) {
  const [, , nonce, proof] = AUTH.exec(authorization) || [];
  return nonce && TOKEN.test(token || '') && sameToken(proof, mac(token, 'request', nonce, body)) ? nonce : '';
}

export const signResponse = (token, nonce, result) => ({ ...result, proof: mac(token, 'response', nonce, result) });
export function verifiedResponse(token, nonce, result) {
  const { proof, ...body } = result ?? {};
  return sameToken(proof, mac(token, 'response', nonce, body));
}
