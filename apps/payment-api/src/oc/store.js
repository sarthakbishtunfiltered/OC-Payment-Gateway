/** OC-specific tables. Kept separate so upstream tables stay unchanged. */
import crypto from 'node:crypto';

export class OcStore {
  constructor(db) {
    this.db = db;
    db.db.exec(`
      CREATE TABLE IF NOT EXISTS oc_purchases (
        session_id TEXT PRIMARY KEY REFERENCES payment_sessions(id) ON DELETE CASCADE,
        purchase_id TEXT NOT NULL,
        customer_name TEXT NOT NULL,
        customer_email TEXT NOT NULL,
        customer_phone TEXT NOT NULL,
        business_name TEXT,
        category TEXT NOT NULL,
        service TEXT NOT NULL,
        quote_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_oc_purchases_purchase ON oc_purchases (purchase_id);
      CREATE TABLE IF NOT EXISTS oc_request_nonces (
        nonce TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oc_bank_alerts (
        message_id TEXT PRIMARY KEY,
        receiving_account_id TEXT NOT NULL,
        utr TEXT NOT NULL,
        amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
        received_at TEXT NOT NULL,
        payer_hint TEXT,
        sender TEXT NOT NULL,
        auth_detail TEXT NOT NULL,
        status TEXT NOT NULL,
        reason TEXT,
        session_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_oc_alert_utr ON oc_bank_alerts (receiving_account_id, utr)
        WHERE status NOT IN ('DUPLICATE', 'CONFLICT');
      CREATE TABLE IF NOT EXISTS oc_quotes (
        id TEXT PRIMARY KEY,
        purchase_id TEXT NOT NULL,
        category TEXT NOT NULL,
        amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
        note TEXT NOT NULL DEFAULT '',
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    // Columns added after the first release: older databases are upgraded in place.
    const added = [
      ['oc_purchases', 'payer_vpa', 'TEXT'], ['oc_bank_alerts', 'payer_vpa', 'TEXT'],
      ['oc_quotes', 'service', 'TEXT'], ['oc_quotes', 'customer_name', 'TEXT'], ['oc_quotes', 'customer_email', 'TEXT'],
      ['oc_quotes', 'customer_phone', 'TEXT'], ['oc_quotes', 'business_name', 'TEXT'], ['oc_quotes', 'session_id', 'TEXT'],
      ['oc_quotes', 'status', "TEXT NOT NULL DEFAULT 'APPROVED'"], ['oc_quotes', 'updated_at', 'TEXT']
    ];
    for (const [table, column, type] of added) {
      const has = db.query(`PRAGMA table_info(${table})`).some(row => row.name === column);
      if (!has) db.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  }

  useNonce(nonce, expiresAt, now = Date.now()) {
    this.db.execute('DELETE FROM oc_request_nonces WHERE expires_at < ?', [now]);
    const result = this.db.execute(
      'INSERT OR IGNORE INTO oc_request_nonces (nonce, expires_at) VALUES (?, ?)', [nonce, expiresAt]
    );
    return Number(result.changes) === 1;
  }

  addPurchase(sessionId, p) {
    this.db.execute(`
      INSERT INTO oc_purchases (session_id, purchase_id, customer_name, customer_email, customer_phone,
        business_name, category, service, quote_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [sessionId, p.purchaseId, p.customer.name, p.customer.email, p.customer.phone,
      p.businessName, p.category, p.service, p.quoteId, new Date().toISOString()]);
  }

  purchase(sessionId) {
    return this.db.queryOne('SELECT * FROM oc_purchases WHERE session_id = ?', [sessionId]);
  }

  setPayerVpa(sessionId, vpa) {
    this.db.execute('UPDATE oc_purchases SET payer_vpa = ? WHERE session_id = ?', [vpa, sessionId]);
  }

  /** Another open payment of this amount from the same payer UPI ID, if any. */
  busyPayer({ accountId, amountPaise, vpa, exceptSessionId, holdMs }) {
    return this.db.query(`
      SELECT s.created_at FROM payment_sessions s JOIN oc_purchases p ON p.session_id = s.id
      WHERE s.method = 'MANUAL_UPI' AND s.status = 'ACTIVE' AND s.amount_paise = ? AND s.receiving_account_id = ?
        AND p.payer_vpa = ? AND s.id != ?
    `, [amountPaise, accountId, vpa, exceptSessionId]).map(row => Date.parse(row.created_at) + holdMs).filter(until => until > Date.now());
  }

  latestSessionIdFor(purchaseId) {
    return this.db.queryOne(`
      SELECT p.session_id FROM oc_purchases p JOIN payment_sessions s ON s.id = p.session_id
      WHERE p.purchase_id = ?
      ORDER BY (s.status IN ('FAILED','EXPIRED','CANCELLED')), s.created_at DESC, s.rowid DESC LIMIT 1
    `, [purchaseId])?.session_id || null;
  }

  /** A quotation is an approved price for one purchase; optional customer details let it become a payment. */
  createQuote({ purchaseId, category, amountPaise, note, expiresAt, service = null, customer = null, businessName = null }) {
    const id = `quote_${crypto.randomBytes(12).toString('hex')}`;
    const now = new Date().toISOString();
    this.db.execute(`
      INSERT INTO oc_quotes (id, purchase_id, category, amount_paise, note, expires_at, created_at, updated_at,
        service, customer_name, customer_email, customer_phone, business_name, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'APPROVED')
    `, [id, purchaseId, category, amountPaise, note, expiresAt, now, now,
      service, customer?.name ?? null, customer?.email ?? null, customer?.phone ?? null, businessName]);
    return this.quote(id);
  }

  /** Only an APPROVED quotation without a payment can change. */
  updateQuote(id, { category, amountPaise, note, expiresAt, service, customer, businessName }) {
    this.db.execute(`
      UPDATE oc_quotes SET category = ?, amount_paise = ?, note = ?, expires_at = ?, service = ?, customer_name = ?,
        customer_email = ?, customer_phone = ?, business_name = ?, updated_at = ?
      WHERE id = ? AND status = 'APPROVED' AND session_id IS NULL
    `, [category, amountPaise, note, expiresAt, service, customer?.name ?? null, customer?.email ?? null,
      customer?.phone ?? null, businessName, new Date().toISOString(), id]);
    return this.quote(id);
  }

  /** Only to undo a quotation that was created in the same request and could not be used. */
  deleteQuote(id) {
    this.db.execute("DELETE FROM oc_quotes WHERE id = ? AND session_id IS NULL AND status = 'APPROVED'", [id]);
  }

  setQuoteStatus(id, status, sessionId = null) {
    this.db.execute('UPDATE oc_quotes SET status = ?, session_id = COALESCE(?, session_id), updated_at = ? WHERE id = ?',
      [status, sessionId, new Date().toISOString(), id]);
  }

  quote(id) {
    return this.db.queryOne('SELECT * FROM oc_quotes WHERE id = ?', [id]);
  }

  quotes() {
    return this.db.query('SELECT * FROM oc_quotes ORDER BY created_at DESC LIMIT 100');
  }
}
