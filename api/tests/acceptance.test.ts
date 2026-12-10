import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { WebSocket } from 'ws';
import type pg from 'pg';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createMemoryPool } from '../src/db/memoryPool.js';
import { ensureShopRecord, hashShopPin, issueShopSessionToken } from '../src/services/auth.js';
import {
  addCatalogAlias,
  createCatalogItemWithAlias,
  listCatalogItems,
  updateCatalogItem,
} from '../src/services/catalog.js';
import {
  cancelConfirmationDraft,
  commitConfirmationDraft,
  createConfirmationDraft,
  lookupOperationResult,
} from '../src/services/drafts.js';
import {
  AppError,
  IST_TIMEZONE,
  configureLedgerService,
  create_customer,
  getSummary,
  list_customers,
  list_entries,
  log_customer_khata,
  log_general_ledger,
  query_customer_balance,
  undo_entry,
} from '../src/services/ledger.js';
import { attachLiveWebSocketServer } from '../src/services/live.js';
import { parseStrictVoiceWithRules } from '../src/services/parser.js';
import { quoteBillDraft } from '../src/services/pricing.js';

const parseVoiceTranscript = (text: string) => parseStrictVoiceWithRules(text).strict;

const TEST_SHOP_A = 'fixture-shop-a';
const TEST_SHOP_B = 'fixture-shop-b';

/**
 * Seeds the exact Section 10 labeled TEST catalog:
 *   rice 60.00/kg, sugar 45.50/kg, toor dal 140.00/kg, tomato 30.00/kg
 */
async function seedTestCatalog(pool: pg.Pool, shopId: string) {
  await ensureShopRecord(pool, {
    id: shopId,
    code: shopId.toUpperCase(),
    name: `Fixture ${shopId}`,
    timezone: IST_TIMEZONE,
    pinHash: hashShopPin('1234'),
  });

  const fixtures = [
    {
      name_en: 'rice',
      name_ta: 'அரிசி',
      unit: 'kg',
      default_price_paise: 6000,
      aliases: ['rice', 'arisi', 'அரிசி', 'chawal', 'चावल'],
    },
    {
      name_en: 'sugar',
      name_ta: 'சர்க்கரை',
      unit: 'kg',
      default_price_paise: 4550,
      aliases: ['sugar', 'sarkkarai', 'sakkarai', 'cheeni', 'chini', 'சர்க்கரை', 'சீனி', 'चीनी'],
    },
    {
      name_en: 'toor dal',
      name_ta: 'துவரம் பருப்பு',
      unit: 'kg',
      default_price_paise: 14000,
      aliases: ['toor dal', 'dal', 'paruppu', 'perppu', 'பருப்பு', 'துவரம் பருப்பு', 'दाल'],
    },
    {
      name_en: 'tomato',
      name_ta: 'தக்காளி',
      unit: 'kg',
      default_price_paise: 3000,
      aliases: ['tomato', 'thakkali', 'தக்காளி', 'टमाटर'],
    },
  ];

  for (const fx of fixtures) {
    const { item } = await createCatalogItemWithAlias(pool, {
      shop_id: shopId,
      name_en: fx.name_en,
      name_ta: fx.name_ta,
      unit: fx.unit,
      default_price_paise: fx.default_price_paise,
    });
    for (const alias of fx.aliases) {
      await addCatalogAlias(pool, item.id, alias, 'seed', shopId);
    }
  }

  return listCatalogItems(pool, shopId);
}

function applyCancelInTest(
  items: Array<{ item: string; qty: number; unit: string }>,
  cancellations: Array<{ canonical_item: string; cancel_all: boolean; quantity_to_remove: number | null; unit?: string | null }>
) {
  const next = items.map((i) => ({ ...i }));
  for (const c of cancellations) {
    const idx = next.findIndex((x) => x.item.toLowerCase() === c.canonical_item.toLowerCase());
    if (idx < 0) continue;
    if (c.cancel_all || !c.quantity_to_remove) {
      next.splice(idx, 1);
      continue;
    }
    const row = next[idx];
    const rowGrams = row.unit === 'kg' ? row.qty * 1000 : row.qty;
    const cancelGrams =
      c.unit === 'kg' ? c.quantity_to_remove * 1000 : c.quantity_to_remove;
    const remGrams = rowGrams - cancelGrams;
    if (remGrams <= 0) {
      next.splice(idx, 1);
    } else if (row.unit === 'kg') {
      next[idx] = { ...row, qty: remGrams / 1000, unit: 'kg' };
    } else {
      next[idx] = { ...row, qty: remGrams };
    }
  }
  return next;
}

