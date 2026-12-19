/**
 * Gmail "payment received" alerts as settlement evidence (OC_GMAIL_RECONCILE=auto).
 *
 * The Gmail observer forwards a minimal, already-authenticated summary of each alert
 * (never the email body). A payment is reconciled only when ALL of these hold:
 *   - the alert's sender is on the exact-address allowlist and passed Google's SPF/DKIM/DMARC check;
 *   - it carries the same 12-digit UTR the customer submitted, used by one alert and one session only;
 *   - the amount in paise equals the session amount;
 *   - it arrived (Gmail receipt time) inside the session's payment window;
 *   - the session is a MANUAL_UPI session waiting for verification and has not been put on hold.
 * Without a customer UTR, the alert is attached only when the payer UPI ID in the alert equals the UPI ID
 * the customer entered at checkout, in addition to the amount and time window. When both an alert and a
 * session name a payer, they must agree on the UTR path too.
 * Anything else is held for admin review with a reason, never settled.
 */
import { PaymentStatus } from '@youpi/common';
import { HttpServer } from '../server.js';
import { ApiError, readRawBody } from './routes.js';
import { VPA } from './view.js';

const MS_PER_MINUTE = 60_000;

function field(value, name, pattern, max = 200) {
  if (typeof value !== 'string' || !value || value.length > max || !pattern.test(value)) {
    throw new ApiError(400, 'INVALID_FIELD', `${name} is invalid.`);
  }
  return value;
}

export class OcGmailAlerts {
  constructor(ctx, config, store) {
    this.ctx = ctx;
    this.config = config;
    this.store = store;
  }

  activeAccount() {
    const account = this.ctx.accountRepo.findActiveForMerchant(this.ctx.defaultMerchant.id);
    return account && account.upiId !== 'merchant@upi' ? account : null;
  }

  validate(body) {
    const messageId = field(body?.messageId, 'messageId', /^[A-Za-z0-9_-]{4,100}$/);
    const utr = field(body?.utr, 'utr', /^\d{12}$/);
    const sender = field(body?.sender, 'sender', /^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$/);
    if (!this.config.gmail.allowedSenders.includes(sender)) {
      throw new ApiError(403, 'SENDER_NOT_ALLOWED', 'sender is not on the allowlist.');
    }
    if (!Number.isSafeInteger(body.amountPaise) || body.amountPaise <= 0 || body.amountPaise > this.config.maxAmountPaise) {
      throw new ApiError(400, 'INVALID_AMOUNT', 'amountPaise is invalid.');
    }
    const receivedAt = new Date(body.receivedAt);
    const skew = receivedAt.getTime() - Date.now();
    if (Number.isNaN(receivedAt.getTime()) || skew > 5 * MS_PER_MINUTE) {
      throw new ApiError(400, 'INVALID_FIELD', 'receivedAt is invalid.');
    }
    if (typeof body.authPassed !== 'boolean') throw new ApiError(400, 'INVALID_FIELD', 'authPassed is required.');
    return {
      messageId,
      utr,
      sender,
      amountPaise: body.amountPaise,
      receivedAt: receivedAt.toISOString(),
      authPassed: body.authPassed,
      authDetail: String(body.authDetail || '').slice(0, 120),
      payerHint: typeof body.payerHint === 'string' ? body.payerHint.slice(0, 60) : null,
      payerVpa: typeof body.payerVpa === 'string' && VPA.test(body.payerVpa.toLowerCase()) ? body.payerVpa.toLowerCase() : null
    };
  }

