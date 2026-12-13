import assert from 'node:assert/strict';
import http from 'node:http';
import test, { after, before, beforeEach } from 'node:test';
import type pg from 'pg';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createMemoryPool } from '../src/db/memoryPool.js';
import { resetDemoData, seedDemoDataOnce } from '../src/db/seed.js';
import { configureLedgerService } from '../src/services/ledger.js';

const baseConfig = loadConfig();
const noKeyConfig = { ...baseConfig, geminiApiKey: '' };

let pool: pg.Pool;
let server: http.Server;
let baseUrl = '';

async function apiJson<T>(path: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
  });
  const body = (await res.json()) as T;
  return { status: res.status, body };
}

before(async () => {
  pool = createMemoryPool();
  await seedDemoDataOnce(pool, noKeyConfig.shopTimezone);
  configureLedgerService({
    pool,
    shopName: noKeyConfig.shopName,
    timezone: noKeyConfig.shopTimezone,
  });

  const app = createApp({ pool, config: noKeyConfig, isReady: () => true });
  server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind HTTP test server');
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

beforeEach(async () => {
  await resetDemoData(pool, noKeyConfig.shopTimezone);
});

after(async () => {
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await pool?.end().catch(() => {});
});

test('POST /api/voice-parse returns strict JSON contract and falls back with basic mode notice when no key', async () => {
  const res = await apiJson<{
    customer_name: string | null;
    items: Array<{ canonical_item: string; spoken_alias: string; quantity: number; unit: string }>;
    cancellations: Array<{ canonical_item: string; cancel_all: boolean; quantity_to_remove: number | null }>;
    payment_type: string | null;
    intent: string;
    parser_mode: string;
    notice: string | null;
  }>('/api/voice-parse', {
    method: 'POST',
    body: JSON.stringify({
      text: 'ஆ... ரெண்டு கிலோ ஆட்டா, ஒன்றரை கிலோ சர்க்கரை, தயிர் வேண்டாம்',
    }),
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.parser_mode, 'rules');
  assert.equal(res.body.notice, 'Basic mode');
  assert.equal(res.body.intent, 'sale');
  assert.equal(res.body.items.length, 2);
  assert.equal(res.body.items[0].canonical_item, 'wheat flour');
  assert.equal(res.body.items[1].canonical_item, 'sugar');
  assert.equal(res.body.cancellations.length, 1);
  assert.equal(res.body.cancellations[0].canonical_item, 'curd');
  assert.equal(res.body.cancellations[0].cancel_all, true);
});

test('POST /api/parse handles Murugan disambiguation with items and street-name clarification', async () => {
  const step1 = await apiJson<{
    status: string;
    message_en: string;
    pending: {
      reason: string;
      question_en: string;
      draft: { items: Array<{ item: string; qty: number; unit: string }> };
      candidates: Array<{ id: number; name: string; area: string; balance_inr: number }>;
    };
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({ text: 'Murugan 2 kg rice credit' }),
  });

  assert.equal(step1.status, 200);
  assert.equal(step1.body.status, 'needs_clarification');
  assert.equal(step1.body.pending.reason, 'disambiguate_customer');
  assert.match(step1.body.pending.question_en, /Kumaran Road/i);
  assert.match(step1.body.pending.question_en, /Avinashi Road/i);
  assert.equal(step1.body.pending.candidates.length, 2);
  assert.equal(step1.body.pending.draft.items[0]?.item, 'rice');
  assert.equal(step1.body.pending.draft.items[0]?.qty, 2);

  // Follow-up in Tamil street name ("குமரன்") narrows to Murugan (Kumaran Road) and quotes exact server catalog price
  const step2 = await apiJson<{
    status: string;
    actions: Array<{ customer_area?: string; amount_paise?: number }>;
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({
      text: 'குமரன்',
      context: { pending: step1.body.pending },
    }),
  });
  assert.equal(step2.status, 200);
  assert.equal(step2.body.status, 'ready');
  assert.equal(step2.body.actions[0]?.customer_area, 'Kumaran Road');
  assert.equal(step2.body.actions[0]?.amount_paise, 13000);
});

test('POST /api/parse & /api/voice-parse recognize "1 kilo perppu" as 1 kg toor dal in Basic mode', async () => {
  const vp = await apiJson<{
    items: Array<{ canonical_item: string; quantity: number; unit: string }>;
    parser_mode: string;
    notice: string | null;
  }>('/api/voice-parse', {
    method: 'POST',
    body: JSON.stringify({ text: '1 kilo perppu' }),
  });
  assert.equal(vp.status, 200);
  assert.equal(vp.body.parser_mode, 'rules');
  assert.equal(vp.body.notice, 'Basic mode');
  assert.deepEqual(vp.body.items, [
    { canonical_item: 'toor dal', spoken_alias: 'perppu', quantity: 1, unit: 'kg' },
  ]);

  const parsed = await apiJson<{
    status: string;
    pending: {
      draft: {
        items: Array<{ item: string; qty: number; unit: string; amount_paise?: number }>;
      };
    } | null;
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({ text: '1 kilo perppu' }),
  });
  assert.equal(parsed.status, 200);
  assert.equal(parsed.body.pending?.draft.items.length, 1);
  assert.equal(parsed.body.pending?.draft.items[0].item, 'toor dal');
  assert.equal(parsed.body.pending?.draft.items[0].qty, 1);
  assert.equal(parsed.body.pending?.draft.items[0].unit, 'kg');
  assert.equal(parsed.body.pending?.draft.items[0].amount_paise, 16000);
});

