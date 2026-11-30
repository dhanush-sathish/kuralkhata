import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createMemoryPool } from '../src/db/memoryPool.js';
import { resetDemoData } from '../src/db/seed.js';
import {
  AppError,
  IST_TIMEZONE,
  checkLedgerConsistency,
  configureLedgerService,
  getIstDayBounds,
  getSummary,
  list_customers,
  log_customer_khata,
  log_general_ledger,
  query_customer_balance,
  undo_entry,
} from '../src/services/ledger.js';

async function setupSeededPool() {
  const pool = createMemoryPool();
  configureLedgerService({ pool, shopName: 'Sri Murugan Maligai', timezone: IST_TIMEZONE });
  await resetDemoData(pool, IST_TIMEZONE);
  return pool;
}

test('Deterministic seed dataset produces exact expected integer metrics', async () => {
  const pool = await setupSeededPool();
  const summary = await getSummary({ pool, timezone: IST_TIMEZONE });

  // Today general sales: 90 cash + 96 cash + 25 cash = 211; 325 upi + 185 upi = 510
  // Today credit given: 240 (Selvi)
  // Today total sales = 211 + 510 + 240 = 961
  // Today repayments: 200 cash (Anwar) + 500 upi (Karthik) = 700
  // Today cash in hand = 211 cash sales + 200 cash repayments = 411
  // Customer balances: Murugan Kumaran 1250 + Selvi 480 + Karthik 0 + Anwar 500 + Murugan Avinashi 210 = 2440
  assert.equal(summary.today_cash_inr, 211);
  assert.equal(summary.today_upi_inr, 510);
  assert.equal(summary.today_credit_given_inr, 240);
  assert.equal(summary.today_total_sales_inr, 961);
  assert.equal(summary.today_repayments_cash_inr, 200);
  assert.equal(summary.today_repayments_upi_inr, 500);
  assert.equal(summary.today_repayments_inr, 700);
  assert.equal(summary.today_cash_in_hand_inr, 411);
  assert.equal(summary.total_pending_credit_inr, 2440);
  assert.equal(summary.total_outstanding_inr, 2440);
  assert.equal(summary.timezone, IST_TIMEZONE);

  const customers = await list_customers('', { pool });
  const byKey = new Map(customers.map((c) => [`${c.name}|${c.area}`, c.balance_inr]));
  assert.equal(byKey.get('Murugan|Kumaran Road'), 1250);
  assert.equal(byKey.get('Selvi|Bazaar Street'), 480);
  assert.equal(byKey.get('Karthik|Temple Street'), 0);
  assert.equal(byKey.get('Anwar|Gandhi Nagar'), 500);
  assert.equal(byKey.get('Murugan|Avinashi Road'), 210);

  const consistency = await checkLedgerConsistency({ pool, timezone: IST_TIMEZONE });
  assert.equal(consistency.ok, true);
  assert.equal(consistency.invariants.customer_balances_match_outstanding.pass, true);
  assert.equal(consistency.invariants.outstanding_matches_credit_minus_repayments.pass, true);
  assert.equal(consistency.invariants.today_sales_matches_cash_upi_credit.pass, true);
  assert.equal(consistency.invariants.no_duplicate_transactions.pass, true);
  assert.equal(consistency.invariants.valid_integer_non_negative_amounts.pass, true);
});

test('Adding cash sale, UPI sale, credit, and cash/UPI repayments updates every metric exactly', async () => {
  const pool = await setupSeededPool();
  const customers = await list_customers('', { pool });
  const selvi = customers.find((c) => c.name === 'Selvi')!;
  const anwar = customers.find((c) => c.name === 'Anwar')!;

  // +150 cash sale
  await log_general_ledger('rice', 2, 'kg', 150, 'cash', { pool, idempotency_key: 'add-cash-1' });
  // +220 UPI sale
  await log_general_ledger('cooking oil', 1, 'litre', 220, 'upi', { pool, idempotency_key: 'add-upi-1' });
  // +300 credit to Selvi (480 -> 780)
  await log_customer_khata(selvi.id, [{ item: 'toor dal', qty: 2, unit: 'kg', amount_inr: 300 }], 300, 'credit', {
    pool,
    idempotency_key: 'add-credit-1',
  });
  // +120 cash repayment from Anwar (500 -> 380)
  await log_customer_khata(anwar.id, [{ item: 'repayment', qty: 1, unit: 'unit', amount_inr: 120 }], 120, 'repayment', {
    pool,
    payment_mode: 'cash',
    idempotency_key: 'add-repay-cash-1',
  });
  // +80 UPI repayment from Anwar (380 -> 300)
  await log_customer_khata(anwar.id, [{ item: 'repayment', qty: 1, unit: 'unit', amount_inr: 80 }], 80, 'repayment', {
    pool,
    payment_mode: 'upi',
    idempotency_key: 'add-repay-upi-1',
  });

  const summary = await getSummary({ pool, timezone: IST_TIMEZONE });
  assert.equal(summary.today_cash_inr, 211 + 150); // 361
  assert.equal(summary.today_upi_inr, 510 + 220); // 730
  assert.equal(summary.today_credit_given_inr, 240 + 300); // 540
  assert.equal(summary.today_total_sales_inr, 361 + 730 + 540); // 1631 (repayments excluded!)
  assert.equal(summary.today_repayments_cash_inr, 200 + 120); // 320
  assert.equal(summary.today_repayments_upi_inr, 500 + 80); // 580
  assert.equal(summary.today_repayments_inr, 900);
  assert.equal(summary.today_cash_in_hand_inr, 361 + 320); // 681 (UPI repayment excluded from cash in hand!)
  assert.equal(summary.total_outstanding_inr, 2440 + 300 - 120 - 80); // 2540

  assert.equal((await query_customer_balance(selvi.id, { pool })).balance_inr, 780);
  assert.equal((await query_customer_balance(anwar.id, { pool })).balance_inr, 300);

  const consistency = await checkLedgerConsistency({ pool, timezone: IST_TIMEZONE });
  assert.equal(consistency.ok, true);
});

