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
  assert.equal(res.body.notice, 'AI parsing off, using basic mode');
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
    pending: { reason: string } | null;
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({
      text: 'குமரன்',
      context: { pending: step1.body.pending },
    }),
  });
  assert.equal(step2.status, 200);
  assert.equal(step2.body.pending?.reason, 'missing_amount');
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
