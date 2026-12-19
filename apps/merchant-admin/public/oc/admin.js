const $ = id => document.getElementById(id);
let token = '';
try { token = sessionStorage.getItem('oc-admin') || ''; } catch {}
let role = 'viewer';
let tab = 'payments';

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined) continue;
    if (key === 'text') node.textContent = value;
    else if (key in node && key !== 'list') node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children.filter(child => child !== null && child !== undefined && child !== false));
  return node;
}
const money = paise => `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;
const when = iso => (iso ? new Date(iso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '—');
const pill = status => el('span', { className: `pill ${status}`, text: status.replace(/_/g, ' ').toLowerCase() });
const field = (label, control) => el('div', { className: 'field' }, el('label', { htmlFor: control.id, text: label }), control);

async function api(path, body) {
  const res = await fetch(`/api/v1/admin/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store'
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) signOut();
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function notice(message, bad = false) {
  $('notice').textContent = message;
  $('notice').className = `notice${bad ? ' bad' : ''}`;
  $('notice').hidden = !message;
}

function table(headings, rows, empty) {
  if (!rows.length) return el('p', { text: empty });
  return el('div', { className: 'scroll' }, el('table', { className: 'responsive' },
    el('thead', {}, el('tr', {}, ...headings.map(h => el('th', { scope: 'col', text: h })))),
    el('tbody', {}, ...rows.map(cells => el('tr', {}, ...cells.map((cell, i) => el('td', { 'data-label': headings[i] }, cell)))))));
}

const toPaise = text => {
  const match = /^(\d{1,7})(?:\.(\d{1,2}))?$/.exec(String(text).trim());
  return match ? Number(match[1]) * 100 + Number((match[2] || '').padEnd(2, '0')) : null;
};
const rupees = paise => (paise / 100).toFixed(2).replace(/\.00$/, '');

/** A checkout link is a bearer link: show it once, copyable, to the administrator only. */
function linkPanel(url) {
  const box = el('input', { id: 'checkout-link', readOnly: true, value: url });
  const copy = el('button', { type: 'button', className: 'btn small', text: 'Copy link' });
  copy.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(url); copy.textContent = 'Copied'; } catch { box.select(); copy.textContent = 'Press Ctrl+C to copy'; }
  });
  const open = el('a', { className: 'btn quiet small', href: url, target: '_blank', rel: 'noopener noreferrer', text: 'Open checkout' });
  return el('div', { className: 'stack' }, field('Checkout link (share it with the customer)', box), el('div', { className: 'row' }, copy, open));
}

async function showLink(title, url, extra = []) {
  const dialog = $('detail');
  const close = el('button', { type: 'button', className: 'btn small', text: 'Close' });
  close.addEventListener('click', () => { dialog.close(); show(tab); });
  dialog.replaceChildren(el('h2', { text: title }), ...extra, linkPanel(url), el('div', { className: 'row' }, close));
  if (!dialog.open) dialog.showModal();
}