test('Acceptance 1: Tamil bill + 250g reduction = 67.75, English, Tanglish, and incompatible-unit rejection', async () => {
  const pool = createMemoryPool();
  const catalog = await seedTestCatalog(pool, TEST_SHOP_A);

  // Tamil: "ஒரு கிலோ அரிசி, 500 gram sugar" -> then "அரிசி 250 gram குறை"
  const p1 = parseVoiceTranscript('ஒரு கிலோ அரிசி, 500 gram sugar');
  assert.equal(p1.items.length, 2);
  const p2 = parseVoiceTranscript('அரிசி 250 gram குறை');
  assert.equal(p2.cancellations.length, 1);
  assert.equal(p2.cancellations[0].canonical_item, 'rice');
  assert.equal(p2.cancellations[0].quantity_to_remove, 250);
  assert.equal(p2.cancellations[0].unit, 'g');

  const reduced = applyCancelInTest(
    p1.items.map((it) => ({ item: it.canonical_item, qty: it.quantity, unit: it.unit })),
    p2.cancellations
  );
  const quote = quoteBillDraft(reduced, catalog);
  assert.equal(quote.has_blockers, false);
  assert.equal(quote.items[0].item, 'rice');
  assert.equal(quote.items[0].qty_milli, 750);
  assert.equal(quote.items[0].amount_paise, 4500);
  assert.equal(quote.items[1].item, 'sugar');
  assert.equal(quote.items[1].amount_paise, 2275);
  assert.equal(quote.total_paise, 6775); // 45.00 + 22.75 = 67.75

  // English equivalent
  const pEn = parseVoiceTranscript('750 g rice, 500 gram sugar');
  const qEn = quoteBillDraft(
    pEn.items.map((it) => ({ item: it.canonical_item, qty: it.quantity, unit: it.unit })),
    catalog
  );
  assert.equal(qEn.total_paise, 6775);

  // Tanglish fixture
  const pTanglish = parseVoiceTranscript('mukaal kilo arisi, arai kilo sakkarai');
  const qTanglish = quoteBillDraft(
    pTanglish.items.map((it) => ({ item: it.canonical_item, qty: it.quantity, unit: it.unit })),
    catalog
  );
  assert.equal(qTanglish.total_paise, 6775);

  // Incompatible unit rejection (rice priced per kg cannot be quoted in litres)
  const badUnitQuote = quoteBillDraft([{ item: 'rice', qty: 1, unit: 'litre' }], catalog);
  assert.equal(badUnitQuote.has_blockers, true);
  assert.equal(badUnitQuote.items[0].price_unknown, true);
  assert.equal(badUnitQuote.items[0].price_reason, 'unit_mismatch');

  // Unknown item NEVER falls back to ₹50
  const unknownQuote = quoteBillDraft([{ item: 'pistachio', qty: 1, unit: 'kg' }], catalog);
  assert.equal(unknownQuote.has_blockers, true);
  assert.equal(unknownQuote.items[0].price_unknown, true);
  assert.equal(unknownQuote.items[0].amount_paise, undefined);
});

test('Acceptance 2: Stage demo Tamil bill "அண்ணா, எனக்கு பத்து kilo சர்க்கரை, அஞ்சு kilo பருப்பு, ரெண்டு kilo தக்காளி" = 1215.00', async () => {
  const pool = createMemoryPool();
  const catalog = await seedTestCatalog(pool, TEST_SHOP_A);

  const parsed = parseVoiceTranscript(
    'அண்ணா, எனக்கு பத்து kilo சர்க்கரை, அஞ்சு kilo பருப்பு, ரெண்டு kilo தக்காளி'
  );
  assert.equal(parsed.items.length, 3);
  const quote = quoteBillDraft(
    parsed.items.map((it) => ({ item: it.canonical_item, qty: it.quantity, unit: it.unit })),
    catalog
  );
  assert.equal(quote.has_blockers, false);
  assert.equal(quote.items[0].item, 'sugar');
  assert.equal(quote.items[0].amount_paise, 45500);
  assert.equal(quote.items[1].item, 'toor dal');
  assert.equal(quote.items[1].amount_paise, 70000);
  assert.equal(quote.items[2].item, 'tomato');
  assert.equal(quote.items[2].amount_paise, 6000);
  assert.equal(quote.total_paise, 121500); // 1215.00 exact
});