test('Murugan kanakla pathipode disambiguates duplicate Murugan and adds credit to selected customer khata', async () => {
  const ambig = await apiJson<{
    status: string;
    pending: {
      reason: string;
      candidates: Array<{ id: number; name: string; area: string; balance_inr: number }>;
    };
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({ text: 'Murugan kanakla pathipode 2 kg rice' }),
  });
  assert.equal(ambig.status, 200);
  assert.equal(ambig.body.status, 'needs_clarification');
  assert.equal(ambig.body.pending.reason, 'disambiguate_customer');
  assert.equal(ambig.body.pending.candidates.length, 2);

  const uniqueMatch = await apiJson<{
    status: string;
    actions: Array<{
      action_index: number;
      intent: string;
      idempotency_key: string;
      customer_id: number;
      customer_name: string;
      customer_area: string;
      items: Array<{ item: string; qty: number; unit: string }>;
      amount_inr: number;
      payment_mode: string;
    }>;
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({ text: 'Murugan Kumaran kanakla pathipode 2 kg rice 130 rupees' }),
  });
  assert.equal(uniqueMatch.status, 200);
  assert.equal(uniqueMatch.body.status, 'ready');
  assert.equal(uniqueMatch.body.actions[0].intent, 'khata_credit');
  assert.equal(uniqueMatch.body.actions[0].customer_area, 'Kumaran Road');

  const exec = await apiJson<{ ok: boolean; results: Array<{ balance_inr: number }> }>('/api/execute', {
    method: 'POST',
    body: JSON.stringify({ actions: uniqueMatch.body.actions }),
  });
  assert.equal(exec.status, 200);
  assert.equal(exec.body.ok, true);
  assert.equal(exec.body.results[0].balance_inr, 1380);
});

test('New customer spoken commands create customers and credit their new khata via /api/parse -> /api/execute', async () => {
  const addParsed = await apiJson<{
    status: string;
    actions: Array<{
      action_index: number;
      intent: string;
      idempotency_key: string;
      customer_name: string;
      is_new_customer: boolean;
      items: Array<{ item: string; qty: number; unit: string }>;
    }>;
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({ text: 'pudhu customer add pannu, Ragu' }),
  });
  assert.equal(addParsed.status, 200);
  assert.equal(addParsed.body.status, 'ready');
  assert.equal(addParsed.body.actions[0].intent, 'add_customer');
  assert.equal(addParsed.body.actions[0].customer_name, 'Ragu');

  const addExec = await apiJson<{ ok: boolean }>('/api/execute', {
    method: 'POST',
    body: JSON.stringify({ actions: addParsed.body.actions }),
  });
  assert.equal(addExec.status, 200);
  assert.equal(addExec.body.ok, true);

  const creditParsed = await apiJson<{
    status: string;
    actions: Array<{
      action_index: number;
      intent: string;
      idempotency_key: string;
      customer_id: number | null;
      customer_name: string;
      is_new_customer: boolean;
      items: Array<{ item: string; qty: number; unit: string }>;
      amount_inr: number;
    }>;
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({ text: 'new customer Ramesh, 1 kilo perppu credit podu 160 rupees' }),
  });
  assert.equal(creditParsed.status, 200);
  assert.equal(creditParsed.body.status, 'ready');
  assert.equal(creditParsed.body.actions[0].intent, 'khata_credit');
  assert.equal(creditParsed.body.actions[0].is_new_customer, true);
  assert.equal(creditParsed.body.actions[0].customer_name, 'Ramesh');

  const creditExec = await apiJson<{ ok: boolean; results: Array<{ balance_inr: number }> }>('/api/execute', {
    method: 'POST',
    body: JSON.stringify({ actions: creditParsed.body.actions }),
  });
  assert.equal(creditExec.status, 200);
  assert.equal(creditExec.body.ok, true);
  assert.equal(creditExec.body.results[0].balance_inr, 160);

  const listRes = await apiJson<{ customers: Array<{ name: string; balance_inr: number }> }>('/api/customers');
  const ragu = listRes.body.customers.find((c) => c.name === 'Ragu');
  const ramesh = listRes.body.customers.find((c) => c.name === 'Ramesh');
  assert.ok(ragu);
  assert.equal(ragu.balance_inr, 0);
  assert.ok(ramesh);
  assert.equal(ramesh.balance_inr, 160);
});

