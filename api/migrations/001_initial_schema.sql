CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS customers (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  name_ta TEXT NOT NULL,
  aliases TEXT[] NOT NULL DEFAULT '{}',
  phone TEXT NOT NULL,
  area TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ledger_entries (
  id SERIAL PRIMARY KEY,
  ledger TEXT NOT NULL CHECK (ledger IN ('general', 'khata')),
  customer_id INTEGER REFERENCES customers(id),
  entry_type TEXT NOT NULL CHECK (entry_type IN ('sale', 'credit', 'repayment', 'reversal')),
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  amount_inr INTEGER NOT NULL CHECK (amount_inr > 0),
  payment_mode TEXT NOT NULL CHECK (payment_mode IN ('cash', 'upi', 'credit')),
  idempotency_key TEXT NOT NULL UNIQUE,
  reverses_entry_id INTEGER UNIQUE REFERENCES ledger_entries(id),
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ledger_entries_customer_id ON ledger_entries(customer_id);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_created_at ON ledger_entries(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_reverses ON ledger_entries(reverses_entry_id);

CREATE OR REPLACE VIEW effective_entries AS
SELECT le.*
FROM ledger_entries le
WHERE le.entry_type <> 'reversal'
  AND NOT EXISTS (
    SELECT 1
    FROM ledger_entries rev
    WHERE rev.reverses_entry_id = le.id
  );