async function createPayment() {
  const data = await api('oc/settings');
  const dialog = $('detail');
  const input = (id, extra = {}) => el('input', { id, required: true, ...extra });
  const name = input('cp-name', { maxLength: 80, autocomplete: 'off' });
  const email = input('cp-email', { type: 'email', maxLength: 120, autocomplete: 'off' });
  const phone = input('cp-phone', { type: 'tel', maxLength: 20, autocomplete: 'off' });
  const business = input('cp-business', { required: false, maxLength: 120 });
  const service = input('cp-service', { maxLength: 120 });
  const category = el('select', { id: 'cp-category' }, ...Object.entries(data.prices).map(([value, p]) => el('option', { value, text: `${p.label} (${money(p.amountPaise)})` })));
  const amount = input('cp-amount', { inputMode: 'decimal' });
  const hint = el('p', { className: 'hint' });
  const error = el('p', { className: 'error', role: 'alert' });
  const sync = () => {
    amount.value = rupees(data.prices[category.value].amountPaise);
    hint.textContent = 'Currency: INR. Change the amount only for an agreed custom price; it is recorded as a quotation.';
  };
  category.addEventListener('change', sync);
  sync();
  const submit = el('button', { className: 'btn', type: 'submit', text: 'Create payment' });
  const cancel = el('button', { type: 'button', className: 'btn quiet', text: 'Cancel' });
  cancel.addEventListener('click', () => dialog.close());
  const form = el('form', { className: 'stack' }, el('h2', { text: 'Create payment' }),
    field('Customer name', name), field('Customer email', email), field('Customer phone', phone), field('Business name (optional)', business),
    field('Category', category), field('Service', service), field('Amount in rupees', amount), hint, error,
    el('div', { className: 'row' }, submit, cancel));
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const paise = toPaise(amount.value);
    if (paise === null || paise <= 0) { error.textContent = 'Enter the amount like 1499 or 1499.50.'; return; }
    submit.disabled = true;
    error.textContent = '';
    try {
      const made = await api('oc/payments', { category: category.value, service: service.value.trim(), amountPaise: paise,
        businessName: business.value.trim(), customer: { name: name.value.trim(), email: email.value.trim(), phone: phone.value.trim() } });
      await showLink('Payment created', made.checkoutUrl, [el('p', { text: `${made.purchaseId} · ${money(made.amountPaise)}${made.quoteId ? ` · quotation ${made.quoteId}` : ''}` })]);
    } catch (err) { error.textContent = err.message; submit.disabled = false; }
  });
  dialog.replaceChildren(form);
  dialog.showModal();
}

async function payments() {
  const search = el('input', { id: 'q', type: 'search', placeholder: 'Purchase ID, email, phone or UTR' });
  const filter = el('select', { id: 'status' }, ...[
    ['', 'All statuses'], ['PENDING_VERIFICATION', 'Pending verification'], ['UNDER_REVIEW', 'Under review'],
    ['AWAITING_PAYMENT', 'Awaiting payment'], ['CONFIRMED', 'Confirmed'], ['FAILED', 'Failed'], ['EXPIRED', 'Expired']
  ].map(([value, text]) => el('option', { value, text })));
  const counts = el('div', { className: 'counts' });
  const list = el('div', { className: 'card' });
  let request = 0;
  const load = async () => {
    const mine = ++request;
    try {
      const data = await api(`oc/sessions?q=${encodeURIComponent(search.value)}&status=${filter.value}`);
      if (mine !== request) return;
      counts.replaceChildren(...[['To verify or review', data.counts.toVerify], ['Confirmed', data.counts.confirmed], ['Open', data.counts.open]]
        .map(([label, n]) => el('div', {}, el('strong', { text: n }), label)));
      list.replaceChildren(table(['Purchase', 'Customer', 'Amount', 'Status', 'UTR', 'Created'], data.items.map(item => {
        const open = el('button', { type: 'button', className: 'btn quiet small', text: item.purchaseId });
        open.addEventListener('click', () => detail(item.id));
        return [open, el('span', {}, item.customerName, el('br'), item.customerEmail, el('br'), item.customerPhone),
          money(item.amountPaise), pill(item.status), item.reference || '—', when(item.createdAt)];
      }), 'No payments match.'));
    } catch (err) { notice(err.message, true); }
  };
  let wait;
  search.addEventListener('input', () => { clearTimeout(wait); wait = setTimeout(load, 300); });
  filter.addEventListener('change', load);
  const refresh = el('button', { type: 'button', className: 'btn quiet', text: 'Refresh' });
  refresh.addEventListener('click', load);
  const add = role === 'admin' ? el('button', { type: 'button', className: 'btn', text: 'Create payment' }) : '';
  if (add) add.addEventListener('click', () => createPayment().catch(err => notice(err.message, true)));
  $('view').replaceChildren(counts, el('div', { className: 'filters' }, field('Search', search), field('Status', filter), refresh, add), list);
  await load();
}

