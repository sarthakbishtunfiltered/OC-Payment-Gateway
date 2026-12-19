/** Server-to-server session API for officialcreations.online, and the customer checkout API. */
import crypto from 'node:crypto';
import { PaymentMethod, PaymentStatus, buildUpiUri } from '@youpi/common';
import { generateQrSvg } from '@youpi/core';
import { HttpServer } from '../server.js';
import { createCheckoutToken, verifyCheckoutToken, verifySignedRequest } from './security.js';
import { VPA, phaseOf, payDeadline, integrationStatus, paymentCode, verificationStatus } from './view.js';

const PLACEHOLDER_VPA = 'merchant@upi';

export class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}
const fail = (res, error) => HttpServer.json(res, error.status, { error: error.message, code: error.code, ...error.extra });

export function readRawBody(req, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
    });
    req.on('end', () => (size > limit
      ? reject(new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large.'))
      : resolve(Buffer.concat(chunks).toString('utf8'))));
    req.on('error', reject);
  });
}

function text(value, field, max, { required = true } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new ApiError(400, 'INVALID_FIELD', `${field} is required.`);
    return null;
  }
  // eslint-disable-next-line no-control-regex
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new ApiError(400, 'INVALID_FIELD', `${field} must be plain text of at most ${max} characters.`);
  }
  return value.trim();
}

/** Validates the request against server-side prices. The caller's amount is only ever compared. */
export function validatePurchase(body, { config, store }) {
  const purchaseId = text(body.purchaseId, 'purchaseId', 40);
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{3,39}$/.test(purchaseId)) {
    throw new ApiError(400, 'INVALID_PURCHASE_ID', 'purchaseId must be 4-40 letters, digits, "-" or "_".');
  }
  if (body.currency !== 'INR') throw new ApiError(400, 'INVALID_CURRENCY', 'currency must be "INR".');
  if (!Number.isSafeInteger(body.amountPaise) || body.amountPaise <= 0 || body.amountPaise > config.maxAmountPaise) {
    throw new ApiError(400, 'INVALID_AMOUNT', 'amountPaise must be a positive whole number within the limit.');
  }
  const category = text(body.category, 'category', 60);
  const entry = Object.hasOwn(config.catalog.categories, category) ? config.catalog.categories[category] : null;
  if (!entry) throw new ApiError(400, 'UNKNOWN_CATEGORY', 'category is not in the price catalog.');
  const service = text(body.service, 'service', 120);
  if (/\bfree\b.*\bconsult|\bconsultation\b/i.test(service)) {
    throw new ApiError(400, 'CONSULTATION_NOT_PAYABLE', 'Consultations are free and cannot be charged.');
  }

  const quoteId = text(body.quoteId, 'quoteId', 60, { required: false });
  if (quoteId) {
    const quote = store.quote(quoteId);
    if (!quote || quote.purchase_id !== purchaseId || quote.category !== category
        || !['APPROVED', 'CONVERTED'].includes(quote.status || 'APPROVED') || Date.parse(quote.expires_at) <= Date.now()) {
      throw new ApiError(400, 'INVALID_QUOTE', 'quoteId is unknown, expired, or for a different purchase.');
    }
    if (quote.amount_paise !== body.amountPaise) {
      throw new ApiError(422, 'AMOUNT_MISMATCH', 'amountPaise does not match the approved quotation.');
    }
  } else if (entry.amountPaise !== body.amountPaise) {
    throw new ApiError(422, 'AMOUNT_MISMATCH', 'amountPaise does not match the configured price.');
  }

  const customer = body.customer || {};
  const email = text(customer.email, 'customer.email', 120).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ApiError(400, 'INVALID_FIELD', 'customer.email is invalid.');
  const phone = text(customer.phone, 'customer.phone', 20).replace(/[\s()-]/g, '');
  if (!/^\+?\d{8,15}$/.test(phone)) throw new ApiError(400, 'INVALID_FIELD', 'customer.phone is invalid.');

  let returnUrl;
  try {
    returnUrl = new URL(text(body.returnUrl, 'returnUrl', 500));
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(400, 'INVALID_RETURN_URL', 'returnUrl must be an absolute URL.');
  }
  if (!config.returnOrigins.includes(returnUrl.origin) || returnUrl.username || returnUrl.password) {
    throw new ApiError(400, 'INVALID_RETURN_URL', 'returnUrl origin is not allowed.');
  }

  return {
    purchaseId,
    amountPaise: body.amountPaise,
    category,
    service,
    quoteId,
    returnUrl: returnUrl.href,
    businessName: text(body.businessName, 'businessName', 120, { required: false }),
    customer: { name: text(customer.name, 'customer.name', 80), email, phone }
  };
}