test('Undo immediately excludes reversed entries from all totals and blocks double-reversal', async () => {
  const pool = await setupSeededPool();
  const customers = await list_customers('', { pool });
  const murugan = customers.find((c) => c.name === 'Murugan' && c.area === 'Kumaran Road')!;

  const sale = await log_general_ledger('milk', 2, 'packet', 90, 'cash', {
    pool,
    idempotency_key: 'u-sale-1',
  });
  const credit = await log_customer_khata(
    murugan.id,
    [{ item: 'sugar', qty: 3, unit: 'kg', amount_inr: 144 }],
    144,
    'credit',
    { pool, idempotency_key: 'u-credit-1' }
  );

  // Undo both
  await undo_entry(sale.entry.id, { pool, idempotency_key: 'rev-sale-1' });
  const revCredit = await undo_entry(credit.entry.id, { pool, idempotency_key: 'rev-credit-1' });
  assert.equal(revCredit.customer_balance_inr, 1250);

  // Metrics must be 100% back to seed baseline
  const summary = await getSummary({ pool, timezone: IST_TIMEZONE });
  assert.equal(summary.today_cash_inr, 211);
  assert.equal(summary.today_credit_given_inr, 240);
  assert.equal(summary.today_total_sales_inr, 961);
  assert.equal(summary.today_cash_in_hand_inr, 411);
  assert.equal(summary.total_outstanding_inr, 2440);

  // Reversing the same entry a second time must fail with ALREADY_REVERSED
  await assert.rejects(
    () => undo_entry(credit.entry.id, { pool, idempotency_key: 'rev-credit-second' }),
    (err: unknown) => err instanceof AppError && err.code === 'ALREADY_REVERSED'
  );

  // Reversing a reversal entry itself must fail
  await assert.rejects(
    () => undo_entry(revCredit.reversal_entry.id, { pool, idempotency_key: 'rev-of-rev' }),
    (err: unknown) => err instanceof AppError && err.code === 'CANNOT_REVERSE_REVERSAL'
  );

  const consistency = await checkLedgerConsistency({ pool, timezone: IST_TIMEZONE });
  assert.equal(consistency.ok, true);
});

test('Customer with multiple credits and repayments computes exact balance and blocks negative-balance undo', async () => {
  const pool = await setupSeededPool();
  const customers = await list_customers('', { pool });
  const karthik = customers.find((c) => c.name === 'Karthik')!; // starts at 0 due

  const c1 = await log_customer_khata(karthik.id, [{ item: 'rice', qty: 2, unit: 'kg' }], 130, 'credit', {
    pool,
    idempotency_key: 'k-c1',
  });
  await log_customer_khata(karthik.id, [{ item: 'onion', qty: 4, unit: 'kg' }], 180, 'credit', {
    pool,
    idempotency_key: 'k-c2',
  });
  const r1 = await log_customer_khata(karthik.id, [{ item: 'repayment', qty: 1, unit: 'unit' }], 250, 'repayment', {
    pool,
    payment_mode: 'cash',
    idempotency_key: 'k-r1',
  });
  assert.equal(r1.balance_inr, 60); // 130 + 180 - 250 = 60

  // Trying to undo c1 (130) while balance is 60 would yield -70 -> must be rejected!
  await assert.rejects(
    () => undo_entry(c1.entry.id, { pool, idempotency_key: 'k-undo-neg' }),
    (err: unknown) => err instanceof AppError && err.code === 'UNDO_WOULD_CAUSE_NEGATIVE_BALANCE'
  );

  // Undoing the repayment r1 restores balance to 310, then c1 can be undone cleanly -> 180
  await undo_entry(r1.entry.id, { pool, idempotency_key: 'k-undo-r1' });
  assert.equal((await query_customer_balance(karthik.id, { pool })).balance_inr, 310);

  await undo_entry(c1.entry.id, { pool, idempotency_key: 'k-undo-c1' });
  assert.equal((await query_customer_balance(karthik.id, { pool })).balance_inr, 180);

  const consistency = await checkLedgerConsistency({ pool, timezone: IST_TIMEZONE });
  assert.equal(consistency.ok, true);
});