test('Acceptance 3: Compound Tamil & Hindi fractions, half-up paise rounding, and sanity Check quantity gate', async () => {
  const pool = createMemoryPool();
  const catalog = await seedTestCatalog(pool, TEST_SHOP_A);

  const cases: Array<{ text: string; expectedPaise: number; expectedItem: string }> = [
    { text: 'ஒண்ணே முக்கால் கிலோ சர்க்கரை', expectedPaise: 7963, expectedItem: 'sugar' }, // 1.75 * 45.50 = 79.625 -> 79.63
    { text: 'முக்கால் கிலோ அரிசி', expectedPaise: 4500, expectedItem: 'rice' }, // 0.75 * 60 = 45.00
    { text: 'ஒண்ணரை கிலோ தக்காளி', expectedPaise: 4500, expectedItem: 'tomato' }, // 1.5 * 30 = 45.00
    { text: 'ரெண்டே கால் கிலோ பருப்பு', expectedPaise: 31500, expectedItem: 'toor dal' }, // 2.25 * 140 = 315.00
    { text: 'நூறு கிராம் சர்க்கரை', expectedPaise: 455, expectedItem: 'sugar' }, // 0.1 * 45.50 = 4.55
    { text: 'डेढ़ kilo चीनी', expectedPaise: 6825, expectedItem: 'sugar' }, // 1.5 * 45.50 = 68.25
  ];

  for (const tc of cases) {
    const parsed = parseVoiceTranscript(tc.text);
    assert.equal(parsed.items.length, 1, `Expected 1 item for "${tc.text}"`);
    const quote = quoteBillDraft(
      [{ item: parsed.items[0].canonical_item, qty: parsed.items[0].quantity, unit: parsed.items[0].unit }],
      catalog
    );
    assert.equal(quote.has_blockers, false, `Unexpected blocker for "${tc.text}": ${quote.blockers.join(', ')}`);
    assert.equal(quote.items[0].item, tc.expectedItem, `Item mismatch for "${tc.text}"`);
    assert.equal(quote.total_paise, tc.expectedPaise, `Paise mismatch for "${tc.text}"`);
  }

  // "நூறு கிலோ சர்க்கரை" (100 kg > 50 kg limit) MUST be flagged "Check quantity" and blocked until confirmed
  const huge = parseVoiceTranscript('நூறு கிலோ சர்க்கரை');
  assert.equal(huge.items.length, 1);
  assert.equal(huge.items[0].quantity, 100);
  const hugeQuote = quoteBillDraft(
    [{ item: huge.items[0].canonical_item, qty: huge.items[0].quantity, unit: huge.items[0].unit }],
    catalog
  );
  assert.equal(hugeQuote.items[0].needs_quantity_check, true);
  assert.equal(hugeQuote.has_blockers, true);
  await assert.rejects(
    () =>
      createConfirmationDraft(pool, TEST_SHOP_A, {
        intent: 'general_sale',
        payment_mode: 'cash',
        items: [{ item: 'sugar', qty: 100, unit: 'kg', quantity_confirmed: false }],
      }),
    (err: unknown) => err instanceof AppError && err.code === 'DRAFT_HAS_BLOCKERS'
  );

  // Explicit line confirmation allows draft creation
  const confirmedDraft = await createConfirmationDraft(pool, TEST_SHOP_A, {
    intent: 'general_sale',
    payment_mode: 'cash',
    items: [{ item: 'sugar', qty: 100, unit: 'kg', quantity_confirmed: true }],
  });
  assert.equal(confirmedDraft.total_paise, 455000);
});

