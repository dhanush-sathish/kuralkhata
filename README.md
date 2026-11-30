# KuralKhata • குரல்கணக்கு

A **mobile-first, voice-first digital ledger (sales + customer khata)** built for Tamil Nadu *maligai kadais* (neighbourhood grocery stores). Shopkeepers speak or type in **Tamil, English, Tanglish, or Hinglish** at a busy counter to log counter sales, manage customer credit (*udhar / baakki*), track repayments, undo mistakes safely, and send WhatsApp payment reminders.

---

## One-Command Start (No `.env` or API Keys Required)

```bash
docker compose up --build
```

Then open **http://localhost:3000** in your browser (best viewed on mobile or Chrome DevTools mobile emulation at `390x844`).

> **Zero external setup:** Local PostgreSQL 16 runs inside Docker with automatic schema migrations, advisory-lock coordination, and one-time demo seeding. No `.env` file, no Gemini key, and no Supabase account are required.

---

## Environment Variables

All variables in `docker-compose.yml` use `${VAR:-default}` fallbacks. Copy `.env.example` to `.env` only if you want to customize them.

| Name | Default | Required? | Purpose |
| --- | --- | --- | --- |
| `WEB_PORT` | `3000` | No | Host port exposed by Nginx (`web` service) |
| `DB_PROVIDER` | `local` | No | `local` (Docker Postgres 16) or `supabase` (TLS Postgres via `DATABASE_URL`) |
| `DATABASE_URL` | `postgres://kuralkhata:kuralkhata@db:5432/kuralkhata` | No | PostgreSQL connection string for `api` |
| `GEMINI_API_KEY` | *(empty)* | No | Optional Google Gemini API key for LLM action extraction |
| `GEMINI_MODEL` | `gemini-2.5-flash` | No | Configurable Gemini model used when `GEMINI_API_KEY` is set |
| `SHOP_NAME` | `Sri Murugan Maligai` | No | Store name shown in header & WhatsApp reminders |
| `SHOP_TIMEZONE` | `Asia/Kolkata` | No | IANA timezone for "today" dashboard totals |
| `SEED_DEMO_DATA` | `true` | No | Seeds demo customers & entries once on first startup |
| `ENABLE_DEMO_RESET` | `true` | No | Enables `POST /api/demo/reset` and the header **Reset demo data** button |

---

## What Works Without Any API Keys

**Everything works out of the box with no keys:**
- **Seeded Demo Ledger:** 5 Tamil Nadu customers (*Murugan - Kumaran Road* at ₹1,250, *Selvi* at ₹480, *Karthik* at ₹0, *Anwar* at ₹500, and *Murugan - Avinashi Road* at ₹210) plus today's cash/UPI/credit/repayment entries so all 6 dashboard cards are non-zero on first load.
- **All 4 Core Backend Functions:** `log_general_ledger`, `log_customer_khata`, `query_customer_balance`, and `generate_whatsapp_reminder`.
- **Voice & Typed-Text Input:** Both use the exact same `POST /api/parse` -> `POST /api/execute` pipeline. When `GEMINI_API_KEY` is unset (or if Gemini times out / errors), the built-in Tanglish/Tamil rule-based parser handles Tamil script, Tanglish number words (`nooru muppadhu` = 130, `irunooru` = 200, `aayiram` = 1000), fractions (`arai kilo` = 0.5 kg), item aliases (`arisi`, `paal`, `sakkarai`, `ennai`, `paruppu`), customer suffixes (`Murugan-ku`, `Muruganoda`), and multi-command sentences.

---

## The 8 Demo Workflows (Exact Phrases to Try)

Tap any chip on the Home screen or type/speak these phrases:

1. **Tamil / Tanglish Credit (with spoken numbers):**
   `Murugan Kumaran account-la nooru muppadhu rupees credit podu`
2. **Counter Cash Sale:**
   `2 packet paal 90 rupees cash sale`
3. **Multi-Command Sentence (2 independent actions):**
   `Selvi account-la 130 rupees credit podu, general ledger-la 45 rupees milk cash sale add pannu`
4. **Balance Query (read-only, no confirm needed):**
   `Murugan Kumaran baakki evlo`
5. **Customer Repayment (lowers dues, never counted as a sale):**
   `Anwar 200 rupees thandhaanga`