async function showReceipt(id) {
  const r = await api(`oc/sessions/${id}/receipt`);
  const dialog = $('detail');
  const row = (label, value) => [el('dt', { text: label }), el('dd', { text: value || '—' })];
  const print = el('button', { type: 'button', className: 'btn small', text: 'Print or save as PDF' });
  print.addEventListener('click', () => window.print());
  const close = el('button', { type: 'button', className: 'btn small quiet', text: 'Close' });
  close.addEventListener('click', () => dialog.close());
  dialog.replaceChildren(
    el('div', { className: 'receipt' }, el('h2', { text: `${r.issuedBy}: payment receipt` }), el('p', { text: r.receiptNumber }),
      el('dl', {}, ...row('Received from', r.customerName), ...row('Business', r.businessName), ...row('Email', r.customerEmail),
        ...row('Purchase ID', r.purchaseId), ...row('Quotation', r.quoteId), ...row('Category', r.category), ...row('Service', r.service),
        ...row('Amount paid', `${money(r.amountPaise)} ${r.currency}`), ...row('Method', r.method), ...row('Bank reference (UTR)', r.bankReference),
        ...row('Paid on', when(r.paidAt)), ...row('Payment ID', r.gatewayPaymentId)),
      el('p', { text: r.note }), el('p', { text: `Questions: ${r.supportEmail}` })),
    el('div', { className: 'row no-print' }, print, close));
}

function linkButton(id, dialog) {
  const button = el('button', { type: 'button', className: 'btn small quiet', text: 'Get checkout link' });
  button.addEventListener('click', async () => {
    try { await showLink('Checkout link', (await api(`oc/sessions/${id}/link`)).checkoutUrl); } catch (err) { window.alert(err.message); }
  });
  return button;
}

function receiptButton(id) {
  const button = el('button', { type: 'button', className: 'btn small quiet', text: 'Receipt' });
  button.addEventListener('click', () => showReceipt(id).catch(err => window.alert(err.message)));
  return button;
}

async function detail(id) {
  const item = await api(`oc/sessions/${id}`);
  const dialog = $('detail');
  const row = (label, value) => [el('dt', { text: label }), el('dd', { text: value || '—' })];
  const reason = el('input', { id: 'reason', maxLength: 300 });
  const act = (label, path, confirmText) => {
    const button = el('button', { type: 'button', className: 'btn small quiet', text: label });
    button.addEventListener('click', async () => {
      if (confirmText && !window.confirm(confirmText)) return;
      try {
        await api(`oc/sessions/${id}/${path}`, { reason: reason.value });
        dialog.close();
        notice(`${label}: done.`);
        show(tab);
      } catch (err) { window.alert(err.message); }
    });
    return button;
  };
  const close = el('button', { type: 'button', className: 'btn small', text: 'Close' });
  close.addEventListener('click', () => dialog.close());
  const pending = ['PENDING_VERIFICATION', 'UNDER_REVIEW'].includes(item.status);
  const approvable = pending || item.status === 'AWAITING_PAYMENT';
  dialog.replaceChildren(
    el('h2', { text: item.purchaseId }), pill(item.status),
    el('dl', {},
      ...row('Amount', money(item.amountPaise)), ...row('Service', `${item.service} (${item.category})`),
      ...row('Customer', item.customerName), ...row('Business', item.businessName),
      ...row('Email', item.customerEmail), ...row('Phone', item.customerPhone),
      ...row('Quotation', item.quoteId), ...row('Payment ref', item.paymentCode), ...row('UTR', item.reference), ...row('Gateway ID', item.id),
      ...row('Review reason', item.reviewReason), ...row('Created', when(item.createdAt)),
      ...row('UTR sent', when(item.referenceSubmittedAt)), ...row('Updated', when(item.updatedAt))),
    el('h3', { text: 'History' }),
    el('ul', { className: 'events' },
      ...item.events.map(e => el('li', { text: `${when(e.at)}: ${e.action.replace(/_/g, ' ').toLowerCase()} (${e.actor.toLowerCase()})` })),
      ...item.statementLines.map(l => el('li', { text: `Bank line ${l.bookedOn}: ${money(l.amountPaise)}, ${l.matchStatus} ${l.matchReason || ''}` })),
      ...item.deliveries.map(d => el('li', { text: `${when(d.at)}: webhook ${d.type} ${d.delivered ? 'delivered' : 'not delivered'} (${d.attempts} attempts)` }))),
    role === 'admin' && approvable ? field('Reason (needed to hold, reject or approve)', reason) : '',
    el('div', { className: 'row' },
      role === 'admin' && approvable && act('Approve as paid', 'approve', 'Approve this payment as PAID? Only do this after you have seen the money in your bank account. The website will treat the order as paid, and this is recorded with your reason.'),
      role === 'admin' && pending && act('Hold for review', 'hold'),
      role === 'admin' && pending && act('Reject', 'reject', 'Reject this payment? Check the bank account first. Rejection is final.'),
      item.status === 'CONFIRMED' && receiptButton(item.id),
      role === 'admin' && ['AWAITING_PAYMENT', 'PENDING_VERIFICATION', 'UNDER_REVIEW'].includes(item.status) && linkButton(item.id, dialog),
      role === 'admin' && act('Resend webhooks', 'resend-webhooks'),
      close));
  dialog.showModal();
}

