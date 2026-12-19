# Automatic payment verification from Gmail alerts

**Off by default.** Turn it on with `OC_GMAIL_RECONCILE=auto`. For evaluation and controlled testing only (see README §11).

## What it does

The customer first enters the **UPI ID they will pay from** (required), then scans the QR, pays, and keeps the page open. **They enter no UTR.** A small reader (the Gmail observer already in YouPI PG, now with a strict OC mode) checks a connected Gmail mailbox every 30 seconds for "payment received" emails from **one exact sender address you list**. When an alert matches an open payment by amount, time **and payer UPI ID**, the gateway records the alert's UTR on the payment, confirms it, and sends the signed webhook to the main site. The checkout page updates by itself, usually within a minute.

The alert email names the payer's UPI ID (for example `from name@okaxis`), so it is matched by **amount, time and payer UPI ID**:

- The checkout withholds the QR code until the customer has entered a valid UPI ID. The ID is kept with the payment, shown back only masked (`na•••@okaxis`), and compared with the payer ID in the alert.
- Two customers may pay the same amount at the same time, because their UPI IDs differ. The same UPI ID cannot have two open payments of one amount: the second gets `409 PAYMENT_BUSY` (with `retryAfterSeconds`) on the checkout page, never on `POST /sessions`. The main site has nothing to handle.
- An alert that names no payer, or a different payer, is never attached to a payment. It waits (and can still be claimed by a typed UTR).
- If two open payments somehow share amount and payer, nothing is guessed: the alert is held and the admin is notified.

A payment is confirmed only when **all** of these are true:

1. The email's sender is exactly on `OC_GMAIL_ALLOWED_SENDERS` (a bare domain is refused).
2. Gmail itself recorded a passing DKIM signature from the sender's domain, or a passing DMARC result (read from the `Authentication-Results` header that `mx.google.com` adds; headers a forger writes are ignored).
3. The email reads as a credit and contains exactly one amount and exactly one 12-digit UTR.
4. The alert's amount in paise equals the payment amount, its payer UPI ID equals the one the customer entered, and exactly one open payment fits.
5. Gmail received it inside that payment's window (up to 30 seconds before it was created, until its pay window plus 5 minutes).
6. The UTR belongs to this one alert and this one payment only.
7. No admin hold or conflicting alert exists.

**Fallback.** If the customer paid but nothing happened after a few minutes, the checkout page offers "enter your UTR". An alert and a typed UTR are then matched by UTR, amount and the longer window, as before; if the alert names a payer and it differs from the UPI ID entered at checkout, the payment is held (`GMAIL_PAYER_MISMATCH`). A late payment (after the pay window) uses this path.

Anything else is **held for review** with a reason, never confirmed. Unauthenticated mail is rejected. Repeated alerts for the same credit do nothing. Two alerts that disagree about one UTR hold the payment. Only a minimal summary (UTR, amount, time, payer UPI ID, sender) is stored; the email body, balance and subject are not.

The bank-statement import still works and still confirms payments, so you can cross-check.

## Honest limits

- This treats an email as proof of money. A compromised or forwarded mailbox, or a change in how the sender signs its mail, can break or weaken it. Protect the mailbox with 2-step verification and use one that only receives these alerts.
- The email names no receiving account, so it is tied to your account only by this mailbox being dedicated to it.
- **Payer UPI ID limits.** A customer who types one UPI ID and pays from another will not be matched; the payment waits and the UTR fallback or an admin handles it. The matching works only if the sender's email shows the full payer UPI ID. If the real alert masks it (for example `ab***@bank`), nothing is auto-attached; send me the real format (with the ID changed) and it can be adapted, but a masked match is a weaker check. The UPI ID is personal data: it is stored with the payment and alert only for matching, and the admin table shows a masked form. A stranger paying the same amount from a different UPI ID no longer confirms anyone's order; someone paying from the customer's own UPI ID could, which is the customer's own payment.
- The `Authentication-Results` parsing follows Google's documented format but was only tested with synthetic headers. **Send one real ₹1 payment** and check the admin "Gmail payment alerts" table: the status must be `MATCHED`. If it says `SENDER_NOT_AUTHENTICATED` the real header differs; payments then stay safely pending, and the header format needs a look. Do not weaken the check to get past it.
- The amount and UTR readers were written for the alert wording `received … ₹X … UTR : 123456789012`. A different wording is ignored (the payment stays pending), not guessed.
- Check that your receiving account's terms permit business payments, and that the alert emails stay switched on in the app.

## Setup

1. **Mailbox.** Use a Gmail account that receives the alert emails (best: a dedicated one). `gmail.readonly` can read that whole mailbox, which is why a dedicated mailbox is safer.
2. **Google Cloud (free).** Create a project, enable the Gmail API, configure the OAuth consent screen, add your mailbox as a test user, and create an OAuth client of type *Web application* with the redirect URI `http://localhost:6003/oauth/callback`. As far as I know, refresh tokens for apps left in "Testing" expire after 7 days, so either reconnect weekly or publish the app to production (an unverified-app warning for your own account is expected); confirm in the console.
3. **`.env`** (see `.env.oc.example`): `OC_GMAIL_RECONCILE=auto`, `OC_GMAIL_ALLOWED_SENDERS=<exact sender address>`, `OBSERVER_API_TOKEN=<new 32+ char secret, different from the others>`, `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REDIRECT_URI`.
4. **Start** with `npm run start:oc` (it now also starts the Gmail reader on port 6003, loopback only).
5. **Connect the mailbox.** Admin → Bank statement → *Connect Gmail*, sign in, allow read-only access. The card should show "Reading alerts from …". On a remote server, forward port 6003 to your computer while connecting.
6. **Test** with a real ₹1 payment as described above.

## Reading the admin table

| Status | Meaning |
|---|---|
| RECEIVED | Alert stored; no open payment matched its amount, time and payer UPI ID (it can still be claimed by a typed UTR) |
| MATCHED | Confirmed a payment |
| HELD | Matched a payment but something was wrong (see Why): `GMAIL_AMOUNT_MISMATCH`, `GMAIL_ALERT_OUTSIDE_WINDOW`, `GMAIL_DUPLICATE_REFERENCE`, `GMAIL_CONFLICTING_ALERTS`, `GMAIL_AMBIGUOUS_SESSIONS`, `GMAIL_UTR_NOT_ATTACHABLE` |
| DUPLICATE | Repeat of an alert already seen |
| CONFLICT | Disagreed with an earlier alert for the same UTR |

Held payments show as "under review" to the customer and trigger the admin alert webhook. Check the mailbox and your account, then confirm with a statement import or reject.

## Variables

`OC_GMAIL_RECONCILE` (off|auto), `OC_GMAIL_ALLOWED_SENDERS`, `OBSERVER_API_TOKEN`, `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REDIRECT_URI`, `GMAIL_OBSERVER_PORT` (6003), `GMAIL_POLL_INTERVAL_MS` (30000 in OC mode). The Google tokens are stored encrypted with `ENCRYPTION_MASTER_KEY`.