  /** Records an alert and reconciles the matching payment if the customer's UTR is already in. */
  ingest(body) {
    const alert = this.validate(body);
    const account = this.activeAccount();
    if (!account) throw new ApiError(503, 'RECEIVING_ACCOUNT_NOT_CONFIGURED', 'No receiving account is active.');

    const seen = this.ctx.db.queryOne('SELECT status, reason FROM oc_bank_alerts WHERE message_id = ?', [alert.messageId]);
    if (seen) return { status: seen.status, reason: seen.reason, duplicate: true };

    if (!alert.authPassed) {
      this.ctx.auditRepo.log({
        entityType: 'OC_BANK_ALERT',
        entityId: alert.messageId,
        action: 'OC_GMAIL_ALERT_UNAUTHENTICATED',
        actorType: 'OBSERVER',
        details: { reason: alert.authDetail || 'AUTH_FAILED' }
      });
      return { status: 'REJECTED', reason: 'SENDER_NOT_AUTHENTICATED' };
    }

    const same = this.ctx.db.queryOne(
      "SELECT amount_paise FROM oc_bank_alerts WHERE receiving_account_id = ? AND utr = ? AND status NOT IN ('DUPLICATE', 'CONFLICT')",
      [account.id, alert.utr]
    );
    if (same) {
      // A repeated notification of the same credit is harmless; a different amount for one UTR is not.
      const conflict = same.amount_paise !== alert.amountPaise;
      this.record(alert, account.id, conflict ? 'CONFLICT' : 'DUPLICATE', conflict ? 'GMAIL_CONFLICTING_ALERTS' : null);
      if (conflict) this.holdClaims(account.id, alert.utr, 'GMAIL_CONFLICTING_ALERTS');
      return { status: conflict ? 'CONFLICT' : 'DUPLICATE' };
    }

    this.record(alert, account.id, 'RECEIVED', null);
    return this.match(account.id, alert.messageId);
  }

  record(alert, accountId, status, reason) {
    this.ctx.db.execute(`
      INSERT INTO oc_bank_alerts (message_id, receiving_account_id, utr, amount_paise, received_at, payer_hint,
        payer_vpa, sender, auth_detail, status, reason, session_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
    `, [alert.messageId, accountId, alert.utr, alert.amountPaise, alert.receivedAt, alert.payerHint,
      alert.payerVpa, alert.sender, alert.authDetail, status, reason, new Date().toISOString()]);
  }

  claimsFor(accountId, utr) {
    return this.ctx.db.query(`
      SELECT * FROM payment_sessions
      WHERE receiving_account_id = ? AND method = 'MANUAL_UPI' AND status = 'MANUAL_REVIEW' AND customer_utr = ?
    `, [accountId, utr]).map(row => this.ctx.sessionRepo.mapRow(row)).filter(s => this.store.purchase(s.id));
  }

  /** Called after a customer submits a UTR: the alert may have arrived first. */
  matchClaim(session) {
    if (this.config.gmail.mode !== 'auto' || !session?.customerUtr) return session;
    const alert = this.ctx.db.queryOne(
      "SELECT message_id FROM oc_bank_alerts WHERE receiving_account_id = ? AND utr = ? AND status = 'RECEIVED'",
      [session.receivingAccountId, session.customerUtr]
    );
    if (alert) this.match(session.receivingAccountId, alert.message_id);
    return this.ctx.sessionRepo.findById(session.id) || session;
  }

