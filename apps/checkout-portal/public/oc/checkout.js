const sessionId = location.pathname.split('/').pop();
const token = new URLSearchParams(location.hash.slice(1)).get('t') || '';
const $ = id => document.getElementById(id);
const stage = $('stage');
let view = null;
let shown = '';
let clockOffset = 0;

/** Builds DOM without innerHTML, so order data can never become markup. */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'text') node.textContent = value;
    else if (key in node && key !== 'list') node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children.filter(Boolean));
  return node;
}
const money = paise => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: paise % 100 ? 2 : 0 }).format(paise / 100);
const clock = iso => new Date(iso).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });

async function api(path, options = {}) {
  const res = await fetch(`/api/v1/oc/checkout/${encodeURIComponent(sessionId)}${path}`, {
    ...options,
    headers: { 'X-OC-Session': token, ...(options.body ? { 'Content-Type': 'application/json' } : {}) },
    cache: 'no-store'
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Something went wrong.'), { status: res.status });
  return data;
}

function contact() {
  const { email, phone } = view.support;
  if (!email && !phone) return null;
  const line = el('p', { className: 'help', text: 'Need help? ' });
  if (email) line.append(el('a', { href: `mailto:${email}?subject=${encodeURIComponent(`Payment help: ${view.purchaseId}`)}`, text: email }));
  if (email && phone) line.append(' · ');
  if (phone) line.append(el('a', { href: `tel:${phone.replace(/\s/g, '')}`, text: phone }));
  return line;
}

const back = (label = 'Return to Official Creations', quiet = false) =>
  el('a', { className: quiet ? 'btn quiet' : 'btn', href: view.returnUrl, rel: 'noreferrer', text: label });

function referenceForm() {
  const input = el('input', { id: 'reference', name: 'reference', inputMode: 'numeric', autocomplete: 'off', maxLength: 16, required: true, 'aria-describedby': 'ref-hint ref-error' });
  const error = el('p', { id: 'ref-error', className: 'error', role: 'alert' });
  const button = el('button', { className: 'btn', type: 'submit', text: 'Send for verification' });
  const form = el('form', { noValidate: true },
    el('div', { className: 'field' }, el('label', { htmlFor: 'reference', text: 'Paid? Enter the 12-digit UPI reference (UTR)' }), input),
    el('p', { id: 'ref-hint', className: 'hint', text: 'Open the payment in your UPI app’s history. It is labelled UTR, UPI Ref No. or UPI transaction ID.' }),
    error, button);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const reference = input.value.replace(/\s/g, '');
    input.setAttribute('aria-invalid', String(!/^\d{12}$/.test(reference)));
    if (!/^\d{12}$/.test(reference)) {
      error.textContent = 'The reference is exactly 12 digits.';
      input.focus();
      return;
    }
    error.textContent = '';
    button.disabled = true;
    try {
      render(await api('/reference', { method: 'POST', body: JSON.stringify({ reference }) }));
    } catch (err) {
      error.textContent = err.message;
      button.disabled = false;
    }
  });
  return form;
}

