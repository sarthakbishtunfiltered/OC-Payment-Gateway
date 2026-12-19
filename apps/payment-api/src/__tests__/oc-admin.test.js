/** Official Creations: admin payment creation, checkout links and quotations. Synthetic data only. */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const secret = () => crypto.randomBytes(32).toString('hex');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-admin-test-'));
Object.assign(process.env, {
  NODE_ENV: 'test', OC_MODE: 'true', OC_ENVIRONMENT: 'test', OC_PUBLIC_URL: 'http://localhost:7000',
  OC_INTEGRATION_SECRET: secret(), OC_WEBHOOK_SECRET: secret(), OC_LINK_SECRET: secret(), ADMIN_API_TOKEN: secret(),
  OC_VIEWER_TOKEN: secret(), ENCRYPTION_MASTER_KEY: secret(), OC_GMAIL_RECONCILE: 'off',
  SQLITE_DB_PATH: path.join(tmp, 'gateway.sqlite'), WEBHOOK_RETRY_INTERVAL_MS: '600000'
});
delete process.env.OC_WEBHOOK_URL;

const { Database } = await import('@youpi/db');
const { startServer } = await import('../index.js');
const { requestSignature } = await import('../oc/security.js');

let base;
let api;
let db;
const admin = async (url, body, token = process.env.ADMIN_API_TOKEN) => {
  const res = await fetch(`${base}/api/v1/admin/${url}`, {
    method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: res.status, data: await res.json() };
};
const customer = (n = 1) => ({ name: 'Test Customer', email: `admin-test${n}@example.com`, phone: '+919000000000' });
const tokenOf = url => new URL(url).hash.slice(3);
const checkout = async url => (await fetch(`${base}/api/v1/oc/checkout/${new URL(url).pathname.split('/').pop()}`, { headers: { 'X-OC-Session': tokenOf(url) } })).json();
let n = 0;

describe('admin payments, links and quotations', () => {
  before(async () => {
    db = new Database({ dbPath: process.env.SQLITE_DB_PATH });
    api = await startServer(6394, db);
    base = 'http://127.0.0.1:6394';
    const added = await admin('upi-accounts', { upiId: 'synthetic-test@examplebank', payeeName: 'Official Creations Test' });
    await admin(`upi-accounts/${added.data.account.id}/activate`, {});
  });
  after(async () => {
    await api.close();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('an administrator creates a payment at the catalogue price and gets a working checkout link', async () => {
    const { status, data } = await admin('oc/payments', { category: 'internal_tools', service: 'Internal tool build', customer: customer(++n) });
    assert.equal(status, 201);
    assert.equal(data.amountPaise, 34900, 'the price comes from the server catalogue');
    assert.match(data.purchaseId, /^OC-\d{8}-[0-9A-F]{6}$/);
    assert.match(data.checkoutUrl, /^http:\/\/localhost:7000\/checkout\/[0-9a-f-]+#t=/);
    const view = await checkout(data.checkoutUrl);
    assert.equal(view.phase, 'PAY');
    assert.equal(view.amountPaise, 34900);
    const uri = new URL(view.upi.uri);
    assert.equal(uri.protocol, 'upi:');
    assert.equal(uri.searchParams.get('pa'), 'synthetic-test@examplebank');
    assert.equal(uri.searchParams.get('am'), '349.00', 'the app opens with the exact amount');
    assert.equal(uri.searchParams.get('cu'), 'INR');
    assert.equal(view.customer.name, 'Test Customer');
    const detail = await admin(`oc/sessions/${data.id}`);
    assert.ok(detail.data.events.some(e => e.action === 'OC_ADMIN_PAYMENT_CREATED' && e.actor === 'ADMIN'));
    const list = await admin(`oc/sessions?q=${data.purchaseId}`);
    assert.equal(list.data.items.length, 1);
  });

  test('a custom price becomes a recorded quotation linked to the payment', async () => {
    const { status, data } = await admin('oc/payments', {
      purchaseId: 'OC-CUSTOM-1', category: 'digital_presence', service: 'Custom build', amountPaise: 123456, customer: customer(++n)
    });
    assert.equal(status, 201);
    assert.equal(data.amountPaise, 123456);
    assert.ok(data.quoteId);
    const quote = (await admin(`oc/quotes/${data.quoteId}`)).data;
    assert.equal(quote.status, 'CONVERTED');
    assert.equal(quote.payment.id, data.id);
    // Asking again with the same details returns the same payment.
    const again = await admin('oc/payments', { purchaseId: 'OC-CUSTOM-1', category: 'digital_presence', service: 'Custom build', amountPaise: 123456, quoteId: data.quoteId, customer: customer(n) });
    assert.equal(again.status, 200);
    assert.equal(again.data.id, data.id);
  });

  test('bad input is refused and leaves nothing behind', async () => {
    const before = (await admin('oc/quotes')).data.items.length;
    const bad = [
      { category: 'digital_presence', service: 'Free consultation call', amountPaise: 5000, customer: customer(++n) },
      { category: 'digital_presence', service: 'Build', amountPaise: 5000, customer: { ...customer(++n), email: 'nope' } },
      { category: 'nonsense', service: 'Build', amountPaise: 5000, customer: customer(++n) },
      { category: 'digital_presence', service: 'Build', amountPaise: -5, customer: customer(++n) },
      { category: 'digital_presence', service: 'Build', amountPaise: 99999999999, customer: customer(++n) },
      { category: 'digital_presence', service: 'Build', amountPaise: 12.5, customer: customer(++n) }
    ];
    for (const body of bad) assert.equal((await admin('oc/payments', body)).status, 400, JSON.stringify(body).slice(0, 80));
    assert.equal((await admin('oc/quotes')).data.items.length, before, 'no orphan quotations');
  });

  test('only an administrator can create payments or fetch links; the read-only role cannot', async () => {
    assert.equal((await admin('oc/payments', { category: 'products', service: 'X', customer: customer(++n) }, process.env.OC_VIEWER_TOKEN)).status, 401);
    assert.equal((await admin('oc/payments', { category: 'products', service: 'X', customer: customer(n) }, 'x'.repeat(64))).status, 401);
    const made = await admin('oc/payments', { category: 'products', service: 'Product', customer: customer(++n) });
    assert.equal((await admin(`oc/sessions/${made.data.id}/link`, null, process.env.OC_VIEWER_TOKEN)).status, 403);
    const link = await admin(`oc/sessions/${made.data.id}/link`);
    assert.equal(link.status, 200);
    assert.equal((await checkout(link.data.checkoutUrl)).phase, 'PAY');
    const detail = await admin(`oc/sessions/${made.data.id}`);
    assert.ok(detail.data.events.some(e => e.action === 'OC_CHECKOUT_LINK_ISSUED'));
  });

  test('quotation: create, edit, convert to a payment, and it can no longer change', async () => {
    const created = await admin('oc/quotes', {
      purchaseId: 'OC-QUOTE-1', category: 'business_operations', amountPaise: 150000, validDays: 7,
      service: 'Operations setup', customer: customer(++n), note: 'first draft'
    });
    assert.equal(created.status, 201);
    assert.equal(created.data.status, 'APPROVED');
    const edited = await admin(`oc/quotes/${created.data.id}`, {
      category: 'business_operations', amountPaise: 160000, validDays: 10, service: 'Operations setup', customer: customer(n), note: 'revised'
    });
    assert.equal(edited.status, 200);
    assert.equal(edited.data.amount_paise, 160000);
    assert.equal(edited.data.purchase_id, 'OC-QUOTE-1', 'the purchase ID cannot be changed');
    const converted = await admin(`oc/quotes/${created.data.id}/convert`, {});
    assert.equal(converted.status, 201);
    assert.equal(converted.data.amountPaise, 160000);
    assert.equal((await checkout(converted.data.checkoutUrl)).phase, 'PAY');
    const again = await admin(`oc/quotes/${created.data.id}/convert`, {});
    assert.equal(again.status, 200);
    assert.equal(again.data.id, converted.data.id, 'converting twice never makes a second payment');
    assert.equal((await admin(`oc/quotes/${created.data.id}`, { category: 'products', amountPaise: 100, validDays: 1 })).status, 409);
    assert.equal((await admin(`oc/quotes/${created.data.id}/cancel`, {})).status, 409);
    const shown = (await admin(`oc/quotes/${created.data.id}`)).data;
    assert.equal(shown.status, 'CONVERTED');
    assert.equal(shown.payment.id, converted.data.id);
    const detail = await admin(`oc/sessions/${converted.data.id}`);
    assert.equal(detail.data.quoteId, created.data.id);
    assert.ok(shown.events.some(e => e.action === 'OC_QUOTE_CONVERTED'));
  });

  test('quotation without customer details needs them to convert; a cancelled one cannot convert', async () => {
    const bare = await admin('oc/quotes', { purchaseId: 'OC-QUOTE-2', category: 'products', amountPaise: 80000, validDays: 3 });
    assert.equal(bare.status, 201);
    assert.equal((await admin(`oc/quotes/${bare.data.id}/convert`, {})).status, 400);
    const ok = await admin(`oc/quotes/${bare.data.id}/convert`, { service: 'Product pack', customer: customer(++n) });
    assert.equal(ok.status, 201);
    const cancelled = await admin('oc/quotes', { purchaseId: 'OC-QUOTE-3', category: 'products', amountPaise: 80000, validDays: 3, service: 'S', customer: customer(++n) });
    assert.equal((await admin(`oc/quotes/${cancelled.data.id}/cancel`, {})).status, 200);
    assert.equal((await admin(`oc/quotes/${cancelled.data.id}/convert`, {})).status, 409);
    assert.equal((await admin('oc/quotes', { purchaseId: 'OC-QUOTE-4', category: 'products', amountPaise: 80000, service: 'Free consultation', customer: customer(++n) })).status, 400);
  });

  test('a website payment that uses a quotation links the two', async () => {
    const quote = (await admin('oc/quotes', { purchaseId: 'OC-WEB-Q1', category: 'products', amountPaise: 70000, validDays: 2 })).data;
    const body = JSON.stringify({
      purchaseId: 'OC-WEB-Q1', category: 'products', service: 'Product pack', amountPaise: 70000, currency: 'INR', quoteId: quote.id,
      returnUrl: 'https://officialcreations.online/return', customer: customer(++n)
    });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = crypto.randomBytes(16).toString('hex');
    const res = await fetch(`${base}/api/v1/oc/sessions`, { method: 'POST', body, headers: {
      'Content-Type': 'application/json', 'X-OC-Timestamp': timestamp, 'X-OC-Nonce': nonce,
      'X-OC-Signature': requestSignature(process.env.OC_INTEGRATION_SECRET, { timestamp, nonce, method: 'POST', path: '/api/v1/oc/sessions', body })
    } });
    assert.equal(res.status, 201);
    const shown = (await admin(`oc/quotes/${quote.id}`)).data;
    assert.equal(shown.status, 'CONVERTED');
    assert.equal(shown.payment.id, (await res.json()).gatewayPaymentId);
  });

  test('an administrator can approve a payment as paid, with a reason, and only once', async () => {
    const made = (await admin('oc/payments', { category: 'products', service: 'Product pack', customer: customer(++n) })).data;
    assert.equal((await admin(`oc/sessions/${made.id}/approve`, { reason: 'seen in bank app' }, process.env.OC_VIEWER_TOKEN)).status, 401);
    assert.equal((await admin(`oc/sessions/${made.id}/approve`, { reason: 'abc' })).status, 400);
    assert.equal((await checkout(made.checkoutUrl)).phase, 'PAY', 'still unpaid after the refused attempts');
    const ok = await admin(`oc/sessions/${made.id}/approve`, { reason: 'Credit seen in bank app, ref 123' });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.status, 'CONFIRMED');
    assert.equal((await checkout(made.checkoutUrl)).phase, 'CONFIRMED');
    const detail = await admin(`oc/sessions/${made.id}`);
    const entry = detail.data.events.find(e => e.action === 'OC_PAYMENT_APPROVED_MANUALLY');
    assert.equal(entry.actor, 'ADMIN');
    assert.match(entry.details, /Credit seen in bank app/);
    assert.equal((await admin(`oc/sessions/${made.id}/approve`, { reason: 'again please' })).status, 409, 'a settled payment cannot be approved again');
    assert.equal((await admin(`oc/sessions/${made.id}/receipt`)).status, 200);
  });

  test('an expired payment cannot be approved', async () => {
    const made = (await admin('oc/payments', { category: 'products', service: 'Product pack', customer: customer(++n) })).data;
    db.execute("UPDATE payment_sessions SET expires_at = ? WHERE id = ?", [new Date(Date.now() - 1000).toISOString(), made.id]);
    assert.equal((await admin(`oc/sessions/${made.id}/approve`, { reason: 'paid late, I think' })).status, 409);
    assert.equal((await admin(`oc/sessions/${made.id}`)).data.status, 'EXPIRED');
  });
});