async function statement() {
  const settings = await api('oc/settings');
  const exceptions = await api('oc/statement-exceptions');
  const gmail = await api('oc/gmail');
  const obs = gmail.observer;
  const gmailCard = el('div', { className: 'card stack' },
    el('h2', { text: 'Gmail payment alerts' }),
    gmail.mode !== 'auto'
      ? el('p', { text: 'Off. Payments are confirmed from the bank statement only.' })
      : el('div', { className: 'stack' },
        el('p', { className: obs && obs.connected && obs.state === 'ACTIVE' ? 'notice' : 'error',
          text: !obs ? 'The Gmail reader is not running.'
            : !obs.connected ? 'Gmail is not connected yet. Set up Google first (docs/oc/GMAIL.md), then press Connect Gmail.'
              : obs.state === 'ACTIVE' ? `Reading alerts from ${obs.connectedEmail || 'the connected mailbox'}. Last check: ${obs.lastPollAt || 'not yet'}.`
                : `Gmail reader is ${obs.state}${obs.reason ? ` (${obs.reason})` : ''}.` }),
        el('p', { text: `Trusted sender: ${gmail.allowedSenders.join(', ')}. A payment confirms automatically when an authenticated alert matches its amount, its payer UPI ID and the payment window (or the UTR the customer typed).` }),
        el('dl', { className: 'facts' },
          ...[['Last successful check', obs && obs.lastSuccessfulPollAt ? when(obs.lastSuccessfulPollAt) : 'not yet'],
            ['Last problem', obs && obs.lastPollError ? obs.lastPollError : 'none'],
            ['Last alert received', gmail.summary.lastAlertAt ? when(gmail.summary.lastAlertAt) : 'none yet'],
            ['Matched', gmail.summary.counts.MATCHED || 0], ['Waiting for a payment', gmail.summary.counts.RECEIVED || 0],
            ['Held for review', gmail.summary.counts.HELD || 0], ['Duplicates', (gmail.summary.counts.DUPLICATE || 0) + (gmail.summary.counts.CONFLICT || 0)],
            ['Payments under review', gmail.reviewQueue]].flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { text: String(v) })])),
        role === 'admin' ? el('button', { className: 'btn', type: 'button', text: obs && obs.connected ? 'Reconnect Gmail' : 'Connect Gmail', onclick: async () => {
          try { window.open((await api('oc/gmail/connect', {})).authUrl, '_blank', 'noopener'); } catch (err) { alert(err.message); }
        } }) : '',
        el('h3', { text: 'Alerts' }),
        table(['Received', 'Amount', 'UTR', 'Payer', 'Status', 'Why'], gmail.alerts.map(a =>
          [when(a.receivedAt), money(a.amountPaise), a.utr, a.payerHint || '—', a.status, a.reason || '—']), 'No alerts yet.'),
        el('h3', { text: 'Emails looked at since the reader started' }),
        obs && obs.processing
          ? el('div', { className: 'stack' },
            el('p', { text: `Sent to the gateway: ${obs.processing.counts.USED || 0}. Skipped: ${obs.processing.counts.IGNORED || 0}. Failed to send: ${obs.processing.counts.GATEWAY_ERROR || 0}. (A skipped mail was not from the trusted sender, did not pass Gmail’s sender check, or did not read as one clear credit. Nothing is guessed.)` }),
            table(['When', 'Result', 'Reason', 'Mail'], obs.processing.recent.map(r => [when(r.at), r.outcome.replace(/_/g, ' ').toLowerCase(), r.reason, r.ref]), 'Nothing yet.'))
          : el('p', { text: 'Not available while the reader is not running.' })));
  const file = el('input', { id: 'csv', type: 'file', accept: '.csv,text/csv', required: true });
  const result = el('div');
  const form = el('form', { className: 'card stack' },
    el('h2', { text: 'Verify against your bank statement' }),
    el('p', { text: 'Download the statement as CSV from your bank and upload it here. A payment is confirmed only when a credit matches its UTR, amount, receiving account and date. Never edit the file.' }),
    settings.receivingAccount ? field(`Statement CSV for ${settings.receivingAccount.upiId}`, file) : el('p', { className: 'error', text: 'Add a receiving account in Settings first.' }),
    role === 'admin' && settings.receivingAccount ? el('button', { className: 'btn', type: 'submit', text: 'Import statement' }) : '',
    result);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    try {
      const data = await api('statements/import', { receivingAccountId: settings.receivingAccount.id, csv: await file.files[0].text() });
      result.replaceChildren(el('p', { className: 'notice', text: `${data.reconciled} confirmed, ${data.conflicts} conflicts, ${data.unmatched} unmatched.` }));
    } catch (err) { result.replaceChildren(el('p', { className: 'error', text: err.message })); }
  });
  $('view').replaceChildren(el('div', { className: 'stack' }, gmailCard, form,
    el('div', { className: 'card' }, el('h2', { text: 'Bank credits that need attention' }),
      table(['Date', 'Amount', 'UTR', 'Result', 'Why'], exceptions.items.map(l =>
        [l.bookedOn, money(l.amountPaise), l.utr || '—', l.matchStatus, l.matchReason || '—']), 'Nothing to look at.'))));
}