function receivingAccount(ctx) {
  const account = ctx.accountRepo.findActiveForMerchant(ctx.defaultMerchant.id);
  if (!account || account.upiId === PLACEHOLDER_VPA || !account.isMerchantEnabled) {
    throw new ApiError(503, 'RECEIVING_ACCOUNT_NOT_CONFIGURED', 'Payments are not available yet.');
  }
  return account;
}

export function supportDetails(ctx, config) {
  const saved = ctx.merchantRepo.findById(ctx.defaultMerchant.id)?.branding?.oc || {};
  return {
    brandName: saved.brandName || 'Official Creations',
    email: saved.supportEmail || config.supportEmail,
    phone: saved.supportPhone || config.supportPhone
  };
}

export function sessionResponse(ctx, config, session, purchase) {
  const phase = phaseOf(session, config);
  const expiresAt = Date.now() + config.linkTtlHours * 3_600_000;
  return {
    purchaseId: purchase.purchase_id,
    gatewayPaymentId: session.id,
    amountPaise: Number(session.amountPaise),
    currency: session.currency,
    status: integrationStatus(phase),
    verificationStatus: verificationStatus(session.status),
    paymentReference: session.customerUtr,
    payBy: session.status === PaymentStatus.ACTIVE ? new Date(payDeadline(session, config)).toISOString() : null,
    createdAt: session.createdAt.toISOString(),
    checkoutUrl: `${config.publicUrl}/checkout/${session.id}#t=${createCheckoutToken(config.linkSecret, session.id, expiresAt)}`,
    checkoutUrlExpiresAt: new Date(expiresAt).toISOString()
  };
}

const DEAD = [PaymentStatus.FAILED, PaymentStatus.EXPIRED, PaymentStatus.CANCELLED];

/** Returns the open or confirmed session for a purchase, or creates one. */
export function createSession(ctx, config, store, input) {
  return ctx.db.transaction(() => {
    let existing = ctx.sessionRepo.findByOrderId(ctx.defaultMerchant.id, input.purchaseId);
    if (existing?.status === PaymentStatus.ACTIVE && existing.expiresAt.getTime() <= Date.now()) {
      ctx.sessionRepo.transitionToTerminal(existing.id, PaymentStatus.EXPIRED);
      existing = null;
    }
    if (existing && !DEAD.includes(existing.status)) {
      const purchase = store.purchase(existing.id);
      if (!purchase || Number(existing.amountPaise) !== input.amountPaise || purchase.category !== input.category
          || purchase.service !== input.service || purchase.customer_email !== input.customer.email) {
        throw new ApiError(409, 'PURCHASE_CONFLICT', 'This purchaseId already has a payment with different details.');
      }
      return { session: existing, purchase, created: false };
    }

    const account = receivingAccount(ctx);
    const session = ctx.sessionRepo.create({
      id: crypto.randomUUID(),
      merchantId: ctx.defaultMerchant.id,
      receivingAccountId: account.id,
      orderId: input.purchaseId,
      amountPaise: BigInt(input.amountPaise),
      currency: 'INR',
      method: PaymentMethod.MANUAL_UPI,
      status: PaymentStatus.INITIATED,
      returnUrl: input.returnUrl,
      metadata: {
        category: input.category,
        service: input.service,
        receivingAccountSnapshot: { id: account.id, upiId: account.upiId, payeeName: account.payeeName }
      }
    });
    // Reference-based verification does not need the single-payer queue slot.
    const expires = Date.now() + (config.payWindowMinutes + config.referenceGraceMinutes) * 60_000;
    ctx.db.execute(
      'UPDATE payment_sessions SET status = ?, expires_at = ? WHERE id = ?',
      [PaymentStatus.ACTIVE, new Date(expires).toISOString(), session.id]
    );
    store.addPurchase(session.id, input);
    ctx.auditRepo.log({
      merchantId: ctx.defaultMerchant.id,
      entityType: 'PAYMENT_SESSION',
      entityId: session.id,
      action: 'OC_PAYMENT_SESSION_CREATED',
      actorType: 'SYSTEM',
      details: { purchaseId: input.purchaseId, amountPaise: input.amountPaise, category: input.category }
    });
    return { session: ctx.sessionRepo.findById(session.id), purchase: store.purchase(session.id), created: true };
  });
}

const maskVpa = value => value.replace(/^(.{2})[^@]*(@.*)$/, '$1•••$2');
const maskEmail = value => value.replace(/^(.{2})[^@]*(@.*)$/, '$1•••$2');
const maskPhone = value => `••••••${value.slice(-4)}`;

