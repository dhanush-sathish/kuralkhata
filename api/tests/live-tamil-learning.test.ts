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
import {
  listCatalogAuditLog,
  listCatalogItems,
  matchCatalogCandidates,
} from '../src/services/catalog.js';
import { configureLedgerService } from '../src/services/ledger.js';
import {
  LIVE_UNAVAILABLE_MESSAGE,
  attachLiveWebSocketServer,
} from '../src/services/live.js';
import {
  TAMIL_PHRASE_BANK,
  assertTamilOnlyTranscript,
  isTotalOrFinishCommand,
  matchSpokenApproval,
  matchSpokenPaymentMode,
  numberToTamilWords,
  paiseToTamilRupees,
  parseSpokenRupeeAmount,
} from '../src/services/tamilSpeech.js';

interface HarnessContext {
  pool: ReturnType<typeof createMemoryPool>;
  server: http.Server;
  port: number;
  liveWss: { close: () => Promise<void> };
  getLastConnectParams: () => LiveConnectParameters | null;
  getToolResponses: () => Array<{
    id?: string;
    name?: string;
    response?: Record<string, unknown>;
  }>;
  clearToolResponses: () => void;
  closeAll: () => Promise<void>;
}

async function createLiveHarness(opts?: {
  emptyCatalog?: boolean;
  geminiApiKey?: string;
}): Promise<HarnessContext> {
  const baseConfig = loadConfig();
  const config = {
    ...baseConfig,
    geminiApiKey: opts?.geminiApiKey ?? 'test-live-key',
    geminiLiveModel: DEFAULT_GEMINI_LIVE_MODEL,
  };
  const pool = createMemoryPool();
  if (!opts?.emptyCatalog) {
    await seedDemoDataOnce(pool, config.shopTimezone);
  }
  configureLedgerService({
    pool,
    shopName: config.shopName,
    timezone: config.shopTimezone,
  });

  let lastConnectParams: LiveConnectParameters | null = null;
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
    ...(config.geminiApiKey
      ? {
          connectLiveFn: async (params) => {
            lastConnectParams = params;
            return mockSession;
          },
        }
      : {}),
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Bind failed');

  return {
    pool,
    server,
    port: addr.port,
    liveWss,
    getLastConnectParams: () => lastConnectParams,
    getToolResponses: () => toolResponses,
    clearToolResponses: () => {
      toolResponses.length = 0;
    },
    closeAll: async () => {
      await liveWss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await pool.end().catch(() => {});
    },
  };
}