  match(accountId, messageId) {
    const alert = this.ctx.db.queryOne('SELECT * FROM oc_bank_alerts WHERE message_id = ?', [messageId]);
    const claims = this.claimsFor(accountId, alert.utr);
    if (!claims.length) return this.attachToOpenPayment(accountId, alert);

    if (claims.length > 1) {
      this.holdSessions(claims, 'GMAIL_DUPLICATE_REFERENCE');
      this.setAlert(messageId, 'HELD', 'GMAIL_DUPLICATE_REFERENCE', null);
      return { status: 'HELD', reason: 'GMAIL_DUPLICATE_REFERENCE' };
    }
    const [session] = claims;
    // Two alerts disagreeing about one UTR is never settled automatically, even if the claim came later.
    const conflicting = this.ctx.db.queryOne(
      "SELECT 1 AS x FROM oc_bank_alerts WHERE receiving_account_id = ? AND utr = ? AND status = 'CONFLICT'",
      [accountId, alert.utr]
    );
    if (conflicting) return this.hold(session, messageId, 'GMAIL_CONFLICTING_ALERTS');
    if (session.manualReviewReason) {
      // An admin or an earlier check already took this payment out of the automatic path.
      return { status: 'RECEIVED', reason: 'SESSION_ON_HOLD' };
    }
    if (BigInt(session.amountPaise) !== BigInt(alert.amount_paise)) {
      return this.hold(session, messageId, 'GMAIL_AMOUNT_MISMATCH');
    }
    const purchase = this.store.purchase(session.id);
    if (purchase?.payer_vpa && alert.payer_vpa && purchase.payer_vpa !== alert.payer_vpa) {
      return this.hold(session, messageId, 'GMAIL_PAYER_MISMATCH');
    }
    const receivedAt = Date.parse(alert.received_at);
    const earliest = new Date(session.createdAt).getTime() - this.config.gmail.earlySkewMinutes * MS_PER_MINUTE;
    const latest = new Date(session.expiresAt).getTime() + this.config.gmail.lateMinutes * MS_PER_MINUTE;
    if (receivedAt < earliest || receivedAt > latest) {
      return this.hold(session, messageId, 'GMAIL_ALERT_OUTSIDE_WINDOW');
    }

    const updated = this.ctx.sessionRepo.transitionToTerminal(session.id, PaymentStatus.RECONCILED);
    if (updated.status !== PaymentStatus.RECONCILED) return this.hold(session, messageId, 'GMAIL_TRANSITION_REJECTED');
    this.setAlert(messageId, 'MATCHED', null, session.id);
    this.ctx.auditRepo.log({
      merchantId: session.merchantId,
      entityType: 'PAYMENT_SESSION',
      entityId: session.id,
      action: 'GMAIL_ALERT_RECONCILED',
      actorType: 'OBSERVER',
      details: { alertMessageId: messageId, amountPaise: String(alert.amount_paise), sender: alert.sender }
    });
    this.ctx.eventEmitter.emit('PAYMENT.RECONCILED', {
      paymentId: updated.id,
      orderId: updated.orderId,
      merchantId: updated.merchantId,
      amountPaise: updated.amountPaise,
      evidence: 'GMAIL_ALERT'
    });
    return { status: 'MATCHED', sessionId: session.id };
  }