function customerView(ctx, config, session, purchase) {
  const phase = phaseOf(session, config);
  const snapshot = session.metadata.receivingAccountSnapshot;
  const returnUrl = new URL(session.returnUrl);
  returnUrl.searchParams.set('ocPurchaseId', purchase.purchase_id);
  returnUrl.searchParams.set('ocPaymentId', session.id);
  const view = {
    phase,
    environment: config.environment,
    serverTime: new Date().toISOString(),
    purchaseId: purchase.purchase_id,
    paymentCode: paymentCode(session.id),
    customer: {
      name: purchase.customer_name,
      email: maskEmail(purchase.customer_email),
      phone: maskPhone(purchase.customer_phone),
      businessName: purchase.business_name
    },
    category: config.catalog.categories[purchase.category]?.label || purchase.category,
    service: purchase.service,
    amountPaise: Number(session.amountPaise),
    currency: session.currency,
    paymentReference: session.customerUtr,
    completedAt: phase === 'CONFIRMED' ? session.updatedAt.toISOString() : null,
    support: supportDetails(ctx, config),
    autoVerify: config.gmail.mode === 'auto',
    needsPayer: config.gmail.mode === 'auto' && !purchase.payer_vpa,
    payerVpa: purchase.payer_vpa ? maskVpa(purchase.payer_vpa) : null,
    returnUrl: returnUrl.href
  };
  // With automatic verification the QR is shown only after the payer says which UPI ID will pay.
  if (phase === 'PAY' && !view.needsPayer) {
    // cu=INR is the standard currency field of a UPI payment link. The QR code carries the same link.
    const upiUri = `${buildUpiUri({
      payeeVpa: snapshot.upiId,
      payeeName: snapshot.payeeName,
      amountPaise: session.amountPaise,
      transactionNote: paymentCode(session.id)
    })}&cu=INR`;
    view.upi = { uri: upiUri, qrSvg: generateQrSvg(upiUri, 240), id: snapshot.upiId, payeeName: snapshot.payeeName };
    view.payBy = new Date(payDeadline(session, config)).toISOString();
  }
  if (phase === 'REFERENCE_ONLY') view.referenceBy = session.expiresAt.toISOString();
  return view;
}

