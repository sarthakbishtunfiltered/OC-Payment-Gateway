/** Official Creations: Gmail payment-alert verification. Synthetic emails and UTRs only; nothing here is bank settlement. */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const secret = () => crypto.randomBytes(32).toString('hex');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-gmail-test-'));
const SENDER = 'no-reply@alerts.example';
Object.assign(process.env, {
  NODE_ENV: 'test',
  OC_MODE: 'true',
  OC_ENVIRONMENT: 'test',
  OC_PUBLIC_URL: 'http://localhost:7000',
  OC_INTEGRATION_SECRET: secret(),
  OC_WEBHOOK_SECRET: secret(),
  OC_LINK_SECRET: secret(),
  ADMIN_API_TOKEN: secret(),
  OBSERVER_API_TOKEN: secret(),
  ENCRYPTION_MASTER_KEY: secret(),
  OC_GMAIL_RECONCILE: 'auto',
  OC_GMAIL_ALLOWED_SENDERS: SENDER,
  OC_WEBHOOK_URL: 'http://127.0.0.1:6293/hook',
  YOUPI_ALLOW_PRIVATE_WEBHOOKS: 'true',
  SQLITE_DB_PATH: path.join(tmp, 'gateway.sqlite'),
  WEBHOOK_RETRY_INTERVAL_MS: '600000'
});

const { Database } = await import('@youpi/db');
const { startServer } = await import('../index.js');
const { requestSignature } = await import('../oc/security.js');
const { loadOcConfig } = await import('../oc/config.js');
const { parseOcAlert, checkSenderAuthentication } = await import('../../../gmail-observer/src/oc-alerts.js');
const { GmailPoller } = await import('../../../gmail-observer/src/gmail-poller.js');

let base;
let api;
let db;
let receiver;
const hooks = [];

const signed = (body) => {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = crypto.randomBytes(16).toString('hex');
  return {
    'Content-Type': 'application/json',
    'X-OC-Timestamp': timestamp,
    'X-OC-Nonce': nonce,
    'X-OC-Signature': requestSignature(process.env.OC_INTEGRATION_SECRET, { timestamp, nonce, method: 'POST', path: '/api/v1/oc/sessions', body })
  };
};
let counter = 2000;
async function newSession(amountPaise = 54900, category = 'digital_presence', payer = `payer${counter + 1}@testbank`) {
  const body = JSON.stringify({
    purchaseId: `OC-GM-${++counter}`, category, service: 'Business website', amountPaise, currency: 'INR',
    returnUrl: 'https://officialcreations.online/return', customer: { name: 'Test Customer', email: `b${counter}@example.com`, phone: '+919000000000' }
  });
  const res = await fetch(`${base}/api/v1/oc/sessions`, { method: 'POST', body, headers: signed(body) });
  assert.equal(res.status, 201);
  const session = await res.json();
  if (payer) {
    // The customer tells checkout which UPI ID will pay; only then is the QR code shown.
    const set = await fetch(`${base}/api/v1/oc/checkout/${session.gatewayPaymentId}/payer`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-OC-Session': tokenOf(session.checkoutUrl) }, body: JSON.stringify({ upiId: payer })
    });
    assert.equal(set.status, 200);
  }
  return { ...session, payer };
}
const tokenOf = url => new URL(url).hash.slice(3);
const submit = async (session, reference) => (await fetch(`${base}/api/v1/oc/checkout/${session.gatewayPaymentId}/reference`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'X-OC-Session': tokenOf(session.checkoutUrl) }, body: JSON.stringify({ reference })
})).json();
const phase = async session => (await (await fetch(`${base}/api/v1/oc/checkout/${session.gatewayPaymentId}`, { headers: { 'X-OC-Session': tokenOf(session.checkoutUrl) } })).json()).phase;
const alertBody = (over = {}) => ({
  messageId: `m${crypto.randomBytes(6).toString('hex')}`, utr: String(crypto.randomInt(100000000000, 999999999999)), sender: SENDER,
  amountPaise: 54900, receivedAt: new Date().toISOString(), authPassed: true, authDetail: 'DKIM_PASS', payerHint: 'ab***@bank', ...over
});
const alertFor = (session, over = {}) => alertBody({ amountPaise: session.amountPaise, payerVpa: session.payer, ...over });
const post = async (body, token = process.env.OBSERVER_API_TOKEN) => {
  const res = await fetch(`${base}/api/v1/oc/gmail/alerts`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body)
  });
  return { status: res.status, data: await res.json() };
};
const adminGet = async url => (await fetch(`${base}/api/v1/admin/${url}`, { headers: { Authorization: `Bearer ${process.env.ADMIN_API_TOKEN}` } })).json();
const waitFor = async (check, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return; await new Promise(r => setTimeout(r, 25)); }
  assert.fail('timed out');
};