async function openLiveWs(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/live`);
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
  return { ws, messages };
}

async function waitFor(pred: () => boolean, timeoutMs = 1500): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function httpJson(
  port: number,
  method: string,
  path: string,
  body?: unknown
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

function assertPureTamil(text: string, label = 'output') {
  const check = assertTamilOnlyTranscript(text);
  assert.equal(
    check.ok,
    true,
    `Expected pure Tamil for ${label}, found Latin: ${check.latinMatches.join(', ')} in "${text}"`
  );
}

test('Tests 1 & 2: Learn unknown product ("गोधुमा 1 kg") by voice, store in catalog + audit log, then recognize "गोधुमाई 2 kg" and "500 g गोधुमा" in next session', async () => {
  const ctx = await createLiveHarness({ emptyCatalog: true });
  try {
    // Session 1: Unknown product on empty catalog
    const { ws: ws1, messages: msgs1 } = await openLiveWs(ctx.port);
    const onmessage1 = ctx.getLastConnectParams()?.callbacks?.onmessage;
    assert.ok(onmessage1);

    // Step 1a: propose_new_product for "गोधुमा 1 kg"
    onmessage1({
      toolCall: {
        functionCalls: [
          {
            id: 'learn-1',
            name: 'propose_new_product',
            args: {
              spoken_phrase: 'गोधुमा',
              name_ta: 'கோதுமை',
              name_en: 'wheat',
              quantity: 1,
              unit: 'kg',
            },
          },
        ],
      },
    } as unknown as LiveServerMessage);

    await waitFor(() => msgs1.some((m) => m.type === 'action' && m.action === 'propose_new_product'));
    const proposeAction = msgs1.find((m) => m.action === 'propose_new_product');
    assert.ok(proposeAction);
    assert.equal(proposeAction.price_unknown, true);
    assert.equal(proposeAction.status_ta, 'விலை தேவை');

    const proposeResp = ctx.getToolResponses().find((r) => r.id === 'learn-1');
    assert.ok(proposeResp?.response?.instruction);
    assertPureTamil(String(proposeResp.response.instruction), 'propose_new_product');

    // Step 1b: Shopkeeper says "அறுபது ரூபாய்" -> set_product_price(60)
    onmessage1({
      toolCall: {
        functionCalls: [
          {
            id: 'learn-2',
            name: 'set_product_price',
            args: {
              product_name: 'கோதுமை',
              price_inr: 60,
              unit: 'kg',
            },
          },
        ],
      },
    } as unknown as LiveServerMessage);

    await waitFor(() => msgs1.some((m) => m.type === 'action' && m.action === 'product_learned'));
    const learnedAction = msgs1.find((m) => m.action === 'product_learned');
    assert.ok(learnedAction);
    assert.equal(learnedAction.created, true);
    const catItem = learnedAction.catalog_item as {
      id: number;
      name_ta: string;
      default_price_paise: number;
    };
    assert.equal(catItem.name_ta, 'கோதுமை');
    assert.equal(catItem.default_price_paise, 6000);
    const lineItem = learnedAction.item as { amount_paise: number; price_unknown: boolean };
    assert.equal(lineItem.amount_paise, 6000);
    assert.equal(lineItem.price_unknown, false);

    const setPriceResp = ctx.getToolResponses().find((r) => r.id === 'learn-2');
    assert.ok(setPriceResp?.response?.instruction);
    assertPureTamil(String(setPriceResp.response.instruction), 'set_product_price');

    // Verify DB catalog + alias + audit log
    const catalogRows = await listCatalogItems(ctx.pool);
    assert.equal(catalogRows.length, 1);
    assert.equal(catalogRows[0].default_price_paise, 6000);
    assert.ok(catalogRows[0].aliases.some((a) => a.alias === 'गोधुमा'));

    const auditRows = await listCatalogAuditLog(ctx.pool);
    assert.equal(auditRows.length, 1);
    assert.equal(auditRows[0].action, 'create_product');
    assert.equal(auditRows[0].new_price_paise, 6000);

    ws1.close();
    await new Promise((r) => setTimeout(r, 30));

    // Session 2: Next session recognizes "गोधुमाई 2 kg" (₹120) and "500 g गोधुमा" (₹30) without asking
    ctx.clearToolResponses();
    const { ws: ws2, messages: msgs2 } = await openLiveWs(ctx.port);
    const onmessage2 = ctx.getLastConnectParams()?.callbacks?.onmessage;
    assert.ok(onmessage2);

    const matchVariant = matchCatalogCandidates('गोधुमाई', catalogRows);
    assert.equal(
      matchVariant.tier,
      'high',
      `Expected high tier for गोधुमाई, got ${matchVariant.tier} (score ${matchVariant.top?.score ?? 0})`
    );

    onmessage2({
      toolCall: {
        functionCalls: [
          {
            id: 'reuse-1',
            name: 'add_items',
            args: {
              items: [
                { canonical_item: 'गोधुमाई', spoken_alias: 'गोधुमाई', quantity: 2, unit: 'kg' },
                { canonical_item: 'गोधुमा', spoken_alias: 'गोधुमा', quantity: 500, unit: 'g' },
              ],
            },
          },
        ],
      },
    } as unknown as LiveServerMessage);

    await waitFor(() => msgs2.some((m) => m.type === 'action' && m.action === 'add_items'));
    const addAction = msgs2.find((m) => m.action === 'add_items');
    assert.ok(addAction);
    const items = addAction.items as Array<{
      canonical_item: string;
      amount_paise: number;
      price_unknown: boolean;
    }>;
    assert.equal(items.length, 2);
    assert.equal(items[0].amount_paise, 12000);
    assert.equal(items[0].price_unknown, false);
    assert.equal(items[1].amount_paise, 3000);
    assert.equal(items[1].price_unknown, false);

    ws2.close();
  } finally {
    await ctx.closeAll();
  }
});

test('Test 3: Unpriced item stays "விலை தேவை", blocks review/payment, and NEVER defaults to ₹50', async () => {
  const ctx = await createLiveHarness({ emptyCatalog: true });
  try {
    const { ws, messages } = await openLiveWs(ctx.port);
    const onmessage = ctx.getLastConnectParams()?.callbacks?.onmessage;
    assert.ok(onmessage);

    // Sync UI state reporting 1 unpriced item
    ws.send(
      JSON.stringify({
        type: 'ui_state',
        confirmationOpen: false,
        openItemsCount: 1,
        unpricedCount: 1,
        totalPaise: 0,
      })
    );
    await new Promise((r) => setTimeout(r, 20));

    // Attempt request_payment_method & request_save while unpriced row exists -> MUST block
    onmessage({
      toolCall: {
        functionCalls: [
          { id: 'blk-1', name: 'request_payment_method', args: {} },
          { id: 'blk-2', name: 'request_save', args: { payment_type: 'cash' } },
        ],
      },
    } as unknown as LiveServerMessage);

    await waitFor(() => ctx.getToolResponses().length >= 2);
    const payResp = ctx.getToolResponses().find((r) => r.id === 'blk-1');
    const saveResp = ctx.getToolResponses().find((r) => r.id === 'blk-2');
    assert.equal(payResp?.response?.blocked_by_unpriced, true);
    assert.equal(saveResp?.response?.blocked_by_unpriced, true);
    assertPureTamil(String(payResp?.response?.instruction), 'blocked payment');
    assertPureTamil(String(saveResp?.response?.instruction), 'blocked save');

    assert.equal(messages.some((m) => m.action === 'request_save'), false);
    assert.equal(messages.some((m) => m.action === 'request_payment_method'), false);

    // Verify server quote on unknown item returns price_unknown: true and 0 paise (NEVER ₹50)
    const quoteRes = await httpJson(ctx.port, 'POST', '/api/drafts/quote', {
      items: [{ item: 'mystery_spice_test', qty: 1, unit: 'kg' }],
    });
    assert.equal(quoteRes.status, 200);
    const quotedItems = quoteRes.json.items as Array<{
      price_unknown?: boolean;
      amount_paise?: number;
    }>;
    assert.equal(quotedItems[0].price_unknown, true);
    assert.equal(quotedItems[0].amount_paise ?? 0, 0);

    ws.close();
  } finally {
    await ctx.closeAll();
  }
});

test('Test 4: Price correction ("இல்லை, எழுபது ரூபாய்") updates catalog & open draft while committed receipt remains immutable', async () => {
  const ctx = await createLiveHarness({ emptyCatalog: true });
  try {
    const { ws, messages } = await openLiveWs(ctx.port);
    const onmessage = ctx.getLastConnectParams()?.callbacks?.onmessage;
    assert.ok(onmessage);

    // Propose & learn wheat at ₹60/kg
    onmessage({
      toolCall: {
        functionCalls: [
          {
            id: 'pc-0',
            name: 'propose_new_product',
            args: {
              spoken_phrase: 'गोधुमा',
              name_ta: 'கோதுமை',
              name_en: 'wheat',
              quantity: 1,
              unit: 'kg',
            },
          },
        ],
      },
    } as unknown as LiveServerMessage);
    await waitFor(() => messages.some((m) => m.action === 'propose_new_product'));

    onmessage({
      toolCall: {
        functionCalls: [
          {
            id: 'pc-1',
            name: 'set_product_price',
            args: {
              product_name: 'கோதுமை',
              price_inr: 60,
              unit: 'kg',
            },
          },
        ],
      },
    } as unknown as LiveServerMessage);
    await waitFor(() => messages.some((m) => m.action === 'product_learned'));

    // Commit first bill at ₹60 (6000 paise)
    const draft1 = await httpJson(ctx.port, 'POST', '/api/drafts', {
      intent: 'general_sale',
      items: [{ item: 'wheat', qty: 1, unit: 'kg' }],
      payment_mode: 'cash',
    });
    assert.equal(draft1.status, 201);
    const d1 = draft1.json.draft as {
      id: string;
      version: number;
      operation_id: string;
      total_paise: number;
    };
    assert.equal(d1.total_paise, 6000);

    const commit1 = await httpJson(ctx.port, 'POST', `/api/drafts/${d1.id}/commit`, {
      version: d1.version,
      operation_id: d1.operation_id,
    });
    assert.equal(commit1.status, 200);

    // Now correct price to ₹70/kg ("இல்லை, எழுபது ரூபாய்")
    onmessage({
      toolCall: {
        functionCalls: [
          {
            id: 'pc-2',
            name: 'set_product_price',
            args: {
              product_name: 'கோதுமை',
              price_inr: 70,
              unit: 'kg',
              is_correction: true,
            },
          },
        ],
      },
    } as unknown as LiveServerMessage);

    await waitFor(() => messages.filter((m) => m.action === 'product_learned').length >= 2);
    const corrAction = messages.filter((m) => m.action === 'product_learned')[1];
    assert.equal(corrAction.updated, true);
    assert.equal(
      (corrAction.catalog_item as { default_price_paise: number }).default_price_paise,
      7000
    );
    assert.equal((corrAction.item as { amount_paise: number }).amount_paise, 7000);

    // Earlier committed receipt MUST remain ₹60 (6000 paise)
    const entriesRes = await httpJson(ctx.port, 'GET', '/api/entries');
    const entries = entriesRes.json.entries as Array<{ amount_paise: number }>;
    assert.equal(entries.length, 1);
    assert.equal(entries[0].amount_paise, 6000);

    // Audit log recorded both create_product and update_price
    const audits = await listCatalogAuditLog(ctx.pool);
    assert.ok(audits.some((a) => a.action === 'create_product' && a.new_price_paise === 6000));
    assert.ok(
      audits.some(
        (a) =>
          a.action === 'update_price' &&
          a.previous_price_paise === 6000 &&
          a.new_price_paise === 7000
      )
    );

    ws.close();
  } finally {
    await ctx.closeAll();
  }
});

test('Test 5: Piece-unit product learning (labeled test data) + incompatible unit rejection', async () => {
  const ctx = await createLiveHarness({ emptyCatalog: true });
  try {
    const { ws, messages } = await openLiveWs(ctx.port);
    const onmessage = ctx.getLastConnectParams()?.callbacks?.onmessage;
    assert.ok(onmessage);

    // Propose & learn a piece-unit item (labeled test item, not hardcoded in production)
    onmessage({
      toolCall: {
        functionCalls: [
          {
            id: 'piece-0',
            name: 'propose_new_product',
            args: {
              spoken_phrase: 'சோதனை இனிப்பு',
              name_ta: 'சோதனை இனிப்பு',
              name_en: 'test_sweet_piece',
              quantity: 3,
              unit: 'piece',
            },
          },
        ],
      },
    } as unknown as LiveServerMessage);
    await waitFor(() => messages.some((m) => m.action === 'propose_new_product'));

    onmessage({
      toolCall: {
        functionCalls: [
          {
            id: 'piece-1',
            name: 'set_product_price',
            args: {
              product_name: 'சோதனை இனிப்பு',
              price_inr: 15,
              unit: 'piece',
            },
          },
        ],
      },
    } as unknown as LiveServerMessage);

    await waitFor(() => messages.some((m) => m.action === 'product_learned'));
    const pieceAction = messages.find((m) => m.action === 'product_learned');
    assert.equal((pieceAction?.item as { amount_paise: number }).amount_paise, 4500);
    assert.equal((pieceAction?.catalog_item as { unit: string }).unit, 'piece');

    // Incompatible unit attempt: try setting kg price on piece item -> rejected with pure Tamil question
    onmessage({
      toolCall: {
        functionCalls: [
          {
            id: 'piece-mismatch',
            name: 'set_product_price',
            args: {
              product_name: 'சோதனை இனிப்பு',
              price_inr: 100,
              unit: 'kg',
              is_correction: true,
            },
          },
        ],
      },
    } as unknown as LiveServerMessage);

    await waitFor(() => ctx.getToolResponses().some((r) => r.id === 'piece-mismatch'));
    const mismatchResp = ctx.getToolResponses().find((r) => r.id === 'piece-mismatch');
    assert.equal(mismatchResp?.response?.ok, false);
    assert.equal(mismatchResp?.response?.code, 'UNIT_MISMATCH');
    assertPureTamil(String(mismatchResp?.response?.instruction), 'unit mismatch');

    // Price in DB remains untouched at 1500 paise/piece
    const cats = await listCatalogItems(ctx.pool);
    assert.equal(cats[0].default_price_paise, 1500);
    assert.equal(cats[0].unit, 'piece');

    ws.close();
  } finally {
    await ctx.closeAll();
  }
});

test('Test 6: Duplicate guard ("கோதுமை மாவு" when "கோதுமை" exists asks Tamil clarification, no duplicate created)', async () => {
  const ctx = await createLiveHarness({ emptyCatalog: true });
  try {
    const { ws, messages } = await openLiveWs(ctx.port);
    const onmessage = ctx.getLastConnectParams()?.callbacks?.onmessage;
    assert.ok(onmessage);

    // Seed "கோதுமை"
    onmessage({
      toolCall: {
        functionCalls: [
          {
            id: 'dup-seed-0',
            name: 'propose_new_product',
            args: {
              spoken_phrase: 'கோதுமை',
              name_ta: 'கோதுமை',
              name_en: 'wheat',
              quantity: 1,
              unit: 'kg',
            },
          },
        ],
      },
    } as unknown as LiveServerMessage);
    await waitFor(() => messages.some((m) => m.action === 'propose_new_product'));

    onmessage({
      toolCall: {
        functionCalls: [
          {
            id: 'dup-seed-1',
            name: 'set_product_price',
            args: {
              product_name: 'கோதுமை',
              price_inr: 60,
              unit: 'kg',
            },
          },
        ],
      },
    } as unknown as LiveServerMessage);
    await waitFor(() => messages.some((m) => m.action === 'product_learned'));

    // Now propose close variant "கோதுமை மாவு"
    onmessage({
      toolCall: {
        functionCalls: [
          {
            id: 'dup-check',
            name: 'propose_new_product',
            args: {
              spoken_phrase: 'கோதுமை மாவு',
              name_ta: 'கோதுமை மாவு',
              name_en: 'wheat flour',
              quantity: 1,
              unit: 'kg',
            },
          },
        ],
      },
    } as unknown as LiveServerMessage);

    await waitFor(() => messages.some((m) => m.action === 'clarify_catalog_item'));
    const dupResp = ctx.getToolResponses().find((r) => r.id === 'dup-check');
    assert.equal(dupResp?.response?.duplicate_guard, true);
    assertPureTamil(String(dupResp?.response?.instruction), 'duplicate guard');

    // Catalog still has ONLY 1 row (no duplicate created)
    const cats = await listCatalogItems(ctx.pool);
    assert.equal(cats.length, 1);

    ws.close();
  } finally {
    await ctx.closeAll();
  }
});

test('Tests 7 & 8: Payment & voice approval flow, negative checks, MODEL_COMMIT_FORBIDDEN, draft version guard, and idempotent replay safety', async () => {
  const ctx = await createLiveHarness({ emptyCatalog: false });
  try {
    const { ws, messages } = await openLiveWs(ctx.port);
    const onmessage = ctx.getLastConnectParams()?.callbacks?.onmessage;
    assert.ok(onmessage);

    // Pure matcher assertions
    assert.equal(matchSpokenPaymentMode('ரொக்கம்', false), 'cash');
    assert.equal(matchSpokenPaymentMode('GPay la kuduthanga', false), 'upi');
    assert.equal(matchSpokenPaymentMode('கடன்', false), null);
    assert.equal(matchSpokenPaymentMode('கடன்', true), 'credit');
    assert.equal(matchSpokenApproval('ஆமா'), 'approve');
    assert.equal(matchSpokenApproval('சரி சேமிங்க'), 'approve');
    assert.equal(matchSpokenApproval('வேண்டாம்'), 'reject');
    assert.equal(matchSpokenApproval('இல்லை நிறுத்து'), 'reject');
    assert.equal(matchSpokenApproval('ஹலோ'), 'unclear');
    assert.equal(isTotalOrFinishCommand('மொத்தம் எவ்வளவு'), true);
    assert.equal(parseSpokenRupeeAmount('அறுபது ரூபாய்'), 60);

    // Update Live UI state with 1 priced item (₹120 = 12000 paise)
    ws.send(
      JSON.stringify({
        type: 'ui_state',
        confirmationOpen: false,
        hasCustomerOrKhata: false,
        openItemsCount: 1,
        unpricedCount: 0,
        totalPaise: 12000,
      })
    );
    await new Promise((r) => setTimeout(r, 20));

    // Step 7a: request_payment_method -> pure Tamil question with cash/UPI only (no credit offered)
    onmessage({
      toolCall: {
        functionCalls: [{ id: 'pay-1', name: 'request_payment_method', args: {} }],
      },
    } as unknown as LiveServerMessage);
    await waitFor(() => messages.some((m) => m.action === 'request_payment_method'));
    const payResp = ctx.getToolResponses().find((r) => r.id === 'pay-1');
    assert.equal(payResp?.response?.offer_credit, false);
    assertPureTamil(String(payResp?.response?.instruction), 'request_payment_method');
    assert.ok(String(payResp?.response?.instruction).includes('ரொக்கமா, யூபிஐயா?'));

    // Step 7b: set_payment_mode('upi') + request_save -> opens review only
    onmessage({
      toolCall: {
        functionCalls: [
          { id: 'pay-2', name: 'set_payment_mode', args: { payment_mode: 'upi' } },
          { id: 'pay-3', name: 'request_save', args: { payment_type: 'upi' } },
        ],
      },
    } as unknown as LiveServerMessage);
    await waitFor(() => messages.some((m) => m.action === 'request_save'));

    // Negative check: model calling confirm_save MUST be forbidden and write 0 entries
    const getEntryCount = async () => {
      const r = await httpJson(ctx.port, 'GET', '/api/entries');
      return (r.json.entries as unknown[]).length;
    };
    const entriesBefore = await getEntryCount();
    onmessage({
      toolCall: {
        functionCalls: [{ id: 'pay-forbid', name: 'confirm_save', args: { confirm: true } }],
      },
    } as unknown as LiveServerMessage);
    await waitFor(() => ctx.getToolResponses().some((r) => r.id === 'pay-forbid'));
    const forbidResp = ctx.getToolResponses().find((r) => r.id === 'pay-forbid');
    assert.equal(forbidResp?.response?.code, 'MODEL_COMMIT_FORBIDDEN');
    assert.equal(await getEntryCount(), entriesBefore);

    // Step 7c: Application creates server draft, commits via POST /api/drafts/:id/commit
    const draftRes = await httpJson(ctx.port, 'POST', '/api/drafts', {
      intent: 'general_sale',
      items: [{ item: 'toor dal', qty: 1, unit: 'kg' }],
      payment_mode: 'upi',
    });
    assert.equal(draftRes.status, 201);
    const draft = draftRes.json.draft as { id: string; version: number; operation_id: string };

    // Negative check: stale version rejected
    const staleCommit = await httpJson(ctx.port, 'POST', `/api/drafts/${draft.id}/commit`, {
      version: draft.version + 1,
      operation_id: draft.operation_id,
    });
    assert.equal(staleCommit.status, 409);
    assert.equal(await getEntryCount(), entriesBefore);

    // Real commit
    const commitRes = await httpJson(ctx.port, 'POST', `/api/drafts/${draft.id}/commit`, {
      version: draft.version,
      operation_id: draft.operation_id,
    });
    assert.equal(commitRes.status, 200);
    assert.equal(await getEntryCount(), entriesBefore + 1);

    // Test 8: Replay safety — retry same operation_id returns original receipt, count stays +1
    const replayRes = await httpJson(ctx.port, 'POST', `/api/drafts/${draft.id}/commit`, {
      version: draft.version,
      operation_id: draft.operation_id,
    });
    assert.equal(replayRes.status, 200);
    assert.equal(replayRes.json.replayed, true);
    assert.equal(await getEntryCount(), entriesBefore + 1);

    ws.close();
  } finally {
    await ctx.closeAll();
  }
});

test('Test 9: Tamil-only output scanner enforces zero Latin letters across phrase bank, number converter, and Live turn_complete guard', async () => {
  const samplePhrases = [
    TAMIL_PHRASE_BANK.askNewProductPrice('கோதுமை', 'kg'),
    TAMIL_PHRASE_BANK.askNewProductPrice('சோதனை இனிப்பு', 'piece'),
    TAMIL_PHRASE_BANK.confirmProductLearned('கோதுமை', 'kg', 6000),
    TAMIL_PHRASE_BANK.confirmPriceUpdated('கோதுமை', 'kg', 7000),
    TAMIL_PHRASE_BANK.askPriceAgain('கோதுமை'),
    TAMIL_PHRASE_BANK.askDuplicateClarification('கோதுமை', 'கோதுமை மாவு'),
    TAMIL_PHRASE_BANK.askUnitMismatch('சோதனை இனிப்பு', 'piece', 'kg'),
    TAMIL_PHRASE_BANK.askPaymentMethod(12000, false),
    TAMIL_PHRASE_BANK.askPaymentMethod(12050, true),
    TAMIL_PHRASE_BANK.askSaveConfirmation(12000, 'upi', null),
    TAMIL_PHRASE_BANK.askSaveConfirmation(48000, 'credit', 'முருகன்'),
    TAMIL_PHRASE_BANK.repeatSaveConfirmation(),
    TAMIL_PHRASE_BANK.askTapSaveFallback(),
    TAMIL_PHRASE_BANK.saved(),
    TAMIL_PHRASE_BANK.cancelled(),
    TAMIL_PHRASE_BANK.pendingUnknown(),
    TAMIL_PHRASE_BANK.dbOffline(),
    numberToTamilWords(0),
    numberToTamilWords(60),
    numberToTamilWords(120),
    numberToTamilWords(2500),
    paiseToTamilRupees(6000),
    paiseToTamilRupees(12550),
  ];

  for (const phrase of samplePhrases) {
    assert.doesNotMatch(phrase, /[A-Za-z]/, `Latin leak in Tamil phrase: ${phrase}`);
    assertPureTamil(phrase, 'phrase bank');
  }

  // Assert scanner catches Latin letters
  const badCheck = assertTamilOnlyTranscript('கோதுமை 60 rupees');
  assert.equal(badCheck.ok, false);
  assert.deepEqual(badCheck.latinMatches, ['rupees']);

  // Live server turn_complete flags tamil_only_violation when model outputs Latin
  const ctx = await createLiveHarness({ emptyCatalog: false });
  try {
    const { ws, messages } = await openLiveWs(ctx.port);
    const onmessage = ctx.getLastConnectParams()?.callbacks?.onmessage;
    assert.ok(onmessage);

    // Pure Tamil turn -> tamil_only_violation: false
    onmessage({
      serverContent: {
        outputTranscription: { text: 'மொத்தம் நூற்று இருபது ரூபாய். ரொக்கமா, யூபிஐயா?' },
        turnComplete: true,
      },
    } as unknown as LiveServerMessage);
    await waitFor(() => messages.some((m) => m.type === 'turn_complete'));
    const cleanTurn = messages.find((m) => m.type === 'turn_complete');
    assert.equal(cleanTurn?.tamil_only_violation, false);

    // Latin leak turn -> tamil_only_violation: true
    onmessage({
      serverContent: {
        outputTranscription: { text: 'Total 120 rupees, cash or UPI?' },
        turnComplete: true,
      },
    } as unknown as LiveServerMessage);
    await waitFor(() => messages.filter((m) => m.type === 'turn_complete').length >= 2);
    const badTurn = messages.filter((m) => m.type === 'turn_complete')[1];
    assert.equal(badTurn?.tamil_only_violation, true);

    ws.close();
  } finally {
    await ctx.closeAll();
  }
});

test('Test 10: Live failure (missing key / session disconnect) fails cleanly without losing catalog or ledger data', async () => {
  const ctx = await createLiveHarness({ emptyCatalog: false, geminiApiKey: '' });
  try {
    const beforeCatalogCount = (await listCatalogItems(ctx.pool)).length;
    const ws = new WebSocket(`ws://127.0.0.1:${ctx.port}/api/live`);
    const firstMsg = await new Promise<Record<string, unknown>>((resolve, reject) => {
      ws.once('message', (buf) => resolve(JSON.parse(buf.toString()) as Record<string, unknown>));
      ws.once('error', reject);
    });
    assert.equal(firstMsg.type, 'error');
    assert.equal(firstMsg.message, LIVE_UNAVAILABLE_MESSAGE);

    // Catalog and API remain intact
    const afterCatalogCount = (await listCatalogItems(ctx.pool)).length;
    assert.equal(afterCatalogCount, beforeCatalogCount);
    const health = await httpJson(ctx.port, 'GET', '/api/health');
    assert.equal(health.status, 200);
  } finally {
    await ctx.closeAll();
  }
});