test('Acceptance 4 & 5: Two Murugans disambiguation, lost-response idempotent replay, repayment, and exact-ID reversal', async () => {
  const pool = createMemoryPool();
  await seedTestCatalog(pool, TEST_SHOP_A);
  configureLedgerService({ pool, shopId: TEST_SHOP_A, shopName: 'Fixture Shop', timezone: IST_TIMEZONE });

  // Isolated fixture shop with two Murugans: Kumaran Road (due 100.00), Avinashi Road (due 200.00)
  const mKumaran = (
    await create_customer({ name: 'Murugan', name_ta: 'முருகன்', area: 'Kumaran Road', pool, shop_id: TEST_SHOP_A })
  ).customer;
  const mAvinashi = (
    await create_customer({ name: 'Murugan', name_ta: 'முருகன்', area: 'Avinashi Road', pool, shop_id: TEST_SHOP_A })
  ).customer;

  // Give distinct opening balances from yesterday so today's sales start clean
  const yesterday = new Date(Date.now() - 26 * 3600 * 1000);
  await log_customer_khata(mKumaran.id, [{ item: 'opening', qty: 1, unit: 'unit' }], 100, 'credit', {
    pool,
    shop_id: TEST_SHOP_A,
    amount_paise: 10000,
    idempotency_key: 'open-m1',
    created_at: yesterday,
  });
  await log_customer_khata(mAvinashi.id, [{ item: 'opening', qty: 1, unit: 'unit' }], 200, 'credit', {
    pool,
    shop_id: TEST_SHOP_A,
    amount_paise: 20000,
    idempotency_key: 'open-m2',
    created_at: yesterday,
  });

  // Create draft for 67.75 credit to Kumaran Road — balances & sales MUST stay unchanged before commit!
  const creditDraft = await createConfirmationDraft(pool, TEST_SHOP_A, {
    intent: 'khata_credit',
    customer_id: mKumaran.id,
    payment_mode: 'credit',
    items: [
      { item: 'rice', qty: 0.75, unit: 'kg' },
      { item: 'sugar', qty: 0.5, unit: 'kg' },
    ],
    operation_id: 'op-murugan-credit-6775',
  });
  assert.equal(creditDraft.total_paise, 6775);

  const preCommitKumaran = await query_customer_balance(mKumaran.id, { pool, shop_id: TEST_SHOP_A });
  const preCommitSummary = await getSummary({ pool, shop_id: TEST_SHOP_A, timezone: IST_TIMEZONE });
  assert.equal(preCommitKumaran.balance_paise, 10000);
  assert.equal(preCommitSummary.today_total_sales_paise, 0);

  // Commit #1 (simulate lost HTTP response after DB commit)
  const commit1 = await commitConfirmationDraft(pool, TEST_SHOP_A, {
    draft_id: creditDraft.id,
    version: creditDraft.version,
    operation_id: creditDraft.operation_id,
  });
  assert.equal(commit1.replayed, false);
  assert.equal(commit1.balance_paise, 16775);

  // Reload + retry with same operation_id -> replayed single receipt, single entry!
  const lookup = await lookupOperationResult(pool, TEST_SHOP_A, creditDraft.operation_id);
  assert.equal(lookup.found, true);
  assert.equal(lookup.result?.entry?.id, commit1.entry?.id);

  const commit2 = await commitConfirmationDraft(pool, TEST_SHOP_A, {
    draft_id: creditDraft.id,
    version: creditDraft.version,
    operation_id: creditDraft.operation_id,
  });
  assert.equal(commit2.replayed, true);
  assert.equal(commit2.entry?.id, commit1.entry?.id);

  assert.equal((await query_customer_balance(mKumaran.id, { pool, shop_id: TEST_SHOP_A })).balance_paise, 16775);
  assert.equal((await query_customer_balance(mAvinashi.id, { pool, shop_id: TEST_SHOP_A })).balance_paise, 20000);

  // Acceptance 5: Repayment of 20.00 -> outstanding 147.75, collections +20.00, sales totals unchanged!
  const salesBeforeRepay = (await getSummary({ pool, shop_id: TEST_SHOP_A, timezone: IST_TIMEZONE }))
    .today_total_sales_paise;
  const repayDraft = await createConfirmationDraft(pool, TEST_SHOP_A, {
    intent: 'khata_repayment',
    customer_id: mKumaran.id,
    payment_mode: 'cash',
    amount_paise: 2000,
    operation_id: 'op-repay-2000',
  });
  const repayCommit = await commitConfirmationDraft(pool, TEST_SHOP_A, {
    draft_id: repayDraft.id,
    version: repayDraft.version,
    operation_id: repayDraft.operation_id,
  });
  assert.equal(repayCommit.balance_paise, 14775);
  const summaryAfterRepay = await getSummary({ pool, shop_id: TEST_SHOP_A, timezone: IST_TIMEZONE });
  assert.equal(summaryAfterRepay.today_repayments_paise, 2000);
  assert.equal(summaryAfterRepay.today_total_sales_paise, salesBeforeRepay);

  // No-ID reversal MUST be rejected
  await assert.rejects(
    () => undo_entry(undefined as unknown as number, { pool, shop_id: TEST_SHOP_A }),
    (err: unknown) => err instanceof AppError && err.code === 'ENTRY_ID_REQUIRED'
  );

  // Exact-ID reversal of the 20.00 repayment restores due to 167.75 with visible reversal record
  const repayEntryId = repayCommit.entry!.id;
  const revDraft = await createConfirmationDraft(pool, TEST_SHOP_A, {
    intent: 'reversal',
    target_entry_id: repayEntryId,
    operation_id: 'op-rev-repay-2000',
  });
  const revCommit = await commitConfirmationDraft(pool, TEST_SHOP_A, {
    draft_id: revDraft.id,
    version: revDraft.version,
    operation_id: revDraft.operation_id,
  });
  assert.equal(revCommit.balance_paise, 16775);
  assert.equal(revCommit.entry?.entry_type, 'reversal');
  assert.equal(revCommit.entry?.reverses_entry_id, repayEntryId);

  // Duplicate reversal MUST be rejected without changing balances
  await assert.rejects(
    () =>
      createConfirmationDraft(pool, TEST_SHOP_A, {
        intent: 'reversal',
        target_entry_id: repayEntryId,
        operation_id: 'op-rev-duplicate',
      }),
    (err: unknown) => err instanceof AppError && err.code === 'ALREADY_REVERSED'
  );
  assert.equal((await query_customer_balance(mKumaran.id, { pool, shop_id: TEST_SHOP_A })).balance_paise, 16775);
});

