# Main website integration contract

The `officialcreations.online` **backend** talks to the gateway. Browser code must never hold `OC_INTEGRATION_SECRET` or `OC_WEBHOOK_SECRET`.
Runnable samples (tested): `examples/oc-client.mjs`, `examples/verify-webhook.mjs`.

Flow: purchase confirmed on OC → OC backend `POST /api/v1/oc/sessions` → redirect customer to `checkoutUrl` → customer pays by UPI and submits the 12-digit UTR → admin imports the bank statement → gateway reconciles → signed webhook to OC backend → OC backend marks paid. The customer's return to `returnUrl` never proves payment.

## 1. Signed requests (OC → gateway)

Headers on every call: `X-OC-Timestamp` (unix seconds, ±300 s), `X-OC-Nonce` (16–64 chars `[A-Za-z0-9_-]`, single use, stored persistently), `X-OC-Signature`.

    signature = "sha256=" + hex(HMAC_SHA256(OC_INTEGRATION_SECRET, `${timestamp}.${nonce}.${METHOD}.${path}.${rawBody}`))

`path` excludes host; `rawBody` is the exact bytes sent (empty string for GET).

## 2. Create a session — `POST /api/v1/oc/sessions`

    {
      "purchaseId": "OC-2026-000123",
      "category": "digital_presence",        // digital_presence | business_operations | internal_tools | products
      "service": "Business website",
      "amountPaise": 54900,
      "currency": "INR",
      "returnUrl": "https://officialcreations.online/orders/OC-2026-000123",
      "businessName": "Sharma Traders",       // optional
      "quoteId": null,                        // only for a non-catalogue price, see §6
      "customer": { "name": "A. Sharma", "email": "a@example.com", "phone": "+919000000000" }
    }

201 (new) or 200 (same purchaseId and identical details; idempotent):

    { "purchaseId": "OC-2026-000123", "gatewayPaymentId": "<uuid>", "amountPaise": 54900, "currency": "INR",
      "status": "AWAITING_PAYMENT", "verificationStatus": "NOT_RECONCILED", "paymentReference": "OC-1A2B3C4D5E",
      "payBy": "<ISO time>", "createdAt": "<ISO time>",
      "checkoutUrl": "https://pay.officialcreations.online/checkout/<uuid>#t=<token>", "checkoutUrlExpiresAt": "<ISO time>" }

The gateway independently checks the amount against `config/oc-catalog.json` (prices are never taken from the browser). The checkout link token is signed, bound to one session, expires (default 7 days) and travels in the URL fragment so it is not sent to servers or logs. `returnUrl` gets `?ocPurchaseId=&ocPaymentId=` appended and **no status**.

Free consultations are rejected (`CONSULTATION_NOT_PAYABLE`); do not create sessions for them.

## 3. Read status — `GET /api/v1/oc/sessions/:purchaseId` (signed, empty body)

Returns the same object. `status`: `AWAITING_PAYMENT | PENDING_VERIFICATION | UNDER_REVIEW | CONFIRMED | FAILED | EXPIRED`. Use it to reconcile if a webhook is missed.

## 4. Webhook (gateway → `OC_WEBHOOK_URL`)

POST, JSON. Headers: `X-OC-Timestamp`, `X-OC-Signature = sha256=HMAC(OC_WEBHOOK_SECRET, "<timestamp>.<rawBody>")`. Signed **fresh on each attempt** (retries use a new timestamp). Legacy `X-Gateway-*` headers are also sent; ignore them.

    { "eventId": "...", "purchaseId": "OC-2026-000123", "gatewayPaymentId": "<uuid>",
      "paymentStatus": "CONFIRMED",          // PENDING_VERIFICATION | UNDER_REVIEW | CONFIRMED | FAILED | EXPIRED
      "verificationStatus": "RECONCILED",    // or NOT_RECONCILED
      "amountPaise": 54900, "currency": "INR", "utr": "123456789012", "paymentReference": "OC-1A2B3C4D5E",
      "metadata": { "category": "digital_presence", "service": "Business website" }, "timestamp": 1797538800000 }

Receiver MUST: verify the signature over the raw body and the timestamp (±300 s); de-duplicate on `eventId` (unique column); load its own purchase by `purchaseId` and require `amountPaise` and `currency` to equal what it authorised; fulfil **only** when `paymentStatus=CONFIRMED` and `verificationStatus=RECONCILED`; answer 2xx. Non-2xx is retried (up to 12 attempts, backoff). Other statuses are informational. The webhook also carries `confirmedBy` on a confirmation: `BANK_STATEMENT`, `GMAIL_ALERT` or `ADMIN_OVERRIDE` (an administrator approved it after checking the bank account). Store it with the order; whether to fulfil automatically on `ADMIN_OVERRIDE` is your decision. Events may repeat or arrive out of order.

## 5. Errors — `{ "error": "...", "code": "..." }`

| HTTP | code |
|---|---|
| 401 | SIGNATURE_REQUIRED, INVALID_SIGNATURE, STALE_TIMESTAMP |
| 409 | REPLAYED_REQUEST, PURCHASE_CONFLICT (same purchaseId, different details or an open payment exists) |
| 413/400 | PAYLOAD_TOO_LARGE, MALFORMED_JSON, INVALID_FIELD, INVALID_PURCHASE_ID, INVALID_CURRENCY, INVALID_AMOUNT, UNKNOWN_CATEGORY, CONSULTATION_NOT_PAYABLE, INVALID_QUOTE, INVALID_RETURN_URL |
| 422 | AMOUNT_MISMATCH |
| (checkout page, not this API) | With Gmail verification on, the checkout asks the customer for their UPI ID before showing the QR. `POST /api/v1/oc/checkout/:id/payer` `{ "upiId": "name@bank" }` returns 409 `PAYMENT_BUSY` if the same UPI ID already has an open payment of that amount. The main site does nothing for this. |
| 503 | RECEIVING_ACCOUNT_NOT_CONFIGURED |
| 404 | NOT_FOUND |
| 429 | rate limited |

A retry after a failed purchase: the gateway allows a new session for the same `purchaseId` only once the previous one is FAILED/EXPIRED.

## 6. Quotations

Admin → Quotations creates an approved quote bound to `purchaseId + category + amountPaise` with an expiry. Send its id as `quoteId`; a non-catalogue amount without a valid quote is `AMOUNT_MISMATCH`/`INVALID_QUOTE`.

## 7. Customer-side checkout API (used by the checkout page, not by OC)

`GET /api/v1/oc/checkout/:id` and `POST /api/v1/oc/checkout/:id/reference` with header `X-OC-Session: <token>`; body `{ "reference": "<12 digits>" }`; 409 `REFERENCE_ALREADY_USED`, `NOT_ACCEPTING_REFERENCE`; 400 `INVALID_REFERENCE`.
Confirmation may come from a bank-statement match or (if enabled) a Gmail alert; the webhook looks the same either way (`verificationStatus: RECONCILED`).
