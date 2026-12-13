import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {
  type LiveConnectParameters,
  type LiveServerMessage,
  type Session,
} from '@google/genai';
import { WebSocket } from 'ws';
import { createApp } from '../src/app.js';
import { DEFAULT_GEMINI_LIVE_MODEL, loadConfig } from '../src/config.js';
import { createMemoryPool } from '../src/db/memoryPool.js';
import { seedDemoDataOnce } from '../src/db/seed.js';
import { listCatalogItems, matchCatalogCandidates } from '../src/services/catalog.js';
import { configureLedgerService } from '../src/services/ledger.js';
import { attachLiveWebSocketServer } from '../src/services/live.js';
import { parseBrandCorrectionUtterance } from '../src/services/brandCorrection.js';

async function waitFor(pred: () => boolean, timeoutMs = 1500): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function createHarness(opts?: {
  quoteDraftFn?: Parameters<typeof attachLiveWebSocketServer>[1]['quoteDraftFn'];
}) {
  const config = {
    ...loadConfig(),
    geminiApiKey: 'test-live-key',
    geminiLiveModel: DEFAULT_GEMINI_LIVE_MODEL,
  };
  const pool = createMemoryPool();
  await seedDemoDataOnce(pool, config.shopTimezone);
  configureLedgerService({
    pool,
    shopName: config.shopName,
    timezone: config.shopTimezone,
  });

  let onmessage: ((msg: LiveServerMessage) => void) | undefined;
  const toolResponses: Array<{
    id?: string;
    name?: string;
    response?: Record<string, unknown>;
  }> = [];

  const mockSession = {
    sendRealtimeInput() {},
    sendToolResponse(resp: {
      functionResponses?: Array<{
        id?: string;
        name?: string;
        response?: Record<string, unknown>;
      }>;
    }) {
      for (const fr of resp.functionResponses ?? []) {
        toolResponses.push(fr);
      }
    },
    close() {},
  } as unknown as Session;

  const app = createApp({ pool, config, isReady: () => true });
  const server = http.createServer(app);
  const liveWss = attachLiveWebSocketServer(server, {
    pool,
    config,
    quoteDraftFn: opts?.quoteDraftFn,
    connectLiveFn: async (params: LiveConnectParameters) => {
      onmessage = params.callbacks?.onmessage;
      return mockSession;
    },
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Bind failed');

  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/api/live`);
  const messages: Array<Record<string, unknown>> = [];
  ws.on('message', (buf) => {
    messages.push(JSON.parse(buf.toString()) as Record<string, unknown>);
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.send(JSON.stringify({ type: 'setup', lang: 'ta-IN' }));
  await waitFor(() => messages.some((m) => m.type === 'ready'));
  assert.ok(onmessage);

  return {
    pool,
    ws,
    baseUrl,
    messages,
    toolResponses,
    emitToolCall(call: { id: string; name: string; args: Record<string, unknown> }) {
      onmessage!({
        toolCall: { functionCalls: [call] },
      } as unknown as LiveServerMessage);
    },
    async postJson<T>(path: string, body: Record<string, unknown>): Promise<{ status: number; data: T }> {
      const res = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = (await res.json()) as T;
      return { status: res.status, data };
    },
    async close() {
      ws.close();
      await liveWss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await pool.end().catch(() => {});
    },
  };
}

test('Req 1.1: add_items with unknown "millet bites" 2 packet surfaces visible pending row, prices to ₹40, stores 1 catalog item, and subsequent bill reuses stored price', async () => {
  const h = await createHarness();
  try {
    h.emitToolCall({
      id: 'u-1',
      name: 'add_items',
      args: {
        items: [
          {
            canonical_item: 'millet bites',
            spoken_alias: 'millet bites',
            quantity: 2,
            unit: 'packet',
          },
        ],
      },
    });
    await waitFor(
      () =>
        h.toolResponses.some((r) => r.id === 'u-1') &&
        h.messages.some((m) => m.type === 'action' && m.action === 'propose_new_product')
    );

    const pendingRowAction = h.messages.find(
      (m) => m.type === 'action' && m.action === 'propose_new_product'
    );
    assert.ok(pendingRowAction, 'Expected immediate propose_new_product visible draft row');
    assert.equal(pendingRowAction.price_unknown, true);
    assert.equal(pendingRowAction.quantity, 2);
    assert.equal(pendingRowAction.unit, 'packet');
    const pendingLineId = pendingRowAction.line_id as string;
    assert.ok(pendingLineId, 'Expected correlated line_id on pending row');

    // Shopkeeper replies "packet irubadhu rooba" -> set_product_price(20, packet)
    h.emitToolCall({
      id: 'u-2',
      name: 'set_product_price',
      args: { price_inr: 20, unit: 'packet' },
    });
    await waitFor(
      () =>
        h.toolResponses.some((r) => r.id === 'u-2') &&
        h.messages.some((m) => m.type === 'action' && m.action === 'product_learned')
    );

    const learned = h.messages.find((m) => m.type === 'action' && m.action === 'product_learned');
    assert.ok(learned, 'Expected product_learned action');
    assert.equal(learned.line_id, pendingLineId, 'product_learned must correlate by line_id');
    assert.equal(learned.for_bill_line, true);
    const lineItem = learned.item as {
      quantity: number;
      unit: string;
      amount_paise: number;
      catalog_item_id: number;
    };
    assert.equal(lineItem.quantity, 2);
    assert.equal(lineItem.unit, 'packet');
    assert.equal(lineItem.amount_paise, 4000);

    const catalog = await listCatalogItems(h.pool);
    const savedMatches = catalog.filter((c) => c.name_en.toLowerCase().includes('millet'));
    assert.equal(savedMatches.length, 1, 'Must store exactly 1 catalog item for millet bites');
    assert.equal(savedMatches[0].default_price_paise, 2000);

    // Subsequent bill reuses stored price without asking again
    h.emitToolCall({
      id: 'u-3',
      name: 'add_items',
      args: {
        items: [
          {
            canonical_item: 'millet bites',
            spoken_alias: 'millet bites',
            quantity: 3,
            unit: 'packet',
          },
        ],
      },
    });
    await waitFor(
      () =>
        h.toolResponses.some((r) => r.id === 'u-3') &&
        h.messages.some((m) => m.type === 'action' && m.action === 'add_items')
    );
    const nextAdd = h.messages.find((m) => m.type === 'action' && m.action === 'add_items');
    assert.ok(nextAdd, 'Expected direct add_items on subsequent bill');
    const items = nextAdd.items as Array<{ amount_paise: number; quantity: number; catalog_item_id: number }>;
    assert.equal(items.length, 1);
    assert.equal(items[0].quantity, 3);
    assert.equal(items[0].amount_paise, 6000);
    assert.equal(items[0].catalog_item_id, savedMatches[0].id);
  } finally {
    await h.close();
  }
});

test('Req 1.2: mixed utterance with 1 known + 2 distinct unknowns retains all 3 items and resolves both unknowns in order', async () => {
  const h = await createHarness();
  try {
    h.emitToolCall({
      id: 'm-1',
      name: 'add_items',
      args: {
        items: [
          { canonical_item: 'rice', spoken_alias: 'rice', quantity: 1, unit: 'kg' },
          { canonical_item: 'millet bites', spoken_alias: 'millet bites', quantity: 2, unit: 'packet' },
          { canonical_item: 'ragi cookies', spoken_alias: 'ragi cookies', quantity: 3, unit: 'packet' },
        ],
      },
    });
    await waitFor(
      () =>
        h.toolResponses.some((r) => r.id === 'm-1') &&
        h.messages.filter((m) => m.type === 'action' && m.action === 'propose_new_product').length >= 2
    );

    const proposed = h.messages.filter(
      (m) => m.type === 'action' && m.action === 'propose_new_product'
    );
    assert.equal(proposed.length, 2, 'Both unknown products must immediately appear as pending rows');

    h.emitToolCall({
      id: 'm-2',
      name: 'set_product_price',
      args: { price_inr: 20, unit: 'packet' },
    });
    await waitFor(
      () =>
        h.toolResponses.some((r) => r.id === 'm-2') &&
        h.messages.filter((m) => m.type === 'action' && m.action === 'product_learned').length >= 1
    );
    const resp2 = h.toolResponses.find((r) => r.id === 'm-2');
    assert.equal(resp2?.response?.ok, true);
    assert.ok(resp2?.response?.next_pending_product, 'Must advance to prompt 2nd unknown product');

    h.emitToolCall({
      id: 'm-3',
      name: 'set_product_price',
      args: { price_inr: 15, unit: 'packet' },
    });
    await waitFor(
      () =>
        h.toolResponses.some((r) => r.id === 'm-3') &&
        h.messages.filter((m) => m.type === 'action' && m.action === 'product_learned').length >= 2
    );
    const resp3 = h.toolResponses.find((r) => r.id === 'm-3');
    assert.equal(resp3?.response?.ok, true);

    const learnedActions = h.messages.filter(
      (m) => m.type === 'action' && m.action === 'product_learned'
    );
    assert.equal(learnedActions.length, 2);
    assert.equal((learnedActions[0].item as { amount_paise: number }).amount_paise, 4000);
    assert.equal((learnedActions[1].item as { amount_paise: number }).amount_paise, 4500);
  } finally {
    await h.close();
  }
});

test('Req 1.3: quote failure after catalog write keeps pending addition recoverable and retry succeeds without duplicating catalog item', async () => {
  let quoteCalls = 0;
  const h = await createHarness({
    quoteDraftFn: async (items, catalogItems) => {
      quoteCalls += 1;
      if (quoteCalls === 1) {
        throw new Error('Simulated transient quote failure');
      }
      const { quoteBillDraft } = await import('../src/services/pricing.js');
      return quoteBillDraft(items, catalogItems);
    },
  });
  try {
    h.emitToolCall({
      id: 'qf-1',
      name: 'add_items',
      args: {
        items: [
          {
            canonical_item: 'millet bites',
            spoken_alias: 'millet bites',
            quantity: 2,
            unit: 'packet',
          },
        ],
      },
    });
    await waitFor(() => h.toolResponses.some((r) => r.id === 'qf-1'));

    // First set_product_price writes catalog item, then quote fails -> pending item stays queued!
    h.emitToolCall({
      id: 'qf-2',
      name: 'set_product_price',
      args: { price_inr: 20, unit: 'packet' },
    });
    await waitFor(() => h.toolResponses.some((r) => r.id === 'qf-2'));
    const failedResp = h.toolResponses.find((r) => r.id === 'qf-2');
    assert.equal(failedResp?.response?.ok, false);
    assert.equal(failedResp?.response?.recoverable, true);

    // Retry set_product_price succeeds, quotes ₹40, and still has exactly 1 catalog item!
    h.emitToolCall({
      id: 'qf-3',
      name: 'set_product_price',
      args: { price_inr: 20, unit: 'packet' },
    });
    await waitFor(
      () =>
        h.toolResponses.some((r) => r.id === 'qf-3') &&
        h.messages.some((m) => m.type === 'action' && m.action === 'product_learned')
    );
    const okResp = h.toolResponses.find((r) => r.id === 'qf-3');
    assert.equal(okResp?.response?.ok, true);

    const learned = h.messages.filter((m) => m.type === 'action' && m.action === 'product_learned');
    assert.equal(learned.length, 1);
    assert.equal((learned[0].item as { amount_paise: number }).amount_paise, 4000);

    const catalog = await listCatalogItems(h.pool);
    assert.equal(
      catalog.filter((c) => c.name_en.toLowerCase().includes('millet')).length,
      1,
      'Retry must reuse existing catalog item without duplicating it'
    );
  } finally {
    await h.close();
  }
});

test('Req 1.4: catalog-only price edit outside billing must NOT create a cart row', async () => {
  const h = await createHarness();
  try {
    h.ws.send(
      JSON.stringify({
        type: 'ui_state',
        confirmationOpen: false,
        openItemsCount: 0,
        unpricedCount: 0,
        totalPaise: 0,
        openBillItems: [],
      })
    );
    await new Promise((r) => setTimeout(r, 30));

    h.emitToolCall({
      id: 'cat-only-1',
      name: 'set_product_price',
      args: {
        product_name: 'rice',
        price_inr: 72,
        unit: 'kg',
        is_correction: true,
      },
    });
    await waitFor(
      () =>
        h.toolResponses.some((r) => r.id === 'cat-only-1') &&
        h.messages.some((m) => m.type === 'action' && m.action === 'product_learned')
    );

    const learned = h.messages.find((m) => m.type === 'action' && m.action === 'product_learned');
    assert.ok(learned);
    assert.equal(learned.for_bill_line, false);
    assert.equal(learned.item ?? null, null);
  } finally {
    await h.close();
  }
});

test('Req 2.1: Brand correction parser & catalog keep generic noodles, Maggi Noodles, and YiPPee! Noodles distinct', async () => {
  // Explicit addition must NOT be parsed as replacement
  assert.equal(parseBrandCorrectionUtterance('Yippee noodles oru packet kooda add pannu'), null);
  assert.equal(parseBrandCorrectionUtterance('innoru packet maggi podu'), null);

  // Contextual brand specification
  const ctx = parseBrandCorrectionUtterance('Adhu Maggi noodles');
  assert.ok(ctx);
  assert.equal(ctx.isContextual, true);
  assert.equal(ctx.targetQuery.toLowerCase(), 'maggi noodles');

  // Explicit brand swap
  const swap = parseBrandCorrectionUtterance('Maggi illa, Yippee noodles-ku maathu');
  assert.ok(swap);
  assert.equal(swap.isContextual, false);
  assert.equal(swap.sourceQuery?.toLowerCase(), 'maggi');
  assert.equal(swap.targetQuery.toLowerCase(), 'yippee noodles');

  // Tamil script + speech spelling variants
  const taSwap = parseBrandCorrectionUtterance('அது மேகி நூடுல்ஸ்');
  assert.ok(taSwap);
  assert.equal(taSwap.isContextual, true);

  const pool = createMemoryPool();
  await seedDemoDataOnce(pool, 'Asia/Kolkata');
  const catalog = await listCatalogItems(pool);

  const genericMatch = matchCatalogCandidates('noodles', catalog);
  const maggieMatch = matchCatalogCandidates('Maggie noodles', catalog);
  const yuppieMatch = matchCatalogCandidates('Yuppie noodles', catalog);
  const tamilYippeeMatch = matchCatalogCandidates('யிப்பி நூடுல்ஸ்', catalog);

  assert.equal(genericMatch.tier, 'high');
  assert.equal(genericMatch.top?.item.name_en, 'noodles');
  assert.equal(maggieMatch.tier, 'high');
  assert.equal(maggieMatch.top?.item.name_en, 'Maggi Noodles');
  assert.equal(yuppieMatch.tier, 'high');
  assert.equal(yuppieMatch.top?.item.name_en, 'YiPPee! Noodles');
  assert.equal(tamilYippeeMatch.tier, 'high');
  assert.equal(tamilYippeeMatch.top?.item.name_en, 'YiPPee! Noodles');
  await pool.end();
});

test('Req 2.2: 3-turn noodles brand correction via Live replace_bill_item + ambiguous 2-row question + unknown brand fallback', async () => {
  const h = await createHarness();
  try {
    // Sync 1 open noodles row (qty 2 packet)
    h.ws.send(
      JSON.stringify({
        type: 'ui_state',
        confirmationOpen: false,
        openItemsCount: 1,
        openBillItems: [
          {
            line_id: 'line-noodles-1',
            canonical_item: 'noodles',
            name_ta: 'நூடுல்ஸ்',
            quantity: 2,
            unit: 'packet',
          },
        ],
      })
    );
    await new Promise((r) => setTimeout(r, 30));

    // Turn 2: "Adhu Maggi noodles" -> replaces line-noodles-1 with Maggi Noodles, qty=2, ₹28 (2800p)
    h.emitToolCall({
      id: 'rep-1',
      name: 'replace_bill_item',
      args: { replacement_item: 'Maggie noodles' },
    });
    await waitFor(
      () =>
        h.toolResponses.some((r) => r.id === 'rep-1') &&
        h.messages.some((m) => m.type === 'action' && m.action === 'replace_bill_item')
    );
    const rep1 = h.messages.find((m) => m.type === 'action' && m.action === 'replace_bill_item');
    assert.ok(rep1, 'Expected replace_bill_item action');
    assert.equal(rep1.target_line_id, 'line-noodles-1');
    const rep1Item = rep1.item as { canonical_item: string; quantity: number; unit: string; amount_paise: number };
    assert.equal(rep1Item.canonical_item, 'Maggi Noodles');
    assert.equal(rep1Item.quantity, 2);
    assert.equal(rep1Item.unit, 'packet');
    assert.equal(rep1Item.amount_paise, 2800);

    // Update ui_state to reflect Maggi Noodles on line-noodles-1
    h.ws.send(
      JSON.stringify({
        type: 'ui_state',
        confirmationOpen: false,
        openItemsCount: 1,
        openBillItems: [
          {
            line_id: 'line-noodles-1',
            canonical_item: 'Maggi Noodles',
            name_ta: 'மேகி நூடுல்ஸ்',
            quantity: 2,
            unit: 'packet',
          },
        ],
      })
    );
    await new Promise((r) => setTimeout(r, 80));

    // Turn 3: "Maggi illa, Yippee noodles-ku maathu" -> replaces line-noodles-1 with YiPPee! Noodles, qty=2, ₹30 (3000p)
    h.emitToolCall({
      id: 'rep-2',
      name: 'replace_bill_item',
      args: { target_item: 'Maggi', replacement_item: 'Yuppie noodles' },
    });
    await waitFor(
      () =>
        h.toolResponses.some((r) => r.id === 'rep-2') &&
        h.messages.filter((m) => m.type === 'action' && m.action === 'replace_bill_item').length >= 2
    );
    const repActions = h.messages.filter((m) => m.type === 'action' && m.action === 'replace_bill_item');
    assert.equal(repActions.length, 2);
    const rep2Item = repActions[1].item as { canonical_item: string; quantity: number; amount_paise: number };
    assert.equal(repActions[1].target_line_id, 'line-noodles-1');
    assert.equal(rep2Item.canonical_item, 'YiPPee! Noodles');
    assert.equal(rep2Item.quantity, 2);
    assert.equal(rep2Item.amount_paise, 3000);

    // Ambiguous case: 2 qualifying noodle rows -> must emit clarify_line_replacement and mutate 0 rows
    h.ws.send(
      JSON.stringify({
        type: 'ui_state',
        confirmationOpen: false,
        openItemsCount: 2,
        openBillItems: [
          { line_id: 'line-a', canonical_item: 'Maggi Noodles', name_ta: 'மேகி நூடுல்ஸ்', quantity: 2, unit: 'packet' },
          { line_id: 'line-b', canonical_item: 'YiPPee! Noodles', name_ta: 'யிப்பி நூடுல்ஸ்', quantity: 1, unit: 'packet' },
        ],
      })
    );
    await new Promise((r) => setTimeout(r, 80));

    h.emitToolCall({
      id: 'rep-amb',
      name: 'replace_bill_item',
      args: { target_item: 'noodles', replacement_item: 'Top Ramen noodles' },
    });
    await waitFor(
      () =>
        h.toolResponses.some((r) => r.id === 'rep-amb') &&
        h.messages.some((m) => m.type === 'action' && m.action === 'clarify_line_replacement')
    );
    const ambAction = h.messages.find(
      (m) => m.type === 'action' && m.action === 'clarify_line_replacement'
    );
    assert.ok(ambAction, 'Expected clarify_line_replacement when 2 noodle rows qualify');
    assert.ok(
      String(ambAction.question_ta || '').includes('எந்த வரியை மாற்ற வேண்டும்?'),
      `Expected Tamil disambiguation question, got: ${String(ambAction.question_ta)}`
    );
    assert.equal(
      h.messages.filter((m) => m.type === 'action' && m.action === 'replace_bill_item').length,
      2,
      'Must NOT mutate any row when ambiguous'
    );

    // Unknown brand SKU on unambiguous line -> marks price_unknown=true and queues for set_product_price
    h.emitToolCall({
      id: 'rep-unk',
      name: 'replace_bill_item',
      args: { target_line_id: 'line-a', replacement_item: 'Koka Noodles' },
    });
    await waitFor(
      () =>
        h.toolResponses.some((r) => r.id === 'rep-unk') &&
        h.messages.filter((m) => m.type === 'action' && m.action === 'replace_bill_item').length >= 3
    );
    const repUnk = h.messages.filter((m) => m.type === 'action' && m.action === 'replace_bill_item')[2];
    assert.ok(repUnk);
    assert.equal(repUnk.target_line_id, 'line-a');
    assert.equal((repUnk.item as { price_unknown: boolean }).price_unknown, true);
  } finally {
    await h.close();
  }
});

test('Req 2.3: POST /api/parse fallback supports 3-turn brand swap, explicit addition, and ambiguous clarification', async () => {
  const h = await createHarness();
  try {
    // Turn 1: Noodles rendu packet (no payment mode yet -> returns item in draft while asking payment mode)
    const t1 = await h.postJson<{
      status: string;
      actions?: Array<{ items: Array<{ item: string; qty: number }> }>;
      pending?: { reason: string; draft: { items: Array<{ item: string; qty: number }> } };
    }>('/api/parse', { text: 'Noodles rendu packet' });
    assert.equal(t1.status, 200);
    const t1Items =
      t1.data.status === 'ready'
        ? t1.data.actions?.[0]?.items ?? []
        : t1.data.pending?.draft?.items ?? [];
    assert.equal(t1Items.length, 1);
    assert.equal(t1Items[0].item, 'noodles');
    assert.equal(t1Items[0].qty, 2);

    // Turn 2: Adhu Maggi noodles -> status: replace_item preserving line_id & qty=2
    const t2 = await h.postJson<{
      status: string;
      replacement: { target_line_id: string; item: { canonical_item: string; quantity: number; amount_paise: number } };
    }>('/api/parse', {
      text: 'Adhu Maggi noodles',
      context: {
        open_bill_lines: [
          { line_id: 'r-1', item: 'noodles', tamil_label: 'நூடுல்ஸ்', qty: 2, unit: 'packet' },
        ],
      },
    });
    assert.equal(t2.status, 200);
    assert.equal(t2.data.status, 'replace_item');
    assert.equal(t2.data.replacement.target_line_id, 'r-1');
    assert.equal(t2.data.replacement.item.canonical_item, 'Maggi Noodles');
    assert.equal(t2.data.replacement.item.quantity, 2);
    assert.equal(t2.data.replacement.item.amount_paise, 2800);

    // Turn 3: Maggi illa, Yippee noodles-ku maathu -> replaces r-1 with YiPPee! Noodles qty=2 ₹30
    const t3 = await h.postJson<{
      status: string;
      replacement: { target_line_id: string; item: { canonical_item: string; quantity: number; amount_paise: number } };
    }>('/api/parse', {
      text: 'Maggi illa, Yippee noodles-ku maathu',
      context: {
        open_bill_lines: [
          { line_id: 'r-1', item: 'Maggi Noodles', tamil_label: 'மேகி நூடுல்ஸ்', qty: 2, unit: 'packet' },
        ],
      },
    });
    assert.equal(t3.status, 200);
    assert.equal(t3.data.status, 'replace_item');
    assert.equal(t3.data.replacement.target_line_id, 'r-1');
    assert.equal(t3.data.replacement.item.canonical_item, 'YiPPee! Noodles');
    assert.equal(t3.data.replacement.item.quantity, 2);
    assert.equal(t3.data.replacement.item.amount_paise, 3000);

    // Turn 4: Explicit addition "Yippee noodles oru packet kooda add pannu" -> NOT replace_item!
    const t4 = await h.postJson<{
      status: string;
      actions?: Array<{ items: Array<{ item: string; qty: number }> }>;
      pending?: { reason: string; draft: { items: Array<{ item: string; qty: number }> } };
    }>('/api/parse', {
      text: 'Yippee noodles oru packet kooda add pannu',
      context: {
        open_bill_lines: [
          { line_id: 'r-1', item: 'YiPPee! Noodles', tamil_label: 'யிப்பி நூடுல்ஸ்', qty: 2, unit: 'packet' },
        ],
      },
    });
    assert.equal(t4.status, 200);
    assert.notEqual(t4.data.status, 'replace_item', 'Explicit addition must NOT become replace_item');
    const t4Items =
      t4.data.status === 'ready'
        ? t4.data.actions?.[0]?.items ?? []
        : t4.data.pending?.draft?.items ?? [];
    assert.equal(t4Items.length, 1);
    assert.equal(t4Items[0].item, 'YiPPee! Noodles');
    assert.equal(t4Items[0].qty, 1);

    // Ambiguous 2 noodle rows -> needs_clarification with short Tamil question
    const t5 = await h.postJson<{
      status: string;
      pending: { reason: string; question_ta: string; quick_replies: Array<{ value: string }> };
    }>('/api/parse', {
      text: 'Noodles illa, Maggi noodles-ku maathu',
      context: {
        open_bill_lines: [
          { line_id: 'r-1', item: 'noodles', tamil_label: 'நூடுல்ஸ்', qty: 2, unit: 'packet' },
          { line_id: 'r-2', item: 'YiPPee! Noodles', tamil_label: 'யிப்பி நூடுல்ஸ்', qty: 1, unit: 'packet' },
        ],
      },
    });
    assert.equal(t5.status, 200);
    assert.equal(t5.data.status, 'needs_clarification');
    assert.equal(t5.data.pending.reason, 'disambiguate_line_replacement');
    assert.ok(
      t5.data.pending.question_ta.includes('எந்த வரியை மாற்ற வேண்டும்?'),
      `Expected Tamil disambiguation question, got: ${t5.data.pending.question_ta}`
    );

    // Answering the line choice quick reply resolves the chosen row cleanly
    const t6 = await h.postJson<{
      status: string;
      replacement: { target_line_id: string; item: { canonical_item: string; quantity: number } };
    }>('/api/parse', {
      text: 'replace_line:r-1',
      context: {
        pending: t5.data.pending,
        open_bill_lines: [
          { line_id: 'r-1', item: 'noodles', tamil_label: 'நூடுல்ஸ்', qty: 2, unit: 'packet' },
          { line_id: 'r-2', item: 'YiPPee! Noodles', tamil_label: 'யிப்பி நூடுல்ஸ்', qty: 1, unit: 'packet' },
        ],
      },
    });
    assert.equal(t6.status, 200);
    assert.equal(t6.data.status, 'replace_item');
    assert.equal(t6.data.replacement.target_line_id, 'r-1');
    assert.equal(t6.data.replacement.item.canonical_item, 'Maggi Noodles');
    assert.equal(t6.data.replacement.item.quantity, 2);
  } finally {
    await h.close();
  }
});