test('POST /api/parse quotes "10 kg rice, 1 kg dal, 1 kg tomato" accurately from server catalog', async () => {
  const res = await apiJson<{
    status: string;
    pending: {
      reason: string;
      draft: {
        items: Array<{ item: string; qty: number; unit: string }>;
        amount_inr: number | null;
        amount_paise?: number | null;
      };
    };
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({ text: '10 kg rice, 1 kg dal, 1 kg tomato' }),
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'needs_clarification');
  assert.equal(res.body.pending.draft.amount_inr, 850);
  assert.equal(res.body.pending.draft.amount_paise, 85000);
  assert.deepEqual(
    res.body.pending.draft.items.map(({ item, qty, unit }) => ({ item, qty, unit })),
    [
      { item: 'rice', qty: 10, unit: 'kg' },
      { item: 'toor dal', qty: 1, unit: 'kg' },
      { item: 'tomato', qty: 1, unit: 'kg' },
    ]
  );
});

test('Balance query returns real seeded dues for Selvi without confirmation', async () => {
  const res = await apiJson<{
    status: string;
    actions: Array<{
      intent: string;
      customer_name: string;
      current_balance_inr: number;
      requires_confirmation: boolean;
    }>;
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({ text: 'செல்வி எவ்வளவு பாக்கி' }),
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'completed_readonly');
  assert.equal(res.body.actions[0].intent, 'balance_query');
  assert.equal(res.body.actions[0].customer_name, 'Selvi');
  assert.equal(res.body.actions[0].current_balance_inr, 480);
  assert.equal(res.body.actions[0].requires_confirmation, false);
});

test('GET /api/skill/prompt exposes editable SKILL.md', async () => {
  const res = await apiJson<{ content: string }>('/api/skill/prompt');
  assert.equal(res.status, 200);
  assert.match(res.body.content, /ஒன்றரை/);
  assert.match(res.body.content, /வேண்டாம்/);
});

test('GET /api/health reports Gemini key and probe status and /api/transcribe handles no-key safely', async () => {
  const health = await apiJson<{
    status: string;
    db: string;
    gemini_key_set: boolean;
    gemini_model: string;
    gemini_ok: boolean;
    gemini_status: string;
  }>('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.status, 'ok');
  assert.equal(health.body.db, 'connected');
  assert.equal(health.body.gemini_key_set, false);
  assert.ok(health.body.gemini_model.length > 0);
  assert.equal(health.body.gemini_ok, false);
  assert.equal(health.body.gemini_status, 'key_not_set');

  const tr = await apiJson<{
    ok: boolean;
    transcript: string | null;
    model: string;
    notice: string;
  }>('/api/transcribe', {
    method: 'POST',
    body: JSON.stringify({ audio_base64: 'ZmFrZWF1ZGlv', audio_mime_type: 'audio/webm' }),
  });
  assert.equal(tr.status, 503);
  assert.equal(tr.body.ok, false);
  assert.equal(tr.body.model, 'gemini-2.5-flash');
  assert.equal(tr.body.notice, 'Basic mode');
});

test('Unresolved credit never falls back to cash sale in /api/parse or /api/execute', async () => {
  const parsed = await apiJson<{
    status: string;
    pending: { reason: string } | null;
    actions: unknown[];
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({ text: '2 kg rice 130 rupees credit podu' }),
  });

  assert.equal(parsed.status, 200);
  assert.equal(parsed.body.status, 'needs_clarification');
  assert.equal(parsed.body.pending?.reason, 'missing_customer');
  assert.equal(parsed.body.actions.length, 0);

  const exec = await apiJson<{
    ok: boolean;
    results: Array<{ ok: boolean; error?: string }>;
  }>('/api/execute', {
    method: 'POST',
    body: JSON.stringify({
      actions: [
        {
          action_index: 0,
          intent: 'khata_credit',
          idempotency_key: 'unresolved-credit-1',
          customer_id: null,
          is_new_customer: false,
          items: [{ item: 'rice', qty: 2, unit: 'kg' }],
          amount_inr: 130,
          payment_mode: 'credit',
          confidence: 0.9,
          low_confidence: false,
          requires_confirmation: true,
          summary_en: 'Credit 130',
          summary_ta: 'கடன் ₹130',
        },
      ],
    }),
  });

  assert.equal(exec.status, 207);
  assert.equal(exec.body.ok, false);
  assert.equal(exec.body.results[0].ok, false);
  assert.match(exec.body.results[0].error ?? '', /Customer selection/i);
});

