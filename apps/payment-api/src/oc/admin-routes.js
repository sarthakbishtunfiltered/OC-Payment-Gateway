/** OC admin API. authGuard already requires a token; writes require the admin role. */
import { PaymentStatus, safeEqual, getAdminToken, getObserverToken } from '@youpi/common';
import { HttpServer } from '../server.js';
import { phaseOf, integrationStatus, paymentCode, verificationStatus } from './view.js';
import { supportDetails } from './routes.js';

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

  server.post('/api/v1/admin/oc/sessions/:id/resend-webhooks', async (req, res, { id }) => {
    const result = ctx.db.execute(
      `UPDATE webhook_deliveries SET is_successful = 0, attempt_count = 0, next_retry_at = ? WHERE payment_id = ?`,
      [new Date().toISOString(), id]
    );
    audit(id, 'OC_WEBHOOK_RESEND_REQUESTED');
    HttpServer.json(res, 200, { queued: Number(result.changes) });
  });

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
            lastPollAt: h.lastPollAt, connectedEmail: h.connectedEmail
          };
        }
      } catch { /* observer not running */ }
    }
    HttpServer.json(res, 200, {
      mode: config.gmail.mode,
      allowedSenders: config.gmail.allowedSenders,
      observer: health,
      alerts: alerts ? alerts.list() : []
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

  server.get('/api/v1/admin/oc/quotes', async (req, res) => {
    HttpServer.json(res, 200, { items: store.quotes() });
  });

  server.post('/api/v1/admin/oc/quotes', async (req, res) => {
    const input = await body(req);
    const days = input.validDays === undefined ? 7 : input.validDays;
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{3,39}$/.test(input.purchaseId || '')
        || !Object.hasOwn(config.catalog.categories, input.category || '')
        || !Number.isSafeInteger(input.amountPaise) || input.amountPaise <= 0 || input.amountPaise > config.maxAmountPaise
        || !Number.isInteger(days) || days < 1 || days > 90) {
      return HttpServer.json(res, 400, { error: 'Give a valid purchaseId, category, amountPaise and validDays (1-90).' });
    }
    const quote = store.createQuote({
      purchaseId: input.purchaseId,
      category: input.category,
      amountPaise: input.amountPaise,
      note: String(input.note || '').slice(0, 200),
      expiresAt: new Date(Date.now() + days * 86_400_000).toISOString()
    });
    audit(quote.id, 'OC_QUOTE_CREATED', { purchaseId: quote.purchase_id, amountPaise: quote.amount_paise }, 'QUOTE');
    HttpServer.json(res, 201, quote);
  });
}