async function quotes(editing = null) {
  const [data, settings] = [await api('oc/quotes'), await api('oc/settings')];
  const q = editing || {};
  const input = (id, value, extra = {}) => el('input', { id, value: value ?? '', ...extra });
  const purchase = input('qp', q.purchase_id, { required: true, disabled: Boolean(editing), maxLength: 40 });
  const category = el('select', { id: 'qc' }, ...Object.entries(settings.prices).map(([value, p]) => el('option', { value, text: p.label })));
  if (q.category) category.value = q.category;
  const amount = input('qa', q.amount_paise ? rupees(q.amount_paise) : '', { inputMode: 'decimal', required: true });
  const days = input('qd', 7, { type: 'number', min: 1, max: 90 });
  const service = input('qs', q.service, { maxLength: 120 });
  const name = input('qn', q.customer_name, { maxLength: 80 });
  const email = input('qe', q.customer_email, { type: 'email', maxLength: 120 });
  const phone = input('qh', q.customer_phone, { type: 'tel', maxLength: 20 });
  const business = input('qb', q.business_name, { maxLength: 120 });
  const note = input('qt', q.note, { maxLength: 200 });
  const cancelEdit = editing ? el('button', { type: 'button', className: 'btn quiet', text: 'Stop editing', onclick: () => quotes() }) : '';
  const form = el('form', { className: 'card stack' }, el('h2', { text: editing ? `Edit ${q.id}` : 'Approve a custom price' }),
    field('Purchase ID from the website', purchase), field('Category', category), field('Amount in rupees', amount), field('Valid for (days)', days),
    field('Service (needed to make a payment)', service), field('Customer name (optional)', name), field('Customer email', email),
    field('Customer phone', phone), field('Business name (optional)', business), field('Note (optional)', note),
    el('div', { className: 'row' }, el('button', { className: 'btn', type: 'submit', text: editing ? 'Save changes' : 'Create quotation' }), cancelEdit));
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const paise = toPaise(amount.value);
    if (paise === null) return notice('Enter the amount like 1499 or 1499.50.', true);
    const hasCustomer = name.value.trim() || email.value.trim() || phone.value.trim();
    const payload = { purchaseId: purchase.value.trim(), category: category.value, amountPaise: paise, validDays: Number(days.value),
      service: service.value.trim(), businessName: business.value.trim(), note: note.value.trim(),
      customer: hasCustomer ? { name: name.value.trim(), email: email.value.trim(), phone: phone.value.trim() } : undefined };
    try {
      const saved = await api(editing ? `oc/quotes/${q.id}` : 'oc/quotes', payload);
      await quotes();
      notice(editing ? `Saved ${saved.id}.` : `Quotation created: ${saved.id}. Make a payment from it below, or the website sends this as quoteId.`);
    } catch (err) { notice(err.message, true); }
  });
  const act = (label, run) => {
    const button = el('button', { type: 'button', className: 'btn quiet small', text: label });
    button.addEventListener('click', async () => { try { await run(); } catch (err) { notice(err.message, true); } });
    return button;
  };
  const actions = quote => {
    if (role !== 'admin') return '—';
    const free = quote.status === 'APPROVED' && !quote.session_id;
    return el('div', { className: 'row' },
      free && act('Edit', () => quotes(quote)),
      quote.status !== 'CANCELLED' && act(quote.payment ? 'Get link' : 'Create payment link', async () => {
        const made = quote.payment ? await api(`oc/sessions/${quote.payment.id}/link`) : await api(`oc/quotes/${quote.id}/convert`, {});
        await showLink('Checkout link', made.checkoutUrl, [el('p', { text: `${quote.purchase_id} · ${money(quote.amount_paise)}` })]);
      }),
      free && act('Cancel', async () => {
        if (!window.confirm(`Cancel quotation ${quote.id}? The website will no longer be able to use it.`)) return;
        await api(`oc/quotes/${quote.id}/cancel`, {});
        notice('Quotation cancelled.');
        await quotes();
      }));
  };
  $('view').replaceChildren(el('div', { className: 'stack' }, role === 'admin' ? form : '',
    el('div', { className: 'card' }, table(['Quote ID', 'Purchase', 'Amount', 'Status', 'Customer', 'Expires', 'Payment', ''],
      data.items.map(item => [item.id, item.purchase_id, money(item.amount_paise), pill(item.status || 'APPROVED'),
        item.customer_name ? `${item.customer_name} (${item.customer_email})` : '—', when(item.expires_at),
        item.payment ? `${item.payment.status.replace(/_/g, ' ').toLowerCase()}` : '—', actions(item)]), 'No quotations yet.'))));
}

