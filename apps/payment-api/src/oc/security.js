/** Request signing for the main website, and signed expiring checkout links for customers. */
import crypto from 'node:crypto';
import { safeEqual } from '@youpi/common';

export const SIGNATURE_WINDOW_SECONDS = 300;
const hmac = (secret, text) => crypto.createHmac('sha256', secret).update(text).digest('hex');

/** String the main website signs: timestamp.nonce.METHOD.path.rawBody */
export function requestSignature(secret, { timestamp, nonce, method, path, body = '' }) {
  return `sha256=${hmac(secret, `${timestamp}.${nonce}.${method.toUpperCase()}.${path}.${body}`)}`;
}

/**
 * Verifies signature, freshness and single use of the nonce.
 * @returns {{ ok: true } | { ok: false, status: number, code: string }}
 */
export function verifySignedRequest({ req, path, body, secret, store, now = Date.now() }) {
  const timestamp = String(req.headers['x-oc-timestamp'] || '');
  const nonce = String(req.headers['x-oc-nonce'] || '');
  const signature = String(req.headers['x-oc-signature'] || '');
  if (!/^\d{10}$/.test(timestamp) || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce) || !signature) {
    return { ok: false, status: 401, code: 'SIGNATURE_REQUIRED' };
  }
  const expected = requestSignature(secret, { timestamp, nonce, method: req.method, path, body });
  if (!safeEqual(signature, expected)) return { ok: false, status: 401, code: 'INVALID_SIGNATURE' };
  if (Math.abs(Math.floor(now / 1000) - Number(timestamp)) > SIGNATURE_WINDOW_SECONDS) {
    return { ok: false, status: 401, code: 'STALE_TIMESTAMP' };
  }
  // Persisted, so a captured request cannot be replayed after a restart either.
  if (!store.useNonce(nonce, now + SIGNATURE_WINDOW_SECONDS * 2000, now)) {
    return { ok: false, status: 409, code: 'REPLAYED_REQUEST' };
  }
  return { ok: true };
}

export function createCheckoutToken(secret, sessionId, expiresAtMs) {
  const exp = Math.floor(expiresAtMs / 1000);
  return `${exp}.${hmac(secret, `checkout.${sessionId}.${exp}`)}`;
}

export function verifyCheckoutToken(secret, sessionId, token, now = Date.now()) {
  const match = /^(\d{10})\.([a-f0-9]{64})$/.exec(String(token || ''));
  if (!match) return false;
  if (!safeEqual(match[2], hmac(secret, `checkout.${sessionId}.${match[1]}`))) return false;
  return Number(match[1]) * 1000 > now;
}