describe('Gmail alert parsing and sender authentication', () => {
  const GOOD_AUTH = ['mx.google.com; dkim=pass header.i=@alerts.example header.s=s1 header.b=abc; spf=pass smtp.mailfrom=alerts.example; dmarc=pass (p=NONE) header.from=alerts.example'];
  const email = (over = {}) => ({
    messageId: 'abc123', from: `Alerts <${SENDER}>`, subject: 'You received ₹1.0 in your account',
    body: 'You have successfully received ---- ₹1.0 ---- from person@bank Transaction ID : XYZ1 Updated Balance : ₹970.01 UTR : 123456789012 If this was not you, call us.',
    authResults: GOOD_AUTH, internalDate: String(Date.now()), ...over
  });

  test('reads one amount in paise, one UTR and a masked payer from a credit alert', () => {
    const result = parseOcAlert(email(), [SENDER]);
    assert.equal(result.ok, true);
    assert.equal(result.alert.amountPaise, 100);
    assert.equal(result.alert.utr, '123456789012');
    assert.equal(result.alert.authPassed, true);
    assert.equal(result.alert.payerHint, 'pe***@bank');
    assert.equal(result.alert.payerVpa, 'person@bank');
    const two = parseOcAlert(email({ body: email().body.replace('from person@bank', 'from person@bank from other@bank') }), [SENDER]);
    assert.equal(two.alert.payerVpa, null, 'two different payers named: none is trusted');
    assert.equal('body' in result.alert, false);
  });

  test('ignores other senders, debits, missing or ambiguous amounts and UTRs', () => {
    assert.equal(parseOcAlert(email({ from: 'x@evil.example' }), [SENDER]).reason, 'SENDER_NOT_ALLOWED');
    assert.equal(parseOcAlert(email({ from: `${SENDER}.evil.example` }), [SENDER]).reason, 'SENDER_NOT_ALLOWED');
    assert.equal(parseOcAlert(email({ subject: 'You sent ₹50', body: '₹50 debited. UTR : 123456789012' }), [SENDER]).reason, 'NOT_A_CREDIT');
    assert.equal(parseOcAlert(email({ subject: 'received ₹5', body: 'credited ₹6 UTR : 123456789012' }), [SENDER]).reason, 'AMOUNT_NOT_FOUND_OR_AMBIGUOUS');
    assert.equal(parseOcAlert(email({ subject: 'Hello', body: 'No amount. received soon' }), [SENDER]).reason, 'AMOUNT_NOT_FOUND_OR_AMBIGUOUS');
    assert.equal(parseOcAlert(email({ body: 'received ₹1.0 UTR : 123456789012 and UTR : 210987654321' }), [SENDER]).reason, 'UTR_NOT_FOUND_OR_AMBIGUOUS');
    assert.equal(parseOcAlert(email({ body: 'received ₹1.0 no reference here' }), [SENDER]).reason, 'UTR_NOT_FOUND_OR_AMBIGUOUS');
    assert.equal(parseOcAlert(email({ internalDate: undefined }), [SENDER]).reason, 'NO_RECEIPT_TIME');
  });

  test('trusts only the authentication result Gmail added for its own server', () => {
    assert.equal(checkSenderAuthentication(GOOD_AUTH, SENDER).ok, true);
    assert.equal(checkSenderAuthentication([], SENDER).detail, 'NO_GMAIL_AUTH_RESULTS');
    // A forger can write any header into the message, but cannot make it Gmail's own.
    assert.equal(checkSenderAuthentication(['evil.example; dkim=pass header.i=@alerts.example'], SENDER).ok, false);
    assert.equal(checkSenderAuthentication(['mx.google.com; dkim=fail header.i=@alerts.example; spf=fail; dmarc=fail header.from=alerts.example'], SENDER).ok, false);
    // A valid signature from some other domain does not vouch for this sender.
    assert.equal(checkSenderAuthentication(['mx.google.com; dkim=pass header.i=@evil.example; spf=pass'], SENDER).ok, false);
    assert.equal(checkSenderAuthentication(['mx.google.com; dkim=pass header.i=@notalerts.example'], SENDER).ok, false);
    assert.equal(checkSenderAuthentication(['mx.google.com; dmarc=pass (p=REJECT) header.from=alerts.example'], SENDER).detail, 'DMARC_PASS');
  });
});

