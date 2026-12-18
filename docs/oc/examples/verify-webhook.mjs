// Receiver side, on the officialcreations.online BACKEND. Use the RAW request body, not re-serialised JSON.
import crypto from 'node:crypto';

const TOLERANCE_SECONDS = 300;

/** @returns {{ok:true,event:object}|{ok:false,reason:string}} */
export function verifyWebhook({ rawBody, headers, secret, now = Date.now() }) {
  const timestamp = String(headers['x-oc-timestamp'] || '');
  const signature = String(headers['x-oc-signature'] || '');
  if (!/^\d{10}$/.test(timestamp) || !signature) return { ok: false, reason: 'missing headers' };
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  const a = Buffer.from(signature), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'bad signature' };
  if (Math.abs(Math.floor(now / 1000) - Number(timestamp)) > TOLERANCE_SECONDS) return { ok: false, reason: 'stale timestamp' };
  return { ok: true, event: JSON.parse(rawBody) };
}
// After verifying: (1) store event.eventId in a UNIQUE column and ignore repeats, (2) load YOUR purchase by
// event.purchaseId and require amountPaise/currency to match what YOU authorised, (3) only if
// paymentStatus === 'CONFIRMED' && verificationStatus === 'RECONCILED' mark it paid. Reply 2xx quickly.
