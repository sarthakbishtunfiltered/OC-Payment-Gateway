# Official Creations payment gateway (built on YouPI PG)

**STATUS: FOR EVALUATION AND CONTROLLED TESTING ONLY.** Not independently reviewed, not bank/NPCI-approved, not a certified payment gateway. Do not take real customer money (see §11). See also [INTEGRATION.md](INTEGRATION.md).

## 1. What changed in the repo

Everything OC-specific is behind `OC_MODE=true`; with it unset the upstream behaves as before. New: `apps/payment-api/src/oc/` (config, security, store, view, routes, admin routes), `apps/checkout-portal/{src/oc-server.js,public/oc/}`, `apps/merchant-admin/{src/oc-server.js,public/oc/}`, `config/oc-catalog.json`, `scripts/start-oc.js`, `scripts/oc-backup.js`, `.env.oc.example`, `apps/payment-api/src/__tests__/oc-gateway.test.js`.
Targeted edits to upstream: webhook engine (payload/header hooks), statement reconciliation (reference-claim matching), state transition `MANUAL_REVIEW→FAILED`, slot index excludes `MANUAL_UPI` sessions (+migration fix), rate-limit client IP behind a local proxy, viewer role in auth guard, `npm audit fix` (ws, semver).

## 2. Architecture and the verification model

    Browser ─HTTPS→ Cloudflare/proxy ─→ checkout (7000, 127.0.0.1) ─proxy /api/v1/oc/*→ payment-api (6100, 127.0.0.1) ─→ SQLite (WAL)
    Admin  ─(SSH tunnel / protected hostname)→ merchant-admin (6001) ─proxy OC admin paths→ payment-api
    OC backend ─signed→ payment-api (via checkout host)         payment-api ─signed webhook→ OC backend

Only MANUAL_UPI is enabled. The customer pays the receiving UPI ID via a dynamic QR/intent link (amount and a payment reference embedded), then submits the 12-digit UTR. That is a **claim**: the session goes to "verifying" (internal `MANUAL_REVIEW`). It becomes `RECONCILED` only when an admin-imported **bank statement** line has the same UTR, same amount, same receiving account and a plausible date (created date … submit date + 2 days). Wrong amount, duplicate UTR or out-of-window date holds the session for review with a reason and notifies the alert webhook. Amount-only matching is disabled for these sessions. Success is shown and webhooked only for `RECONCILED`.
**Optional Gmail verification (added at the operator's request).** With `OC_GMAIL_RECONCILE=auto`, an authenticated "payment received" email can confirm a payment on its own, with no UTR typed by the customer (matched by exact amount, time and the payer UPI ID the customer enters at checkout, which is required); see [GMAIL.md](GMAIL.md). This changes the evidence model from "bank statement only" to "bank statement or Gmail alert" and is **off by default**.
Distinguished states: initiated (AWAITING_PAYMENT), observed (UTR submitted, PENDING_VERIFICATION), reconciled (CONFIRMED), rejected/failed (FAILED), manual review (UNDER_REVIEW).
Expiry: pay window 15 min (QR shown), then 45 min reference-only grace (UPI app delays), then EXPIRED.
No customer login/WhatsApp OTP: the checkout link is a signed expiring token, and payment truth comes from the bank statement, not the customer's identity. (The stock flow forces OTP; it was deliberately not used.)
Disabled in OC mode (route guard 404): observers/SMS/notification parsing, COD/counter, demo store, any route that could mark money received.

## 3. Customer and admin UI

Checkout (`/checkout/<id>`): with Gmail verification on, the customer first enters their UPI ID, then sees the QR code; on a phone a large "Pay ₹X in your UPI app" button opens their UPI app with the payee and exact amount filled in (a standard `upi://pay` link with `cu=INR`; the app that opens is chosen by the phone, and some in-app browsers block it, so the UPI ID to copy and the QR code stay on the page). OC branding (#FCF9F2 / #1C1A1A / mint), Outfit font (OFL, bundled), four-step tracker, "order slip" summary (name, purchase ID, category, service, amount, payment ref, status, masked email/phone, support), states PAY, REFERENCE_ONLY, VERIFYING, UNDER_REVIEW, CONFIRMED, FAILED, EXPIRED, invalid link. Strict CSP, no inline script, no innerHTML, reduced-motion respected. Admin (`:6001`): Payments (search by purchase ID/email/phone/UTR, status filter, detail with event history and webhook deliveries, hold/reject/resend, create payment and checkout link, receipt for confirmed payments), Bank statement (Gmail dashboard, CSV import + exceptions), Quotations (create, edit, cancel, turn into a payment link), Settings (receiving account, support info, brand name; prices and verification settings read-only). See [OPERATIONS.md](OPERATIONS.md) for the admin guide, deployment files (`deploy/`), backup/restore and troubleshooting. Roles: admin token (full) and optional read-only viewer token. Screenshots were reviewed at 1280, 412 and 320 px: no horizontal overflow, no console errors. Upstream "YouPI" naming remains only in source/licence files.

## 4. Environment variables

All are in `.env.oc.example` with placeholders. Secrets (`OC_INTEGRATION_SECRET`, `OC_WEBHOOK_SECRET`, `OC_LINK_SECRET`, `ADMIN_API_TOKEN`, `OC_VIEWER_TOKEN`, `ENCRYPTION_MASTER_KEY`) must be ≥32 chars; the first five must differ from each other.

| Variable | Meaning |
|---|---|
| OC_MODE | `true` enables everything here |
| OC_ENVIRONMENT | `test` (banner) or `live` (needs OC_LIVE_APPROVAL_REFERENCE, https URLs, no private webhooks) |
| OC_LIVE_APPROVAL_REFERENCE | Recorded reference of the reviews/approvals in §11 |
| OC_PUBLIC_URL | Public gateway origin (checkout links, CORS) |
| OC_ALLOWED_RETURN_ORIGINS | Comma list of allowed `returnUrl` origins (default https://officialcreations.online) |
| OC_INTEGRATION_SECRET | HMAC key for OC backend → gateway requests |
| OC_WEBHOOK_SECRET / OC_WEBHOOK_URL | HMAC key and endpoint for gateway → OC backend webhooks |
| OC_LINK_SECRET | Signs checkout link tokens |
| ADMIN_API_TOKEN / OC_VIEWER_TOKEN | Admin and optional read-only logins |
| OC_SUPPORT_EMAIL / OC_SUPPORT_PHONE | Shown to customers (overridable in admin Settings) |
| OC_ALERT_WEBHOOK_URL | Optional Slack/Discord-style URL notified of items needing review |
| OC_PAY_WINDOW_MINUTES / OC_REFERENCE_GRACE_MINUTES / OC_LINK_TTL_HOURS | 15 / 45 / 168 |
| OC_MAX_AMOUNT_PAISE | Upper bound per session (default 10000000) |
| OC_CATALOG_PATH | Alternative price file (default config/oc-catalog.json) |
| OC_GMAIL_RECONCILE, OC_GMAIL_ALLOWED_SENDERS, OBSERVER_API_TOKEN, GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REDIRECT_URI, GMAIL_OBSERVER_PORT, GMAIL_POLL_INTERVAL_MS | Gmail alert verification, see [GMAIL.md](GMAIL.md) |
| OC_TRUST_PROXY | Trust `CF-Connecting-IP` from loopback for rate limiting |
| WEBHOOK_MAX_RETRIES | Default 12 in OC mode |
| SQLITE_DB_PATH, OC_BACKUP_DIR, OC_BACKUP_KEEP | Database and backup locations |
| PAYMENT_API_PORT, CHECKOUT_PORTAL_PORT, MERCHANT_ADMIN_PORT | 6100 / 7000 / 6001, bound to 127.0.0.1 |

Prices: edit `config/oc-catalog.json` (integer paise) and restart. Entries labelled "consult" are refused at load.

## 5. Database and backups

Single SQLite file (WAL) at `SQLITE_DB_PATH`, on persistent storage only. Money is integer paise. `npm run backup:oc` uses `VACUUM INTO`, runs `PRAGMA integrity_check`, keeps the newest 30 (mode 0600). Run it from cron at least daily and copy backups **off the host** (encrypted). Restore: stop services, copy a backup over the DB (delete `-wal`/`-shm`), start, confirm via admin that recent payments appear. Restore **drill not yet performed on the real host** and a backup-integrity check ran in this environment only. Restart recovery is tested (sessions, UTRs, nonces survive).

## 6. Tests (this environment, synthetic data)

Baseline before changes: 57/57 suites passed. Final: **60/60 suites pass** on Node 22.23.5 and 24.24.0; `tsc` typecheck clean; `npm audit --omit=dev` 0 vulnerabilities after fixes. OC suite (15 tests) covers: signature/timestamp/replay; amount, currency, category, purchase ID, return URL, consultation checks; quotations; concurrent buyers; link expiry; success only after statement match; reused UTR and wrong amount; delayed (next-day) and out-of-window statements; duplicate statement rows (reconcile once); failure/rejection then safe retry; expiry stages; status/search/history; restart recovery; route lockdown; unauthorised admin and viewer read-only; live-mode fail-closed. Browser checks: desktop, Pixel 7, 320 px; admin at the same sizes. Sample client and webhook verifier were run against a live instance (create 201, repeat 200, wrong amount 422, bad key 401, tampered/stale webhook rejected).
Not done: end-to-end webhook delivery to a real OC backend (none exists yet), a real UPI payment with a real bank statement, Docker, load tests, deployment to the domain.
A test never equals bank settlement; the statement CSV used in tests is synthetic.

## 7. Security findings and status

| Finding | Status |
|---|---|
| No LICENSE file; package.json says "Commercial"; README links a missing LICENSE | **OPEN, blocker**: confirm in writing you may use/modify/host this before any use beyond private evaluation |
| README: experimental, not certified/audited; warns against acting as an aggregator | Kept; not a bank-approved gateway |
| Stock flow reaches SUCCESS without money (COD/counter), notification parsing is not settlement proof | Mitigated: routes disabled in OC mode, only RECONCILED confirms |
| Seeded demo merchant and fake `merchant@upi` account | Mitigated: checkout refuses (503) until a real account is set |
| One active session per UPI ID queues buyers | Mitigated for OC sessions (index exempts MANUAL_UPI); found that the gateway would not reboot with >1 open session, fixed + tested |
| Amount-only statement matching could settle the wrong buyer | Fixed for reference sessions |
| Rate limiter keyed on socket IP (one bucket behind a proxy) | Fixed (`OC_TRUST_PROXY`) |
| Webhook retries reuse the original timestamp (breaks freshness checks) | Fixed: OC headers signed per attempt |
| Single admin token, no roles | Partly: admin + read-only viewer; no per-user accounts, no MFA |
| ws (high) and semver (moderate) advisories | Fixed |
| In-memory rate limits reset on restart; admin token in sessionStorage | Accepted/OPEN: expose admin only via tunnel or access gateway |
| SECURITY_REMEDIATION_REPORT / DEPLOYMENT_CHECKLIST describe a different integration | Not relied on |
| Gmail alert verification relies on email authenticity (SPF/DKIM/DMARC as reported by Gmail), not on a bank statement | OPEN by design, off by default; mitigations in GMAIL.md; header parsing not yet seen against a real alert |
| Upstream Gmail reader fetched mail with a broad search and compared sender domains only | Fixed for OC mode: exact sender address, `from:` search, authentication check, minimal data kept |
| Independent security review | **NOT DONE** |

## 8. Deployment for pay.officialcreations.online (₹0)

Not deployed; nothing was bought or enabled. I do not know where officialcreations.online is hosted or whether its DNS is on Cloudflare, so this is a recommendation, not an inspection result.
- Needs: a persistent disk, 3 long-running Node ≥24.22.1 processes (`npm run start:oc`), HTTPS, a backend for the main site (a static site cannot hold secrets or receive webhooks).
- Render free (render.com/docs/free): spins down after 15 min idle, ephemeral filesystem, no persistent disk, "not for production" → **would lose records; do not use**. GitHub Pages cannot run it.
- Viable ₹0: (a) your own always-on computer + Cloudflare Tunnel (free; needs the domain's DNS on Cloudflare); (b) Oracle Cloud Always Free VM (up to 200 GB block storage, but idle instances can be reclaimed, capacity can be unavailable, signup may require a card, home region only). Neither is a reliable production host; (a) depends on your uptime and power/network.
- Steps: install Node ≥24.22.1 and `npm ci`; copy `.env.oc.example` to `.env`, fill secrets, keep file mode 600; `npm run start:oc` under systemd (`Restart=always`); tunnel/proxy `pay.officialcreations.online` → `127.0.0.1:7000` only (if using Caddy add `header_up CF-Connecting-IP {remote_host}`); reach admin via `ssh -L 6001:127.0.0.1:6001` (do not publish it, or protect with Cloudflare Access); health checks: `GET /health` on the checkout host (public, checkout only) and `http://127.0.0.1:6100/health` for the API (local monitor); cron the backup; set the receiving UPI ID in admin Settings, import statements.
- Do not call it deployed until HTTPS, persistence across restart and a real tunnel/host test pass.

## 9. Remaining manual configuration

1. Written licence/permission for YouPI PG. 2. A host (§8) and DNS for pay.officialcreations.online. 3. Generate all secrets. 4. A backend on the main site to create sessions and receive webhooks (main site not touched). 5. Set the receiving UPI ID and exact bank-shown holder name. 6. Decide support email (default is the public site email, officialcreations.online@gmail.com) / phone. 7. Set `OC_WEBHOOK_URL`, `OC_ALERT_WEBHOOK_URL`. 8. Off-host encrypted backups and a restore drill. 9. Daily statement import procedure and who does it. 10. A real ₹1 test with your own account (UPI apps may restrict payments to personal VPAs; this is untested). 11. Refund, dispute and support procedures.

## 10. Limitations

Verification is manual-assisted (admin imports statements), so confirmation is not instant. The UTR is customer-typed; safety rests on the statement match. Receiving account is a single configured UPI ID. No refunds feature.

## 11. Production readiness

**Suitable only for evaluation and controlled testing.** It has not passed independent security review, bank permission for this use of the receiving account, legal/regulatory/privacy review, real reconciliation, refund/dispute testing or a documented fallback, and the licence is unresolved. `OC_ENVIRONMENT=live` refuses to start without a recorded approval reference and https URLs; do not set it until those exist.