async function settings() {
  const data = await api('oc/settings');
  const input = (id, value, extra = {}) => el('input', { id, value: value || '', ...extra });
  const brand = input('brandName', data.support.brandName);
  const email = input('supportEmail', data.support.email, { type: 'email' });
  const phone = input('supportPhone', data.support.phone, { type: 'tel' });
  const vpa = input('vpa', '', { required: true, placeholder: 'name@bank' });
  const payee = input('payee', '', { required: true });
  const support = el('form', { className: 'card' }, el('h2', { text: 'What customers see' }),
    field('Brand name', brand), field('Support email', email), field('Support phone (optional)', phone),
    role === 'admin' ? el('button', { className: 'btn', type: 'submit', text: 'Save' }) : '');
  support.addEventListener('submit', async event => {
    event.preventDefault();
    try {
      await api('oc/settings', { brandName: brand.value, supportEmail: email.value, supportPhone: phone.value });
      notice('Saved.');
    } catch (err) { notice(err.message, true); }
  });
  const current = data.receivingAccount
    ? `Payments go to ${data.receivingAccount.upiId} (${data.receivingAccount.payeeName}).`
    : 'No receiving account yet. Checkout stays closed until you add one.';
  const account = el('form', { className: 'card' }, el('h2', { text: 'Receiving account' }), el('p', { text: current }),
    ...(role === 'admin' ? [field('New UPI ID', vpa), field('Account holder name, as the bank shows it', payee),
      el('button', { className: 'btn', type: 'submit', text: 'Use this account' })] : []));
  account.addEventListener('submit', async event => {
    event.preventDefault();
    if (!window.confirm(`New payments will go to ${vpa.value.trim()}. Is that exactly right?`)) return;
    try {
      const created = await api('upi-accounts', { upiId: vpa.value.trim(), payeeName: payee.value.trim(), isActive: false });
      await api(`upi-accounts/${created.account.id}/activate`, {});
      await settings();
      notice('Receiving account updated. Send a ₹1 test from another phone to check it.');
    } catch (err) { notice(err.message, true); }
  });
  $('view').replaceChildren(el('div', { className: 'cols' }, account, support,
    el('div', { className: 'card' }, el('h2', { text: 'Prices' }),
      table(['Category', 'Price'], Object.values(data.prices).map(p => [p.label, money(p.amountPaise)]), ''),
      el('p', { text: 'Change these in config/oc-catalog.json and restart.' }),
      el('p', { text: `Webhook: ${data.webhookUrl || 'not configured'}` })),
    el('div', { className: 'card' }, el('h2', { text: 'Verification and operations' }),
      el('p', { text: 'Read-only here on purpose: these decide how money is checked, so they are changed in the .env file on the server and need a restart.' }),
      table(['Setting', 'Value', 'Changed with'], [
        ['Environment', data.operations.environment, 'OC_ENVIRONMENT'],
        ['Gmail verification', data.operations.gmailMode === 'auto' ? 'On' : 'Off', 'OC_GMAIL_RECONCILE'],
        ['Trusted alert senders', data.operations.gmailAllowedSenders.join(', ') || '—', 'OC_GMAIL_ALLOWED_SENDERS'],
        ['Time to pay', `${data.operations.payWindowMinutes} minutes`, 'OC_PAY_WINDOW_MINUTES'],
        ['Extra time to send a UTR', `${data.operations.referenceGraceMinutes} minutes`, 'OC_REFERENCE_GRACE_MINUTES'],
        ['Checkout link lifetime', `${data.operations.linkTtlHours} hours`, 'OC_LINK_TTL_HOURS'],
        ['Largest payment', money(data.operations.maxAmountPaise), 'OC_MAX_AMOUNT_PAISE'],
        ['Allowed return sites', data.operations.returnOrigins.join(', '), 'OC_ALLOWED_RETURN_ORIGINS']
      ], ''))));
}

