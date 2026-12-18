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

  latestSessionIdFor(purchaseId) {
    return this.db.queryOne(`
      SELECT p.session_id FROM oc_purchases p JOIN payment_sessions s ON s.id = p.session_id
      WHERE p.purchase_id = ?
      ORDER BY (s.status IN ('FAILED','EXPIRED','CANCELLED')), s.created_at DESC, s.rowid DESC LIMIT 1
    `, [purchaseId])?.session_id || null;
  }

  createQuote({ purchaseId, category, amountPaise, note, expiresAt }) {
    const id = `quote_${crypto.randomBytes(12).toString('hex')}`;
    this.db.execute(`
      INSERT INTO oc_quotes (id, purchase_id, category, amount_paise, note, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `, [id, purchaseId, category, amountPaise, note, expiresAt, new Date().toISOString()]);
    return this.quote(id);
  }

  quote(id) {
    return this.db.queryOne('SELECT * FROM oc_quotes WHERE id = ?', [id]);
  }

  quotes() {
    return this.db.query('SELECT * FROM oc_quotes ORDER BY created_at DESC LIMIT 100');
  }
}
