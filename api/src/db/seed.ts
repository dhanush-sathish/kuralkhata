import type pg from 'pg';
import { DEFAULT_SHOP_ID } from './memoryPool.js';
import { seedCatalogFromLexicon } from '../services/catalog.js';

const SEED_META_KEY = 'demo_seeded';
const SEED_LOCK_KEY = 74839202;

async function insertSeedContent(
  client: pg.PoolClient,
  timezone: string,
  shopId = DEFAULT_SHOP_ID
): Promise<void> {
  // Insert the 5 synthetic demo customers (including two Murugans for ambiguity demo)
  const muruganKumaran = await client.query<{ id: number }>(
    `INSERT INTO customers (shop_id, name, name_ta, aliases, phone, area, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id`,
    [
      shopId,
      'Murugan',
      'முருகன்',
      ['murugan', 'murukan', 'murugan kumaran', 'முருகன்'],
      '9876543210',
      'Kumaran Road',
      'Regular monthly account holder',
    ]
  );
  const selvi = await client.query<{ id: number }>(
    `INSERT INTO customers (shop_id, name, name_ta, aliases, phone, area, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id`,
    [
      shopId,
      'Selvi',
      'செல்வி',
      ['selvi', 'chelvi', 'செல்வி'],
      '9876543211',
      'Bazaar Street',
      'Daily groceries khata',
    ]
  );
  const karthik = await client.query<{ id: number }>(
    `INSERT INTO customers (shop_id, name, name_ta, aliases, phone, area, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id`,
    [
      shopId,
      'Karthik',
      'கார்த்திக்',
      ['karthik', 'karthick', 'karthic', 'கார்த்திக்'],
      '9876543212',
      'Temple Street',
      'Settled account',
    ]
  );
  const anwar = await client.query<{ id: number }>(
    `INSERT INTO customers (shop_id, name, name_ta, aliases, phone, area, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id`,
    [
      shopId,
      'Anwar',
      'அன்வர்',
      ['anwar', 'anvar', 'அன்வர்'],
      '9876543213',
      'Gandhi Nagar',
      'Tea shop owner',
    ]
  );
  const muruganAvinashi = await client.query<{ id: number }>(
    `INSERT INTO customers (shop_id, name, name_ta, aliases, phone, area, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id`,
    [
      shopId,
      'Murugan',
      'முருகன்',
      ['murugan', 'murukan', 'murugan avinashi', 'முருகன்'],
      '9876543214',
      'Avinashi Road',
      'Second Murugan for disambiguation demo',
    ]
  );

  const mKumaranId = muruganKumaran.rows[0].id;
  const selviId = selvi.rows[0].id;
  const karthikId = karthik.rows[0].id;
  const anwarId = anwar.rows[0].id;
  const mAvinashiId = muruganAvinashi.rows[0].id;

  const insertTimed = async (
    ledger: 'general' | 'khata',
    customerId: number | null,
    entryType: 'sale' | 'credit' | 'repayment',
    items: Array<{ item: string; qty: number; unit: string; amount_inr?: number; amount_paise?: number }>,
    amountInr: number,
    paymentMode: 'cash' | 'upi' | 'credit',
    idempotencyKey: string,
    notes: string,
    timing:
      | { type: 'days_ago'; days: number; hour: number; minute?: number }
      | { type: 'today_ist'; hour: number; minute: number }
  ) => {
    const daysAgo = timing.type === 'days_ago' ? timing.days : 0;
    const hour = timing.hour;
    const minute = timing.minute ?? 0;
    const amountPaise = Math.round(amountInr * 100);
    const enrichedItems = items.map((it) => ({
      ...it,
      ...(it.amount_inr !== undefined && it.amount_paise === undefined
        ? { amount_paise: Math.round(it.amount_inr * 100) }
        : {}),
    }));

    await client.query(
      `INSERT INTO ledger_entries
        (shop_id, ledger, customer_id, entry_type, items, amount_inr, amount_paise, payment_mode, idempotency_key, notes, created_at)
       VALUES
        ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10,
         (date_trunc('day', NOW() AT TIME ZONE $11) - make_interval(days => $12) + make_interval(hours => $13, mins => $14)) AT TIME ZONE $11)`,
      [
        shopId,
        ledger,
        customerId,
        entryType,
        JSON.stringify(enrichedItems),
        amountInr,
        amountPaise,
        paymentMode,
        idempotencyKey,
        notes,
        timezone,
        daysAgo,
        hour,
        minute,
      ]
    );
  };

  // Murugan (Kumaran Road): 970 + 380 - 100 = 1250 INR exact opening balance
  await insertTimed(
    'khata',
    mKumaranId,
    'credit',
    [
      { item: 'rice', qty: 10, unit: 'kg', amount_inr: 650 },
      { item: 'toor dal', qty: 2, unit: 'kg', amount_inr: 320 },
    ],
    970,
    'credit',
    'seed-mk-credit-1',
    'Opening groceries',
    { type: 'days_ago', days: 3, hour: 10, minute: 0 }
  );
  await insertTimed(
    'khata',
    mKumaranId,
    'credit',
    [{ item: 'cooking oil', qty: 2, unit: 'litre', amount_inr: 380 }],
    380,
    'credit',
    'seed-mk-credit-2',
    'Cooking oil & staples',
    { type: 'days_ago', days: 2, hour: 16, minute: 0 }
  );
  await insertTimed(
    'khata',
    mKumaranId,
    'repayment',
    [{ item: 'repayment', qty: 1, unit: 'unit', amount_inr: 100 }],
    100,
    'cash',
    'seed-mk-repay-1',
    'Partial cash payment',
    { type: 'days_ago', days: 1, hour: 18, minute: 0 }
  );

  // Selvi: 240 past + 240 today = 480 due
  await insertTimed(
    'khata',
    selviId,
    'credit',
    [
      { item: 'sugar', qty: 3, unit: 'kg', amount_inr: 150 },
      { item: 'milk', qty: 2, unit: 'packet', amount_inr: 90 },
    ],
    240,
    'credit',
    'seed-selvi-credit-1',
    'Weekly staples',
    { type: 'days_ago', days: 2, hour: 11, minute: 0 }
  );
  await insertTimed(
    'khata',
    selviId,
    'credit',
    [{ item: 'rice', qty: 4, unit: 'kg', amount_inr: 240 }],
    240,
    'credit',
    'seed-selvi-credit-today',
    'Morning rice credit',
    { type: 'today_ist', hour: 8, minute: 30 }
  );

  // Karthik: 500 past credit - 500 today UPI repayment = 0 due
  await insertTimed(
    'khata',
    karthikId,
    'credit',
    [
      { item: 'toor dal', qty: 3, unit: 'kg', amount_inr: 450 },
      { item: 'salt', qty: 2, unit: 'packet', amount_inr: 50 },
    ],
    500,
    'credit',
    'seed-karthik-credit-1',
    'Dal and salt credit',
    { type: 'days_ago', days: 3, hour: 15, minute: 0 }
  );
  await insertTimed(
    'khata',
    karthikId,
    'repayment',
    [{ item: 'repayment', qty: 1, unit: 'unit', amount_inr: 500 }],
    500,
    'upi',
    'seed-karthik-repay-today',
    'Settled balance in full',
    { type: 'today_ist', hour: 9, minute: 15 }
  );

  // Anwar: 700 past credit - 200 today cash repayment = 500 due
  await insertTimed(
    'khata',
    anwarId,
    'credit',
    [
      { item: 'rice', qty: 5, unit: 'kg', amount_inr: 325 },
      { item: 'cooking oil', qty: 2, unit: 'litre', amount_inr: 375 },
    ],
    700,
    'credit',
    'seed-anwar-credit-1',
    'Tea shop supplies',
    { type: 'days_ago', days: 2, hour: 14, minute: 0 }
  );
  await insertTimed(
    'khata',
    anwarId,
    'repayment',
    [{ item: 'repayment', qty: 1, unit: 'unit', amount_inr: 200 }],
    200,
    'cash',
    'seed-anwar-repay-today',
    'Morning partial payment',
    { type: 'today_ist', hour: 9, minute: 45 }
  );

  // Murugan (Avinashi Road): 210 due
  await insertTimed(
    'khata',
    mAvinashiId,
    'credit',
    [
      { item: 'sugar', qty: 2, unit: 'kg', amount_inr: 100 },
      { item: 'toor dal', qty: 1, unit: 'kg', amount_inr: 110 },
    ],
    210,
    'credit',
    'seed-ma-credit-1',
    'Sugar & dal credit',
    { type: 'days_ago', days: 1, hour: 12, minute: 0 }
  );

  // Today's General Sales (cash = 90 + 96 + 25 = 211; upi = 325 + 185 = 510)
  await insertTimed(
    'general',
    null,
    'sale',
    [{ item: 'milk', qty: 2, unit: 'packet', amount_inr: 90 }],
    90,
    'cash',
    'seed-sale-milk-today',
    'Counter cash sale',
    { type: 'today_ist', hour: 8, minute: 15 }
  );
  await insertTimed(
    'general',
    null,
    'sale',
    [{ item: 'sugar', qty: 2, unit: 'kg', amount_inr: 96 }],
    96,
    'cash',
    'seed-sale-sugar-today',
    'Counter cash sale',
    { type: 'today_ist', hour: 8, minute: 45 }
  );
  await insertTimed(
    'general',
    null,
    'sale',
    [{ item: 'rice', qty: 5, unit: 'kg', amount_inr: 325 }],
    325,
    'upi',
    'seed-sale-rice-today',
    'GPay UPI sale',
    { type: 'today_ist', hour: 9, minute: 30 }
  );
  await insertTimed(
    'general',
    null,
    'sale',
    [{ item: 'cooking oil', qty: 1, unit: 'litre', amount_inr: 185 }],
    185,
    'upi',
    'seed-sale-oil-today',
    'UPI counter sale',
    { type: 'today_ist', hour: 10, minute: 10 }
  );
  await insertTimed(
    'general',
    null,
    'sale',
    [{ item: 'salt', qty: 1, unit: 'packet', amount_inr: 25 }],
    25,
    'cash',
    'seed-sale-salt-today',
    'Counter cash sale',
    { type: 'today_ist', hour: 10, minute: 25 }
  );
}