6. **Two-Murugan Ambiguity Clarification:**
   `Murugan 450 credit podu` *(prompts to choose between Kumaran Road ₹1,250 and Avinashi Road ₹210)*
7. **Append-Only Undo (with confirmation):**
   `undo` *(or tap **Undo** on any saved transaction)*
8. **WhatsApp Payment Reminder (read-only):**
   `Murugan Kumaran whatsapp reminder anuppu` *(or open the **Khata** tab and tap a customer)*

---

## Trying It on a Phone

- **Why HTTPS or `localhost` matters for the microphone:** Browsers block the Web Speech API (`SpeechRecognition`) on insecure origins (`http://192.168.x.x:3000`).
  - On your **computer**, open `http://localhost:3000` (allowed as a secure context).
  - On a **mobile phone**, expose `localhost:3000` over an HTTPS tunnel such as **Cloudflare Tunnel** (`cloudflared tunnel --url http://localhost:3000`) or **ngrok** (`ngrok http 3000`) and open the `https://...` URL.
  - If opened over plain HTTP on a LAN IP, KuralKhata automatically disables the mic button, displays a clear explanation, and keeps the typed-text input and quick-tap chips 100% functional.
- **Browser support:** Works best on **Chrome for Android**. **iPhone Safari** has limited Web Speech API support for `ta-IN`, so typed/chip entry acts as the instant fallback.

---

## Architecture & Safety Design

1. **LLM Extracts Only — Backend Does All Math:** Gemini (when configured) and the built-in parser only extract structured intents, items, and stated amounts. Every rupee sum, balance, and dashboard total is computed deterministically in PostgreSQL/TypeScript.
2. **Append-Only Ledger:** `ledger_entries` never deletes or updates rows. Undo appends a `'reversal'` row referencing `reverses_entry_id`, and the `effective_entries` SQL view excludes reversed rows automatically.
3. **Row-Level Locking & Repayment Guard:** `log_customer_khata` locks the customer row (`SELECT ... FOR UPDATE`) inside a transaction and rejects any repayment exceeding the outstanding balance.
4. **Idempotency Keys:** Every write carries a unique `idempotency_key`. Retrying after a network drop returns `{ duplicate: true }` with the existing entry rather than double-charging.
5. **Mandatory Confirmation Sheet:** No voice/text write is persisted until the shopkeeper taps **Yes, Save • ஆமா** (or confirms verbally with `"aama"` / `"seri"` / `"yes"`).

---

## Third-Party Dependencies & Risks

| Dependency | Cost | Availability & Risk | Fallback in KuralKhata |
| --- | --- | --- | --- |
| **Google Gemini API** (optional) | Free tier / pay-as-you-go | Rate limits, network latency, or missing key | 12s timeout; falls back silently to built-in Tamil/Tanglish rule parser |
| **Browser Web Speech API** | Free | Chrome/Edge best; sends audio to browser vendor servers; unsupported in Firefox; Tamil accuracy varies | Typed-text input & 1-tap chips run the identical `/api/parse` flow |
| **OS TTS Voices (`speechSynthesis`)** | Free | Tamil (`ta-IN`) voice availability varies by OS/device | Falls back to `en-IN` voice and always shows full Tamil + English text on screen |
| **WhatsApp (`https://wa.me/...`)** | Free | Requires WhatsApp installed on the device | Message text is displayed on screen in Tamil + English for manual copy/call |
| **Docker Hub (`postgres`, `node`, `nginx`)** | Free | Requires internet on initial image pull | Local build cache once pulled |
| **npm Registry (build time)** | Free | Required during `docker compose build` | Committed `package-lock.json` + `npm ci` for deterministic installs |
| **Hosted Supabase** (optional) | Free / paid tier | External network & credentials required if enabled | Disabled by default (`DB_PROVIDER=local` uses local Postgres 16 container) |

---

## Running Automated Tests

- **API Unit + Postgres Integration Tests (via Docker):**
  ```bash
  docker compose --profile test run --rm tests
  ```
- **Mobile Browser E2E Test (Playwright at `390x844`):**
  With `docker compose up` running on `http://localhost:3000`:
  ```bash
  npm --prefix e2e install
  npx --prefix e2e playwright install chromium
  npm run test:e2e
  ```
