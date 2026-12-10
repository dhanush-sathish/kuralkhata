import assert from 'node:assert/strict';
import http from 'node:http';
import test, { after, before, beforeEach } from 'node:test';
import pg from 'pg';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { runMigrations } from '../src/db/migrate.js';
import { createPool, waitForDatabase } from '../src/db/pool.js';
import { resetDemoData } from '../src/db/seed.js';
import {
  AppError,
  configureLedgerService,
  generate_whatsapp_reminder,
  get_dashboard_summary,
  list_customers,
  log_customer_khata,
  log_general_ledger,
  log_new_customer_and_khata_credit,
  query_customer_balance,
  undo_entry,
} from '../src/services/ledger.js';

const { Client } = pg;

const config = loadConfig();
let pool: pg.Pool;
let server: http.Server;
let baseUrl = '';

async function ensureTestDatabaseExists(databaseUrl: string, adminUrl?: string) {
  const targetUrl = new URL(databaseUrl);
  const dbName = targetUrl.pathname.replace(/^\//, '');
  if (!dbName || !/^[a-zA-Z0-9_]+$/.test(dbName)) {
    return;
  }

  const fallbackAdmin = new URL(databaseUrl);
  fallbackAdmin.pathname = '/postgres';
  const adminConnStr = adminUrl || fallbackAdmin.toString();

  const client = new Client({ connectionString: adminConnStr });
  try {
    await client.connect();
    const exists = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
    if (exists.rows.length === 0) {
      await client.query(`CREATE DATABASE "${dbName}"`);
    }
  } finally {
    await client.end().catch(() => {});
  }
}

async function apiJson<T>(path: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
  });
  const body = (await res.json()) as T;
  return { status: res.status, body };
}