/** Automatic verification needs to know which UPI ID will pay, so the QR code comes after this step. */
function payerStage() {
  const input = el('input', { id: 'upiId', name: 'upiId', autocomplete: 'off', autocapitalize: 'none', spellcheck: false, placeholder: 'name@bank', maxLength: 80, required: true, 'aria-describedby': 'upi-hint upi-error' });
  const error = el('p', { id: 'upi-error', className: 'error', role: 'alert' });
  const button = el('button', { className: 'btn', type: 'submit', text: 'Show payment QR' });
  const form = el('form', { noValidate: true },
    el('div', { className: 'field' }, el('label', { htmlFor: 'upiId', text: 'Your UPI ID' }), input),
    el('p', { id: 'upi-hint', className: 'hint', text: 'The UPI ID you will pay from, for example name@okaxis. Find it in your UPI app’s profile. We use it only to match your payment.' }),
    error, button);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const upiId = input.value.trim().toLowerCase();
    const ok = /^[a-z0-9._-]{2,64}@[a-z0-9]{2,32}$/.test(upiId);
    input.setAttribute('aria-invalid', String(!ok));
    if (!ok) {
      error.textContent = 'Enter a UPI ID like name@bank.';
      input.focus();
      return;
    }
    error.textContent = '';
    button.disabled = true;
    try {
      render(await api('/payer', { method: 'POST', body: JSON.stringify({ upiId }) }));
    } catch (err) {
      error.textContent = err.message;
      button.disabled = false;
    }
  });
  return [
    el('span', { className: 'badge', text: 'One quick step' }),
    el('h1', { text: `Pay ${money(view.amountPaise)} by UPI` }),
    el('p', { className: 'lead', text: 'Tell us which UPI ID you will pay from. Your payment is confirmed automatically once it arrives.' }),
    form
  ];
}

