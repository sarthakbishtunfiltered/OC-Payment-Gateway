/** OC admin API. authGuard already requires a token; writes require the admin role. */
import { PaymentStatus, safeEqual, getAdminToken, getObserverToken } from '@youpi/common';
import { HttpServer } from '../server.js';
import { phaseOf, integrationStatus, paymentCode, verificationStatus } from './view.js';
import { ApiError, supportDetails, validatePurchase, createSession, sessionResponse } from './routes.js';
import crypto from 'node:crypto';

export function registerOcAdminRoutes(server, ctx, config, store, alerts = null) {
  const roleOf = req => {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    return safeEqual(token, getAdminToken()) ? 'admin' : 'viewer';
  };
  const body = async req => HttpServer.parseBody(req).catch(() => ({}));
  const audit = (entityId, action, details = {}, entityType = 'PAYMENT_SESSION') => ctx.auditRepo.log({
    merchantId: ctx.defaultMerchant.id, entityType, entityId, action, actorType: 'ADMIN', details
  });

  function summary(session, purchase) {
    const phase = phaseOf(session, config);
    return {
      id: session.id,
      purchaseId: purchase.purchase_id,
      paymentCode: paymentCode(session.id),
      customerName: purchase.customer_name,
      customerEmail: purchase.customer_email,
      customerPhone: purchase.customer_phone,
      quoteId: purchase.quote_id || null,
      businessName: purchase.business_name,
      category: config.catalog.categories[purchase.category]?.label || purchase.category,
      service: purchase.service,
      amountPaise: Number(session.amountPaise),
      phase,
      status: integrationStatus(phase),
      verificationStatus: verificationStatus(session.status),
      reference: session.customerUtr,
      reviewReason: session.manualReviewReason,
      createdAt: session.createdAt.toISOString(),
      referenceSubmittedAt: session.utrSubmittedAt?.toISOString() || null,
      updatedAt: session.updatedAt.toISOString()
    };
  }

  server.get('/api/v1/admin/oc/me', async (req, res) => {
    HttpServer.json(res, 200, { role: roleOf(req), environment: config.environment });
  });

  server.get('/api/v1/admin/oc/sessions', async (req, res) => {
    const q = String(req.query.q || '').trim().toLowerCase().slice(0, 80);
    const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
    const rows = ctx.db.query(`
      SELECT p.session_id FROM oc_purchases p JOIN payment_sessions s ON s.id = p.session_id
      WHERE ? = '' OR lower(p.purchase_id) LIKE ? ESCAPE '\\' OR lower(p.customer_email) LIKE ? ESCAPE '\\'
        OR p.customer_phone LIKE ? ESCAPE '\\' OR s.customer_utr LIKE ? ESCAPE '\\'
      ORDER BY s.created_at DESC LIMIT 500
    `, [q, like, like, like, like]);
    let items = rows.map(row => summary(ctx.sessionRepo.findById(row.session_id), store.purchase(row.session_id)));
    const status = String(req.query.status || '');
    if (status) items = items.filter(item => item.status === status);
    const count = name => ctx.db.queryOne(
      'SELECT count(*) AS n FROM payment_sessions WHERE status = ?', [name]
    ).n;
    HttpServer.json(res, 200, {
      items,
      counts: {
        toVerify: count(PaymentStatus.MANUAL_REVIEW),
        confirmed: count(PaymentStatus.RECONCILED),
        open: count(PaymentStatus.ACTIVE)
      }
    });
  });

  server.get('/api/v1/admin/oc/sessions/:id', async (req, res, { id }) => {
    const purchase = store.purchase(id);
    if (!purchase) return HttpServer.json(res, 404, { error: 'Payment not found.' });
    const events = ctx.db.query(
      `SELECT action, actor_type AS actor, details, created_at AS at FROM audit_logs
       WHERE entity_id = ? ORDER BY created_at, rowid`, [id]
    );
    const deliveries = ctx.db.query(
      `SELECT id AS eventId, event_type AS type, response_status AS responseStatus, attempt_count AS attempts,
              is_successful AS delivered, created_at AS at FROM webhook_deliveries WHERE payment_id = ? ORDER BY created_at, rowid`, [id]
    );
    const statementLines = ctx.db.query(
      `SELECT booked_on AS bookedOn, amount_paise AS amountPaise, utr, match_status AS matchStatus, match_reason AS matchReason
       FROM bank_statement_lines WHERE payment_session_id = ?`, [id]
    );
    HttpServer.json(res, 200, { ...summary(ctx.sessionRepo.findById(id), purchase), events, deliveries, statementLines });
  });

  // A receipt exists only for a payment that was verified. It is not a tax invoice: no tax details are invented.
  server.get('/api/v1/admin/oc/sessions/:id/receipt', async (req, res, { id }) => {
    const purchase = store.purchase(id);
    if (!purchase) return HttpServer.json(res, 404, { error: 'Payment not found.' });
    const session = ctx.sessionRepo.findById(id);
    if (phaseOf(session, config) !== 'CONFIRMED') {
      return HttpServer.json(res, 409, { error: 'A receipt is available only after the payment is confirmed.' });
    }
    audit(id, 'OC_RECEIPT_VIEWED');
    const support = supportDetails(ctx, config);
    HttpServer.json(res, 200, {
      receiptNumber: paymentCode(session.id).replace(/^OC-/, 'OCR-'),
      issuedBy: support.brandName,
      supportEmail: support.email,
      customerName: purchase.customer_name,
      businessName: purchase.business_name,
      customerEmail: purchase.customer_email,
      purchaseId: purchase.purchase_id,
      quoteId: purchase.quote_id || null,
      category: config.catalog.categories[purchase.category]?.label || purchase.category,
      service: purchase.service,
      amountPaise: Number(session.amountPaise),
      currency: session.currency,
      method: 'UPI',
      bankReference: session.customerUtr,
      paidAt: session.updatedAt.toISOString(),
      gatewayPaymentId: session.id,
      note: 'Payment receipt. This is not a tax invoice.'
    });
  });

  function reviewAction(path, run) {
    server.post(`/api/v1/admin/oc/sessions/:id/${path}`, async (req, res, { id }) => {
      const { reason } = await body(req);
      const session = store.purchase(id) && ctx.sessionRepo.findById(id);
      if (!session) return HttpServer.json(res, 404, { error: 'Payment not found.' });
      const note = typeof reason === 'string' ? reason.trim().slice(0, 300) : '';
      if (note.length < 5) return HttpServer.json(res, 400, { error: 'Write a reason of at least 5 characters.' });
      if (session.status !== PaymentStatus.MANUAL_REVIEW) {
        return HttpServer.json(res, 409, { error: 'Only a payment awaiting verification can be changed.' });
      }
      run(session, note);
      HttpServer.json(res, 200, summary(ctx.sessionRepo.findById(id), store.purchase(id)));
    });
  }

  reviewAction('hold', (session, note) => {
    ctx.db.execute('UPDATE payment_sessions SET manual_review_reason = ?, updated_at = ? WHERE id = ?',
      [note, new Date().toISOString(), session.id]);
    audit(session.id, 'OC_PAYMENT_HELD', { reason: note });
  });

  reviewAction('reject', (session, note) => {
    ctx.sessionRepo.transitionToTerminal(session.id, PaymentStatus.FAILED);
    audit(session.id, 'OC_PAYMENT_REJECTED', { reason: note });
    ctx.eventEmitter.emit('PAYMENT.FAILED', { paymentId: session.id, orderId: session.orderId, merchantId: session.merchantId });
  });

  // Administrator confirms that the money arrived (for example after checking the bank app). This is an
  // override of the automatic checks: it needs a written reason, is audited, and the webhook says so.
  server.post('/api/v1/admin/oc/sessions/:id/approve', async (req, res, { id }) => {
    if (roleOf(req) !== 'admin') return HttpServer.json(res, 403, { error: 'Administrator access is required.' });
    const { reason } = await body(req);
    const note = typeof reason === 'string' ? reason.trim().slice(0, 300) : '';
    if (note.length < 5) return HttpServer.json(res, 400, { error: 'Write a reason of at least 5 characters, for example the bank reference you checked.' });
    const purchase = store.purchase(id);
    const session = purchase && ctx.sessionRepo.findById(id);
    if (!session) return HttpServer.json(res, 404, { error: 'Payment not found.' });
    const open = session.status === PaymentStatus.ACTIVE && session.expiresAt.getTime() > Date.now();
    if (!open && session.status !== PaymentStatus.MANUAL_REVIEW) {
      return HttpServer.json(res, 409, { error: 'Only a payment that is still open or awaiting verification can be approved. For an expired or closed one, create a new payment.' });
    }
    const previous = session.status;
    if (previous === PaymentStatus.ACTIVE) ctx.sessionRepo.transitionToTerminal(id, PaymentStatus.MANUAL_REVIEW);
    const done = ctx.sessionRepo.transitionToTerminal(id, PaymentStatus.RECONCILED);
    if (done.status !== PaymentStatus.RECONCILED) return HttpServer.json(res, 409, { error: 'The payment could not be approved.' });
    audit(id, 'OC_PAYMENT_APPROVED_MANUALLY', { reason: note, previousStatus: previous, amountPaise: String(session.amountPaise) });
    ctx.eventEmitter.emit('PAYMENT.RECONCILED', {
      paymentId: id, orderId: session.orderId, merchantId: session.merchantId, amountPaise: session.amountPaise, evidence: 'ADMIN_OVERRIDE'
    });
    HttpServer.json(res, 200, summary(ctx.sessionRepo.findById(id), purchase));
  });

  server.post('/api/v1/admin/oc/sessions/:id/resend-webhooks', async (req, res, { id }) => {
    const result = ctx.db.execute(
      `UPDATE webhook_deliveries SET is_successful = 0, attempt_count = 0, next_retry_at = ? WHERE payment_id = ?`,
      [new Date().toISOString(), id]
    );
    audit(id, 'OC_WEBHOOK_RESEND_REQUESTED');
    HttpServer.json(res, 200, { queued: Number(result.changes) });
  });

  function alertSummary() {
    const counts = {};
    for (const row of ctx.db.query('SELECT status, count(*) AS n FROM oc_bank_alerts GROUP BY status')) counts[row.status] = row.n;
    const last = ctx.db.queryOne('SELECT max(created_at) AS at FROM oc_bank_alerts');
    return { counts, lastAlertAt: last?.at || null };
  }

  server.get('/api/v1/admin/oc/gmail', async (req, res) => {
    let health = null;
    if (config.gmail.mode === 'auto') {
      try {
        const base = process.env.GMAIL_OBSERVER_URL || `http://127.0.0.1:${process.env.GMAIL_OBSERVER_PORT || 6003}`;
        const r = await fetch(new URL('/health', base), { signal: AbortSignal.timeout(2000) });
        if (r.ok) {
          const h = await r.json();
          health = {
            state: h.lifecycleState, reason: h.degradedReason, connected: h.oauthConfigured,
            lastPollAt: h.lastPollAt, lastSuccessfulPollAt: h.lastSuccessfulPollAt || null, lastPollError: h.lastPollError || null,
            connectedEmail: h.connectedEmail, processing: h.oc || null
          };
        }
      } catch { /* observer not running */ }
    }
    HttpServer.json(res, 200, {
      mode: config.gmail.mode,
      allowedSenders: config.gmail.allowedSenders,
      observer: health,
      alerts: alerts ? alerts.list() : [],
      summary: alertSummary(),
      reviewQueue: ctx.db.queryOne(`SELECT count(*) AS n FROM payment_sessions s JOIN oc_purchases p ON p.session_id = s.id
        WHERE s.status = 'MANUAL_REVIEW' AND s.manual_review_reason IS NOT NULL`).n
    });
  });

  // The Google sign-in link is minted by the Gmail reader, which only trusts server-side callers.
  server.post('/api/v1/admin/oc/gmail/connect', async (req, res) => {
    if (config.gmail.mode !== 'auto') return HttpServer.json(res, 404, { error: 'Gmail verification is off.' });
    try {
      const base = process.env.GMAIL_OBSERVER_URL || `http://127.0.0.1:${process.env.GMAIL_OBSERVER_PORT || 6003}`;
      const r = await fetch(new URL('/oauth/url', base), {
        headers: { Authorization: `Bearer ${getObserverToken()}` }, signal: AbortSignal.timeout(3000)
      });
      const data = await r.json();
      if (!r.ok || !data.authUrl) throw new Error('no link');
      if (/mock-youpi-client-id/.test(data.authUrl)) {
        return HttpServer.json(res, 409, { error: 'Set GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET in .env first (see docs/oc/GMAIL.md).' });
      }
      HttpServer.json(res, 200, { authUrl: data.authUrl });
    } catch {
      HttpServer.json(res, 502, { error: 'The Gmail reader is not running.' });
    }
  });

  server.get('/api/v1/admin/oc/statement-exceptions', async (req, res) => {
    HttpServer.json(res, 200, {
      items: ctx.db.query(`
        SELECT booked_on AS bookedOn, amount_paise AS amountPaise, utr, match_status AS matchStatus,
               match_reason AS matchReason, imported_at AS importedAt
        FROM bank_statement_lines WHERE match_status IN ('UNMATCHED','CONFLICT')
        ORDER BY imported_at DESC LIMIT 200
      `)
    });
  });

  const account = () => {
    const active = ctx.accountRepo.findActiveForMerchant(ctx.defaultMerchant.id);
    return active && active.upiId !== 'merchant@upi'
      ? { id: active.id, upiId: active.upiId, payeeName: active.payeeName } : null;
  };

  server.get('/api/v1/admin/oc/settings', async (req, res) => {
    HttpServer.json(res, 200, {
      support: supportDetails(ctx, config),
      receivingAccount: account(),
      webhookUrl: config.webhookUrl,
      // Read-only on purpose: these change money handling, so they are set in .env by whoever runs the server.
      operations: {
        environment: config.environment,
        payWindowMinutes: config.payWindowMinutes,
        referenceGraceMinutes: config.referenceGraceMinutes,
        linkTtlHours: config.linkTtlHours,
        maxAmountPaise: config.maxAmountPaise,
        gmailMode: config.gmail.mode,
        gmailAllowedSenders: config.gmail.allowedSenders,
        returnOrigins: config.returnOrigins
      },
      prices: config.catalog.categories
    });
  });

  server.post('/api/v1/admin/oc/settings', async (req, res) => {
    const input = await body(req);
    const clean = (value, max) => (typeof value === 'string' ? value.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max) : '');
    const next = {
      brandName: clean(input.brandName, 60),
      supportEmail: clean(input.supportEmail, 120),
      supportPhone: clean(input.supportPhone, 20)
    };
    if (next.supportEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(next.supportEmail)) {
      return HttpServer.json(res, 400, { error: 'Support email is invalid.' });
    }
    if (next.supportPhone && !/^\+?[\d ]{8,20}$/.test(next.supportPhone)) {
      return HttpServer.json(res, 400, { error: 'Support phone is invalid.' });
    }
    const merchant = ctx.merchantRepo.findById(ctx.defaultMerchant.id);
    ctx.merchantRepo.update(merchant.id, { branding: { ...merchant.branding, oc: next } });
    audit(merchant.id, 'OC_SETTINGS_UPDATED', next, 'MERCHANT');
    HttpServer.json(res, 200, { support: supportDetails(ctx, config) });
  });

  // ---- Creating payments and checkout links (administrator only) ----
  const adminOnly = (req, res) => {
    if (roleOf(req) === 'admin') return true;
    HttpServer.json(res, 403, { error: 'Administrator access is required.' });
    return false;
  };
  const fail = (res, error) => {
    if (error instanceof ApiError) return HttpServer.json(res, error.status, { error: error.message, code: error.code });
    throw error;
  };
  const plain = (value, max) => (typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, max) : '');
  const defaultReturnUrl = () => `${config.returnOrigins[0]}/`;

  /** Optional customer block for quotations. Either all three fields are valid or none are given. */
  function cleanCustomer(input) {
    const c = input && typeof input === 'object' ? input : {};
    if (!c.name && !c.email && !c.phone) return null;
    const name = plain(c.name, 80);
    const email = plain(c.email, 120).toLowerCase();
    const phone = plain(c.phone, 20).replace(/[\s()-]/g, '');
    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\+?\d{8,15}$/.test(phone)) {
      throw new ApiError(400, 'INVALID_FIELD', 'Customer needs a name, a valid email and a valid phone number.');
    }
    return { name, email, phone };
  }

  function quoteFields(input) {
    const days = input.validDays === undefined ? 7 : input.validDays;
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{3,39}$/.test(input.purchaseId || '')
        || !Object.hasOwn(config.catalog.categories, input.category || '')
        || !Number.isSafeInteger(input.amountPaise) || input.amountPaise <= 0 || input.amountPaise > config.maxAmountPaise
        || !Number.isInteger(days) || days < 1 || days > 90) {
      throw new ApiError(400, 'INVALID_FIELD', 'Give a valid purchaseId, category, amountPaise and validDays (1-90).');
    }
    const service = plain(input.service, 120) || null;
    if (service && /\bfree\b.*\bconsult|\bconsultation\b/i.test(service)) {
      throw new ApiError(400, 'CONSULTATION_NOT_PAYABLE', 'Consultations are free and cannot be charged.');
    }
    return {
      purchaseId: input.purchaseId, category: input.category, amountPaise: input.amountPaise,
      note: plain(input.note, 200), expiresAt: new Date(Date.now() + days * 86_400_000).toISOString(),
      service, customer: cleanCustomer(input.customer), businessName: plain(input.businessName, 120) || null
    };
  }

  /** The one path that turns admin input into a payment. Prices are checked exactly as for the website. */
  function makePayment({ purchaseId, category, service, amountPaise, customer, businessName, quoteId, returnUrl }) {
    const entry = Object.hasOwn(config.catalog.categories, category) ? config.catalog.categories[category] : null;
    let autoQuote = null;
    let useQuote = quoteId || null;
    const id = purchaseId || `OC-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const amount = amountPaise === undefined || amountPaise === null ? entry?.amountPaise : amountPaise;
    try {
      // A price that is not the catalogue price is an approved custom price: record it as a quotation.
      if (!useQuote && entry && amount !== entry.amountPaise) {
        autoQuote = store.createQuote({
          ...quoteFields({ purchaseId: id, category, amountPaise: amount, note: 'Custom price entered by an administrator', validDays: 7, service, customer, businessName })
        });
        useQuote = autoQuote.id;
      }
      const input = validatePurchase({
        purchaseId: id, currency: 'INR', amountPaise: amount, category, service, quoteId: useQuote, customer, businessName,
        returnUrl: returnUrl || defaultReturnUrl()
      }, { config, store });
      const { session, purchase, created } = createSession(ctx, config, store, input);
      if (useQuote) store.setQuoteStatus(useQuote, 'CONVERTED', session.id);
      if (created) audit(session.id, 'OC_ADMIN_PAYMENT_CREATED', { purchaseId: id, amountPaise: amount, quoteId: useQuote });
      return { session, purchase, created };
    } catch (error) {
      if (autoQuote) store.deleteQuote(autoQuote.id);
      throw error;
    }
  }

  const created = (session, purchase, wasCreated) => ({
    ...summary(session, purchase),
    ...sessionResponse(ctx, config, session, purchase),
    isNew: wasCreated
  });

  server.post('/api/v1/admin/oc/payments', async (req, res) => {
    if (!adminOnly(req, res)) return;
    try {
      const input = await body(req);
      const { session, purchase, created: isNew } = makePayment({
        purchaseId: plain(input.purchaseId, 40) || null,
        category: plain(input.category, 60), service: plain(input.service, 120),
        amountPaise: input.amountPaise, customer: input.customer || {}, businessName: plain(input.businessName, 120) || null,
        quoteId: plain(input.quoteId, 60) || null
      });
      HttpServer.json(res, isNew ? 201 : 200, created(session, purchase, isNew));
    } catch (error) { fail(res, error); }
  });

  // A fresh link for an existing payment (the link is a bearer token: administrators only, and it is audited).
  server.get('/api/v1/admin/oc/sessions/:id/link', async (req, res, { id }) => {
    if (!adminOnly(req, res)) return;
    const purchase = store.purchase(id);
    if (!purchase) return HttpServer.json(res, 404, { error: 'Payment not found.' });
    const session = ctx.sessionRepo.findById(id);
    const { checkoutUrl, checkoutUrlExpiresAt } = sessionResponse(ctx, config, session, purchase);
    audit(id, 'OC_CHECKOUT_LINK_ISSUED');
    HttpServer.json(res, 200, { checkoutUrl, checkoutUrlExpiresAt, status: summary(session, purchase).status });
  });

  // ---- Quotations ----
  const quoteView = quote => {
    const sessionId = quote.session_id;
    const purchase = sessionId && store.purchase(sessionId);
    const session = purchase && ctx.sessionRepo.findById(sessionId);
    return {
      ...quote,
      payment: session ? { id: session.id, purchaseId: purchase.purchase_id, status: summary(session, purchase).status } : null
    };
  };

  server.get('/api/v1/admin/oc/quotes', async (req, res) => {
    HttpServer.json(res, 200, { items: store.quotes().map(quoteView) });
  });

  server.get('/api/v1/admin/oc/quotes/:id', async (req, res, { id }) => {
    const quote = store.quote(id);
    if (!quote) return HttpServer.json(res, 404, { error: 'Quotation not found.' });
    const events = ctx.db.query(`SELECT action, actor_type AS actor, details, created_at AS at FROM audit_logs
      WHERE entity_id = ? ORDER BY created_at, rowid`, [id]);
    HttpServer.json(res, 200, { ...quoteView(quote), events });
  });

  server.post('/api/v1/admin/oc/quotes', async (req, res) => {
    if (!adminOnly(req, res)) return;
    try {
      const fields = quoteFields(await body(req));
      const quote = store.createQuote(fields);
      audit(quote.id, 'OC_QUOTE_CREATED', { purchaseId: quote.purchase_id, amountPaise: quote.amount_paise }, 'QUOTE');
      HttpServer.json(res, 201, quoteView(quote));
    } catch (error) { fail(res, error); }
  });

  server.post('/api/v1/admin/oc/quotes/:id', async (req, res, { id }) => {
    if (!adminOnly(req, res)) return;
    try {
      const existing = store.quote(id);
      if (!existing) return HttpServer.json(res, 404, { error: 'Quotation not found.' });
      if (existing.status !== 'APPROVED' || existing.session_id) {
        return HttpServer.json(res, 409, { error: 'Only a quotation that has not become a payment can be edited.' });
      }
      const input = await body(req);
      // The purchase ID is what the website quotes against, so it cannot change.
      const fields = quoteFields({ ...input, purchaseId: existing.purchase_id });
      const quote = store.updateQuote(id, fields);
      audit(id, 'OC_QUOTE_UPDATED', { amountPaise: quote.amount_paise, category: quote.category }, 'QUOTE');
      HttpServer.json(res, 200, quoteView(quote));
    } catch (error) { fail(res, error); }
  });

  server.post('/api/v1/admin/oc/quotes/:id/cancel', async (req, res, { id }) => {
    if (!adminOnly(req, res)) return;
    const quote = store.quote(id);
    if (!quote) return HttpServer.json(res, 404, { error: 'Quotation not found.' });
    if (quote.status !== 'APPROVED' || quote.session_id) {
      return HttpServer.json(res, 409, { error: 'Only a quotation that has not become a payment can be cancelled.' });
    }
    store.setQuoteStatus(id, 'CANCELLED');
    audit(id, 'OC_QUOTE_CANCELLED', {}, 'QUOTE');
    HttpServer.json(res, 200, quoteView(store.quote(id)));
  });

  // Turns an approved quotation into a payment and returns its checkout link. Repeating it returns the same payment.
  server.post('/api/v1/admin/oc/quotes/:id/convert', async (req, res, { id }) => {
    if (!adminOnly(req, res)) return;
    try {
      const quote = store.quote(id);
      if (!quote) return HttpServer.json(res, 404, { error: 'Quotation not found.' });
      if (!['APPROVED', 'CONVERTED'].includes(quote.status)) {
        return HttpServer.json(res, 409, { error: 'This quotation was cancelled.' });
      }
      if (Date.parse(quote.expires_at) <= Date.now()) {
        return HttpServer.json(res, 409, { error: 'This quotation has expired. Create a new one.' });
      }
      const input = await body(req);
      const given = cleanCustomer(input.customer);
      const customer = given || (quote.customer_email ? { name: quote.customer_name, email: quote.customer_email, phone: quote.customer_phone } : null);
      const service = plain(input.service, 120) || quote.service;
      if (!customer || !service) {
        return HttpServer.json(res, 400, { error: 'Add the customer details and the service first, on the quotation or in this request.' });
      }
      const { session, purchase, created: isNew } = makePayment({
        purchaseId: quote.purchase_id, category: quote.category, service, amountPaise: quote.amount_paise,
        customer, businessName: plain(input.businessName, 120) || quote.business_name, quoteId: quote.id
      });
      audit(id, 'OC_QUOTE_CONVERTED', { sessionId: session.id }, 'QUOTE');
      HttpServer.json(res, isNew ? 201 : 200, created(session, purchase, isNew));
    } catch (error) { fail(res, error); }
  });
}
