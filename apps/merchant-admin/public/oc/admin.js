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
  $('view').replaceChildren(counts, el('div', { className: 'filters' }, field('Search', search), field('Status', filter), refresh), list);
  await load();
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
  dialog.replaceChildren(
    el('h2', { text: item.purchaseId }), pill(item.status),
    el('dl', {},
      ...row('Amount', money(item.amountPaise)), ...row('Service', `${item.service} (${item.category})`),
      ...row('Customer', item.customerName), ...row('Business', item.businessName),
      ...row('Email', item.customerEmail), ...row('Phone', item.customerPhone),
      ...row('Payment ref', item.paymentCode), ...row('UTR', item.reference), ...row('Gateway ID', item.id),
      ...row('Review reason', item.reviewReason), ...row('Created', when(item.createdAt)),
      ...row('UTR sent', when(item.referenceSubmittedAt)), ...row('Updated', when(item.updatedAt))),
    el('h3', { text: 'History' }),
    el('ul', { className: 'events' },
      ...item.events.map(e => el('li', { text: `${when(e.at)}: ${e.action.replace(/_/g, ' ').toLowerCase()} (${e.actor.toLowerCase()})` })),
      ...item.statementLines.map(l => el('li', { text: `Bank line ${l.bookedOn}: ${money(l.amountPaise)}, ${l.matchStatus} ${l.matchReason || ''}` })),
      ...item.deliveries.map(d => el('li', { text: `${when(d.at)}: webhook ${d.type} ${d.delivered ? 'delivered' : 'not delivered'} (${d.attempts} attempts)` }))),
    role === 'admin' && pending ? field('Reason (needed to hold or reject)', reason) : '',
    el('div', { className: 'row' },
      role === 'admin' && pending && act('Hold for review', 'hold'),
      role === 'admin' && pending && act('Reject', 'reject', 'Reject this payment? Check the bank account first. Rejection is final.'),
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
        el('p', { text: `Trusted sender: ${gmail.allowedSenders.join(', ')}. A payment confirms automatically when an authenticated alert carries the same UTR and amount inside the payment window.` }),
        role === 'admin' ? el('button', { className: 'btn', type: 'button', text: obs && obs.connected ? 'Reconnect Gmail' : 'Connect Gmail', onclick: async () => {
          try { window.open((await api('oc/gmail/connect', {})).authUrl, '_blank', 'noopener'); } catch (err) { alert(err.message); }
        } }) : '',
        table(['Received', 'Amount', 'UTR', 'Status', 'Why'], gmail.alerts.map(a =>
          [a.receivedAt, money(a.amountPaise), a.utr, a.status, a.reason || '—']), 'No alerts yet.')));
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

async function quotes() {
  const [data, settings] = [await api('oc/quotes'), await api('oc/settings')];
  const purchase = el('input', { id: 'qp', required: true });
  const category = el('select', { id: 'qc' }, ...Object.entries(settings.prices).map(([value, p]) => el('option', { value, text: p.label })));
  const amount = el('input', { id: 'qa', inputMode: 'decimal', required: true });
  const days = el('input', { id: 'qd', type: 'number', min: 1, max: 90, value: 7 });
  const form = el('form', { className: 'card' }, el('h2', { text: 'Approve a custom price' }),
    field('Purchase ID from the website', purchase), field('Category', category), field('Amount in rupees', amount), field('Valid for (days)', days),
    el('button', { className: 'btn', type: 'submit', text: 'Create quotation' }));
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const match = /^(\d{1,7})(?:\.(\d{1,2}))?$/.exec(amount.value.trim());
    if (!match) return notice('Enter the amount like 1499 or 1499.50.', true);
    try {
      const quote = await api('oc/quotes', { purchaseId: purchase.value.trim(), category: category.value,
        amountPaise: Number(match[1]) * 100 + Number((match[2] || '').padEnd(2, '0')), validDays: Number(days.value) });
      notice(`Quotation created: ${quote.id}. The website sends this as quoteId.`);
      await quotes();
    } catch (err) { notice(err.message, true); }
  });
  $('view').replaceChildren(el('div', { className: 'stack' }, role === 'admin' ? form : '',
    el('div', { className: 'card' }, table(['Quote ID', 'Purchase', 'Amount', 'Expires'],
      data.items.map(q => [q.id, q.purchase_id, money(q.amount_paise), when(q.expires_at)]), 'No quotations yet.'))));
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
      el('p', { text: `Webhook: ${data.webhookUrl || 'not configured'}` }))));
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