function payStage() {
  if (view.needsPayer) return payerStage();
  const { upi } = view;
  const copy = el('button', { className: 'btn quiet small', type: 'button', text: 'Copy' });
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(upi.id);
      copy.textContent = 'Copied';
    } catch {
      copy.textContent = 'Select and copy';
    }
  });
  return [
    el('span', { className: 'badge', text: 'Waiting for your payment' }),
    el('h1', { text: `Pay ${money(view.amountPaise)} by UPI` }),
    el('p', { className: 'lead' },
      el('span', { className: 'only-fine', text: 'Scan with any UPI app, such as Google Pay, PhonePe, Paytm or BHIM.' }),
      el('span', { className: 'only-coarse', text: 'Tap the button. Your UPI app opens with the amount already filled in.' })),
    // On a phone you cannot scan your own screen, so the button is the main way to pay.
    el('div', { className: 'mobile-pay' },
      el('a', { className: 'btn open-app', href: upi.uri, text: `Pay ${money(view.amountPaise)} in your UPI app` }),
      el('p', { className: 'hint', text: `${view.payerVpa ? `Pay from ${view.payerVpa}. ` : ''}Nothing opened? Choose your UPI app yourself and pay the UPI ID shown below, or scan the QR code from another device.` })),
    el('div', { className: 'paygrid' },
      el('div', {},
        el('div', { className: 'qr' }, el('img', { src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(upi.qrSvg)}`, alt: `UPI QR code to pay ${money(view.amountPaise)} to ${upi.payeeName}`, width: 232, height: 232 })),
        el('p', { className: 'timer' }, 'Time left to pay ', el('strong', { id: 'countdown' }))),
      el('div', {},
        el('ol', { className: 'steps' },
          el('li', { text: `Check the name is ${upi.payeeName}.` }),
          el('li', { text: `Check the amount is ${money(view.amountPaise)}.` }),
          ...(view.payerVpa ? [el('li', { text: `Pay from ${view.payerVpa}. Other UPI IDs won’t match.` })] : []),
          ...(view.autoVerify
            ? [el('li', { text: 'Pay once. Keep this page open.' }), el('li', { text: 'It confirms by itself, usually within a minute.' })]
            : [el('li', { text: 'Pay once, then copy the 12-digit reference.' }), el('li', { text: 'Send it below so we can check our bank.' })])),
        el('div', { className: 'upi-id' }, el('code', { text: upi.id }), copy),
        el('p', { className: 'hint', text: 'If your app blocks the button or QR, pay this UPI ID directly.' }))),
    view.autoVerify
      ? el('details', { className: 'fallback' },
        el('summary', { text: 'Paid, but nothing happened after a few minutes?' }),
        el('p', { className: 'hint', text: 'Enter the 12-digit UPI reference from your payment app. Don’t pay again.' }),
        referenceForm())
      : referenceForm()
  ];
}

const reference = () => view.paymentReference
  ? el('p', { className: 'lead' }, 'Your UPI reference: ', el('strong', { text: view.paymentReference })) : null;

const STATES = {
  PAY: { tone: '', step: 0, body: payStage },
  REFERENCE_ONLY: { tone: 'wait', step: 1, body: () => [
    el('span', { className: 'badge', text: 'Time to pay has ended' }),
    el('h1', { text: 'Already paid? Send your reference' }),
    el('p', { className: 'lead', text: `Don’t make a new payment. If money left your account, send the reference before ${clock(view.referenceBy)}.` }),
    referenceForm(),
    el('div', { className: 'actions' }, back('I haven’t paid, go back', true))
  ] },
  VERIFYING: { tone: 'wait', step: 2, body: () => [
    el('div', { className: 'pulse', 'aria-hidden': 'true' }),
    el('span', { className: 'badge', text: 'Verification pending' }),
    el('h1', { text: 'We’re checking your payment' }),
    el('p', { className: 'lead', text: view.autoVerify
      ? 'We’re waiting for the bank’s confirmation of your payment. It usually arrives within a minute. You can close this page; your link keeps working for a while.'
      : 'We match your reference against our bank statement. This is done by our team, so it isn’t instant. You can close this page; your link keeps working for a while.' }),
    reference(),
    el('p', { className: 'note', text: 'Please don’t pay again.' }),
    el('div', { className: 'actions' }, back())
  ] },
  UNDER_REVIEW: { tone: 'review', step: 2, body: () => [
    el('span', { className: 'badge', text: 'Under review' }),
    el('h1', { text: 'Your payment needs a closer look' }),
    el('p', { className: 'lead', text: 'Something didn’t match automatically, so a person is reviewing it. Contact support with your purchase ID if you have questions.' }),
    reference(),
    el('p', { className: 'note', text: 'Do not make another payment.' }),
    el('div', { className: 'actions' }, back())
  ] },
  CONFIRMED: { tone: 'confirmed', step: 4, body: () => {
    const tick = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    tick.setAttribute('viewBox', '0 0 64 64');
    tick.setAttribute('class', 'tick');
    tick.setAttribute('aria-hidden', 'true');
    for (const [name, attrs] of [['circle', { cx: 32, cy: 32, r: 31, fill: '#1F6B4F' }], ['path', { d: 'M19 33l9 9 17-19', fill: 'none', stroke: '#FCF9F2', 'stroke-width': 5, 'stroke-linecap': 'round' }]]) {
      const shape = document.createElementNS('http://www.w3.org/2000/svg', name);
      for (const [key, value] of Object.entries(attrs)) shape.setAttribute(key, value);
      tick.append(shape);
    }
    return [
      tick,
      el('span', { className: 'badge', text: 'Matched with our bank statement' }),
      el('h1', { text: 'Payment confirmed' }),
      el('p', { className: 'lead', text: `We received ${money(view.amountPaise)} for ${view.service}. Keep your purchase ID for any follow-up. Return to Official Creations for your next steps.` }),
      reference(),
      el('div', { className: 'actions' }, back())
    ];
  } },
  FAILED: { tone: 'failed', step: -1, body: () => [
    el('span', { className: 'badge', text: 'Not confirmed' }),
    el('h1', { text: 'We couldn’t confirm this payment' }),
    el('p', { className: 'lead', text: 'If no money left your account, go back to Official Creations to start a new payment. If it did, don’t pay again. Contact support with your UPI reference.' }),
    reference(),
    el('div', { className: 'actions' }, back('Start again on Official Creations'))
  ] },
  EXPIRED: { tone: 'failed', step: -1, body: () => [
    el('span', { className: 'badge', text: 'Expired' }),
    el('h1', { text: 'This payment session has expired' }),
    el('p', { className: 'lead', text: 'You can request a new session from Official Creations. If you already paid, don’t pay again. Contact support with your UPI reference.' }),
    el('div', { className: 'actions' }, back('Request a new payment'))
  ] }
};

function summary() {
  const row = (label, value) => (value ? el('div', {}, el('dt', { text: label }), el('dd', { text: value })) : null);
  const labels = { PAY: 'Awaiting payment', REFERENCE_ONLY: 'Awaiting reference', VERIFYING: 'Verification pending', UNDER_REVIEW: 'Under review', CONFIRMED: 'Confirmed', FAILED: 'Not confirmed', EXPIRED: 'Expired' };
  $('summary').replaceChildren(
    el('div', { className: 'slip' },
      el('h2', { text: view.phase === 'CONFIRMED' ? 'Amount paid' : 'Amount payable' }),
      el('p', { className: 'amount', text: money(view.amountPaise) }),
      el('dl', {},
        row('Service', view.service),
        row('Category', view.category),
        row('Purchase ID', view.purchaseId),
        row('Payment ref', view.paymentCode),
        row('Status', labels[view.phase]),
        row('Name', view.customer.name),
        row('Business', view.customer.businessName),
        row('Email', view.customer.email),
        row('Phone', view.customer.phone))),
    contact() || '');
  $('summary').hidden = false;
}

function render(next) {
  view = next;
  clockOffset = Date.parse(view.serverTime) - Date.now();
  $('testbar').hidden = view.environment !== 'test';
  $('brand').textContent = view.support.brandName;
  summary();
  // Only rebuild on a real change, so typing and focus survive polling.
  const key = `${view.phase}|${view.paymentReference}|${view.needsPayer}`;
  if (key !== shown) {
    const state = STATES[view.phase];
    const first = !shown;
    shown = key;
    stage.className = `stage ${state.tone}`;
    stage.replaceChildren(...state.body().filter(Boolean));
    $('track').hidden = state.step < 0;
    if (view.autoVerify) [...$('track').children].forEach((item, index) => { item.textContent = ['Pay', 'Paid late?', 'Checking', 'Confirmed'][index]; });
    [...$('track').children].forEach((item, index) => {
      item.className = index < state.step ? 'done' : index === state.step ? 'now' : '';
      if (index === state.step) item.setAttribute('aria-current', 'step');
      else item.removeAttribute('aria-current');
    });
    document.title = `${stage.querySelector('h1').textContent} · ${view.support.brandName}`;
    if (!first) {
      const heading = stage.querySelector('h1');
      heading.tabIndex = -1;
      heading.focus({ preventScroll: false });
    }
  }
  tick();
}

function tick() {
  const node = $('countdown');
  if (!node || !view?.payBy) return;
  const left = Math.max(0, Math.floor((Date.parse(view.payBy) - Date.now() - clockOffset) / 1000));
  node.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  if (left === 0) refresh();
}

let timer;
let busy = false;
async function refresh() {
  if (busy) return;
  busy = true;
  clearTimeout(timer);
  try {
    render(await api(''));
    $('offline').hidden = true;
  } catch (err) {
    if (err.status === 401 || err.status === 404) {
      stage.className = 'stage failed';
      stage.replaceChildren(
        el('h1', { text: 'This payment link isn’t valid' }),
        el('p', { className: 'lead', text: 'Open checkout again from Official Creations. If you already paid, don’t pay again; contact us instead.' }),
        el('div', { className: 'actions' }, el('a', { className: 'btn', href: 'https://officialcreations.online', text: 'Go to Official Creations' })));
      $('summary').hidden = true;
      $('track').hidden = true;
      busy = false;
      return;
    }
    $('offline').hidden = false;
  }
  busy = false;
  const phase = view?.phase;
  if (['CONFIRMED', 'FAILED', 'EXPIRED'].includes(phase)) return;
  timer = setTimeout(refresh, phase === 'VERIFYING' || phase === 'UNDER_REVIEW' ? 20000 : 6000);
}

setInterval(tick, 1000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
addEventListener('hashchange', () => location.reload());
refresh();
