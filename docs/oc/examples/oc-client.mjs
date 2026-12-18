// Server-side only (Node 18+). Never run this in browser code: it holds the integration secret.
import crypto from 'node:crypto';

export async function signedFetch({ baseUrl, secret, method, path, payload }) {
  const body = payload === undefined ? '' : JSON.stringify(payload); // sign exactly what you send
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = crypto.randomBytes(16).toString('hex'); // single use
  const signature = 'sha256=' + crypto.createHmac('sha256', secret)
    .update(`${timestamp}.${nonce}.${method}.${path}.${body}`).digest('hex');
  const res = await fetch(baseUrl + path, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-OC-Timestamp': timestamp, 'X-OC-Nonce': nonce, 'X-OC-Signature': signature },
    body: body || undefined
  });
  return { status: res.status, data: await res.json() };
}

export const createSession = (cfg, session) =>
  signedFetch({ ...cfg, method: 'POST', path: '/api/v1/oc/sessions', payload: session });

export const getSession = (cfg, purchaseId) =>
  signedFetch({ ...cfg, method: 'GET', path: `/api/v1/oc/sessions/${encodeURIComponent(purchaseId)}` });