export async function seedDemoDataOnce(
  pool: pg.Pool,
  timezone: string,
  shopId = DEFAULT_SHOP_ID
): Promise<boolean> {
  const metaKey = shopId === DEFAULT_SHOP_ID ? SEED_META_KEY : `${SEED_META_KEY}:${shopId}`;
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [SEED_LOCK_KEY]);

    const existing = await client.query<{ value: string }>(
      'SELECT value FROM app_meta WHERE key = $1',
      [metaKey]
    );
    if (existing.rows[0]?.value === 'true') {
      await seedCatalogFromLexicon(pool, shopId);
      return false;
    }

    await client.query('BEGIN');
    try {
      await insertSeedContent(client, timezone, shopId);
      await client.query(
        `INSERT INTO app_meta (key, value, updated_at)
         VALUES ($1, 'true', NOW())
         ON CONFLICT (key) DO UPDATE SET value = 'true', updated_at = NOW()`,
        [metaKey]
      );
      await client.query('COMMIT');
      await seedCatalogFromLexicon(pool, shopId);
      console.log(`[seed] Demo data seeded for shop ${shopId}.`);
      return true;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock($1)', [SEED_LOCK_KEY]);
    } catch {
      // ignore
    }
    client.release();
  }
}

export async function resetDemoData(
  pool: pg.Pool,
  timezone: string,
  shopId = DEFAULT_SHOP_ID
): Promise<void> {
  const metaKey = shopId === DEFAULT_SHOP_ID ? SEED_META_KEY : `${SEED_META_KEY}:${shopId}`;
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [SEED_LOCK_KEY]);
    await client.query('BEGIN');
    try {
      if (shopId === DEFAULT_SHOP_ID) {
        await client.query('TRUNCATE TABLE ledger_entries, customers RESTART IDENTITY CASCADE');
      } else {
        await client.query('DELETE FROM confirmation_drafts WHERE shop_id = $1', [shopId]);
        await client.query('DELETE FROM idempotent_operations WHERE shop_id = $1', [shopId]);
        await client.query('DELETE FROM ledger_entries WHERE shop_id = $1', [shopId]);
        await client.query('DELETE FROM customers WHERE shop_id = $1', [shopId]);
      }
      await insertSeedContent(client, timezone, shopId);
      await client.query(
        `INSERT INTO app_meta (key, value, updated_at)
         VALUES ($1, 'true', NOW())
         ON CONFLICT (key) DO UPDATE SET value = 'true', updated_at = NOW()`,
        [metaKey]
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock($1)', [SEED_LOCK_KEY]);
    } catch {
      // ignore
    }
    client.release();
  }
}