test('Non-integer, zero, and negative amounts are rejected everywhere', async () => {
  const pool = await setupSeededPool();
  const customers = await list_customers('Selvi', { pool });
  const selvi = customers[0];

  for (const badAmount of [0, -50, 12.5, 99.99, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(
      () => log_general_ledger('milk', 1, 'packet', badAmount, 'cash', { pool }),
      AppError
    );
    await assert.rejects(
      () => log_customer_khata(selvi.id, [{ item: 'rice', qty: 1, unit: 'kg' }], badAmount, 'credit', { pool }),
      AppError
    );
  }
});

test('IST day-boundary at 23:59 IST and 00:01 IST separates days accurately regardless of host TZ', async () => {
  const pool = await setupSeededPool();
  const customers = await list_customers('Selvi', { pool });
  const selvi = customers[0];

  // 2026-06-15 23:59:00 IST == 2026-06-15T18:29:00.000Z
  const lateNightDay1 = new Date('2026-06-15T18:29:00.000Z');
  // 2026-06-16 00:01:00 IST == 2026-06-15T18:31:00.000Z
  const earlyMorningDay2 = new Date('2026-06-15T18:31:00.000Z');

  // Verify exact IST day bounds helper
  const day1Bounds = getIstDayBounds('2026-06-15');
  assert.equal(day1Bounds.startUtc.toISOString(), '2026-06-14T18:30:00.000Z');
  assert.equal(day1Bounds.endUtcExclusive.toISOString(), '2026-06-15T18:30:00.000Z');

  // Insert entries right on each side of IST midnight
  await log_general_ledger('milk', 2, 'packet', 90, 'cash', {
    pool,
    idempotency_key: 'boundary-day1-cash',
    created_at: lateNightDay1,
  });
  await log_customer_khata(selvi.id, [{ item: 'rice', qty: 1, unit: 'kg' }], 65, 'credit', {
    pool,
    idempotency_key: 'boundary-day1-credit',
    created_at: lateNightDay1,
  });

  await log_general_ledger('sugar', 2, 'kg', 110, 'upi', {
    pool,
    idempotency_key: 'boundary-day2-upi',
    created_at: earlyMorningDay2,
  });
  await log_customer_khata(selvi.id, [{ item: 'repayment', qty: 1, unit: 'unit' }], 50, 'repayment', {
    pool,
    payment_mode: 'cash',
    idempotency_key: 'boundary-day2-repay',
    created_at: earlyMorningDay2,
  });

  const day1Summary = await getSummary({
    pool,
    timezone: IST_TIMEZONE,
    dateRange: { dateIst: '2026-06-15' },
  });
  assert.equal(day1Summary.date_ist, '2026-06-15');
  assert.equal(day1Summary.today_cash_inr, 90);
  assert.equal(day1Summary.today_upi_inr, 0);
  assert.equal(day1Summary.today_credit_given_inr, 65);
  assert.equal(day1Summary.today_total_sales_inr, 155);
  assert.equal(day1Summary.today_repayments_inr, 0);
  assert.equal(day1Summary.today_cash_in_hand_inr, 90);

  const day2Summary = await getSummary({
    pool,
    timezone: IST_TIMEZONE,
    dateRange: { dateIst: '2026-06-16' },
  });
  assert.equal(day2Summary.date_ist, '2026-06-16');
  assert.equal(day2Summary.today_cash_inr, 0);
  assert.equal(day2Summary.today_upi_inr, 110);
  assert.equal(day2Summary.today_credit_given_inr, 0);
  assert.equal(day2Summary.today_total_sales_inr, 110);
  assert.equal(day2Summary.today_repayments_cash_inr, 50);
  assert.equal(day2Summary.today_repayments_inr, 50);
  assert.equal(day2Summary.today_cash_in_hand_inr, 50);

  // Both days report the exact same all-time outstanding balance (2440 + 65 - 50 = 2455)
  assert.equal(day1Summary.total_outstanding_inr, 2455);
  assert.equal(day2Summary.total_outstanding_inr, 2455);

  const consistency = await checkLedgerConsistency({
    pool,
    timezone: IST_TIMEZONE,
    dateRange: { dateIst: '2026-06-15' },
  });
  assert.equal(consistency.ok, true);
});

test('GET /api/debug/consistency HTTP endpoint returns passing invariants', async () => {
  const pool = await setupSeededPool();
  const config = loadConfig();
  const app = createApp({ pool, config, isReady: () => true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

  try {
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/debug/consistency`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      summary: { today_total_sales_inr: number; today_cash_in_hand_inr: number; total_outstanding_inr: number };
      invariants: Record<string, { pass: boolean }>;
    };
    assert.equal(body.ok, true);
    assert.equal(body.summary.today_total_sales_inr, 961);
    assert.equal(body.summary.today_cash_in_hand_inr, 411);
    assert.equal(body.summary.total_outstanding_inr, 2440);
    for (const inv of Object.values(body.invariants)) {
      assert.equal(inv.pass, true);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
