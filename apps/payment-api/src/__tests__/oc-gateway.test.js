/** Official Creations gateway, end to end. All data is synthetic; nothing here is bank settlement. */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const secret = () => crypto.randomBytes(32).toString('hex');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-test-'));
Object.assign(process.env, {
  NODE_ENV: 'test',
  OC_MODE: 'true',
  OC_ENVIRONMENT: 'test',
  OC_PUBLIC_URL: 'http://localhost:7000',
  OC_INTEGRATION_SECRET: secret(),
  OC_WEBHOOK_SECRET: secret(),
  OC_LINK_SECRET: secret(),
  ADMIN_API_TOKEN: secret(),
  OC_VIEWER_TOKEN: secret(),
  ENCRYPTION_MASTER_KEY: secret(),
  OC_WEBHOOK_URL: 'http://127.0.0.1:6291/hook',
  YOUPI_ALLOW_PRIVATE_WEBHOOKS: 'true',
  SQLITE_DB_PATH: path.join(tmp, 'gateway.sqlite'),
  WEBHOOK_RETRY_INTERVAL_MS: '600000'
});

const { Database } = await import('@youpi/db');
const { startServer } = await import('../index.js');
const { requestSignature, createCheckoutToken } = await import('../oc/security.js');
const { loadOcConfig } = await import('../oc/config.js');

let port = 6292;
let base;
let api;
let db;
let receiver;
const hooks = [];

const boot = async () => {
  db = new Database({ dbPath: process.env.SQLITE_DB_PATH });
  // A new port per boot avoids reusing a pooled connection to the stopped server.
  api = await startServer(++port, db);
  base = `http://127.0.0.1:${port}`;
};
const stop = async () => {
  await api.close();
  db.close();
};

function signed(method, url, body = '', { key = process.env.OC_INTEGRATION_SECRET, ts, nonce } = {}) {
  const timestamp = String(ts ?? Math.floor(Date.now() / 1000));
  const id = nonce ?? crypto.randomBytes(16).toString('hex');
  return {
    'Content-Type': 'application/json',
    'X-OC-Timestamp': timestamp,
    'X-OC-Nonce': id,
    'X-OC-Signature': requestSignature(key, { timestamp, nonce: id, method, path: url, body })
  };
}

let counter = 1000;
const purchase = (over = {}) => ({
  purchaseId: `OC-TEST-${++counter}`,
  category: 'digital_presence',
  service: 'Business website',
  amountPaise: 54900,
  currency: 'INR',
  returnUrl: 'https://officialcreations.online/purchase/return',
  businessName: 'Synthetic Traders',
  customer: { name: 'Test Customer', email: `buyer${counter}@example.com`, phone: '+919000000000' },
  ...over
});

async function create(payload, options) {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const res = await fetch(`${base}/api/v1/oc/sessions`, {
    method: 'POST', body, headers: signed('POST', '/api/v1/oc/sessions', body, options)
  });
  return { status: res.status, data: await res.json() };
}

