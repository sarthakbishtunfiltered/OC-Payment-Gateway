# Operating the OC gateway

For evaluation and controlled testing only. Nothing here has been run on a real server, and the gateway has had no independent security review, bank approval or legal review (see README.md, "Readiness"). Do not take real customer money until those are done.

## Admin console guide

Open it at `http://localhost:6001` (through an SSH tunnel on a server, see below) and sign in with `ADMIN_API_TOKEN`. `OC_VIEWER_TOKEN` gives a read-only view.

- **Payments.** Search by purchase ID, email, phone or UTR; filter by status. Open a payment to see its history, bank lines and webhook deliveries. **Create payment** makes a payment for a customer yourself: fill in the customer, pick the category and service, and check the amount. The catalogue price is filled in. A different amount is allowed (it is an agreed custom price) and is recorded as a quotation. You get a checkout link to copy and send. **Get checkout link** in a payment's detail issues a link again. **Hold** and **Reject** need a written reason and only apply to a payment that is waiting for verification. **Receipt** appears on a confirmed payment (print or save as PDF). It is a receipt, not a tax invoice: no tax details are added.
- **Quotations.** Create one for a purchase ID with a category, amount and validity. Add the service and customer details to be able to **Create payment link** straight from it. Edit or cancel it until it has become a payment. The quotation and its payment are linked both ways (the quotation ID shows in the payment, and the payment in the quotation). A website payment that uses the quotation ID is linked too.
- **Bank statement.** The Gmail card shows connection state, last successful check, last problem, counts of alerts by result, the number of payments under review, the alerts, and the emails the reader skipped with a reason. The reader's counters restart when it restarts. Below it, import a bank statement CSV and see bank credits that did not match.
- **Settings.** Edit what customers see and the receiving account. The prices and the verification settings (Gmail on or off, trusted senders, time windows, limits) are shown read-only. They decide how money is checked, so they are changed in `.env` on the server, followed by a restart.

**Approve as paid (manual override).** A payment is normally confirmed by a verified bank statement line or an authenticated Gmail alert. If you have seen the money in your bank account and nothing matched, an administrator can press **Approve as paid** in the payment's detail. It needs a written reason (put the bank reference you checked in it), asks for confirmation, and works only on a payment that is still open or awaiting verification: an expired or closed payment cannot be approved (create a new one). It is recorded in the audit log, and the webhook to the website carries `confirmedBy: "ADMIN_OVERRIDE"` (otherwise `GMAIL_ALERT` or `BANK_STATEMENT`), so the website's own records show how it was confirmed. This override is a trust decision by whoever holds the admin token: it means one person can mark an order paid without bank evidence. Keep that token private, and reconcile against the statement regularly.

## Local testing

1. `npm ci`, copy `.env.oc.example` to `.env`, fill the secrets (see README), `npm run start:oc`.
2. Admin: add a receiving account in Settings. Then **Create payment** and open the link (port 7000).
3. `npm test` (all suites) and `npm run typecheck`.
4. Gmail: follow `GMAIL.md`, then a real ₹1 payment must show alert status MATCHED.

## Production on a Linux server (not yet done)

