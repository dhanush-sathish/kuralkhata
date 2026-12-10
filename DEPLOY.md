# KuralKhata Deployment & Operations Guide

## 1. Local Quick Start (No Keys Required)

### Option A: Docker Compose (Recommended — Durable PostgreSQL 16)
```bash
docker compose up --build
```
- Starts PostgreSQL 16, runs additive migrations (`001`–`003`), starts the API, and serves the mobile web app on `http://localhost:3000`.
- Works with no `.env` file and no `GEMINI_API_KEY` (automatically falls back to the Tamil rules parser).
- To pre-populate sample customers/bills for a local demo:
  ```bash
  SEED_DEMO_DATA=true ENABLE_DEMO_RESET=true docker compose up --build
  ```

### Option B: Local Node 22 Dev Mode (Explicit Ephemeral Demo Storage)
```bash
nvm use 22
npm install
DEMO_MODE=local SEED_DEMO_DATA=true ENABLE_DEMO_RESET=true npm run dev
```
- Serves the app on `http://localhost:3000` with a prominent **`DEMO DATA - NOT SAVED`** banner.
- Never use `DEMO_MODE=local` in production; production refuses in-memory storage.

---

## 2. Production Start (Real Shop)

1. Provision a durable PostgreSQL 15+ database (e.g., Supabase, Cloud SQL, Neon, or self-hosted Postgres with TLS).
2. Set required environment variables (never commit secrets):
   ```bash
   NODE_ENV=production
   PORT=3000
   DATABASE_URL=postgres://<user>:<password>@<host>:5432/<db>?sslmode=require
   DB_PROVIDER=supabase # or 'local' for non-Supabase Postgres
   SHOP_ID=sri-murugan-maligai
   SHOP_CODE=MURUGAN01
   SHOP_NAME="Sri Murugan Maligai"
   SHOP_TIMEZONE=Asia/Kolkata
   SHOP_PIN=<strong-6-to-12-digit-pin>
   SESSION_SECRET=<32+-byte-random-hex>
   ALLOWED_ORIGINS=https://your-shop-domain.example
   SEED_DEMO_DATA=false
   ENABLE_DEMO_RESET=false
   PUBLIC_SHOP_MODE=false
   GEMINI_API_KEY=<server-side-gemini-api-key>
   GEMINI_PARSE_MODEL=gemini-2.5-flash
   GEMINI_TRANSCRIBE_MODEL=gemini-2.5-flash
   GEMINI_LIVE_MODEL=gemini-2.5-flash-native-audio-preview-12-2025
   ```
3. Build and start:
   ```bash
   npm run build
   npm start
   ```
4. Verify health and voice models:
   - `GET /api/health` → confirm `storage_mode: "postgres"` and `writes_blocked: false`.
   - `GET /api/health/voice` → confirm `parse`, `transcribe`, and `live` model status (`ready`, `key not set`, `model unavailable`, or `timeout`).
   - In production, demo resets, debug endpoints, and `PUT /api/skill/prompt` are automatically disabled.

---

## 3. Database Migrations & Rollback

Migrations live in `api/migrations/` and run idempotently on startup (`schema_migrations` table tracks applied files):
- `001_init.sql` — `customers` and `ledger_entries`.
- `002_catalog.sql` — `catalog_items` and `item_aliases`.
- `003_shops_paise_drafts.sql` — `shops`, `shop_id` scoping, exact integer paise (`amount_paise`, `default_price_paise`, `pack_size_milli`), `confirmation_drafts`, and `idempotent_operations`.

### Rollback Procedure for `003_shops_paise_drafts.sql`
`003_shops_paise_drafts.sql` is strictly additive: existing `customers`, `ledger_entries`, `catalog_items`, and `item_aliases` columns and rows remain intact. If rolling back to a pre-003 release:
1. Take a `pg_dump` backup first.
2. Stop the API instances.
3. Run the rollback SQL documented at the bottom of `api/migrations/003_shops_paise_drafts.sql` (drops `idempotent_operations`, `confirmation_drafts`, `shops`, removes the additive columns/indexes, and deletes `'003_shops_paise_drafts.sql'` from `schema_migrations`).
4. Deploy the previous release artifact.
