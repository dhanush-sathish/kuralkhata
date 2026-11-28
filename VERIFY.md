# KuralKhata Verification Runbook (PowerShell)

Run these commands in order in Windows PowerShell to verify every Round-2 requirement.

---

## 1. Fresh Clone Test (No `.env` File) & First Boot

```powershell
# Optional: verify in a fresh clone directory
git clone . ..\kuralkhata-verify
cd ..\kuralkhata-verify

# Confirm no .env file exists
Test-Path .env
# Expected: False

# Build and start db, api, and web
docker compose up --build -d
docker compose ps
```

**What you should see:**
- `db`, `api`, and `web` all reach `healthy` status.
- `api` logs (`docker compose logs api`) show migration `001_initial_schema.sql` applied and `[seed] Demo data seeded successfully.`

---

## 2. Main Screen & Seeded Data Check

Open **http://localhost:3000** in Chrome (toggle DevTools Device Toolbar to **390x844**).

**What you should see:**
- Header shows `Sri Murugan Maligai`, `Local database`, `Voice AI key not set - using built-in parser`, `Demo data`, and `Reset demo data`.
- All 6 summary cards are **non-zero** (`Today's Total Sales`, `Pending Credit`, `Cash Sales`, `UPI Sales`, `Credit Given Today`, `Today's Repayments`).
- **Khata** tab shows:
  - `Murugan` (`Kumaran Road`) = **₹1,250**
  - `Murugan` (`Avinashi Road`) = **₹210**
  - `Selvi` (`Bazaar Street`) = **₹480**
  - `Anwar` (`Gandhi Nagar`) = **₹500**
  - `Karthik` (`Temple Street`) = **₹0**

---

## 3. Persistence Across Restart (Without `-v`)

```powershell
docker compose down
docker compose up -d
docker compose logs api
```

**What you should see:**
- Data persists and `[seed] Demo data seeded successfully.` does **NOT** run a second time (no duplicate rows).

---

## 4. Clean Re-Seed With `-v`

```powershell
docker compose down -v
docker compose up -d
docker compose logs api
```

**What you should see:**
- Fresh Postgres volume created, migration runs, and demo data seeds cleanly once again.

---

## 5. Run API + Postgres Integration Tests & Mobile E2E Tests

```powershell
# 1. API unit + Postgres integration suite inside Docker
docker compose --profile test run --rm tests

# 2. Mobile Playwright E2E test against http://localhost:3000
npm --prefix e2e install
npx --prefix e2e playwright install chromium
npm run test:e2e
```

**What you should see:**
- `tests` container passes all unit and Postgres integration tests (credit, repayment not counted as sale, over-repayment rejected, idempotency, undo reversal, two-Murugan disambiguation, missing amount, two-command split, Tamil number words, Gemini fallback, WhatsApp reminder).
- `npm run test:e2e` passes at `390x844` (and `360x740` overflow check) and writes screenshots to `e2e/screenshots/home-390x844.png` and `e2e/screenshots/confirm-sheet-390x844.png`.

---

## 6. Typed-Text 8 Workflows (With `GEMINI_API_KEY` Unset)

In the browser at `http://localhost:3000` (using the text box or workflow chips):

1. **Tanglish Credit:** `Murugan Kumaran account-la nooru muppadhu rupees credit podu` -> Confirm sheet shows `₹130` -> tap **Yes, Save** -> banner shows Murugan's updated balance (`₹1,380`).
2. **Cash Sale:** `2 packet paal 90 rupees cash sale` -> Confirm `₹90` -> Cash Sales increases by `₹90`.
3. **2-in-1 Command:** `Selvi account-la 130 rupees credit podu, general ledger-la 45 rupees milk cash sale add pannu` -> Confirm sheet shows both actions (`₹175` total) -> tap **Yes, Save** -> both save independently.
4. **Balance Query:** `Murugan Kumaran baakki evlo` -> No confirm sheet; banner displays current balance immediately.
5. **Repayment:** `Anwar 200 rupees thandhaanga` -> Confirm `₹200` -> Anwar balance drops by `₹200`, `Today's Repayments` increases, `Today's Total Sales` does **not** change.
6. **Two-Murugan Ambiguity:** `Murugan 450 credit podu` -> Clarification card lists both Murugans (`Kumaran Road` and `Avinashi Road`) with balances and last purchases -> tap one -> Confirm sheet appears -> tap **Yes, Save**.
7. **Undo:** `undo` (or click **Undo** on a recent row) -> Confirm sheet -> tap **Yes, Save** -> original row marked `reversed`, new `reversal` row added, balance restored.
8. **WhatsApp Reminder:** `Murugan Kumaran whatsapp reminder anuppu` -> Banner displays Tamil + English message and clickable `https://wa.me/91...` link. (For `Karthik` at `₹0`, shows "No dues" with no link.)

---

## 7. Mid-Confirm DB Outage & Idempotent Retry Test

1. Type `Selvi 100 credit podu` and click **Send** so the Confirm sheet is open (`₹100`).
2. Stop the database container before tapping Confirm:
   ```powershell
   docker compose stop db
   ```
3. Tap **Yes, Save • ஆமா** on the Confirm sheet.
   - **Expected:** Error banner appears inside the Confirm sheet (`Save failed: ... Tap Retry — no duplicate will be created.`), and the button changes to **Retry • மீண்டும் முயற்சி**. No success message is shown.
4. Start the database again and wait ~5 seconds:
   ```powershell
   docker compose start db
   ```
5. Tap **Retry • மீண்டும் முயற்சி**.
   - **Expected:** Succeeds cleanly, saves **exactly one** `₹100` entry (reusing the same `idempotency_key`), and updates Selvi's balance once.

---

## 8. Generate `package-lock.json` Files & Push to Your Public GitHub Repository

```powershell
# Generate deterministic lockfiles for Docker `npm ci` builds
npm --prefix api install --package-lock-only
npm --prefix web install --package-lock-only
npm --prefix e2e install --package-lock-only

git add api/package-lock.json web/package-lock.json e2e/package-lock.json
git commit -m "chore: commit package-lock.json files for npm ci"

# Push to your empty public GitHub repo
git remote add origin https://github.com/<YOUR_USERNAME>/<YOUR_REPO>.git
git branch -M main
git push -u origin main
```
