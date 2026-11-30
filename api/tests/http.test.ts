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

  // Follow-up in Tamil street name ("குமரன்") narrows to Murugan (Kumaran Road)
  const step2 = await apiJson<{
    status: string;
    pending: { reason: string; candidates?: Array<{ id: number; name: string; area: string }> } | null;
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({
      text: 'குமரன்',
      context: { pending: step1.body.pending },
    }),
  });
  assert.equal(step2.status, 200);
  assert.equal(step2.body.pending?.reason, 'missing_amount');
  assert.equal(step2.body.pending?.candidates?.[0]?.area, 'Kumaran Road');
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
    pending: { draft: { items: Array<{ item: string; qty: number; unit: string }> } } | null;
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({ text: '1 kilo perppu' }),
  });
  assert.equal(parsed.status, 200);
  assert.deepEqual(parsed.body.pending?.draft.items, [{ item: 'toor dal', qty: 1, unit: 'kg' }]);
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

test('POST /api/parse parses "10 kg rice, 1 kg dal, 1 kg tomato" with null explicit amount so Price List multiplies cleanly', async () => {
  const res = await apiJson<{
    status: string;
    pending: {
      reason: string;
      draft: { items: Array<{ item: string; qty: number; unit: string }>; amount_inr: number | null };
    };
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({ text: '10 kg rice, 1 kg dal, 1 kg tomato' }),
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'needs_clarification');
  assert.equal(res.body.pending.draft.amount_inr, null);
  assert.deepEqual(res.body.pending.draft.items, [
    { item: 'rice', qty: 10, unit: 'kg' },
    { item: 'toor dal', qty: 1, unit: 'kg' },
    { item: 'tomato', qty: 1, unit: 'kg' },
  ]);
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
  assert.equal(tr.body.model, 'gemini-3.5-transcribe');
  assert.equal(tr.body.notice, 'Basic mode');
});
