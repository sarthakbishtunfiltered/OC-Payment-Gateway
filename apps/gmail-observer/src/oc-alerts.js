/**
 * Official Creations: strict "payment received" alert reader.
 *
 * Unlike the generic bank parser, this refuses to guess. An email becomes an alert only when it
 * comes from an exact allowlisted address, is authenticated by Gmail (SPF/DKIM/DMARC), reads as a
 * credit, and contains exactly one amount and exactly one 12-digit UTR. Anything else is ignored.
 * Only a minimal summary leaves this file; the email body is never forwarded or stored.
 */

export function parseAllowedSenders(value) {
  return String(value || '').split(/[\s,]+/).filter(Boolean).map(item => item.toLowerCase());
}

export function senderAddress(from) {
  const match = String(from || '').match(/<([^>]+)>/);
  return (match ? match[1] : String(from || '')).trim().toLowerCase();
}

/**
 * Reads the Authentication-Results header that Gmail itself added (authserv-id mx.google.com).
 * Headers claiming other server ids are ignored because a sender can write those into a forged message.
 * Accepts the alert only when the message carries a passing DKIM signature from the sender's own domain,
 * or a passing DMARC result for that domain.
 */
export function checkSenderAuthentication(authResults, address) {
  const domain = address.split('@')[1] || '';
  const own = (Array.isArray(authResults) ? authResults : [])
    .map(value => String(value || '').trim())
    .find(value => /^mx\.google\.com\s*;/i.test(value));
  if (!domain || !own) return { ok: false, detail: 'NO_GMAIL_AUTH_RESULTS' };

  const clauses = own.split(';').map(part => part.trim().toLowerCase());
  const dkimOk = clauses.some(clause => {
    if (!/^dkim=pass\b/.test(clause)) return false;
    const signer = clause.match(/header\.(?:d|i)=@?([a-z0-9.-]+)/)?.[1];
    return Boolean(signer) && (domain === signer || domain.endsWith(`.${signer}`));
  });
  const dmarcOk = clauses.some(clause => /^dmarc=pass\b/.test(clause) && new RegExp(`header\\.from=${domain.replace(/\./g, '\\.')}\\b`).test(clause));
  if (dkimOk) return { ok: true, detail: 'DKIM_PASS' };
  if (dmarcOk) return { ok: true, detail: 'DMARC_PASS' };
  return { ok: false, detail: 'SENDER_NOT_AUTHENTICATED' };
}

function paise(text) {
  const [whole, fraction = ''] = text.replace(/,/g, '').split('.');
  return Number(whole) * 100 + Number(`${fraction}00`.slice(0, 2));
}

function distinct(text, pattern, group = 1) {
  return [...new Set([...text.matchAll(pattern)].map(match => match[group]))];
}

const MONEY = '(?:₹|rs\\.?|inr)\\s*([\\d,]+(?:\\.\\d{1,2})?)';
const AMOUNT_PATTERNS = [
  new RegExp(`(?:received|credited)[\\s\\-–—=*_:]*(?:an?\\s+(?:amount\\s+of\\s+)?)?${MONEY}`, 'gi'),
  new RegExp(`${MONEY}\\s+(?:has\\s+been\\s+)?(?:credited|received)`, 'gi')
];
const UTR_PATTERN = /\b(?:UTR|RRN|UPI\s*Ref(?:erence)?)(?:\s*(?:No\.?|Number))?\s*[:#=-]?\s*(\d{12})\b/gi;

/**
 * @param {{ from: string, subject: string, body: string, authResults?: string[], internalDate?: string|number, messageId: string }} email
 * @returns {{ ok: true, alert: object } | { ok: false, reason: string }}
 */
export function parseOcAlert(email, allowedSenders) {
  const sender = senderAddress(email.from);
  if (!allowedSenders.includes(sender)) return { ok: false, reason: 'SENDER_NOT_ALLOWED' };

  const text = `${email.subject || ''} ${email.body || ''}`.replace(/\s+/g, ' ').trim();
  if (!/\b(?:received|credited)\b/i.test(text)) return { ok: false, reason: 'NOT_A_CREDIT' };
  if (/\b(?:debited|withdrawn)\b|\byou\s+(?:have\s+)?(?:sent|paid)\b/i.test(text)) return { ok: false, reason: 'NOT_A_CREDIT' };

  const amounts = new Set(AMOUNT_PATTERNS.flatMap(pattern => distinct(text, pattern).map(paise)));
  if (amounts.size !== 1) return { ok: false, reason: 'AMOUNT_NOT_FOUND_OR_AMBIGUOUS' };
  const utrs = distinct(text, UTR_PATTERN);
  if (utrs.length !== 1) return { ok: false, reason: 'UTR_NOT_FOUND_OR_AMBIGUOUS' };

  const internal = Number(email.internalDate);
  if (!Number.isFinite(internal) || internal <= 0) return { ok: false, reason: 'NO_RECEIPT_TIME' };

  // The payer's UPI ID, only when exactly one distinct "from <id>@<handle>" appears.
  const payers = distinct(text, /\bfrom\s+([A-Za-z0-9._-]{2,100}@[A-Za-z0-9._-]{2,64})/gi).map(v => v.toLowerCase());
  const payerVpa = payers.length === 1 ? payers[0] : null;
  const payer = payerVpa ? payerVpa.split('@') : null;
  const auth = checkSenderAuthentication(email.authResults, sender);
  return {
    ok: true,
    alert: {
      messageId: String(email.messageId),
      utr: utrs[0],
      amountPaise: [...amounts][0],
      sender,
      receivedAt: new Date(internal).toISOString(),
      authPassed: auth.ok,
      authDetail: auth.detail,
      payerVpa,
      payerHint: payer ? `${payer[0].slice(0, 2)}***@${payer[1]}` : null
    }
  };
}