test('Acceptance 6: New customer "Arjun" + first credit commits atomically and rolls back both on forced DB failure', async () => {
  const pool = createMemoryPool();
  await seedTestCatalog(pool, TEST_SHOP_A);
  configureLedgerService({ pool, shopId: TEST_SHOP_A, shopName: 'Fixture Shop', timezone: IST_TIMEZONE });

  // 1. Forced DB failure during ledger INSERT rolls back customer creation too!
  const failDraft = await createConfirmationDraft(pool, TEST_SHOP_A, {
    intent: 'khata_credit',
    payment_mode: 'credit',
    proposed_customer: { name_en: 'Arjun', name_ta: 'அர்ஜுன்', area: 'Main Road', is_new: true },
    items: [
      { item: 'rice', qty: 1, unit: 'kg' },
      { item: 'tomato', qty: 1.5, unit: 'kg' },
    ],
    operation_id: 'op-arjun-fail-atomic',
  });
  assert.equal(failDraft.total_paise, 10500); // 60.00 + 45.00 = 105.00

  const origConnect = pool.connect.bind(pool);
  let failOnce = true;
  pool.connect = (async () => {
    const client = await origConnect();
    const origQuery = client.query.bind(client);
    client.query = (async (sql: unknown, params?: unknown) => {
      if (failOnce && typeof sql === 'string' && sql.toUpperCase().includes('INSERT INTO LEDGER_ENTRIES')) {
        failOnce = false;
        throw new Error('SIMULATED_DB_CRASH_MID_TX');
      }
      return origQuery(sql as never, params as never);
    }) as typeof client.query;
    return client;
  }) as typeof pool.connect;

  await assert.rejects(
    () =>
      commitConfirmationDraft(pool, TEST_SHOP_A, {
        draft_id: failDraft.id,
        version: failDraft.version,
        operation_id: failDraft.operation_id,
      }),
    /SIMULATED_DB_CRASH_MID_TX/
  );

  // Restore pool.connect and verify ZERO customer and ZERO ledger entries were left behind!
  pool.connect = origConnect;
  assert.equal((await list_customers('Arjun', { pool, shop_id: TEST_SHOP_A })).length, 0);
  assert.equal((await list_entries({ pool, shop_id: TEST_SHOP_A })).length, 0);

  // 2. Clean retry commits BOTH customer + first credit atomically!
  const committed = await commitConfirmationDraft(pool, TEST_SHOP_A, {
    draft_id: failDraft.id,
    version: failDraft.version,
    operation_id: failDraft.operation_id,
  });
  assert.equal(committed.created_customer, true);
  assert.equal(committed.customer?.name, 'Arjun');
  assert.equal(committed.balance_paise, 10500);
  assert.equal((await list_customers('Arjun', { pool, shop_id: TEST_SHOP_A })).length, 1);
  assert.equal((await list_entries({ pool, shop_id: TEST_SHOP_A })).length, 1);
});

