import type pg from 'pg';

const SEED_META_KEY = 'demo_seeded';
const SEED_LOCK_KEY = 74839202;

async function insertSeedContent(client: pg.PoolClient, timezone: string): Promise<void> {
  // Insert the 5 required customers (including two Murugans for ambiguity demo)
  const muruganKumaran = await client.query<{ id: number }>(
    `INSERT INTO customers (name, name_ta, aliases, phone, area, notes)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id`,
    [
      'Murugan',
      'முருகன்',
      ['murugan', 'murukan', 'murugan kumaran', 'முருகன்'],
      '9876543210',
      'Kumaran Road',
      'Regular monthly account holder',
    ]
  );
  const selvi = await client.query<{ id: number }>(
    `INSERT INTO customers (name, name_ta, aliases, phone, area, notes)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id`,
    [
      'Selvi',
      'செல்வி',
      ['selvi', 'chelvi', 'செல்வி'],
      '9876543211',
      'Bazaar Street',
      'Daily groceries khata',
    ]
  );
  const karthik = await client.query<{ id: number }>(
    `INSERT INTO customers (name, name_ta, aliases, phone, area, notes)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id`,
    [
      'Karthik',
      'கார்த்திக்',
      ['karthik', 'karthick', 'karthic', 'கார்த்திக்'],
      '9876543212',
      'Temple Street',
      'Settled account',
    ]
  );
  const anwar = await client.query<{ id: number }>(
    `INSERT INTO customers (name, name_ta, aliases, phone, area, notes)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id`,
    [
      'Anwar',
      'அன்வர்',
      ['anwar', 'anvar', 'அன்வர்'],
      '9876543213',
      'Gandhi Nagar',
      'Tea shop owner',
    ]
  );
  const muruganAvinashi = await client.query<{ id: number }>(
    `INSERT INTO customers (name, name_ta, aliases, phone, area, notes)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id`,
    [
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

  // Separate parameterized inserts to keep day offsets clean and unambiguous
  const insertTimed = async (
    ledger: 'general' | 'khata',
    customerId: number | null,
    entryType: 'sale' | 'credit' | 'repayment',
    items: Array<{ item: string; qty: number; unit: string; amount_inr?: number }>,
    amount: number,
    paymentMode: 'cash' | 'upi' | 'credit',
    idempotencyKey: string,
    notes: string,
    timing: { type: 'days_ago'; days: number; hour: number } | { type: 'today'; minsAgo: number }
  ) => {
    if (timing.type === 'days_ago') {
      await client.query(
        `INSERT INTO ledger_entries
          (ledger, customer_id, entry_type, items, amount_inr, payment_mode, idempotency_key, notes, created_at)
         VALUES
          ($1, $2, $3, $4::jsonb, $5, $6, $7, $8,
           (date_trunc('day', NOW() AT TIME ZONE $9) - make_interval(days => $10) + make_interval(hours => $11)) AT TIME ZONE $9)`,
        [
          ledger,
          customerId,
          entryType,
          JSON.stringify(items),
          amount,
          paymentMode,
          idempotencyKey,
          notes,
          timezone,
          timing.days,
          timing.hour,
        ]
      );
    } else {
      await client.query(
        `INSERT INTO ledger_entries
          (ledger, customer_id, entry_type, items, amount_inr, payment_mode, idempotency_key, notes, created_at)
         VALUES
          ($1, $2, $3, $4::jsonb, $5, $6, $7, $8,
           GREATEST(
             (date_trunc('day', NOW() AT TIME ZONE $9) AT TIME ZONE $9) + interval '1 second',
             NOW() - make_interval(mins => $10)
           ))`,
        [
          ledger,
          customerId,
          entryType,
          JSON.stringify(items),
          amount,
          paymentMode,
          idempotencyKey,
          notes,
          timezone,
          timing.minsAgo,
        ]
      );
    }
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
    { type: 'days_ago', days: 3, hour: 10 }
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
    { type: 'days_ago', days: 2, hour: 16 }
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
    { type: 'days_ago', days: 1, hour: 18 }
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
    { type: 'days_ago', days: 2, hour: 11 }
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
    { type: 'today', minsAgo: 45 }
  );

  // Karthik: 500 past credit - 500 today repayment = 0 due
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
    { type: 'days_ago', days: 3, hour: 15 }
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
    { type: 'today', minsAgo: 35 }
  );

  // Anwar: 700 past credit - 200 today repayment = 500 due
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
    { type: 'days_ago', days: 2, hour: 14 }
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
    { type: 'today', minsAgo: 25 }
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
    { type: 'days_ago', days: 1, hour: 12 }
  );

  // Today's General Sales (cash + upi)
  await insertTimed(
    'general',
    null,
    'sale',
    [{ item: 'milk', qty: 2, unit: 'packet', amount_inr: 90 }],
    90,
    'cash',
    'seed-sale-milk-today',
    'Counter cash sale',
    { type: 'today', minsAgo: 55 }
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
    { type: 'today', minsAgo: 40 }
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
    { type: 'today', minsAgo: 20 }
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
    { type: 'today', minsAgo: 10 }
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
    { type: 'today', minsAgo: 5 }
  );
}

export async function seedDemoDataOnce(pool: pg.Pool, timezone: string): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [SEED_LOCK_KEY]);

    const existing = await client.query<{ value: string }>(
      'SELECT value FROM app_meta WHERE key = $1',
      [SEED_META_KEY]
    );
    if (existing.rows[0]?.value === 'true') {
      return false;
    }

    await client.query('BEGIN');
    try {
      await insertSeedContent(client, timezone);
      await client.query(
        `INSERT INTO app_meta (key, value, updated_at)
         VALUES ($1, 'true', NOW())
         ON CONFLICT (key) DO UPDATE SET value = 'true', updated_at = NOW()`,
        [SEED_META_KEY]
      );
      await client.query('COMMIT');
      console.log('[seed] Demo data seeded successfully.');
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

export async function resetDemoData(pool: pg.Pool, timezone: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [SEED_LOCK_KEY]);
    await client.query('BEGIN');
    try {
      await client.query('TRUNCATE TABLE ledger_entries, customers RESTART IDENTITY CASCADE');
      await insertSeedContent(client, timezone);
      await client.query(
        `INSERT INTO app_meta (key, value, updated_at)
         VALUES ($1, 'true', NOW())
         ON CONFLICT (key) DO UPDATE SET value = 'true', updated_at = NOW()`,
        [SEED_META_KEY]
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