before(async () => {
  await ensureTestDatabaseExists(config.databaseUrl, config.adminDatabaseUrl);
  pool = createPool(config);
  await waitForDatabase(pool, 20, 1000);
  await runMigrations(pool);
  configureLedgerService({
    pool,
    shopName: config.shopName,
    timezone: config.shopTimezone,
  });

  const app = createApp({ pool, config, isReady: () => true });
  server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind test server');
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

beforeEach(async () => {
  await resetDemoData(pool, config.shopTimezone);
});

after(async () => {
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (pool) {
    await pool.end();
  }
});

test('Seeded balances and dashboard cards match exact specifications', async () => {
  const customers = await list_customers('', { pool });
  const muruganKumaran = customers.find(
    (c) => c.name === 'Murugan' && c.area === 'Kumaran Road'
  );
  const muruganAvinashi = customers.find(
    (c) => c.name === 'Murugan' && c.area === 'Avinashi Road'
  );
  const karthik = customers.find((c) => c.name === 'Karthik');

  assert.ok(muruganKumaran);
  assert.ok(muruganAvinashi);
  assert.ok(karthik);
  assert.equal(muruganKumaran.balance_inr, 1250);
  assert.equal(muruganAvinashi.balance_inr, 210);
  assert.equal(karthik.balance_inr, 0);

  const summary = await get_dashboard_summary({ pool, timezone: config.shopTimezone });
  assert.ok(summary.today_total_sales_inr > 0);
  assert.ok(summary.today_cash_inr > 0);
  assert.ok(summary.today_upi_inr > 0);
  assert.ok(summary.today_credit_given_inr > 0);
  assert.ok(summary.today_repayments_inr > 0);
  assert.ok(summary.total_pending_credit_inr > 0);
});

test('Credit raises dues, repayment lowers dues and is NOT counted as a sale', async () => {
  const customers = await list_customers('Selvi', { pool });
  const selvi = customers[0];
  const initialBal = (await query_customer_balance(selvi.id, { pool })).balance_inr;
  const beforeSummary = await get_dashboard_summary({ pool, timezone: config.shopTimezone });

  // Add credit 150
  const creditRes = await log_customer_khata(
    selvi.id,
    [{ item: 'rice', qty: 2, unit: 'kg' }],
    150,
    'credit',
    { pool, idempotency_key: 'test-credit-selvi-1' }
  );
  assert.equal(creditRes.balance_inr, initialBal + 150);

  const afterCreditSummary = await get_dashboard_summary({ pool, timezone: config.shopTimezone });
  assert.equal(
    afterCreditSummary.today_total_sales_inr,
    beforeSummary.today_total_sales_inr + 150
  );

  // Repayment 100
  const repayRes = await log_customer_khata(
    selvi.id,
    [{ item: 'repayment', qty: 1, unit: 'unit' }],
    100,
    'repayment',
    { pool, payment_mode: 'cash', idempotency_key: 'test-repay-selvi-1' }
  );
  assert.equal(repayRes.balance_inr, initialBal + 50);

  const afterRepaySummary = await get_dashboard_summary({ pool, timezone: config.shopTimezone });
  // Repayment must NEVER count as a sale
  assert.equal(
    afterRepaySummary.today_total_sales_inr,
    afterCreditSummary.today_total_sales_inr
  );
  assert.equal(
    afterRepaySummary.today_repayments_inr,
    afterCreditSummary.today_repayments_inr + 100
  );
});

test('Repayment over outstanding due is rejected', async () => {
  const customers = await list_customers('Anwar', { pool });
  const anwar = customers[0];

  await assert.rejects(
    () =>
      log_customer_khata(
        anwar.id,
        [{ item: 'repayment', qty: 1, unit: 'unit' }],
        anwar.balance_inr + 50,
        'repayment',
        { pool, idempotency_key: 'test-overpay-anwar' }
      ),
    (err: unknown) => err instanceof AppError && err.code === 'REPAYMENT_EXCEEDS_BALANCE'
  );
});

test('Duplicate idempotency key creates no second row', async () => {
  const first = await log_general_ledger('milk', 2, 'packet', 90, 'cash', {
    pool,
    idempotency_key: 'dup-key-1',
  });
  assert.equal(first.duplicate, false);

  const second = await log_general_ledger('milk', 2, 'packet', 90, 'cash', {
    pool,
    idempotency_key: 'dup-key-1',
  });
  assert.equal(second.duplicate, true);
  assert.equal(second.entry.id, first.entry.id);

  const countRes = await pool.query<{ count: string }>(
    'SELECT COUNT(*) FROM ledger_entries WHERE idempotency_key = $1',
    ['dup-key-1']
  );
  assert.equal(Number(countRes.rows[0].count), 1);
});

test('Undo restores balance and keeps both original and reversal rows', async () => {
  const customers = await list_customers('', { pool });
  const murugan = customers.find((c) => c.name === 'Murugan' && c.area === 'Kumaran Road')!;
  const beforeBal = murugan.balance_inr;

  const credit = await log_customer_khata(
    murugan.id,
    [{ item: 'sugar', qty: 2, unit: 'kg' }],
    120,
    'credit',
    { pool, idempotency_key: 'undo-test-credit' }
  );
  assert.equal(credit.balance_inr, beforeBal + 120);

  const undone = await undo_entry(credit.entry.id, { pool, idempotency_key: 'undo-test-rev' });
  assert.equal(undone.reversed_entry_id, credit.entry.id);
  assert.equal(undone.customer_balance_inr, beforeBal);

  const rowsRes = await pool.query<{ count: string }>(
    'SELECT COUNT(*) FROM ledger_entries WHERE id = $1 OR reverses_entry_id = $1',
    [credit.entry.id]
  );
  assert.equal(Number(rowsRes.rows[0].count), 2);
});

test('Two Murugans trigger clarification and #id selection resolves', async () => {
  const parseRes = await apiJson<{
    status: string;
    pending: { reason: string; candidates: Array<{ id: number; area: string; balance_inr: number }> };
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({ text: 'Murugan 450 credit podu' }),
  });

  assert.equal(parseRes.status, 200);
  assert.equal(parseRes.body.status, 'needs_clarification');
  assert.equal(parseRes.body.pending.reason, 'disambiguate_customer');
  assert.equal(parseRes.body.pending.candidates.length, 2);

  const kumaranCandidate = parseRes.body.pending.candidates.find(
    (c) => c.area === 'Kumaran Road'
  )!;
  const followUp = await apiJson<{
    status: string;
    actions: Array<{ customer_id: number; amount_inr: number; requires_confirmation: boolean }>;
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({
      text: `#${kumaranCandidate.id}`,
      context: { pending: parseRes.body.pending },
    }),
  });
  assert.equal(followUp.body.status, 'ready');
  assert.equal(followUp.body.actions[0].customer_id, kumaranCandidate.id);
  assert.equal(followUp.body.actions[0].amount_inr, 450);
  assert.equal(followUp.body.actions[0].requires_confirmation, true);
});