const tokenOf = url => new URL(url).hash.slice(3);
const view = async (id, token) => {
  const res = await fetch(`${base}/api/v1/oc/checkout/${id}`, { headers: { 'X-OC-Session': token } });
  return { status: res.status, data: await res.json() };
};
const submit = async (session, reference) => {
  const res = await fetch(`${base}/api/v1/oc/checkout/${session.gatewayPaymentId}/reference`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-OC-Session': tokenOf(session.checkoutUrl) },
    body: JSON.stringify({ reference })
  });
  return { status: res.status, data: await res.json() };
};
const admin = async (url, body, token = process.env.ADMIN_API_TOKEN) => {
  const res = await fetch(`${base}/api/v1/admin/${url}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: res.status, data: await res.json() };
};

const dayOffset = days => {
  const ist = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(Date.now() + days * 86_400_000));
  return ist.split('-').reverse().join('/');
};
let accountId;
const statement = async (rows) => admin('statements/import', {
  receivingAccountId: accountId,
  csv: ['Date,Narration,Chq./Ref.No.,Value Dt,Withdrawal Amt.,Deposit Amt.,Closing Balance',
    ...rows.map(r => `${r.date || dayOffset(0)},UPI-SYNTHETIC-${r.utr}-TEST,${r.utr},${r.date || dayOffset(0)},,${r.amount},1000.00`)].join('\n')
});
const utr = () => String(crypto.randomInt(100000000000, 999999999999));
const waitFor = async (check, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise(r => setTimeout(r, 25));
  }
  assert.fail('timed out');
};
const hooksFor = id => hooks.filter(h => h.body.purchaseId === id);

describe('Official Creations gateway', () => {
  before(async () => {
    receiver = http.createServer((req, res) => {
      let raw = '';
      req.on('data', c => { raw += c; });
      req.on('end', () => {
        hooks.push({ raw, headers: req.headers, body: JSON.parse(raw) });
        res.end('ok');
      });
    });
    await new Promise(r => receiver.listen(6291, '127.0.0.1', r));
    await boot();
  });

  after(async () => {
    await stop();
    receiver.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('refuses to open checkout while the receiving account is the placeholder', async () => {
    const { status, data } = await create(purchase());
    assert.equal(status, 503);
    assert.equal(data.code, 'RECEIVING_ACCOUNT_NOT_CONFIGURED');
    const added = await admin('upi-accounts', { upiId: 'synthetic-test@examplebank', payeeName: 'Official Creations Test' });
    assert.equal(added.status, 201);
    accountId = added.data.account.id;
    assert.equal((await admin(`upi-accounts/${accountId}/activate`, {})).status, 200);
  });

  test('admin access needs a token, and the viewer role cannot write', async () => {
    assert.equal((await admin('oc/sessions', null, null)).status, 401);
    assert.equal((await admin('oc/sessions', null, 'x'.repeat(64))).status, 401);
    assert.equal((await admin('oc/sessions', null, process.env.OC_VIEWER_TOKEN)).status, 200);
    assert.equal((await admin('oc/settings', { brandName: 'X' }, process.env.OC_VIEWER_TOKEN)).status, 401);
    assert.equal((await admin('upi-accounts', { upiId: 'evil@bank' }, process.env.OC_VIEWER_TOKEN)).status, 401);
    assert.equal((await admin('statements/import', { csv: 'x' }, process.env.OC_VIEWER_TOKEN)).status, 401);
  });

  test('upstream routes that could mark money received are unreachable', async () => {
    for (const url of ['/api/v1/payments', '/api/v1/checkout/x/confirm-cod', '/api/v1/checkout/x/select-method',
      '/api/v1/checkout/x/simulate-observation', '/api/v1/pollers/events', '/api/v1/customer/send-otp',
      '/api/v1/admin/payments/x/confirm', '/api/v1/admin/counter-confirm', '/api/v1/admin/dev/simulator/inject']) {
      const res = await fetch(`${base}${url}`, {
        method: 'POST', body: '{}',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.ADMIN_API_TOKEN}` }
      });
      assert.equal(res.status, 404, url);
    }
  });

  test('rejects bad signatures, stale timestamps and replays', async () => {
    const payload = purchase();
    const body = JSON.stringify(payload);
    assert.equal((await create(body, { key: secret() })).data.code, 'INVALID_SIGNATURE');
    assert.equal((await create(body, { ts: Math.floor(Date.now() / 1000) - 3600 })).data.code, 'STALE_TIMESTAMP');
    const headers = signed('POST', '/api/v1/oc/sessions', body);
    const tampered = await fetch(`${base}/api/v1/oc/sessions`, { method: 'POST', headers, body: body.replace('54900', '100') });
    assert.equal(tampered.status, 401);
    assert.equal((await fetch(`${base}/api/v1/oc/sessions`, { method: 'POST', headers, body })).status, 201);
    const replay = await fetch(`${base}/api/v1/oc/sessions`, { method: 'POST', headers, body });
    assert.equal((await replay.json()).code, 'REPLAYED_REQUEST');
  });

  test('validates price, currency, category, purchase ID, return URL and consultations', async () => {
    const cases = [
      [{ amountPaise: 100 }, 'AMOUNT_MISMATCH'],
      [{ amountPaise: 549.5 }, 'INVALID_AMOUNT'],
      [{ currency: 'USD' }, 'INVALID_CURRENCY'],
      [{ category: 'consultation' }, 'UNKNOWN_CATEGORY'],
      [{ category: '__proto__' }, 'UNKNOWN_CATEGORY'],
      [{ service: 'Free consultation' }, 'CONSULTATION_NOT_PAYABLE'],
      [{ purchaseId: '../x' }, 'INVALID_PURCHASE_ID'],
      [{ returnUrl: 'https://evil.example/' }, 'INVALID_RETURN_URL'],
      [{ returnUrl: 'javascript:alert(1)' }, 'INVALID_RETURN_URL']
    ];
    for (const [over, code] of cases) assert.equal((await create(purchase(over))).data.code, code, code);
    for (const [category, amountPaise] of [['business_operations', 39900], ['internal_tools', 34900], ['products', 54900]]) {
      assert.equal((await create(purchase({ category, amountPaise }))).status, 201);
    }
  });

  test('a custom price needs an approved quotation bound to the purchase', async () => {
    const payload = purchase({ amountPaise: 149900 });
    const quote = await admin('oc/quotes', { purchaseId: payload.purchaseId, category: payload.category, amountPaise: 149900 });
    assert.equal(quote.status, 201);
    assert.equal((await create({ ...payload, quoteId: quote.data.id, amountPaise: 100 })).data.code, 'AMOUNT_MISMATCH');
    assert.equal((await create(purchase({ amountPaise: 149900, quoteId: quote.data.id }))).data.code, 'INVALID_QUOTE');
    assert.equal((await create({ ...payload, quoteId: quote.data.id })).status, 201);
  });

  test('one open payment per purchase; concurrent buyers are not queued', async () => {
    const payload = purchase();
    const results = await Promise.all([create(payload), create(payload), create(payload)]);
    assert.equal(new Set(results.map(r => r.data.gatewayPaymentId)).size, 1);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 200, 201]);
    assert.equal((await create({ ...payload, service: 'Something else' })).data.code, 'PURCHASE_CONFLICT');
    const others = await Promise.all([1, 2, 3, 4].map(() => create(purchase())));
    for (const other of others) {
      const page = await view(other.data.gatewayPaymentId, tokenOf(other.data.checkoutUrl));
      assert.equal(page.data.phase, 'PAY');
      assert.match(page.data.upi.uri, /am=549\.00/);
    }
  });

  test('checkout links are signed, scoped to one payment and expire', async () => {
    const a = (await create(purchase())).data;
    const b = (await create(purchase())).data;
    assert.equal((await view(a.gatewayPaymentId, tokenOf(b.checkoutUrl))).status, 401);
    assert.equal((await view(a.gatewayPaymentId, '')).status, 401);
    const old = createCheckoutToken(process.env.OC_LINK_SECRET, a.gatewayPaymentId, Date.now() - 1000);
    assert.equal((await view(a.gatewayPaymentId, old)).status, 401);
    const page = await view(a.gatewayPaymentId, tokenOf(a.checkoutUrl));
    assert.match(page.data.customer.email, /•••@/);
    assert.ok(!JSON.stringify(page.data).includes(process.env.OC_WEBHOOK_SECRET));
  });

  test('success: a reference stays pending until the bank statement matches, then confirms once', async () => {
    const payload = purchase();
    const session = (await create(payload)).data;
    const reference = utr();
    assert.equal((await submit(session, '123')).status, 400);
    assert.equal((await submit(session, reference)).data.phase, 'VERIFYING');
    assert.equal((await submit(session, reference)).data.phase, 'VERIFYING');
    await waitFor(() => hooksFor(payload.purchaseId).length === 1);
    assert.equal(hooksFor(payload.purchaseId)[0].body.paymentStatus, 'PENDING_VERIFICATION');
    assert.equal(hooksFor(payload.purchaseId)[0].body.verificationStatus, 'NOT_RECONCILED');

    assert.equal((await statement([{ utr: reference, amount: '549.00' }])).data.reconciled, 1);
    await waitFor(() => hooksFor(payload.purchaseId).length === 2);
    const hook = hooksFor(payload.purchaseId)[1];
    assert.equal(hook.body.paymentStatus, 'CONFIRMED');
    assert.equal(hook.body.verificationStatus, 'RECONCILED');
    assert.equal(hook.body.amountPaise, 54900);
    assert.equal(hook.body.currency, 'INR');
    assert.equal(hook.body.paymentReference, reference);
    assert.equal(hook.body.gatewayPaymentId, session.gatewayPaymentId);
    assert.ok(hook.body.eventId);
    assert.ok(!hook.raw.includes(payload.customer.email));
    const expected = `sha256=${crypto.createHmac('sha256', process.env.OC_WEBHOOK_SECRET)
      .update(`${hook.headers['x-oc-timestamp']}.${hook.raw}`).digest('hex')}`;
    assert.equal(hook.headers['x-oc-signature'], expected);

    // Duplicate bank line: no second confirmation and no second webhook.
    await statement([{ utr: reference, amount: '549.00' }]);
    await statement([{ utr: reference, amount: '549.00', date: dayOffset(1) }]);
    await new Promise(r => setTimeout(r, 200));
    assert.equal(hooksFor(payload.purchaseId).length, 2);
    assert.equal((await view(session.gatewayPaymentId, tokenOf(session.checkoutUrl))).data.phase, 'CONFIRMED');
    assert.equal((await create(payload)).data.status, 'CONFIRMED');
  });

  test('a reused reference and a wrong amount never confirm', async () => {
    const first = (await create(purchase())).data;
    const second = (await create(purchase())).data;
    const reference = utr();
    await submit(first, reference);
    assert.equal((await submit(second, reference)).data.code, 'REFERENCE_ALREADY_USED');
    assert.equal((await statement([{ utr: reference, amount: '54.90' }])).data.conflicts, 1);
    const page = await view(first.gatewayPaymentId, tokenOf(first.checkoutUrl));
    assert.equal(page.data.phase, 'UNDER_REVIEW');
    assert.ok((await admin('oc/statement-exceptions')).data.items.some(i => i.utr === reference));
  });

  test('delayed statements: next-day credit confirms, one outside the window is held', async () => {
    const late = (await create(purchase())).data;
    const tooLate = (await create(purchase())).data;
    const [a, b] = [utr(), utr()];
    await submit(late, a);
    await submit(tooLate, b);
    assert.equal((await statement([{ utr: a, amount: '549.00', date: dayOffset(2) }])).data.reconciled, 1);
    assert.equal((await statement([{ utr: b, amount: '549.00', date: dayOffset(9) }])).data.conflicts, 1);
  });

  test('failure: only an administrator rejection fails it, and a retry is then allowed', async () => {
    const payload = purchase();
    const session = (await create(payload)).data;
    await submit(session, utr());
    const url = `oc/sessions/${session.gatewayPaymentId}/reject`;
    assert.equal((await admin(url, { reason: 'x' })).status, 400);
    assert.equal((await admin(url, { reason: 'No such credit in bank' }, process.env.OC_VIEWER_TOKEN)).status, 401);
    assert.equal((await admin(url, { reason: 'No such credit in bank' })).data.status, 'FAILED');
    await waitFor(() => hooksFor(payload.purchaseId).some(h => h.body.paymentStatus === 'FAILED'));
    const retry = await create(payload);
    assert.equal(retry.status, 201);
    assert.notEqual(retry.data.gatewayPaymentId, session.gatewayPaymentId);
  });

  test('expiry: payment closes first, then the reference grace ends', async () => {
    const payload = purchase();
    const session = (await create(payload)).data;
    const set = minutes => db.execute('UPDATE payment_sessions SET expires_at = ? WHERE id = ?',
      [new Date(Date.now() + minutes * 60_000).toISOString(), session.gatewayPaymentId]);
    set(10);
    const grace = await view(session.gatewayPaymentId, tokenOf(session.checkoutUrl));
    assert.equal(grace.data.phase, 'REFERENCE_ONLY');
    assert.equal(grace.data.upi, undefined);
    set(-1);
    assert.equal((await view(session.gatewayPaymentId, tokenOf(session.checkoutUrl))).data.phase, 'EXPIRED');
    assert.equal((await submit(session, utr())).status, 409);
    await waitFor(() => hooksFor(payload.purchaseId).some(h => h.body.paymentStatus === 'EXPIRED'));
    assert.equal((await create(payload)).status, 201);
  });

  test('status lookup, search, history and restart recovery', async () => {
    const payload = purchase();
    const session = (await create(payload)).data;
    const reference = utr();
    await submit(session, reference);
    await stop();
    await boot();
    const url = `/api/v1/oc/sessions/${payload.purchaseId}`;
    const lookup = await (await fetch(`${base}${url}`, { headers: signed('GET', url) })).json();
    assert.equal(lookup.status, 'PENDING_VERIFICATION');
    for (const q of [payload.purchaseId, payload.customer.email, reference]) {
      assert.equal((await admin(`oc/sessions?q=${encodeURIComponent(q)}`)).data.items.length, 1, q);
    }
    assert.equal((await admin('oc/sessions?q=%25')).data.items.length, 0);
    assert.equal((await statement([{ utr: reference, amount: '549.00' }])).data.reconciled, 1);
    const detail = await admin(`oc/sessions/${session.gatewayPaymentId}`);
    assert.equal(detail.data.status, 'CONFIRMED');
    assert.ok(detail.data.events.some(e => e.action === 'BANK_STATEMENT_RECONCILED'));
  });

  test('live mode fails closed without recorded approval or strong secrets', () => {
    assert.throws(() => loadOcConfig({ ...process.env, OC_ENVIRONMENT: 'live' }), /APPROVAL/);
    assert.throws(() => loadOcConfig({ ...process.env, OC_INTEGRATION_SECRET: 'short' }), /32/);
    assert.throws(() => loadOcConfig({ ...process.env, OC_LINK_SECRET: process.env.OC_WEBHOOK_SECRET }), /different/);
  });
});