test('Acceptance 7: Parallel commit, 409 conflict, price change, cancellation, excessive repayment, Shop A/B HTTP+WS isolation, IST boundary', async () => {
  const pool = createMemoryPool();
  await seedTestCatalog(pool, TEST_SHOP_A);
  await seedTestCatalog(pool, TEST_SHOP_B);
  configureLedgerService({ pool, shopId: TEST_SHOP_A, shopName: 'Shop A', timezone: IST_TIMEZONE });

  // 1. Parallel identical commit -> exactly 1 ledger entry
  const parDraft = await createConfirmationDraft(pool, TEST_SHOP_A, {
    intent: 'general_sale',
    payment_mode: 'cash',
    items: [{ item: 'rice', qty: 2, unit: 'kg' }],
    operation_id: 'op-parallel-1',
  });
  const [pA, pB] = await Promise.all([
    commitConfirmationDraft(pool, TEST_SHOP_A, {
      draft_id: parDraft.id,
      version: parDraft.version,
      operation_id: parDraft.operation_id,
    }),
    commitConfirmationDraft(pool, TEST_SHOP_A, {
      draft_id: parDraft.id,
      version: parDraft.version,
      operation_id: parDraft.operation_id,
    }),
  ]);
  assert.equal(pA.entry?.id, pB.entry?.id);
  assert.equal((await list_entries({ pool, shop_id: TEST_SHOP_A })).length, 1);

  // 2. Conflicting reuse of an operation_id with different payload -> 409 OPERATION_CONFLICT
  const diffDraft = await createConfirmationDraft(pool, TEST_SHOP_A, {
    intent: 'general_sale',
    payment_mode: 'upi',
    items: [{ item: 'sugar', qty: 3, unit: 'kg' }],
    operation_id: 'op-different-base',
  });
  await assert.rejects(
    () =>
      commitConfirmationDraft(pool, TEST_SHOP_A, {
        draft_id: diffDraft.id,
        version: diffDraft.version,
        operation_id: parDraft.operation_id,
      }),
    (err: unknown) => err instanceof AppError && err.statusCode === 409 && err.code === 'OPERATION_CONFLICT'
  );

  // 3. Catalog price change between review and commit -> 409 PRICE_CHANGED, zero mutation
  const priceDraft = await createConfirmationDraft(pool, TEST_SHOP_A, {
    intent: 'general_sale',
    payment_mode: 'cash',
    items: [{ item: 'tomato', qty: 2, unit: 'kg' }],
    operation_id: 'op-price-change-1',
  });
  const catalogItems = await listCatalogItems(pool, TEST_SHOP_A);
  const tomato = catalogItems.find((c) => c.name_en === 'tomato');
  assert.ok(tomato);
  await updateCatalogItem(pool, TEST_SHOP_A, tomato.id, {
    default_price_paise: 4000, // Changed from 30.00 to 40.00
  });
  await assert.rejects(
    () =>
      commitConfirmationDraft(pool, TEST_SHOP_A, {
        draft_id: priceDraft.id,
        version: priceDraft.version,
        operation_id: priceDraft.operation_id,
      }),
    (err: unknown) => err instanceof AppError && err.statusCode === 409 && err.code === 'PRICE_CHANGED'
  );
  assert.equal((await list_entries({ pool, shop_id: TEST_SHOP_A })).length, 1);

  // 4. Cancellation before confirmation changes nothing & blocks subsequent commit
  const cancelDraft = await createConfirmationDraft(pool, TEST_SHOP_A, {
    intent: 'general_sale',
    payment_mode: 'cash',
    items: [{ item: 'rice', qty: 1, unit: 'kg' }],
    operation_id: 'op-cancel-1',
  });
  const cancelled = await cancelConfirmationDraft(pool, TEST_SHOP_A, cancelDraft.id);
  assert.equal(cancelled.cancelled, true);
  await assert.rejects(
    () =>
      commitConfirmationDraft(pool, TEST_SHOP_A, {
        draft_id: cancelDraft.id,
        version: cancelDraft.version,
        operation_id: cancelDraft.operation_id,
      }),
    (err: unknown) => err instanceof AppError && err.statusCode === 409 && err.code === 'DRAFT_CANCELLED'
  );

  // 5. Insufficient-outstanding repayment rejected
  const custA = (
    await create_customer({ name: 'Kannan', name_ta: 'கண்ணன்', area: 'East St', pool, shop_id: TEST_SHOP_A })
  ).customer;
  await assert.rejects(
    () =>
      createConfirmationDraft(pool, TEST_SHOP_A, {
        intent: 'khata_repayment',
        customer_id: custA.id,
        payment_mode: 'cash',
        amount_paise: 5000,
      }),
    (err: unknown) => err instanceof AppError && err.code === 'REPAYMENT_EXCEEDS_BALANCE'
  );

  // 6. Shop A vs Shop B isolation over HTTP and WebSocket
  const baseConfig = loadConfig();
  const securedConfig = {
    ...baseConfig,
    shopId: TEST_SHOP_A,
    shopCode: 'SHOPA',
    shopPin: '1234',
    shopPasscode: '1234',
    sessionSecret: 'acceptance-isolation-secret-0123456789',
    geminiApiKey: 'test-live-key',
  };
  const app = createApp({ pool, config: securedConfig, isReady: () => true });
  const server = http.createServer(app);
  const liveWss = attachLiveWebSocketServer(server, {
    pool,
    config: securedConfig,
    connectLiveFn: async () =>
      ({
        sendRealtimeInput() {},
        sendToolResponse() {},
        close() {},
      }) as never,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const url = `http://127.0.0.1:${addr.port}`;

  try {
    const tokenA = issueShopSessionToken({
      shopId: TEST_SHOP_A,
      shopCode: 'SHOPA',
      shopName: 'Shop A',
      sessionSecret: securedConfig.sessionSecret,
    }).token;
    const tokenB = issueShopSessionToken({
      shopId: TEST_SHOP_B,
      shopCode: 'SHOPB',
      shopName: 'Shop B',
      sessionSecret: securedConfig.sessionSecret,
    }).token;

    const listA = await (await fetch(`${url}/api/customers`, { headers: { Authorization: `Bearer ${tokenA}` } })).json() as { customers: Array<{ name: string }> };
    const listB = await (await fetch(`${url}/api/customers`, { headers: { Authorization: `Bearer ${tokenB}` } })).json() as { customers: Array<{ name: string }> };
    assert.equal(listA.customers.some((c) => c.name === 'Kannan'), true);
    assert.equal(listB.customers.some((c) => c.name === 'Kannan'), false);

    // Shop B cannot read Shop A's customer history or commit Shop A's draft!
    const crossHist = await fetch(`${url}/api/customers/${custA.id}/history`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    assert.equal(crossHist.status, 404);

    const openDraftA = await createConfirmationDraft(pool, TEST_SHOP_A, {
      intent: 'general_sale',
      payment_mode: 'cash',
      items: [{ item: 'rice', qty: 1, unit: 'kg' }],
      operation_id: 'op-shop-a-only',
    });
    const crossCommit = await fetch(`${url}/api/drafts/${openDraftA.id}/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenB}` },
      body: JSON.stringify({ version: openDraftA.version, operation_id: openDraftA.operation_id }),
    });
    assert.equal(crossCommit.status, 404);

    // Unauthenticated WebSocket rejected
    const wsBad = new WebSocket(`ws://127.0.0.1:${addr.port}/api/live`);
    await new Promise<void>((resolve, reject) => {
      wsBad.once('open', () => resolve());
      wsBad.once('error', reject);
    });
    wsBad.send(JSON.stringify({ type: 'setup', lang: 'ta-IN', auth_token: 'invalid-token' }));
    const wsErr = await new Promise<Record<string, unknown>>((resolve) => {
      wsBad.once('message', (d) => resolve(JSON.parse(d.toString())));
    });
    assert.equal(wsErr.code, 'UNAUTHORIZED');
    wsBad.close();
  } finally {
    await liveWss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // 7. IST day boundary: 23:59 IST vs 00:01 IST
  await log_general_ledger('rice', 1, 'kg', 60, 'cash', {
    pool,
    shop_id: TEST_SHOP_B,
    amount_paise: 6000,
    idempotency_key: 'ist-day1',
    created_at: new Date('2026-07-10T18:29:00.000Z'), // 23:59 IST on 2026-07-10
  });
  await log_general_ledger('sugar', 1, 'kg', 46, 'upi', {
    pool,
    shop_id: TEST_SHOP_B,
    amount_paise: 4550,
    idempotency_key: 'ist-day2',
    created_at: new Date('2026-07-10T18:31:00.000Z'), // 00:01 IST on 2026-07-11
  });
  const sumDay1 = await getSummary({
    pool,
    shop_id: TEST_SHOP_B,
    timezone: IST_TIMEZONE,
    dateRange: { dateIst: '2026-07-10' },
  });
  const sumDay2 = await getSummary({
    pool,
    shop_id: TEST_SHOP_B,
    timezone: IST_TIMEZONE,
    dateRange: { dateIst: '2026-07-11' },
  });
  assert.equal(sumDay1.today_total_sales_paise, 6000);
  assert.equal(sumDay2.today_total_sales_paise, 4550);
});

test('Acceptance 8: Gemini unavailable / no key fallback keeps typed entry working and /api/health/voice leaks zero secrets', async () => {
  const pool = createMemoryPool();
  await seedTestCatalog(pool, TEST_SHOP_A);
  configureLedgerService({ pool, shopId: TEST_SHOP_A, shopName: 'Fixture Shop', timezone: IST_TIMEZONE });

  const baseConfig = loadConfig();
  const noKeyConfig = {
    ...baseConfig,
    shopId: TEST_SHOP_A,
    geminiApiKey: '',
    databaseUrl: 'postgres://secretuser:supersecretpass@db.example.com:5432/shopdb',
  };
  const app = createApp({ pool, config: noKeyConfig, isReady: () => true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const url = `http://127.0.0.1:${addr.port}`;

  try {
    const healthRes = await fetch(`${url}/api/health/voice`);
    assert.equal(healthRes.status, 200);
    const healthText = await healthRes.text();
    assert.equal(healthText.includes('supersecretpass'), false);
    assert.equal(healthText.includes('secretuser'), false);
    const healthJson = JSON.parse(healthText) as {
      parse: { status: string };
      transcribe: { status: string };
      live: { status: string };
    };
    assert.equal(healthJson.parse.status, 'key not set');
    assert.equal(healthJson.transcribe.status, 'key not set');
    assert.equal(healthJson.live.status, 'key not set');

    // Typed entry still parses via rules fallback and quotes exact paise
    const parseRes = await fetch(`${url}/api/parse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'ஒண்ணே முக்கால் கிலோ சர்க்கரை கேஷ்' }),
    });
    assert.equal(parseRes.status, 200);
    const parsed = (await parseRes.json()) as {
      parser_mode: string;
      status: string;
      actions: Array<{ amount_paise: number }>;
    };
    assert.equal(parsed.parser_mode, 'rules');
    assert.equal(parsed.status, 'ready');
    assert.equal(parsed.actions[0].amount_paise, 7963);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
