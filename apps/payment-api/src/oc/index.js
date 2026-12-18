/** Wires OC mode into the existing payment API. */
import crypto from 'node:crypto';
import { validateOutboundWebhookUrl } from '@youpi/common';
import { HttpServer } from '../server.js';
import { registerOcRoutes } from './routes.js';
import { registerOcAdminRoutes } from './admin-routes.js';
import { OcStore } from './store.js';
import { integrationStatus, phaseOf, verificationStatus } from './view.js';

export { loadOcConfig, isOcMode } from './config.js';

const ID = '[^/]+';
/** Everything else (OTP login, COD, counter payments, observers, simulators...) is unreachable. */
const ALLOWED = [
  ['GET', /^\/health$/],
  ['GET', /^\/api\/v1\/health$/],
  ['POST', /^\/api\/v1\/oc\/sessions$/],
  ['GET', new RegExp(`^/api/v1/oc/sessions/${ID}$`)],
  ['GET', new RegExp(`^/api/v1/oc/checkout/${ID}$`)],
  ['POST', new RegExp(`^/api/v1/oc/checkout/${ID}/reference$`)],
  ['GET', /^\/api\/v1\/admin\/oc\//],
  ['POST', /^\/api\/v1\/admin\/oc\//],
  ['POST', /^\/api\/v1\/admin\/statements\/import$/],
  ['GET', /^\/api\/v1\/admin\/upi-accounts$/],
  ['POST', /^\/api\/v1\/admin\/upi-accounts$/],
  ['POST', new RegExp(`^/api/v1/admin/upi-accounts/${ID}/activate$`)]
];

export function ocRouteGuard(req, res, pathname) {
  if (ALLOWED.some(([method, pattern]) => method === req.method && pattern.test(pathname))) return false;
  HttpServer.json(res, 404, { error: 'Not found.' });
  return true;
}

/** Added to every webhook so the OC backend gets a stable, minimal contract. */
export function ocWebhookPayload(ctx, config, payload) {
  const session = ctx.sessionRepo.findById(payload.paymentId);
  if (!session) return payload;
  const status = payload.event === 'RECONCILED' ? 'CONFIRMED'
    : payload.event === 'MANUAL_REVIEW' ? integrationStatus(phaseOf(session, config))
      : payload.event === 'FAILED' ? 'FAILED' : 'EXPIRED';
  return {
    eventId: payload.deliveryId,
    ...payload,
    purchaseId: payload.orderId,
    gatewayPaymentId: payload.paymentId,
    paymentStatus: status,
    verificationStatus: payload.event === 'RECONCILED' ? 'RECONCILED' : verificationStatus(null),
    paymentReference: payload.utr || null,
    metadata: { category: session.metadata.category, service: session.metadata.service }
  };
}

/** Signed per attempt, so the receiver can enforce a freshness window even on retries. */
export function ocWebhookHeaders(body, secret, now = Date.now()) {
  const timestamp = String(Math.floor(now / 1000));
  return {
    'X-OC-Timestamp': timestamp,
    'X-OC-Signature': `sha256=${crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`
  };
}

async function alertAdmin(config, message) {
  if (!config.alertWebhookUrl) return;
  const check = validateOutboundWebhookUrl(config.alertWebhookUrl);
  if (!check.valid) return;
  try {
    await fetch(check.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: message, content: message }),
      redirect: 'manual',
      signal: AbortSignal.timeout(5000)
    });
  } catch {
    console.warn('[oc] Admin alert could not be delivered.');
  }
}

export function setupOc(server, ctx, config) {
  const store = new OcStore(ctx.db);
  const merchant = ctx.merchantRepo.update(ctx.defaultMerchant.id, {
    businessName: 'Official Creations',
    contactEmail: config.supportEmail || ctx.defaultMerchant.contactEmail,
    webhookUrl: config.webhookUrl,
    webhookSecret: config.webhookSecret,
    // Never let the webhook secret double as a merchant API key.
    apiKey: crypto.randomBytes(32).toString('hex')
  });
  ctx.defaultMerchant = merchant;

  registerOcRoutes(server, ctx, config, store);
  registerOcAdminRoutes(server, ctx, config, store);

  ctx.eventEmitter.on('PAYMENT.MANUAL_REVIEW', data => {
    void alertAdmin(config, `OC payment needs verification: purchase ${data.orderId} (${data.reason || 'review'}).`);
  });
  return store;
}
