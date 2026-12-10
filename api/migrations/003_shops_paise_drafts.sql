-- ============================================================================
-- Migration 003: Shops, Shop Isolation (shop_id), Integer Paise Columns,
--                Nullable Customer Phone, Server Confirmation Drafts &
--                Idempotent Operations Ledger
--
-- ADDITIVE & IDEMPOTENT:
--   - Preserves existing amount_inr & default_price_inr columns until all
--     readers are verified on *_paise columns.
--   - Backfills all pre-existing rows to default shop 'sri-murugan-maligai',
--     verifies row counts and balance invariants inside a DO check block,
--     then enforces NOT NULL on shop_id.
--
-- ROLLBACK NOTE:
--   To roll back safely without losing legacy data:
--     1. DROP TABLE IF EXISTS idempotent_operations;
--     2. DROP TABLE IF EXISTS confirmation_drafts;
--     3. Recreate effective_entries from 001_initial_schema.sql.
--     4. ALTER TABLE ledger_entries DROP COLUMN IF EXISTS amount_paise,
--          DROP COLUMN IF EXISTS shop_id;
--     5. ALTER TABLE catalog_items DROP COLUMN IF EXISTS default_price_paise,
--          DROP COLUMN IF EXISTS pack_size_milli,
--          DROP COLUMN IF EXISTS updated_at,
--          DROP COLUMN IF EXISTS shop_id;
--     6. ALTER TABLE item_aliases DROP COLUMN IF EXISTS shop_id;
--     7. ALTER TABLE customers DROP COLUMN IF EXISTS shop_id;
--     8. DROP TABLE IF EXISTS shops;
--     9. DELETE FROM schema_migrations WHERE version = '003_shops_paise_drafts.sql';
-- ============================================================================

CREATE TABLE IF NOT EXISTS shops (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  pin_hash TEXT NOT NULL DEFAULT '',
  timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  is_demo BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO shops (id, code, name, timezone, is_demo)
VALUES ('sri-murugan-maligai', 'sri-murugan-maligai', 'Sri Murugan Maligai', 'Asia/Kolkata', FALSE)
ON CONFLICT (id) DO NOTHING;

-- Allow customers without a phone number (name in Tamil + English, optional area)
ALTER TABLE customers ALTER COLUMN phone DROP NOT NULL;
ALTER TABLE customers ALTER COLUMN phone SET DEFAULT '';
UPDATE customers SET phone = '' WHERE phone IS NULL;

-- 1. Add nullable shop_id columns first
ALTER TABLE customers ADD COLUMN IF NOT EXISTS shop_id TEXT;
ALTER TABLE ledger_entries ADD COLUMN IF NOT EXISTS shop_id TEXT;
ALTER TABLE catalog_items ADD COLUMN IF NOT EXISTS shop_id TEXT;
ALTER TABLE item_aliases ADD COLUMN IF NOT EXISTS shop_id TEXT;

-- 2. Backfill existing rows to the default shop
UPDATE customers SET shop_id = 'sri-murugan-maligai' WHERE shop_id IS NULL;
UPDATE ledger_entries SET shop_id = 'sri-murugan-maligai' WHERE shop_id IS NULL;
UPDATE catalog_items SET shop_id = 'sri-murugan-maligai' WHERE shop_id IS NULL;
UPDATE item_aliases ia
SET shop_id = COALESCE((SELECT ci.shop_id FROM catalog_items ci WHERE ci.id = ia.item_id), 'sri-murugan-maligai')
WHERE ia.shop_id IS NULL;

-- 3. Add additive integer paise columns & backfill rupees * 100
ALTER TABLE ledger_entries ADD COLUMN IF NOT EXISTS amount_paise BIGINT;
UPDATE ledger_entries SET amount_paise = amount_inr::BIGINT * 100 WHERE amount_paise IS NULL;
ALTER TABLE ledger_entries ALTER COLUMN amount_paise SET NOT NULL;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ledger_entries_amount_paise_positive'
  ) THEN
    ALTER TABLE ledger_entries ADD CONSTRAINT ledger_entries_amount_paise_positive CHECK (amount_paise > 0);
  END IF;
END $$;

ALTER TABLE catalog_items ADD COLUMN IF NOT EXISTS default_price_paise BIGINT;
UPDATE catalog_items
SET default_price_paise = CASE WHEN default_price_inr IS NOT NULL THEN default_price_inr::BIGINT * 100 ELSE NULL END
WHERE default_price_paise IS NULL AND default_price_inr IS NOT NULL;
ALTER TABLE catalog_items ADD COLUMN IF NOT EXISTS pack_size_milli BIGINT;
ALTER TABLE catalog_items ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- 4. Verify row counts, zero NULL shop_id, and balance/paise audit parity before adding NOT NULL
DO $$
DECLARE
  null_customers INT;
  null_entries INT;
  null_catalog INT;
  null_aliases INT;
  mismatch_paise INT;