const VIEWS = { payments, statement, quotes, settings };
async function show(name) {
  tab = name;
  document.querySelectorAll('nav button').forEach(b => (b.dataset.tab === name ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current')));
  try { await VIEWS[name](); } catch (err) { notice(err.message, true); }
}
document.querySelectorAll('nav button').forEach(b => b.addEventListener('click', () => { notice(''); show(b.dataset.tab); }));

function signOut() {
  token = '';
  try { sessionStorage.removeItem('oc-admin'); } catch {}
  $('app').hidden = true;
  $('signout').hidden = true;
  $('who').textContent = '';
  $('view').replaceChildren();
  $('detail').close();
  $('login').hidden = false;
}

async function signIn() {
  const me = await api('oc/me');
  role = me.role;
  try { sessionStorage.setItem('oc-admin', token); } catch {}
  $('login').hidden = true;
  $('app').hidden = false;
  $('signout').hidden = false;
  $('who').textContent = `${role === 'admin' ? 'Administrator' : 'Read only'} · ${me.environment} environment`;
  await show('payments');
}

$('signout').addEventListener('click', signOut);
$('login').addEventListener('submit', async event => {
  event.preventDefault();
  token = $('token').value.trim();
  $('token').value = '';
  $('login-error').textContent = '';
  try { await signIn(); } catch { $('login-error').textContent = 'That token was not accepted.'; }
});
if (token) signIn().catch(signOut);