You need a server that stays on, a DNS record for `pay.officialcreations.online` pointing at it, and SSH access. None of these exist yet, so nothing is deployed. A free host that sleeps or wipes its disk (for example Render's free tier) is not suitable: the database must live on a disk that persists.

1. Install Node >= 24.22.1, Caddy, `unzip`. Create the user: `sudo useradd --system --create-home --home-dir /opt/oc-gateway ocgw`.
2. As `ocgw`, create `/opt/oc-gateway/.env` from `.env.oc.example` (mode 600). Set `SQLITE_DB_PATH=/opt/oc-gateway/data/youpi_pg.sqlite`, `OC_BACKUP_DIR=/opt/oc-gateway/backups`, `OC_PUBLIC_URL=https://pay.officialcreations.online`. Keep `OC_ENVIRONMENT=test` until the approvals exist; `live` refuses to start without `OC_LIVE_APPROVAL_REFERENCE`.
3. Copy `deploy/oc-gateway.service`, `oc-backup.service`, `oc-backup.timer` to `/etc/systemd/system/`. Check the node path in them with `command -v node`. `sudo systemctl daemon-reload && sudo systemctl enable oc-gateway oc-backup.timer`.
4. Put `deploy/Caddyfile` in `/etc/caddy/Caddyfile` and `sudo systemctl reload caddy`. HTTPS is automatic once DNS is right.
5. Firewall: allow only 22, 80 and 443 (`ufw`). Ports 6001, 6003 and 6100 are bound to 127.0.0.1 and must stay private.
6. Release: `deploy/release.sh /path/to/OC-Payment-Gateway-N.zip`. It unpacks into `releases/<time>`, installs, takes a backup, switches `current`, restarts, waits for `http://127.0.0.1:6100/health`, and goes back to the previous release if the check fails (the failed copy is kept as `...-failed`).
7. Roll back by hand with `deploy/rollback.sh`. It changes the code, not the database.
8. Admin: `ssh -L 6001:127.0.0.1:6001 you@server`, then open `http://localhost:6001`. Connecting Gmail needs port 6003 the same way (`-L 6003:127.0.0.1:6003`).
9. Health and logs: `curl https://pay.officialcreations.online/health`; `journalctl -u oc-gateway -f`; point a free uptime monitor at the `/health` URL.

`release.sh`'s switch, health check, automatic return and rollback were tested with a stand-in service on this machine. The systemd units were only syntax-checked, and Caddy and the real install were not run.

## Backup and restore

A backup runs daily (`oc-backup.timer`) and before each release, keeps the newest `OC_BACKUP_KEEP` (30), and checks each copy's integrity. Copy backups off the server too: a backup on the same disk does not survive losing the disk. To restore: `sudo systemctl stop oc-gateway`, copy the chosen backup over `/opt/oc-gateway/data/youpi_pg.sqlite`, delete `youpi_pg.sqlite-wal` and `-shm` next to it, `sudo systemctl start oc-gateway`. Practise this once on a copy before you need it. The restore was not tried on a real server.

## Troubleshooting

| Symptom | Look at |
|---|---|
| Checkout says payments are not available | No active receiving account: Settings |
| Service will not start | `journalctl -u oc-gateway`; usually a missing or short secret, or Node older than 24.22.1 |
| Gmail card says reader not running | `OC_GMAIL_RECONCILE=auto` and the reader's port 6003; `journalctl` |
| "Gmail is not connected" | Press Connect Gmail (needs the 6003 tunnel on a server); a Google app in "Testing" mode can need reconnecting about weekly |
| Alerts show but nothing confirms | Status and Why column: wrong payer UPI ID, amount, or time; see GMAIL.md |
| Skipped mails in the log | Reason `SENDER_NOT_AUTHENTICATED` or not on the trusted list: do not loosen it, tell me the header |
| Website did not get the webhook | Payment detail > webhook deliveries; **Resend webhooks** |
| 409 `PAYMENT_BUSY` at checkout | The same UPI ID has another open payment of that amount; try again shortly |

## Security notes

Secrets are only in `.env` (mode 600, never in git or the zips). Admin, API and Gmail reader listen on 127.0.0.1 only; only the checkout portal is public and it forwards a short list of routes. Admin writes need the admin token, and every admin action is in the audit log with a reason where one is needed. Checkout links are signed, expire and carry their token in the URL fragment; issuing one again is audited. Amounts are whole paise and checked against server-side prices. A confirmed payment needs verified evidence, never a click or a callback. Remaining gaps: no independent review, no CSRF token (the admin uses a bearer token held in the browser tab, not a cookie), receipts are not tax invoices, and the repo has no licence file.