test('confirm_new_catalog_item, missing_price, and confirm_new_customer clarifications preserve cart items and resolve cleanly', async () => {
  const unknownParse = await apiJson<{
    status: string;
    pending: {
      reason: string;
      target_item: string | null;
      draft: { items: Array<{ item: string; qty: number; unit: string; price_unknown?: boolean }> };
    };
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({ text: '1 kg rice, 2 kg dragonfruit' }),
  });

  assert.equal(unknownParse.status, 200);
  assert.equal(unknownParse.body.status, 'needs_clarification');
  assert.equal(unknownParse.body.pending.reason, 'confirm_new_catalog_item');
  assert.equal(unknownParse.body.pending.target_item, 'dragonfruit');
  // Unconfirmed word MUST NOT produce a bill line on the draft yet
  assert.equal(unknownParse.body.pending.draft.items.length, 1);
  assert.equal(unknownParse.body.pending.draft.items[0].item, 'rice');

  const followCreate = await apiJson<{
    status: string;
    pending: {
      reason: string;
      target_item: string | null;
      draft: { items: Array<{ item: string; qty: number; unit: string; price_unknown?: boolean }> };
    };
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({
      text: 'add_new_item:dragonfruit',
      context: { pending: unknownParse.body.pending },
    }),
  });
  assert.equal(followCreate.status, 200);
  assert.equal(followCreate.body.status, 'needs_clarification');
  assert.equal(followCreate.body.pending.reason, 'missing_price');
  assert.equal(followCreate.body.pending.target_item, 'dragonfruit');
  assert.equal(followCreate.body.pending.draft.items.length, 2);
  assert.equal(followCreate.body.pending.draft.items[1].price_unknown, true);

  const followPrice = await apiJson<{
    status: string;
    pending: { reason: string; draft: { amount_inr: number | null; items: unknown[] } } | null;
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({ text: '120', context: { pending: followCreate.body.pending } }),
  });
  assert.equal(followPrice.status, 200);
  assert.equal(followPrice.body.pending?.reason, 'missing_payment_mode');
  // 1 kg rice (65) + 2 kg dragonfruit (120) = 185
  assert.equal(followPrice.body.pending?.draft.amount_inr, 185);
  assert.equal(followPrice.body.pending?.draft.items.length, 2);

  // New customer confirmation flow for unknown credit customer
  const newCustStep1 = await apiJson<{
    status: string;
    pending: { reason: string; draft: { customer_name: string } };
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({ text: 'Vikram 1 kg rice credit 65 rupees' }),
  });
  assert.equal(newCustStep1.status, 200);
  assert.equal(newCustStep1.body.status, 'needs_clarification');
  assert.equal(newCustStep1.body.pending.reason, 'confirm_new_customer');

  const newCustStep2 = await apiJson<{
    status: string;
    actions: Array<{ intent: string; is_new_customer: boolean; customer_name: string; amount_inr: number }>;
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({
      text: 'new:Vikram',
      context: { pending: newCustStep1.body.pending },
    }),
  });
  assert.equal(newCustStep2.status, 200);
  assert.equal(newCustStep2.body.status, 'ready');
  assert.equal(newCustStep2.body.actions[0].intent, 'khata_credit');
  assert.equal(newCustStep2.body.actions[0].is_new_customer, true);
  assert.equal(newCustStep2.body.actions[0].customer_name, 'Vikram');
});