test('Missing amount triggers question and short answer resolves it', async () => {
  const first = await apiJson<{
    status: string;
    pending: { reason: string; quick_replies: Array<{ label: string; value: string }> };
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({ text: 'Selvi credit podu' }),
  });
  assert.equal(first.body.status, 'needs_clarification');
  assert.equal(first.body.pending.reason, 'missing_amount');
  assert.ok(first.body.pending.quick_replies.length > 0);

  const second = await apiJson<{
    status: string;
    actions: Array<{ amount_inr: number }>;
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({ text: '450', context: { pending: first.body.pending } }),
  });
  assert.equal(second.body.status, 'ready');
  assert.equal(second.body.actions[0].amount_inr, 450);
});

test('Two-command sentence parses and executes both actions via HTTP', async () => {
  const parsed = await apiJson<{
    status: string;
    actions: Array<{
      intent: string;
      customer_id?: number;
      amount_inr: number;
      idempotency_key: string;
    }>;
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({
      text: 'Selvi account-la 130 rupees credit podu, general ledger-la 45 rupees milk cash sale add pannu',
    }),
  });

  assert.equal(parsed.body.status, 'ready');
  assert.equal(parsed.body.actions.length, 2);

  const executed = await apiJson<{
    ok: boolean;
    results: Array<{ ok: boolean; intent: string }>;
  }>('/api/execute', {
    method: 'POST',
    body: JSON.stringify({ actions: parsed.body.actions }),
  });

  assert.equal(executed.status, 200);
  assert.equal(executed.body.ok, true);
  assert.equal(executed.body.results.length, 2);
});

test('WhatsApp reminder returns wa.me link for due > 0 and no link for Rs 0 due', async () => {
  const customers = await list_customers('', { pool });
  const murugan = customers.find((c) => c.name === 'Murugan' && c.area === 'Kumaran Road')!;
  const karthik = customers.find((c) => c.name === 'Karthik')!;

  const mReminder = await generate_whatsapp_reminder(murugan.id, {
    pool,
    shop_name: config.shopName,
  });
  assert.equal(mReminder.has_dues, true);
  assert.ok(mReminder.whatsapp_url?.startsWith('https://wa.me/919876543210?text='));

  const kReminder = await generate_whatsapp_reminder(karthik.id, {
    pool,
    shop_name: config.shopName,
  });
  assert.equal(kReminder.has_dues, false);
  assert.equal(kReminder.whatsapp_url, null);
  assert.match(kReminder.message_en, /no dues/i);
});

test('log_new_customer_and_khata_credit rolls back new customer if ledger insert fails inside transaction', async () => {
  const beforeCustomers = await list_customers('RollbackAtomic', { pool });
  assert.equal(beforeCustomers.length, 0);

  const failingPoolProxy = {
    connect: async () => {
      const realClient = await pool.connect();
      const origQuery = realClient.query.bind(realClient);
      const wrappedClient = {
        query: (text: unknown, params?: unknown[]) => {
          if (typeof text === 'string' && text.includes('INSERT INTO ledger_entries')) {
            return Promise.reject(new Error('Simulated ledger write failure'));
          }
          return origQuery(text as string, params);
        },
        release: () => realClient.release(),
      };
      return wrappedClient;
    },
  } as unknown as pg.Pool;

  await assert.rejects(
    () =>
      log_new_customer_and_khata_credit(
        { name: 'RollbackAtomic', area: 'Test Street' },
        [{ item: 'rice', qty: 2, unit: 'kg' }],
        130,
        { pool: failingPoolProxy, idempotency_key: 'atomic-rollback-test-1' }
      ),
    /Simulated ledger write failure/
  );

  const afterCustomers = await list_customers('RollbackAtomic', { pool });
  assert.equal(afterCustomers.length, 0);
});