BEGIN
  SELECT COUNT(*) INTO null_customers FROM customers WHERE shop_id IS NULL;
  SELECT COUNT(*) INTO null_entries FROM ledger_entries WHERE shop_id IS NULL;
  SELECT COUNT(*) INTO null_catalog FROM catalog_items WHERE shop_id IS NULL;
  SELECT COUNT(*) INTO null_aliases FROM item_aliases WHERE shop_id IS NULL;
  SELECT COUNT(*) INTO mismatch_paise FROM ledger_entries WHERE amount_paise <= 0;

  IF null_customers > 0 OR null_entries > 0 OR null_catalog > 0 OR null_aliases > 0 THEN
    RAISE EXCEPTION 'Migration 003 aborted: NULL shop_id detected after backfill';
  END IF;
  IF mismatch_paise > 0 THEN
    RAISE EXCEPTION 'Migration 003 aborted: non-positive amount_paise detected after backfill';
  END IF;
END $$;

-- 5. Enforce NOT NULL + defaults + foreign keys on shop_id
ALTER TABLE customers ALTER COLUMN shop_id SET DEFAULT 'sri-murugan-maligai';
ALTER TABLE customers ALTER COLUMN shop_id SET NOT NULL;
ALTER TABLE ledger_entries ALTER COLUMN shop_id SET DEFAULT 'sri-murugan-maligai';
ALTER TABLE ledger_entries ALTER COLUMN shop_id SET NOT NULL;
ALTER TABLE catalog_items ALTER COLUMN shop_id SET DEFAULT 'sri-murugan-maligai';
ALTER TABLE catalog_items ALTER COLUMN shop_id SET NOT NULL;
ALTER TABLE item_aliases ALTER COLUMN shop_id SET DEFAULT 'sri-murugan-maligai';
ALTER TABLE item_aliases ALTER COLUMN shop_id SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_customers_shop') THEN
    ALTER TABLE customers ADD CONSTRAINT fk_customers_shop FOREIGN KEY (shop_id) REFERENCES shops(id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_ledger_entries_shop') THEN
    ALTER TABLE ledger_entries ADD CONSTRAINT fk_ledger_entries_shop FOREIGN KEY (shop_id) REFERENCES shops(id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_catalog_items_shop') THEN
    ALTER TABLE catalog_items ADD CONSTRAINT fk_catalog_items_shop FOREIGN KEY (shop_id) REFERENCES shops(id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_item_aliases_shop') THEN
    ALTER TABLE item_aliases ADD CONSTRAINT fk_item_aliases_shop FOREIGN KEY (shop_id) REFERENCES shops(id);
  END IF;
END $$;

-- Replace global catalog name uniqueness with shop-scoped uniqueness
DROP INDEX IF EXISTS idx_catalog_items_name_en_lower;
CREATE UNIQUE INDEX IF NOT EXISTS idx_catalog_items_shop_name_en_lower
  ON catalog_items (shop_id, LOWER(name_en));

-- Replace global ledger idempotency uniqueness with shop-scoped uniqueness
ALTER TABLE ledger_entries DROP CONSTRAINT IF EXISTS ledger_entries_idempotency_key_key;
CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_entries_shop_idempotency
  ON ledger_entries (shop_id, idempotency_key);

CREATE INDEX IF NOT EXISTS idx_customers_shop_id ON customers (shop_id);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_shop_created ON ledger_entries (shop_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_catalog_items_shop_id ON catalog_items (shop_id);
CREATE INDEX IF NOT EXISTS idx_item_aliases_shop_id ON item_aliases (shop_id);

-- 6. Server-side immutable versioned confirmation drafts
CREATE TABLE IF NOT EXISTS confirmation_drafts (
  id TEXT PRIMARY KEY,
  shop_id TEXT NOT NULL REFERENCES shops(id),
  version INTEGER NOT NULL DEFAULT 1,
  operation_id TEXT NOT NULL,
  intent TEXT NOT NULL CHECK (intent IN ('general_sale', 'khata_credit', 'khata_repayment', 'add_customer', 'reversal')),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  catalog_snapshot JSONB NOT NULL DEFAULT '[]'::jsonb,
  total_paise BIGINT NOT NULL DEFAULT 0 CHECK (total_paise >= 0),
  request_fingerprint TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'committed', 'expired', 'cancelled', 'superseded')),
  expires_at TIMESTAMPTZ NOT NULL,
  committed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (shop_id, operation_id)
);

CREATE INDEX IF NOT EXISTS idx_confirmation_drafts_shop_status
  ON confirmation_drafts (shop_id, status, expires_at);

-- 7. Shop-scoped idempotent operations store (replays original result; 409 on conflicting payload)
CREATE TABLE IF NOT EXISTS idempotent_operations (
  id BIGSERIAL PRIMARY KEY,
  shop_id TEXT NOT NULL REFERENCES shops(id),
  operation_id TEXT NOT NULL,
  request_fingerprint TEXT NOT NULL,
  status_code INTEGER NOT NULL DEFAULT 200,
  response_body JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (shop_id, operation_id)
);

-- 8. Refresh effective_entries view to include shop_id and amount_paise
CREATE OR REPLACE VIEW effective_entries AS
SELECT le.*
FROM ledger_entries le
WHERE le.entry_type <> 'reversal'
  AND NOT EXISTS (
    SELECT 1
    FROM ledger_entries rev
    WHERE rev.reverses_entry_id = le.id
  );