test('Duplicate idempotency_key replays receipt cleanly and mixed batch returns 207 partial results', async () => {
  const beforeDash = await apiJson<{ today_total_sales_inr: number }>('/api/dashboard');

  const firstExec = await apiJson<{
    ok: boolean;
    results: Array<{ ok: boolean; duplicate?: boolean; entry?: { id: number } }>;
  }>('/api/execute', {
    method: 'POST',
    body: JSON.stringify({
      actions: [
        {
          action_index: 0,
          intent: 'general_sale',
          idempotency_key: 'http-idem-replay-1',
          items: [{ item: 'rice', qty: 1, unit: 'kg', amount_inr: 65 }],
          amount_inr: 65,
          payment_mode: 'cash',
          confidence: 0.95,
          low_confidence: false,
          requires_confirmation: true,
          summary_en: '1 kg rice',
          summary_ta: '1 கிலோ அரிசி',
        },
      ],
    }),
  });
  assert.equal(firstExec.status, 200);
  assert.equal(firstExec.body.ok, true);
  assert.equal(firstExec.body.results[0].duplicate, false);

  const replayExec = await apiJson<{
    ok: boolean;
    results: Array<{ ok: boolean; duplicate?: boolean; entry?: { id: number } }>;
  }>('/api/execute', {
    method: 'POST',
    body: JSON.stringify({
      actions: [
        {
          action_index: 0,
          intent: 'general_sale',
          idempotency_key: 'http-idem-replay-1',
          items: [{ item: 'rice', qty: 1, unit: 'kg', amount_inr: 65 }],
          amount_inr: 65,
          payment_mode: 'cash',
          confidence: 0.95,
          low_confidence: false,
          requires_confirmation: true,
          summary_en: '1 kg rice',
          summary_ta: '1 கிலோ அரிசி',
        },
      ],
    }),
  });
  assert.equal(replayExec.status, 200);
  assert.equal(replayExec.body.results[0].duplicate, true);
  assert.equal(replayExec.body.results[0].entry?.id, firstExec.body.results[0].entry?.id);

  const afterReplayDash = await apiJson<{ today_total_sales_inr: number }>('/api/dashboard');
  assert.equal(
    afterReplayDash.body.today_total_sales_inr,
    beforeDash.body.today_total_sales_inr + 65
  );

  // Mixed valid + invalid action returns 207 with per-action outcome
  const partialExec = await apiJson<{
    ok: boolean;
    results: Array<{ action_index: number; ok: boolean; error?: string }>;
  }>('/api/execute', {
    method: 'POST',
    body: JSON.stringify({
      actions: [
        {
          action_index: 0,
          intent: 'general_sale',
          idempotency_key: 'http-partial-valid-1',
          items: [{ item: 'milk', qty: 1, unit: 'packet', amount_inr: 25 }],
          amount_inr: 25,
          payment_mode: 'upi',
          confidence: 0.95,
          low_confidence: false,
          requires_confirmation: true,
          summary_en: '1 packet milk',
          summary_ta: '1 பாக்கெட் பால்',
        },
        {
          action_index: 1,
          intent: 'khata_credit',
          idempotency_key: 'http-partial-invalid-2',
          customer_id: null,
          is_new_customer: false,
          items: [{ item: 'sugar', qty: 1, unit: 'kg' }],
          amount_inr: 50,
          payment_mode: 'credit',
          confidence: 0.9,
          low_confidence: false,
          requires_confirmation: true,
          summary_en: 'Invalid credit',
          summary_ta: 'கடன்',
        },
      ],
    }),
  });
  assert.equal(partialExec.status, 207);
  assert.equal(partialExec.body.ok, false);
  assert.equal(partialExec.body.results[0].ok, true);
  assert.equal(partialExec.body.results[1].ok, false);
});