export function registerOcRoutes(server, ctx, config, store, alerts = null) {
  const handle = fn => async (req, res, params) => {
    try {
      await fn(req, res, params);
    } catch (error) {
      if (error instanceof ApiError) return fail(res, error);
      throw error;
    }
  };

  function requireSignature(req, path, body) {
    const result = verifySignedRequest({ req, path, body, secret: config.integrationSecret, store });
    if (!result.ok) throw new ApiError(result.status, result.code, 'Request authentication failed.');
  }

  server.post('/api/v1/oc/sessions', handle(async (req, res) => {
    const raw = await readRawBody(req);
    requireSignature(req, '/api/v1/oc/sessions', raw);
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new ApiError(400, 'MALFORMED_JSON', 'Body must be JSON.');
    }
    if (!body || typeof body !== 'object') throw new ApiError(400, 'MALFORMED_JSON', 'Body must be a JSON object.');
    const input = validatePurchase(body, { config, store });
    const { session, purchase, created } = createSession(ctx, config, store, input);
    if (created && input.quoteId) store.setQuoteStatus(input.quoteId, 'CONVERTED', session.id);
    HttpServer.json(res, created ? 201 : 200, sessionResponse(ctx, config, session, purchase));
  }));

  server.get('/api/v1/oc/sessions/:purchaseId', handle(async (req, res, { purchaseId }) => {
    requireSignature(req, `/api/v1/oc/sessions/${purchaseId}`, '');
    const sessionId = store.latestSessionIdFor(purchaseId);
    if (!sessionId) throw new ApiError(404, 'NOT_FOUND', 'No payment exists for this purchaseId.');
    HttpServer.json(res, 200, sessionResponse(ctx, config, ctx.sessionRepo.findById(sessionId), store.purchase(sessionId)));
  }));

  function authorisedSession(req, id) {
    if (!verifyCheckoutToken(config.linkSecret, id, req.headers['x-oc-session'])) {
      throw new ApiError(401, 'LINK_INVALID', 'This payment link is invalid or has expired.');
    }
    const session = ctx.sessionRepo.findById(id);
    const purchase = session && store.purchase(id);
    if (!purchase) throw new ApiError(404, 'NOT_FOUND', 'Payment not found.');
    return { session, purchase };
  }

  server.get('/api/v1/oc/checkout/:id', handle(async (req, res, { id }) => {
    const { session, purchase } = authorisedSession(req, id);
    res.setHeader('Cache-Control', 'no-store');
    HttpServer.json(res, 200, customerView(ctx, config, session, purchase));
  }));

  // The payer's UPI ID ties the incoming alert to this order. Required before the QR code is shown.
  server.post('/api/v1/oc/checkout/:id/payer', handle(async (req, res, { id }) => {
    if (config.gmail.mode !== 'auto') throw new ApiError(404, 'NOT_FOUND', 'Not found.');
    let body;
    try {
      body = JSON.parse(await readRawBody(req, 1024));
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(400, 'MALFORMED_JSON', 'Body must be JSON.');
    }
    const { session, purchase } = authorisedSession(req, id);
    const vpa = String(body?.upiId || '').trim().toLowerCase();
    if (!VPA.test(vpa)) throw new ApiError(400, 'INVALID_UPI_ID', 'Enter a UPI ID like name@bank.');
    if (phaseOf(session, config) !== 'PAY' || session.customerUtr) {
      throw new ApiError(409, 'NOT_ACCEPTING_UPI_ID', 'This payment is no longer waiting for a UPI ID.');
    }
    // Two open payments of one amount from one payer UPI ID could not be told apart.
    const holdMs = (config.payWindowMinutes + config.gmail.autoLateMinutes) * 60_000;
    const busy = store.busyPayer({
      accountId: session.receivingAccountId, amountPaise: Number(session.amountPaise), vpa, exceptSessionId: session.id, holdMs
    });
    if (busy.length) {
      throw new ApiError(409, 'PAYMENT_BUSY', 'This UPI ID already has a payment of this amount in progress. Try again shortly.',
        { retryAfterSeconds: Math.ceil((Math.min(...busy) - Date.now()) / 1000) });
    }
    store.setPayerVpa(session.id, vpa);
    ctx.auditRepo.log({
      merchantId: session.merchantId, entityType: 'PAYMENT_SESSION', entityId: session.id,
      action: 'OC_PAYER_UPI_SET', actorType: 'CUSTOMER', details: { purchaseId: purchase.purchase_id }
    });
    HttpServer.json(res, 200, customerView(ctx, config, session, store.purchase(session.id)));
  }));

  // A customer's reference is a claim. It moves the payment to verification, never to success.
  server.post('/api/v1/oc/checkout/:id/reference', handle(async (req, res, { id }) => {
    let body;
    try {
      body = JSON.parse(await readRawBody(req, 1024));
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(400, 'MALFORMED_JSON', 'Body must be JSON.');
    }
    const { session, purchase } = authorisedSession(req, id);
    const reference = String(body?.reference || '').replace(/\s/g, '');
    if (!/^\d{12}$/.test(reference)) {
      throw new ApiError(400, 'INVALID_REFERENCE', 'Enter the 12-digit UPI reference number (UTR).');
    }
    if (session.status === PaymentStatus.MANUAL_REVIEW && session.customerUtr === reference) {
      return HttpServer.json(res, 200, customerView(ctx, config, session, purchase));
    }
    if (session.status !== PaymentStatus.ACTIVE || session.expiresAt.getTime() <= Date.now()) {
      throw new ApiError(409, 'NOT_ACCEPTING_REFERENCE', 'This payment is no longer accepting a reference.');
    }
    let updated;
    try {
      updated = ctx.sessionRepo.submitManualUtr(session.id, reference);
    } catch (error) {
      if (/UNIQUE constraint/i.test(error.message)) {
        ctx.auditRepo.log({
          merchantId: session.merchantId,
          entityType: 'PAYMENT_SESSION',
          entityId: session.id,
          action: 'OC_DUPLICATE_REFERENCE_REJECTED',
          actorType: 'CUSTOMER',
          details: { purchaseId: purchase.purchase_id }
        });
        throw new ApiError(409, 'REFERENCE_ALREADY_USED', 'This reference was already submitted. Contact support.');
      }
      throw error;
    }
    ctx.auditRepo.log({
      merchantId: session.merchantId,
      entityType: 'PAYMENT_SESSION',
      entityId: session.id,
      action: 'OC_REFERENCE_SUBMITTED',
      actorType: 'CUSTOMER',
      details: { purchaseId: purchase.purchase_id }
    });
    ctx.eventEmitter.emit('PAYMENT.MANUAL_REVIEW', {
      paymentId: updated.id,
      orderId: updated.orderId,
      merchantId: updated.merchantId,
      reason: 'CUSTOMER_UTR_SUBMITTED'
    });
    // The bank's alert may already be waiting (it usually arrives before the customer types the UTR).
    const final = alerts ? alerts.matchClaim(updated) : updated;
    HttpServer.json(res, 200, customerView(ctx, config, final, purchase));
  }));
}
