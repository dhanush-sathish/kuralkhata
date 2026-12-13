import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createMemoryPool } from '../src/db/memoryPool.js';
import { createCatalogItemWithAlias, listCatalogItems } from '../src/services/catalog.js';
import { configureLedgerService, log_customer_khata } from '../src/services/ledger.js';
import {
  matchSpokenApproval,
  matchSpokenPaymentMode,
  resolveSpokenPayment,
} from '../src/services/tamilSpeech.js';

interface FixtureTurn {
  turn: number;
  speaker: 'customer' | 'shopkeeper';
  text: string;
  tool_call: {
    name: string;
    args: Record<string, unknown>;
  } | null;
}

interface FixtureConversation {
  conversation_id: string;
  dialect: string;
  scenario: string;
  turns: FixtureTurn[];
  final_bill_summary: {
    items: Array<{ item: string; qty: number; unit: string }>;
    customer: string | null;
    paid_upi: number;
    khata_due: number;
  };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.resolve(
  __dirname,
  '../../public/assets/aistudio/tamilnadu_maligai_multiturn_150_7de77770.txt'
);

function loadFixtureConversation(conversationId: string): FixtureConversation {
  const raw = fs.readFileSync(FIXTURE_PATH, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parsed = JSON.parse(trimmed) as FixtureConversation;
    if (parsed.conversation_id === conversationId) {
      return parsed;
    }
  }
  throw new Error(`Fixture conversation ${conversationId} not found in ${FIXTURE_PATH}`);
}

async function createIsolatedApiServer() {
  const baseConfig = loadConfig();
  const config = {
    ...baseConfig,
    geminiApiKey: '',
    shopAuthEnabled: false,
  };
  const pool = createMemoryPool();
  configureLedgerService({
    pool,
    shopName: 'Isolated Replay Fixture Store',
    timezone: config.shopTimezone,
  });

  const app = createApp({
    pool,
    config,
    isReady: () => true,
    storageMode: 'volatile_demo',
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  async function reqJson<T>(method: string, route: string, body?: unknown): Promise<{ status: number; data: T }> {
    const res = await fetch(`${baseUrl}${route}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json()) as T;
    return { status: res.status, data };
  }

  return {
    pool,
    baseUrl,
    reqJson,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('API matchSpokenApproval and resolveSpokenPayment enforce negation, standalone affirmative, and split safety', () => {
  assert.equal(matchSpokenApproval('save panna vendaam'), 'reject');
  assert.equal(matchSpokenApproval('seri aana quantity maathu'), 'reject');
  assert.equal(matchSpokenApproval('sari arai kilo vendam'), 'reject');
  assert.equal(matchSpokenApproval('aam, seminga'), 'approve');

  assert.equal(matchSpokenPaymentMode('GPay illa, cash', false), 'cash');
  assert.equal(matchSpokenPaymentMode('Cash illa, GPay', false), 'upi');
  assert.equal(matchSpokenPaymentMode('100 GPay, meedhi kadan', true), null);
  assert.equal(matchSpokenPaymentMode('50 cash, 100 GPay', false), null);

  const split = resolveSpokenPayment('50 cash, 100 GPay', {
    allowCredit: false,
    billTotalPaise: 15000,
    openingBalancePaise: 0,
    hasCustomer: false,
  });
  assert.equal(split.kind, 'split_unsupported');
  if (split.kind === 'split_unsupported') {
    assert.equal(split.paidCashPaise, 5000);
    assert.equal(split.paidUpiPaise, 10000);
    assert.equal(split.remainingDuePaise, 0);
  }
});

test('CONV_010 replay fixture (isolated store): order -> quantity edits -> zero premature ledger writes -> explicit confirm commits once', async () => {
  const conv = loadFixtureConversation('CONV_010');
  const harness = await createIsolatedApiServer();

  try {
    // Seed isolated fixture catalog ONLY in this test store (never touching production seed)
    await createCatalogItemWithAlias(harness.pool, {
      name_en: 'Urad Dal',
      name_ta: 'உளுத்தம் பருப்பு',
      unit: 'kg',
      default_price_paise: 14000,
      shop_id: 'sri-murugan-maligai',
    });
    await createCatalogItemWithAlias(harness.pool, {
      name_en: 'Fenugreek Seeds',
      name_ta: 'வெந்தயம்',
      unit: 'kg',
      default_price_paise: 12000,
      shop_id: 'sri-murugan-maligai',
    });
    await createCatalogItemWithAlias(harness.pool, {
      name_en: 'Idli Rice',
      name_ta: 'இட்லி அரிசி',
      unit: 'kg',
      default_price_paise: 4400,
      shop_id: 'sri-murugan-maligai',
    });

    const draftItems = new Map<string, { item: string; qty: number; unit: string }>();

    // Replay all 5 turns from CONV_010: customer order, shopkeeper reply, edits, shopkeeper reply, payment statement
    for (const turn of conv.turns) {
      if (turn.tool_call?.name === 'add_or_modify_items') {
        const items = (turn.tool_call.args.items ?? []) as Array<{
          item: string;
          qty: number;
          unit: string;
          action: 'add' | 'update';
        }>;
        for (const it of items) {
          draftItems.set(it.item, { item: it.item, qty: it.qty, unit: it.unit });
        }
      }
      // After EVERY spoken turn (including shopkeeper reply & customer "Saringa, 192 anuppiyaachu"),
      // ZERO ledger entries may exist without explicit confirmation!
      const entriesRes = await harness.reqJson<{ entries: unknown[] }>('GET', '/api/entries');
      assert.equal(
        entriesRes.data.entries.length,
        0,
        `turn ${turn.turn} (${turn.speaker}) must NOT write to the ledger before explicit confirmation`
      );
    }

    // Verify final edited cart matches CONV_010 final_bill_summary exactly
    const finalItems = Array.from(draftItems.values());
    assert.deepEqual(finalItems, conv.final_bill_summary.items);

    // Server quote check: 0.5*140 + 0.1*120 + 2.5*44 = 70 + 12 + 110 = ₹192 (19200 paise)
    const draftRes = await harness.reqJson<{
      draft: { id: string; version: number; total_paise: number; payment_mode: string };
    }>('POST', '/api/drafts', {
      intent: 'general_sale',
      items: finalItems,
      payment_mode: 'upi',
    });
    assert.equal(draftRes.status, 201);
    assert.equal(draftRes.data.draft.total_paise, 19200);
    assert.equal(draftRes.data.draft.payment_mode, 'upi');

    // Still ZERO ledger entries while review sheet is open!
    const beforeCommit = await harness.reqJson<{ entries: unknown[] }>('GET', '/api/entries');
    assert.equal(beforeCommit.data.entries.length, 0);

    // Explicit single confirmation commits once; replay with same operation_id returns original receipt
    const opId = 'conv010-confirm-op-1';
    const commit1 = await harness.reqJson<{ ok: boolean; entry: { id: number; amount_paise: number } }>(
      'POST',
      `/api/drafts/${draftRes.data.draft.id}/commit`,
      { version: draftRes.data.draft.version, operation_id: opId }
    );
    assert.equal(commit1.status, 200);
    assert.equal(commit1.data.ok, true);
    assert.equal(commit1.data.entry.amount_paise, 19200);

    const commitReplay = await harness.reqJson<{ ok: boolean; idempotent_replay?: boolean; entry: { id: number } }>(
      'POST',
      `/api/drafts/${draftRes.data.draft.id}/commit`,
      { version: draftRes.data.draft.version, operation_id: opId }
    );
    assert.equal(commitReplay.status, 200);
    assert.equal(commitReplay.data.entry.id, commit1.data.entry.id);

    const afterCommit = await harness.reqJson<{ entries: unknown[] }>('GET', '/api/entries');
    assert.equal(afterCommit.data.entries.length, 1);
  } finally {
    await harness.close();
  }
});

test('CONV_002 replay fixture (isolated store): partial UPI + old balance counted ONCE -> blocks single-entry split -> confirmed two-step settlement reaches ₹280 (28000 paise)', async () => {
  const conv = loadFixtureConversation('CONV_002');
  const harness = await createIsolatedApiServer();

  try {
    // Seed isolated fixture catalog prices ONLY in this isolated store
    await createCatalogItemWithAlias(harness.pool, {
      name_en: 'Ponni Rice',
      name_ta: 'பொன்னி அரிசி',
      unit: 'kg',
      default_price_paise: 7000,
      shop_id: 'sri-murugan-maligai',
    });
    await createCatalogItemWithAlias(harness.pool, {
      name_en: 'Toor Dal',
      name_ta: 'துவரம் பருப்பு',
      unit: 'kg',
      default_price_paise: 12000,
      shop_id: 'sri-murugan-maligai',
    });

    // Confirm catalog contains ONLY our 2 isolated fixture items
    const catalog = await listCatalogItems(harness.pool, 'sri-murugan-maligai');
    assert.equal(catalog.length, 2);

    // Seed Kavitha (Palladam Road) and her opening balance of ₹180 (18000 paise) via authoritative ledger entry
    const custInsert = await harness.pool.query(
      `INSERT INTO customers (shop_id, name, name_ta, aliases, phone, area, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [
        'sri-murugan-maligai',
        'Kavitha',
        'கவிதா',
        ['Kavitha (Palladam Road)', 'Palladam Road Kavitha', 'கவிதா'],
        '9842200002',
        'Palladam Road',
        'CONV_002 fixture customer',
      ]
    );
    const kavithaId = Number(custInsert.rows[0].id);

    // Seed prior opening balance (18000 paise / ₹180) via authoritative khata credit entry
    await log_customer_khata(kavithaId, [], 180, 'credit', {
      pool: harness.pool,
      shop_id: 'sri-murugan-maligai',
      amount_paise: 18000,
      idempotency_key: 'conv002-seed-opening',
      notes: 'Opening balance for CONV_002 fixture',
    });

    const seededCustRes = await harness.reqJson<{ customers: Array<{ id: number; balance_paise: number }> }>(
      'GET',
      '/api/customers'
    );
    const openingBalancePaise =
      seededCustRes.data.customers.find((c) => c.id === kavithaId)?.balance_paise ?? 0;
    assert.equal(openingBalancePaise, 18000);
    const baselineEntryCount = (
      await harness.reqJson<{ entries: unknown[] }>('GET', '/api/entries')
    ).data.entries.length;
    assert.equal(baselineEntryCount, 1);

    // Replay turns 1..6: verify ZERO premature writes across all customer & shopkeeper turns
    const turn3 = conv.turns.find((t) => t.turn === 3)!;
    const turn5 = conv.turns.find((t) => t.turn === 5)!;
    const orderedItems = (turn3.tool_call!.args.items as Array<{ item: string; qty: number; unit: string }>).map(
      ({ item, qty, unit }) => ({ item, qty, unit })
    );

    // Server quote for today's bill: 2kg Ponni Rice (₹140) + 0.5kg Toor Dal (₹60) = ₹200 (20000 paise)
    const quoteRes = await harness.reqJson<{ total_paise: number }>('POST', '/api/drafts/quote', {
      items: orderedItems,
    });
    assert.equal(quoteRes.status, 200);
    assert.equal(quoteRes.data.total_paise, 20000);

    // Turn 5 spoken payment ("100 GPay panniten. Meedhi en kanakkula vechikonga.") MUST resolve as split_unsupported
    const paymentRes = resolveSpokenPayment(turn5.text, {
      allowCredit: true,
      billTotalPaise: quoteRes.data.total_paise,
      openingBalancePaise,
      hasCustomer: true,
    });
    assert.equal(paymentRes.kind, 'split_unsupported');
    if (paymentRes.kind === 'split_unsupported') {
      assert.equal(paymentRes.billTotalPaise, 20000);
      assert.equal(paymentRes.openingBalancePaise, 18000, 'opening balance must be counted ONCE');
      assert.equal(paymentRes.totalPayablePaise, 38000);
      assert.equal(paymentRes.paidUpiPaise, 10000);
      assert.equal(paymentRes.paidCashPaise, 0);
      assert.equal(paymentRes.remainingDuePaise, 28000);
      assert.equal(paymentRes.missingCustomer, false);
    }

    // Still ZERO new ledger entries and opening balance unchanged after all 6 spoken turns!
    const preEntries = await harness.reqJson<{ entries: unknown[] }>('GET', '/api/entries');
    assert.equal(preEntries.data.entries.length, baselineEntryCount);
    const preCust = await harness.reqJson<{ customers: Array<{ id: number; balance_paise: number }> }>(
      'GET',
      '/api/customers'
    );
    assert.equal(preCust.data.customers.find((c) => c.id === kavithaId)?.balance_paise, 18000);

    // Now settle via the supported confirmed two-step contract:
    // Step 1: Confirmed credit bill for today's ₹200 (20000 paise)
    const billDraft = await harness.reqJson<{ draft: { id: string; version: number; total_paise: number } }>(
      'POST',
      '/api/drafts',
      {
        intent: 'khata_credit',
        items: orderedItems,
        payment_mode: 'credit',
        customer_id: kavithaId,
      }
    );
    assert.equal(billDraft.status, 201);
    assert.equal(billDraft.data.draft.total_paise, 20000);

    const billCommit = await harness.reqJson<{ ok: boolean; balance_paise?: number }>(
      'POST',
      `/api/drafts/${billDraft.data.draft.id}/commit`,
      { version: billDraft.data.draft.version, operation_id: 'conv002-bill-1' }
    );
    assert.equal(billCommit.status, 200);
    assert.equal(billCommit.data.ok, true);
    assert.equal(billCommit.data.balance_paise, 38000, 'opening ₹180 + bill ₹200 = ₹380');

    // Step 2: Confirmed UPI repayment of ₹100 (10000 paise)
    const repayDraft = await harness.reqJson<{ draft: { id: string; version: number; total_paise: number } }>(
      'POST',
      '/api/drafts',
      {
        intent: 'khata_repayment',
        items: [{ item: 'repayment', qty: 1, unit: 'unit' }],
        payment_mode: 'upi',
        customer_id: kavithaId,
        amount_paise: 10000,
      }
    );
    assert.equal(repayDraft.status, 201);
    assert.equal(repayDraft.data.draft.total_paise, 10000);

    const repayCommit = await harness.reqJson<{ ok: boolean; balance_paise?: number }>(
      'POST',
      `/api/drafts/${repayDraft.data.draft.id}/commit`,
      { version: repayDraft.data.draft.version, operation_id: 'conv002-repay-1' }
    );
    assert.equal(repayCommit.status, 200);
    assert.equal(repayCommit.data.ok, true);
    assert.equal(
      repayCommit.data.balance_paise,
      28000,
      'closing balance must be exactly ₹280 (28000 paise) with opening balance counted once'
    );

    // Re-read customer record from API to verify authoritative persisted balance
    const postCust = await harness.reqJson<{ customers: Array<{ id: number; balance_paise: number }> }>(
      'GET',
      '/api/customers'
    );
    assert.equal(postCust.data.customers.find((c) => c.id === kavithaId)?.balance_paise, 28000);
  } finally {
    await harness.close();
  }
});