  /**
   * No customer typed this UTR. If exactly one open payment of this exact amount was waiting when the
   * alert arrived, the alert is that payment: record its UTR on the session and run the normal checks.
   */
  attachToOpenPayment(accountId, alert) {
    const { autoEarlySeconds, autoLateMinutes } = this.config.gmail;
    const receivedAt = Date.parse(alert.received_at);
    // No payer UPI ID in the alert means nothing can tie it to an order. It waits for a customer's UTR.
    if (!alert.payer_vpa) return { status: 'RECEIVED', reason: 'NO_PAYER_IN_ALERT' };
    const candidates = this.ctx.db.query(`
      SELECT * FROM payment_sessions
      WHERE receiving_account_id = ? AND method = 'MANUAL_UPI' AND status = 'ACTIVE' AND amount_paise = ?
    `, [accountId, alert.amount_paise]).map(row => this.ctx.sessionRepo.mapRow(row)).filter(session => {
      const created = new Date(session.createdAt).getTime();
      return this.store.purchase(session.id)?.payer_vpa === alert.payer_vpa
        && new Date(session.expiresAt).getTime() > Date.now()
        && receivedAt >= created - autoEarlySeconds * 1000
        && receivedAt <= created + (this.config.payWindowMinutes + autoLateMinutes) * MS_PER_MINUTE;
    });
    if (!candidates.length) return { status: 'RECEIVED' }; // may still be claimed by a customer's UTR later
    if (candidates.length > 1) {
      for (const session of candidates) {
        this.ctx.auditRepo.log({
          merchantId: session.merchantId, entityType: 'PAYMENT_SESSION', entityId: session.id,
          action: 'GMAIL_ALERT_AMBIGUOUS', actorType: 'OBSERVER', details: { alertMessageId: alert.message_id }
        });
        this.ctx.eventEmitter.emit('PAYMENT.MANUAL_REVIEW', {
          paymentId: session.id, orderId: session.orderId, merchantId: session.merchantId, reason: 'GMAIL_AMBIGUOUS_SESSIONS'
        });
      }
      this.setAlert(alert.message_id, 'HELD', 'GMAIL_AMBIGUOUS_SESSIONS', null);
      return { status: 'HELD', reason: 'GMAIL_AMBIGUOUS_SESSIONS' };
    }
    const [session] = candidates;
    try {
      this.ctx.sessionRepo.submitManualUtr(session.id, alert.utr);
    } catch {
      this.setAlert(alert.message_id, 'HELD', 'GMAIL_UTR_NOT_ATTACHABLE', session.id);
      return { status: 'HELD', reason: 'GMAIL_UTR_NOT_ATTACHABLE' };
    }
    this.ctx.auditRepo.log({
      merchantId: session.merchantId, entityType: 'PAYMENT_SESSION', entityId: session.id,
      action: 'GMAIL_ALERT_ATTACHED', actorType: 'OBSERVER', details: { alertMessageId: alert.message_id }
    });
    return this.match(accountId, alert.message_id);
  }

  hold(session, messageId, reason) {
    this.holdSessions([session], reason);
    this.setAlert(messageId, 'HELD', reason, session.id);
    return { status: 'HELD', reason };
  }

  holdClaims(accountId, utr, reason) {
    this.holdSessions(this.claimsFor(accountId, utr), reason);
  }

  holdSessions(sessions, reason) {
    for (const session of sessions) {
      this.ctx.db.execute('UPDATE payment_sessions SET manual_review_reason = ? WHERE id = ?', [reason, session.id]);
      this.ctx.auditRepo.log({
        merchantId: session.merchantId,
        entityType: 'PAYMENT_SESSION',
        entityId: session.id,
        action: 'GMAIL_ALERT_CONFLICT_HELD',
        actorType: 'OBSERVER',
        details: { reason }
      });
      this.ctx.eventEmitter.emit('PAYMENT.MANUAL_REVIEW', {
        paymentId: session.id,
        orderId: session.orderId,
        merchantId: session.merchantId,
        reason
      });
    }
  }

  setAlert(messageId, status, reason, sessionId) {
    this.ctx.db.execute('UPDATE oc_bank_alerts SET status = ?, reason = ?, session_id = ? WHERE message_id = ?',
      [status, reason, sessionId, messageId]);
  }

  list() {
    return this.ctx.db.query(`
      SELECT message_id AS messageId, utr, amount_paise AS amountPaise, received_at AS receivedAt, payer_hint AS payerHint,
             sender, status, reason, created_at AS createdAt
      FROM oc_bank_alerts ORDER BY received_at DESC LIMIT 200
    `);
  }
}

/** Observer-token route used by the Gmail observer. */
export function registerOcGmailRoutes(server, ctx, config, alerts) {
  server.post('/api/v1/oc/gmail/alerts', async (req, res) => {
    try {
      if (config.gmail.mode !== 'auto') throw new ApiError(404, 'NOT_FOUND', 'Not found.');
      let body;
      try {
        body = JSON.parse(await readRawBody(req, 4096));
      } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(400, 'MALFORMED_JSON', 'Body must be JSON.');
      }
      HttpServer.json(res, 200, alerts.ingest(body));
    } catch (error) {
      if (error instanceof ApiError) return HttpServer.json(res, error.status, { error: error.message, code: error.code });
      throw error;
    }
  });
}
