/** Wires OC mode into the existing payment API. */
import crypto from 'node:crypto';
import { validateOutboundWebhookUrl } from '@youpi/common';
import { HttpServer } from '../server.js';
import { registerOcRoutes } from './routes.js';
import { registerOcAdminRoutes } from './admin-routes.js';
import { OcGmailAlerts, registerOcGmailRoutes } from './gmail-alerts.js';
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
  ['POST', new RegExp(`^/api/v1/oc/checkout/${ID}/payer$`)],
  ['GET', /^\/api\/v1\/admin\/oc\//],
  ['POST', /^\/api\/v1\/admin\/oc\//],
  ['POST', /^\/api\/v1\/admin\/statements\/import$/],
  ['GET', /^\/api\/v1\/admin\/upi-accounts$/],
  ['POST', /^\/api\/v1\/admin\/upi-accounts$/],
  ['POST', new RegExp(`^/api/v1/admin/upi-accounts/${ID}/activate$`)]
];
/** Only reachable when the operator turned on Gmail alert verification (OC_GMAIL_RECONCILE=auto). */
const GMAIL_ALLOWED = [
  ['POST', /^\/api\/v1\/oc\/gmail\/alerts$/],
  ['GET', /^\/api\/v1\/admin\/gmail\/credentials$/],
  ['POST', /^\/api\/v1\/admin\/gmail\/credentials$/]
];

export function ocRouteGuard(req, res, pathname) {
  if (ALLOWED.some(([method, pattern]) => method === req.method && pattern.test(pathname))) return false;
  if (process.env.OC_GMAIL_RECONCILE === 'auto'
      && GMAIL_ALLOWED.some(([method, pattern]) => method === req.method && pattern.test(pathname))) return false;
  HttpServer.json(res, 404, { error: 'Not found.' });
  return true;
}

function confirmedBy(ctx, sessionId) {
  const actions = ctx.db.query('SELECT action FROM audit_logs WHERE entity_id = ?', [sessionId]).map(row => row.action);
  if (actions.includes('OC_PAYMENT_APPROVED_MANUALLY')) return 'ADMIN_OVERRIDE';
  if (actions.includes('GMAIL_ALERT_RECONCILED')) return 'GMAIL_ALERT';
  return 'BANK_STATEMENT';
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
    // How the payment was verified, so the website can see an administrator's override for what it is.
    confirmedBy: payload.event === 'RECONCILED' ? confirmedBy(ctx, session.id) : null,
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

  const alerts = new OcGmailAlerts(ctx, config, store);
  registerOcRoutes(server, ctx, config, store, alerts);
  registerOcAdminRoutes(server, ctx, config, store, alerts);
  registerOcGmailRoutes(server, ctx, config, alerts);

  ctx.eventEmitter.on('PAYMENT.MANUAL_REVIEW', data => {
    void alertAdmin(config, `OC payment needs verification: purchase ${data.orderId} (${data.reason || 'review'}).`);
  });
  return store;
}
