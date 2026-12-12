-- 004_catalog_audit_and_voice_learning.sql
-- Additive migration: shop-scoped audit log for voice-learned products and price updates.
-- Rollback (if needed):
--   DROP INDEX IF EXISTS idx_catalog_audit_shop_created;
--   DROP TABLE IF EXISTS catalog_audit_log;

CREATE TABLE IF NOT EXISTS catalog_audit_log (
  id BIGSERIAL PRIMARY KEY,
  shop_id TEXT NOT NULL REFERENCES shops(id),
  catalog_item_id INTEGER REFERENCES catalog_items(id) ON DELETE SET NULL,
  action TEXT NOT NULL CHECK (
    action IN ('create_product', 'update_price', 'add_alias', 'delete_product', 'import_prices')
  ),
  actor TEXT NOT NULL DEFAULT 'shopkeeper',
  utterance_id TEXT,
  spoken_phrase TEXT,
  previous_price_paise BIGINT,
  new_price_paise BIGINT,
  unit TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_catalog_audit_shop_created
  ON catalog_audit_log (shop_id, created_at DESC, id DESC);
