CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT,
  lang TEXT,
  premium_until INTEGER DEFAULT 0,
  sub_charge_id TEXT,  -- latest Stars subscription charge (for /cancel)
  created_at INTEGER
);
CREATE TABLE IF NOT EXISTS payments (
  charge_id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  amount INTEGER NOT NULL,
  payload TEXT,
  refunded INTEGER DEFAULT 0,
  credited INTEGER DEFAULT 1,  -- 0 only inside the payment batch (see onPayment); old rows count as credited
  created_at INTEGER
);
CREATE INDEX IF NOT EXISTS payments_user ON payments(user_id);