test('postgres_unavailable mode keeps reads non-crashing and blocks all writes with 503', async () => {
  const unavailableApp = createApp({
    pool,
    config: noKeyConfig,
    isReady: () => true,
    storageMode: 'postgres_unavailable',
    dbError: 'ECONNREFUSED db:5432',
  });
  const srv = http.createServer(unavailableApp);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('Bind failed');
  const url = `http://127.0.0.1:${addr.port}`;

  try {
    const health = await fetch(`${url}/api/health`);
    assert.equal(health.status, 503);
    const healthJson = (await health.json()) as { storage_mode: string; writes_blocked: boolean };
    assert.equal(healthJson.storage_mode, 'postgres_unavailable');
    assert.equal(healthJson.writes_blocked, true);

    const meta = await fetch(`${url}/api/meta`);
    assert.equal(meta.status, 200);
    const metaJson = (await meta.json()) as { storage_mode: string; writes_blocked: boolean };
    assert.equal(metaJson.storage_mode, 'postgres_unavailable');
    assert.equal(metaJson.writes_blocked, true);

    const exec = await fetch(`${url}/api/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actions: [] }),
    });
    assert.equal(exec.status, 503);
    const execJson = (await exec.json()) as { code: string };
    assert.equal(execJson.code, 'DB_UNAVAILABLE');

    const reset = await fetch(`${url}/api/demo/reset`, { method: 'POST' });
    assert.equal(reset.status, 503);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test('SHOP_PASSCODE protects endpoints with Bearer token and PUBLIC_SHOP_MODE disables /api/demo/reset', async () => {
  const securedConfig = {
    ...noKeyConfig,
    shopPasscode: '9876',
    sessionSecret: 'test-session-secret-0123456789abcdef',
    publicShopMode: true,
    enableDemoReset: false,
  };
  const securedApp = createApp({ pool, config: securedConfig, isReady: () => true });
  const srv = http.createServer(securedApp);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('Bind failed');
  const url = `http://127.0.0.1:${addr.port}`;

  try {
    const unauth = await fetch(`${url}/api/customers`);
    assert.equal(unauth.status, 401);

    const badLogin = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: '0000' }),
    });
    assert.equal(badLogin.status, 401);

    const goodLogin = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: '9876' }),
    });
    assert.equal(goodLogin.status, 200);
    const loginJson = (await goodLogin.json()) as { ok: boolean; token: string };
    assert.equal(loginJson.ok, true);
    assert.ok(loginJson.token);

    const authCustomers = await fetch(`${url}/api/customers`, {
      headers: { Authorization: `Bearer ${loginJson.token}` },
    });
    assert.equal(authCustomers.status, 200);

    const resetBlocked = await fetch(`${url}/api/demo/reset`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${loginJson.token}` },
    });
    assert.equal(resetBlocked.status, 403);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test('POST /api/parse returns clear typed-entry recovery for audio-only input in Basic mode while still accepting browser text', async () => {
  interface ParseRes {
    status?: string;
    parser_mode?: string;
    notice?: string | null;
    message_en?: string;
    message_ta?: string;
    actions: Array<{
      items: Array<{ item: string; item_en?: string; qty: number; unit: string }>;
    }>;
    pending?: {
      reason?: string;
      draft?: {
        items?: Array<{ item: string; item_en?: string; qty: number; unit: string }>;
      };
    } | null;
  }

  const audioOnly = await apiJson<ParseRes>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({
      text: '',
      audio_base64: Buffer.from('fake-webm-audio').toString('base64'),
      audio_mime_type: 'audio/webm',
      lang: 'ta-IN',
    }),
  });
  assert.equal(audioOnly.status, 200);
  assert.equal(audioOnly.body.status, 'needs_repeat');
  assert.equal(audioOnly.body.parser_mode, 'rules');
  assert.equal(audioOnly.body.notice, 'Basic mode');
  assert.match(String(audioOnly.body.message_en || ''), /type|typed|manual/i);
  assert.match(String(audioOnly.body.message_ta || ''), /தட்டச்சு/);

  const browserTextInBasicMode = await apiJson<ParseRes>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({
      text: 'two kilos of rice',
      lang: 'en-IN',
    }),
  });
  assert.equal(browserTextInBasicMode.status, 200);
  assert.equal(browserTextInBasicMode.body.parser_mode, 'rules');
  const items =
    browserTextInBasicMode.body.actions[0]?.items ??
    browserTextInBasicMode.body.pending?.draft?.items ??
    [];
  assert.equal(items.length, 1);
  assert.equal(items[0].qty, 2);
  assert.equal(items[0].unit, 'kg');
  assert.match(String(items[0].item_en || items[0].item), /rice/i);
});