describe('Gmail alert configuration', () => {
  const base = () => ({ ...process.env });
  test('auto mode needs exact sender addresses and a distinct observer token', () => {
    assert.equal(loadOcConfig(base()).gmail.mode, 'auto');
    assert.throws(() => loadOcConfig({ ...base(), OC_GMAIL_ALLOWED_SENDERS: '' }), /OC_GMAIL_ALLOWED_SENDERS/);
    assert.throws(() => loadOcConfig({ ...base(), OC_GMAIL_ALLOWED_SENDERS: 'alerts.example' }), /full email address/);
    assert.throws(() => loadOcConfig({ ...base(), OBSERVER_API_TOKEN: 'short' }), /OBSERVER_API_TOKEN/);
    assert.throws(() => loadOcConfig({ ...base(), OBSERVER_API_TOKEN: process.env.ADMIN_API_TOKEN }), /differ/);
    assert.throws(() => loadOcConfig({ ...base(), OC_GMAIL_RECONCILE: 'yes' }), /"off" or "auto"/);
    assert.equal(loadOcConfig({ ...base(), OC_GMAIL_RECONCILE: 'off' }).gmail.mode, 'off');
  });
});

describe('Gmail alerts confirm payments', () => {
  before(async () => {
    receiver = http.createServer((req, res) => {
      let raw = '';
      req.on('data', c => { raw += c; });
      req.on('end', () => { hooks.push(JSON.parse(raw)); res.end('ok'); });
    });
    await new Promise(r => receiver.listen(6293, '127.0.0.1', r));
    db = new Database({ dbPath: process.env.SQLITE_DB_PATH });
    api = await startServer(6393, db);
    base = 'http://127.0.0.1:6393';
    const added = await (await fetch(`${base}/api/v1/admin/upi-accounts`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.ADMIN_API_TOKEN}` },
      body: JSON.stringify({ upiId: 'synthetic-test@examplebank', payeeName: 'Official Creations Test' })
    })).json();
    await fetch(`${base}/api/v1/admin/upi-accounts/${added.account.id}/activate`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.ADMIN_API_TOKEN}` }, body: '{}'
    });
  });
  after(async () => {
    await api.close();
    db.close();
    receiver.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('only the observer or admin credential may report alerts', async () => {
    assert.equal((await post(alertBody(), null)).status, 401);
    assert.equal((await post(alertBody(), 'x'.repeat(64))).status, 401);
    assert.equal((await post(alertBody(), process.env.OC_INTEGRATION_SECRET)).status, 401);
    assert.equal((await post(alertBody())).status, 200);
  });

  test('the customer only pays: the alert confirms it with no UTR entered, and the webhook carries the UTR', async () => {
    const session = await newSession();
    assert.equal(await phase(session), 'PAY');
    const alert = alertFor(session);
    assert.equal((await post(alert)).data.status, 'MATCHED');
    assert.equal(await phase(session), 'CONFIRMED');
    await waitFor(() => hooks.some(h => h.purchaseId === session.purchaseId && h.paymentStatus === 'CONFIRMED'));
    const hook = hooks.find(h => h.purchaseId === session.purchaseId && h.paymentStatus === 'CONFIRMED');
    assert.equal(hook.verificationStatus, 'RECONCILED');
    assert.equal(hook.amountPaise, 54900);
    assert.equal(hook.utr, alert.utr);
    assert.equal(hook.paymentReference.length > 0, true);
  });

  test('the QR code is withheld until the payer UPI ID is given, and bad UPI IDs are refused', async () => {
    const session = await newSession(34900, 'internal_tools', null);
    const url = `${base}/api/v1/oc/checkout/${session.gatewayPaymentId}`;
    const headers = { 'Content-Type': 'application/json', 'X-OC-Session': tokenOf(session.checkoutUrl) };
    const before = await (await fetch(url, { headers })).json();
    assert.equal(before.needsPayer, true);
    assert.equal(before.upi, undefined, 'no QR yet');
    for (const bad of ['', 'nobody', 'a@b', 'two@@bank', 'name@bank.com', 'x'.repeat(80) + '@bank']) {
      const res = await fetch(`${url}/payer`, { method: 'POST', headers, body: JSON.stringify({ upiId: bad }) });
      assert.equal(res.status, 400, bad);
    }
    const ok = await fetch(`${url}/payer`, { method: 'POST', headers, body: JSON.stringify({ upiId: ' Some.One@TestBank ' }) });
    const view = await ok.json();
    assert.equal(ok.status, 200);
    assert.equal(view.needsPayer, false);
    assert.equal(view.payerVpa, 'so•••@testbank', 'only a masked UPI ID is shown back');
    assert.match(view.upi.uri, /^upi:\/\/pay/);
    assert.equal((await fetch(`${url}/payer`, { method: 'POST', headers: { ...headers, 'X-OC-Session': 'bad' }, body: JSON.stringify({ upiId: 'a.b@bank' }) })).status, 401);
    // Confirmed only by an alert from that UPI ID.
    await post(alertBody({ amountPaise: 34900, payerVpa: 'some.one@testbank' }));
    assert.equal(await phase(session), 'CONFIRMED');
  });

  test('two customers can pay the same amount at once; the same UPI ID cannot have two', async () => {
    const first = await newSession(34900, 'internal_tools', 'amit@testbank');
    const second = await newSession(34900, 'internal_tools', 'riya@testbank');
    const third = await newSession(34900, 'internal_tools', null);
    const res = await fetch(`${base}/api/v1/oc/checkout/${third.gatewayPaymentId}/payer`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-OC-Session': tokenOf(third.checkoutUrl) }, body: JSON.stringify({ upiId: 'AMIT@testbank' })
    });
    assert.equal(res.status, 409);
    const data = await res.json();
    assert.equal(data.code, 'PAYMENT_BUSY');
    assert.ok(data.retryAfterSeconds > 0);
    // Each alert settles only its own payer's payment.
    assert.equal((await post(alertFor(second))).data.status, 'MATCHED');
    assert.equal(await phase(second), 'CONFIRMED');
    assert.equal(await phase(first), 'PAY');
    assert.equal((await post(alertFor(first))).data.status, 'MATCHED');
    assert.equal(await phase(first), 'CONFIRMED');
    db.execute("UPDATE payment_sessions SET status = 'CANCELLED' WHERE id = ?", [third.gatewayPaymentId]);
  });

  test('a stranger paying the same amount from another UPI ID confirms nothing', async () => {
    const session = await newSession(54900, 'products', 'buyer@testbank');
    const stranger = await post(alertBody({ amountPaise: 54900, payerVpa: 'stranger@testbank' }));
    assert.equal(stranger.data.status, 'RECEIVED');
    assert.equal(await phase(session), 'PAY');
    // An alert that names no payer cannot be tied to an order either.
    const unnamed = await post(alertBody({ amountPaise: 54900 }));
    assert.equal(unnamed.data.reason, 'NO_PAYER_IN_ALERT');
    assert.equal(await phase(session), 'PAY');
    assert.equal((await post(alertFor(session))).data.status, 'MATCHED');
    assert.equal(await phase(session), 'CONFIRMED');
  });

  test('an alert from before the payment is not attached to it', async () => {
    const session = await newSession(34900, 'internal_tools');
    const early = await post(alertFor(session, { receivedAt: new Date(Date.now() - 10 * 60_000).toISOString() }));
    assert.equal(early.data.status, 'RECEIVED');
    assert.equal(await phase(session), 'PAY');
    await post(alertFor(session));
    assert.equal(await phase(session), 'CONFIRMED');
  });

  test('two open payments with one amount and one payer (forced) are never guessed between', async () => {
    const one = await newSession(54900, 'products', 'twin@testbank');
    const two = await newSession(39900, 'business_operations', 'twin@testbank');
    db.execute('UPDATE payment_sessions SET amount_paise = 54900 WHERE id = ?', [two.gatewayPaymentId]);
    const result = await post(alertFor(one));
    assert.equal(result.data.reason, 'GMAIL_AMBIGUOUS_SESSIONS');
    assert.equal(await phase(one), 'PAY');
    assert.equal(await phase(two), 'PAY');
    db.execute("UPDATE payment_sessions SET status = 'CANCELLED' WHERE id IN (?, ?)", [one.gatewayPaymentId, two.gatewayPaymentId]);
  });

  test('on the UTR path, an alert from a different payer than the customer named is held', async () => {
    const session = await newSession(34900, 'internal_tools', 'owner@testbank');
    const reference = String(crypto.randomInt(100000000000, 999999999999));
    await submit(session, reference);
    const result = await post(alertBody({ utr: reference, amountPaise: 34900, payerVpa: 'someone.else@testbank' }));
    assert.equal(result.data.reason, 'GMAIL_PAYER_MISMATCH');
    assert.equal(await phase(session), 'UNDER_REVIEW');
  });

  test('customer submits the UTR first, then the alert arrives: confirmed', async () => {
    const session = await newSession(34900, 'internal_tools');
    const reference = String(crypto.randomInt(100000000000, 999999999999));
    assert.equal((await submit(session, reference)).phase, 'VERIFYING');
    const result = await post(alertBody({ utr: reference, amountPaise: 34900 }));
    assert.equal(result.data.status, 'MATCHED');
    assert.equal(await phase(session), 'CONFIRMED');
  });

  test('a UTR typed by the customer with no alert never confirms', async () => {
    const session = await newSession();
    assert.equal((await submit(session, String(crypto.randomInt(100000000000, 999999999999)))).phase, 'VERIFYING');
    await new Promise(r => setTimeout(r, 200));
    assert.equal(await phase(session), 'VERIFYING');
  });

  test('a wrong amount is held for review, not confirmed', async () => {
    const session = await newSession();
    const reference = String(crypto.randomInt(100000000000, 999999999999));
    await submit(session, reference);
    const result = await post(alertBody({ utr: reference, amountPaise: 100 }));
    assert.equal(result.data.reason, 'GMAIL_AMOUNT_MISMATCH');
    assert.equal(await phase(session), 'UNDER_REVIEW');
  });

  test('an alert that is not authenticated is rejected and confirms nothing', async () => {
    const session = await newSession();
    const reference = String(crypto.randomInt(100000000000, 999999999999));
    await submit(session, reference);
    const result = await post(alertBody({ utr: reference, authPassed: false, authDetail: 'SENDER_NOT_AUTHENTICATED' }));
    assert.equal(result.data.status, 'REJECTED');
    assert.equal(await phase(session), 'VERIFYING');
    const stored = (await adminGet('oc/gmail')).alerts.find(a => a.utr === reference);
    assert.equal(stored, undefined, 'unauthenticated mail is not stored');
  });

  test('an old credit for the same UTR cannot settle a newer session', async () => {
    const session = await newSession();
    const reference = String(crypto.randomInt(100000000000, 999999999999));
    await submit(session, reference);
    const old = new Date(Date.now() - 3 * 3_600_000).toISOString();
    assert.equal((await post(alertBody({ utr: reference, receivedAt: old }))).data.reason, 'GMAIL_ALERT_OUTSIDE_WINDOW');
    assert.equal(await phase(session), 'UNDER_REVIEW');
  });

  test('repeated and duplicate alerts have no second effect', async () => {
    const session = await newSession();
    const alert = alertFor(session);
    assert.equal((await post(alert)).data.status, 'MATCHED');
    assert.equal(await phase(session), 'CONFIRMED');
    assert.equal((await post(alert)).data.duplicate, true);
    assert.equal((await post({ ...alert, messageId: 'other-message-id-1' })).data.status, 'DUPLICATE');
    const rows = db.query('SELECT status FROM oc_bank_alerts WHERE utr = ?', [alert.utr]);
    assert.deepEqual(rows.map(r => r.status).sort(), ['DUPLICATE', 'MATCHED']);
  });

  test('two alerts that disagree about one UTR hold the payment even if the customer claims later', async () => {
    const first = alertBody({ amountPaise: 54900 });
    assert.equal((await post(first)).data.status, 'RECEIVED');
    assert.equal((await post({ ...first, messageId: 'other-message-id-2', amountPaise: 99900 })).data.status, 'CONFLICT');
    const session = await newSession();
    await submit(session, first.utr);
    assert.equal(await phase(session), 'UNDER_REVIEW');
  });

  test('a UTR cannot confirm two sessions', async () => {
    const one = await newSession(54900);
    const two = await newSession(39900, 'business_operations');
    const alert = alertBody();
    await submit(one, alert.utr);
    assert.equal((await submit(two, alert.utr)).code, 'REFERENCE_ALREADY_USED');
    await post(alert);
    assert.equal(await phase(one), 'CONFIRMED');
    assert.notEqual(await phase(two), 'CONFIRMED');
    db.execute("UPDATE payment_sessions SET status = 'CANCELLED' WHERE id = ?", [two.gatewayPaymentId]);
  });

  test('a payment an admin has put on hold is not auto-confirmed', async () => {
    const session = await newSession();
    const reference = String(crypto.randomInt(100000000000, 999999999999));
    await submit(session, reference);
    const hold = await fetch(`${base}/api/v1/admin/oc/sessions/${session.gatewayPaymentId}/hold`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.ADMIN_API_TOKEN}` }, body: JSON.stringify({ reason: 'Looks odd' })
    });
    assert.equal(hold.status, 200);
    assert.equal((await post(alertBody({ utr: reference }))).data.reason, 'SESSION_ON_HOLD');
    assert.equal(await phase(session), 'UNDER_REVIEW');
  });

  test('rejects senders off the allowlist and malformed alerts', async () => {
    assert.equal((await post(alertBody({ sender: 'no-reply@evil.example' }))).status, 403);
    assert.equal((await post(alertBody({ utr: '123' }))).status, 400);
    assert.equal((await post(alertBody({ amountPaise: 549.5 }))).status, 400);
    assert.equal((await post(alertBody({ amountPaise: -5 }))).status, 400);
    assert.equal((await post(alertBody({ messageId: 'bad id!' }))).status, 400);
    assert.equal((await post(alertBody({ receivedAt: 'yesterday' }))).status, 400);
    assert.equal((await post(alertBody({ authPassed: 'yes' }))).status, 400);
  });

  test('admin sees alerts and the reader status; no secrets or email bodies are stored', async () => {
    const data = await adminGet('oc/gmail');
    assert.equal(data.mode, 'auto');
    assert.deepEqual(data.allowedSenders, [SENDER]);
    assert.ok(data.alerts.length > 3);
    assert.ok(!JSON.stringify(data).includes(process.env.OBSERVER_API_TOKEN));
    const columns = db.query('PRAGMA table_info(oc_bank_alerts)').map(c => c.name);
    assert.ok(!columns.some(c => /body|subject|raw|text/i.test(c)));
  });

  test('the poller reads Gmail (mocked), sends only a summary, and the payment confirms', async () => {
    const utrValue = String(crypto.randomInt(100000000000, 999999999999));
    const session = await newSession(54900, 'digital_presence', 'payer@bank');
    await submit(session, utrValue);
    const body = `You have successfully received ---- ₹549.00 ---- from payer@bank UTR : ${utrValue} Updated Balance : ₹9,999.00`;
    const seen = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const href = String(url);
      if (href.startsWith('https://oauth2.googleapis.com/')) return Response.json({ access_token: 'mock', expires_in: 3600 });
      if (href.startsWith('https://gmail.googleapis.com/') && href.includes('/messages?')) {
        seen.push(decodeURIComponent(href));
        return Response.json({ messages: [{ id: 'gmailmock1' }] });
      }
      if (href.startsWith('https://gmail.googleapis.com/') && href.includes('/messages/gmailmock1')) {
        return Response.json({
          id: 'gmailmock1', internalDate: String(Date.now()),
          payload: {
            mimeType: 'text/plain', body: { data: Buffer.from(body).toString('base64url') },
            headers: [
              { name: 'From', value: `Alerts <${SENDER}>` },
              { name: 'Subject', value: 'You received ₹549.00 in your account' },
              { name: 'Authentication-Results', value: 'mx.google.com; dkim=pass header.i=@alerts.example header.s=s1; spf=pass' }
            ]
          }
        });
      }
      return realFetch(url, init);
    };
    try {
      const poller = new GmailPoller({ apiBaseUrl: base, storagePath: path.join(tmp, 'processed.json') });
      assert.equal(poller.ocMode, true);
      assert.equal(poller.pollIntervalMs, 30000);
      poller.setCredentials({ clientId: 'id', clientSecret: 'secret', refreshToken: 'refresh' });
      await poller.pollCycle();
      assert.match(seen[0], /from:\(no-reply@alerts\.example\) newer_than:3d/);
      assert.ok(poller.lastSuccessfulPollAt instanceof Date, 'a good check is recorded');
      assert.equal(poller.lastPollError, null);
      assert.equal(poller.ocCounts.USED, 1);
      assert.deepEqual(Object.keys(poller.ocRecent[0]).sort(), ['at', 'outcome', 'reason', 'ref'], 'the log holds no subject, body or full message ID');
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.equal(await phase(session), 'CONFIRMED');
    const stored = db.query('SELECT * FROM oc_bank_alerts WHERE utr = ?', [utrValue]);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].auth_detail, 'DKIM_PASS');
    assert.ok(!JSON.stringify(stored).includes('9,999'), 'the balance in the email is never stored');
  });

  test('the customer only pays; the poller (Gmail mocked) reads the alert and the payment confirms with no UTR entered', async () => {
    const utrValue = String(crypto.randomInt(100000000000, 999999999999));
    const session = await newSession(39900, 'business_operations', 'payer@bank');
    const body = `You have successfully received ---- ₹399.00 ---- from payer@bank UTR : ${utrValue} Updated Balance : ₹9,999.00`;
    const seen = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const href = String(url);
      if (href.startsWith('https://oauth2.googleapis.com/')) return Response.json({ access_token: 'mock', expires_in: 3600 });
      if (href.startsWith('https://gmail.googleapis.com/') && href.includes('/messages?')) {
        seen.push(decodeURIComponent(href));
        return Response.json({ messages: [{ id: 'gmailmock2' }] });
      }
      if (href.startsWith('https://gmail.googleapis.com/') && href.includes('/messages/gmailmock2')) {
        return Response.json({
          id: 'gmailmock2', internalDate: String(Date.now()),
          payload: {
            mimeType: 'text/plain', body: { data: Buffer.from(body).toString('base64url') },
            headers: [
              { name: 'From', value: `Alerts <${SENDER}>` },
              { name: 'Subject', value: 'You received ₹399.00 in your account' },
              { name: 'Authentication-Results', value: 'mx.google.com; dkim=pass header.i=@alerts.example header.s=s1; spf=pass' }
            ]
          }
        });
      }
      return realFetch(url, init);
    };
    try {
      const poller = new GmailPoller({ apiBaseUrl: base, storagePath: path.join(tmp, 'processed2.json') });
      assert.equal(poller.ocMode, true);
      assert.equal(poller.pollIntervalMs, 30000);
      poller.setCredentials({ clientId: 'id', clientSecret: 'secret', refreshToken: 'refresh' });
      await poller.pollCycle();
      assert.match(seen[0], /from:\(no-reply@alerts\.example\) newer_than:3d/);
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.equal(await phase(session), 'CONFIRMED');
    const stored = db.query('SELECT * FROM oc_bank_alerts WHERE utr = ?', [utrValue]);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].auth_detail, 'DKIM_PASS');
    assert.ok(!JSON.stringify(stored).includes('9,999'), 'the balance in the email is never stored');
  });

  test('the Gmail dashboard reports counts, the review queue and skipped mail without any mail content', async () => {
    const poller = new GmailPoller({ apiBaseUrl: base, storagePath: path.join(tmp, 'processed3.json') });
    const skipped = await poller.processOcEmail({ id: 'skip-1', from: 'Someone <evil@other.example>', subject: 'SECRET-SUBJECT', body: 'received ₹5 UTR : 123456789012' });
    assert.equal(skipped.ignored, true);
    assert.equal(poller.ocCounts.IGNORED, 1);
    assert.ok(!JSON.stringify(poller.ocRecent).includes('SECRET-SUBJECT'));
    assert.ok(!JSON.stringify(poller.ocRecent).includes('skip-1'), 'only a short hash of the message ID is kept');
    const view = await adminGet('oc/gmail');
    assert.ok(view.summary.counts.MATCHED >= 1);
    assert.ok(view.summary.counts.RECEIVED >= 1);
    assert.match(view.summary.lastAlertAt, /^\d{4}-/);
    assert.equal(typeof view.reviewQueue, 'number');
    const settings = await adminGet('oc/settings');
    assert.equal(settings.operations.gmailMode, 'auto');
    assert.deepEqual(settings.operations.gmailAllowedSenders, [SENDER]);
    assert.ok(!JSON.stringify(settings).includes(process.env.ADMIN_API_TOKEN), 'no secret in settings');
  });

  test('a receipt exists only for a confirmed payment and carries no invented tax details', async () => {
    const open = await newSession(34900, 'internal_tools');
    const pending = await adminGet(`oc/sessions?q=${open.purchaseId}`);
    const id = pending.items[0].id;
    const early = await fetch(`${base}/api/v1/admin/oc/sessions/${id}/receipt`, { headers: { Authorization: `Bearer ${process.env.ADMIN_API_TOKEN}` } });
    assert.equal(early.status, 409);
    await post(alertFor(open));
    const receipt = await adminGet(`oc/sessions/${id}/receipt`);
    assert.match(receipt.receiptNumber, /^OCR-/);
    assert.equal(receipt.amountPaise, 34900);
    assert.match(receipt.bankReference, /^\d{12}$/);
    assert.match(receipt.note, /not a tax invoice/i);
    assert.ok(!('gst' in receipt) && !JSON.stringify(receipt).match(/GSTIN/i));
  });

  test('the webhook says how a payment was confirmed: alert or administrator override', async () => {
    const byAlert = await newSession(34900, 'internal_tools');
    await post(alertFor(byAlert));
    await waitFor(() => hooks.some(h => h.purchaseId === byAlert.purchaseId && h.paymentStatus === 'CONFIRMED'));
    assert.equal(hooks.find(h => h.purchaseId === byAlert.purchaseId && h.paymentStatus === 'CONFIRMED').confirmedBy, 'GMAIL_ALERT');
    const manual = await newSession(34900, 'internal_tools');
    const id = (await adminGet(`oc/sessions?q=${manual.purchaseId}`)).items[0].id;
    const res = await fetch(`${base}/api/v1/admin/oc/sessions/${id}/approve`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.ADMIN_API_TOKEN}` }, body: JSON.stringify({ reason: 'Seen in bank app' })
    });
    assert.equal(res.status, 200);
    await waitFor(() => hooks.some(h => h.purchaseId === manual.purchaseId && h.paymentStatus === 'CONFIRMED'));
    const hook = hooks.find(h => h.purchaseId === manual.purchaseId && h.paymentStatus === 'CONFIRMED');
    assert.equal(hook.confirmedBy, 'ADMIN_OVERRIDE');
    assert.equal(hook.verificationStatus, 'RECONCILED');
    // A late alert for an already-approved payment does not change it or confirm anything twice.
    await post(alertFor(manual));
    assert.equal(await phase(manual), 'CONFIRMED');
  });
});
