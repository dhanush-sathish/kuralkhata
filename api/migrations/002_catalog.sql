CREATE TABLE IF NOT EXISTS catalog_items (
  id SERIAL PRIMARY KEY,
  name_ta TEXT NOT NULL,
  name_en TEXT NOT NULL,
  unit TEXT NOT NULL,
  default_price_inr INTEGER CHECK (default_price_inr IS NULL OR default_price_inr > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_catalog_items_name_en_lower
  ON catalog_items (LOWER(name_en));

CREATE TABLE IF NOT EXISTS item_aliases (
  id SERIAL PRIMARY KEY,
  item_id INTEGER NOT NULL REFERENCES catalog_items(id) ON DELETE CASCADE,
  alias TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('seed', 'learned')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_item_aliases_item_alias_lower
  ON item_aliases (item_id, LOWER(alias));

CREATE INDEX IF NOT EXISTS idx_item_aliases_alias_lower
  ON item_aliases (LOWER(alias));
