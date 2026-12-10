import assert from 'node:assert/strict';
import http from 'node:http';
import test, { after, before, beforeEach } from 'node:test';
import type pg from 'pg';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createMemoryPool } from '../src/db/memoryPool.js';
import { resetDemoData, seedDemoDataOnce } from '../src/db/seed.js';
import {
  CATALOG_MATCH_CONFIG,
  buildCatalogFromLexicon,
  listCatalogItems,
  matchCatalogCandidates,
  normalizeTamilText,
  normalizeTanglishText,
  validateMatchItemSelection,
} from '../src/services/catalog.js';
import { matchItemWithGemini } from '../src/services/gemini.js';
import { configureLedgerService } from '../src/services/ledger.js';
import { resolveActions } from '../src/services/resolver.js';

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
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind catalog test server');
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

test('Pure catalog matcher normalizes Tamil/Tanglish, caps at top 5, and validates candidate IDs strictly', () => {
  const catalog = buildCatalogFromLexicon();
  assert.ok(catalog.length >= 19);
  assert.equal(CATALOG_MATCH_CONFIG.limits.topCandidates, 5);

  // Tamil & Tanglish normalization checks
  assert.equal(normalizeTanglishText('paruppu'), normalizeTanglishText('parupu'));
  assert.equal(normalizeTamilText('பருப்புக்கு'), normalizeTamilText('பருப்பு'));

  // Exact/phonetic variants -> high tier
  for (const variant of ['perppu', 'paruppu', 'parppu', 'பருப்பு']) {
    const res = matchCatalogCandidates(variant, catalog);
    assert.equal(res.tier, 'high', `Expected high tier for "${variant}", got ${res.tier} (${res.top?.score})`);
    assert.equal(res.top?.item.name_en, 'toor dal');
    assert.ok(res.candidates.length <= 5);
    for (const c of res.candidates) {
      assert.ok(c.score >= 0 && c.score <= 1);
    }
  }

  // Wholly unknown word -> low tier, never high
  const dragon = matchCatalogCandidates('dragonfruit', catalog);
  assert.equal(dragon.tier, 'low');

  // Strict code validation of Gemini match_item output
  assert.equal(validateMatchItemSelection(2, [1, 2, 3]), 2);
  assert.equal(validateMatchItemSelection('2', [1, 2, 3]), 2);
  assert.equal(validateMatchItemSelection('unknown', [1, 2, 3]), 'unknown');
  assert.equal(validateMatchItemSelection(999, [1, 2, 3]), null);
  assert.equal(validateMatchItemSelection('999', [1, 2, 3]), null);
  assert.equal(validateMatchItemSelection('toor dal', [1, 2, 3]), null);
});

interface TableCase {
  id: string;
  input: string;
  expectUnknown?: string;
  expectedItems: Array<{ item: string; qty: number; unit: string }>;
  expectedAmountInr?: number;
}

// 40-phrase table-driven suite (32 catalog-grounded phrases + 8 unknown-word cases)
const PHRASE_TABLE: TableCase[] = [
  // 1-8: Core seeded Tamil & Tanglish items + Kongu 4-item bill
  {
    id: '01-kongu-4-items',
    input: 'அஞ்சு கிலோ பருப்பு, ஆ... பத்து கிலோ அரிசி, மூணு கிலோ வெங்காயம், ஒன்றரை கிலோ தக்காளி',
    expectedItems: [
      { item: 'toor dal', qty: 5, unit: 'kg' },
      { item: 'rice', qty: 10, unit: 'kg' },
      { item: 'onion', qty: 3, unit: 'kg' },
      { item: 'tomato', qty: 1.5, unit: 'kg' },
    ],
  },
  {
    id: '02-perppu',
    input: '1 kilo perppu',
    expectedItems: [{ item: 'toor dal', qty: 1, unit: 'kg' }],
  },
  {
    id: '03-parupu-tanglish',
    input: 'rendu kilo parupu cash',
    expectedItems: [{ item: 'toor dal', qty: 2, unit: 'kg' }],
  },
  {
    id: '04-arici-post-qty',
    input: 'அரிசி 5 கிலோ',
    expectedItems: [{ item: 'rice', qty: 5, unit: 'kg' }],
  },
  {
    id: '05-vengaym-typo',
    input: '3 kilo vengaym',
    expectedItems: [{ item: 'onion', qty: 3, unit: 'kg' }],
  },
  {
    id: '06-thakali-typo',
    input: 'ஒன்னரை கிலோ தக்காளி',
    expectedItems: [{ item: 'tomato', qty: 1.5, unit: 'kg' }],
  },
  {
    id: '07-ennai-litre',
    input: '1 litre ennai upi',
    expectedItems: [{ item: 'cooking oil', qty: 1, unit: 'litre' }],
  },
  {
    id: '08-cheeni-half',
    input: 'half kg cheeni',
    expectedItems: [{ item: 'sugar', qty: 0.5, unit: 'kg' }],
  },
  // 9-16: Fractions, "ஒரு" article, grams/ml compatible units
  {
    id: '09-kaal-coffee',
    input: 'கால் கிலோ காபி',
    expectedItems: [{ item: 'coffee', qty: 0.25, unit: 'kg' }],
  },
  {
    id: '10-mukkaal-puli',
    input: 'முக்கால் கிலோ புளி',
    expectedItems: [{ item: 'tamarind', qty: 0.75, unit: 'kg' }],
  },
  {
    id: '11-rendarai-maida',
    input: 'ரெண்டரை கிலோ மைதா',
    expectedItems: [{ item: 'maida', qty: 2.5, unit: 'kg' }],
  },
  {
    id: '12-oru-soap-article',
    input: 'ஒரு சோப்பு கேஷ்',
    expectedItems: [{ item: 'soap', qty: 1, unit: 'piece' }],
  },
  {
    id: '13-oru-packet-thayir',
    input: 'ஒரு பாக்கெட் தயிர்',
    expectedItems: [{ item: 'curd', qty: 1, unit: 'packet' }],
  },
  {
    id: '14-dal-grams-compatible',
    input: '500 gram toor dal',
    expectedItems: [{ item: 'toor dal', qty: 500, unit: 'g' }],
  },
  {
    id: '15-oil-ml-compatible',
    input: '500 ml cooking oil',
    expectedItems: [{ item: 'cooking oil', qty: 500, unit: 'ml' }],
  },
  {
    id: '16-egg-dozen',
    input: '1 dozen muttai',
    expectedItems: [{ item: 'egg', qty: 1, unit: 'dozen' }],
  },
  // 17-24: Mixed languages, Hindi/Tanglish synonyms, price-first dative phrasing
  {
    id: '17-atta-tanglish',
    input: 'ரெண்டு கிலோ ஆட்டா',
    expectedItems: [{ item: 'wheat flour', qty: 2, unit: 'kg' }],
  },
  {
    id: '18-sooji-rava',
    input: '1 kg sooji',
    expectedItems: [{ item: 'rava', qty: 1, unit: 'kg' }],
  },
  {
    id: '19-namak-salt',
    input: '1 packet namak',
    expectedItems: [{ item: 'salt', qty: 1, unit: 'packet' }],
  },
  {
    id: '20-doodh-paal',
    input: '2 packet doodh cash',
    expectedItems: [{ item: 'milk', qty: 2, unit: 'packet' }],
  },
  {
    id: '21-tea-thool',
    input: '1 packet டீத்தூள்',
    expectedItems: [{ item: 'tea', qty: 1, unit: 'packet' }],
  },
  {
    id: '22-chilli-powder',
    input: '1 packet milagai thool',
    expectedItems: [{ item: 'chilli powder', qty: 1, unit: 'packet' }],
  },
  {
    id: '23-biscuit-packets',
    input: '3 packet biscuit',
    expectedItems: [{ item: 'biscuit', qty: 3, unit: 'packet' }],
  },
  {
    id: '24-price-first-seeni-nooru',
    input: 'நூறு ரூபாய்க்கு சீனி',
    expectedItems: [{ item: 'sugar', qty: 1, unit: 'unit' }],
    expectedAmountInr: 100,
  },
  // 25-32: Price phrasing, cancellations, fillers, multi-item bills
  {
    id: '25-price-first-oru-iruvadhu',
    input: 'ஒரு இருபது ரூபா சர்க்கரை கேஷ்',
    expectedItems: [{ item: 'sugar', qty: 1, unit: 'unit' }],
    expectedAmountInr: 20,
  },
  {
    id: '26-mid-sentence-cancel-tamil',
    input: '2 kg rice, 1 packet curd, தயிர் வேண்டாம்',
    expectedItems: [{ item: 'rice', qty: 2, unit: 'kg' }],
  },
  {
    id: '27-hindi-cancel-cheeni',
    input: '1 kilo arici, 1 kilo cheeni, cheeni नहीं',
    expectedItems: [{ item: 'rice', qty: 1, unit: 'kg' }],
  },
  {
    id: '28-partial-cancel-dal',
    input: '10 kg rice, 2 kg dal, 1 kg dal cancel பண்ணுங்க',
    expectedItems: [
      { item: 'rice', qty: 10, unit: 'kg' },
      { item: 'toor dal', qty: 1, unit: 'kg' },
    ],
  },
  {
    id: '29-kongu-fillers-multi',
    input: 'ஆ... அப்புறம் 2 packet paal, 1 soap cash',
    expectedItems: [
      { item: 'milk', qty: 2, unit: 'packet' },
      { item: 'soap', qty: 1, unit: 'piece' },
    ],
  },
  {
    id: '30-ponni-rice-synonym',
    input: '3 kg ponni rice gpay',
    expectedItems: [{ item: 'rice', qty: 3, unit: 'kg' }],
  },
  {
    id: '31-tamarind-pre-qty-en',
    input: '2 kg tamarind',
    expectedItems: [{ item: 'tamarind', qty: 2, unit: 'kg' }],
  },
  {
    id: '32-multi-3-items-cash',
    input: '1 kg sugar, 1 kg onion, 1 kg tomato cash',
    expectedItems: [
      { item: 'sugar', qty: 1, unit: 'kg' },
      { item: 'onion', qty: 1, unit: 'kg' },
      { item: 'tomato', qty: 1, unit: 'kg' },
    ],
  },
  // 33-40: 8 Unknown-word cases — MUST trigger confirm_new_catalog_item and NEVER create a bill line
  {
    id: '33-unknown-dragonfruit',
    input: '1 kg rice, 2 kg dragonfruit',
    expectUnknown: 'dragonfruit',
    expectedItems: [{ item: 'rice', qty: 1, unit: 'kg' }],
  },
  {
    id: '34-unknown-kurkure-en',
    input: '2 packet kurkure',
    expectUnknown: 'kurkure',
    expectedItems: [],
  },
  {
    id: '35-unknown-kurkure-tamil',
    input: 'ஒரு குர்குரே',
    expectUnknown: 'குர்குரே',
    expectedItems: [],
  },
  {
    id: '36-unknown-jeeragam-grams',
    input: '100 gram jeeragam',
    expectUnknown: 'jeeragam',
    expectedItems: [],
  },
  {
    id: '37-unknown-maggi-mixed',
    input: '1 kg sugar, 2 packet maggi',
    expectUnknown: 'maggi',
    expectedItems: [{ item: 'sugar', qty: 1, unit: 'kg' }],
  },
  {
    id: '38-unknown-avocado',
    input: '2 kg avocado',
    expectUnknown: 'avocado',
    expectedItems: [],
  },
  {
    id: '39-unknown-paneer-tamil',
    input: 'பன்னீர் 1 பாக்கெட்',
    expectUnknown: 'பன்னீர்',
    expectedItems: [],
  },
  {
    id: '40-unknown-kothamalli',
    input: '20 ரூபா கொத்தமல்லி',
    expectUnknown: 'கொத்தமல்லி',
    expectedItems: [],
  },
];

test('Table-driven 40 Tamil/Tanglish/English phrases resolve grounded items and block all 8 unknown-word cases', async () => {
  assert.equal(PHRASE_TABLE.length, 40);
  const unknownCases = PHRASE_TABLE.filter((c) => Boolean(c.expectUnknown));
  assert.equal(unknownCases.length, 8);

  for (const tc of PHRASE_TABLE) {
    const res = await apiJson<{
      status: string;
      actions: Array<{
        items: Array<{ item: string; qty: number; unit: string }>;
        amount_inr?: number | null;
      }>;
      pending: {
        reason: string;
        target_item: string | null;
        question_en: string;
        draft: {
          items: Array<{ item: string; qty: number; unit: string }>;
          amount_inr?: number | null;
        };
      } | null;
    }>('/api/parse', {
      method: 'POST',
      body: JSON.stringify({ text: tc.input }),
    });

    assert.equal(res.status, 200, `[${tc.id}] HTTP status`);

    if (tc.expectUnknown) {
      assert.equal(res.body.status, 'needs_clarification', `[${tc.id}] expected clarification`);
      assert.equal(
        res.body.pending?.reason,
        'confirm_new_catalog_item',
        `[${tc.id}] expected confirm_new_catalog_item`
      );
      assert.equal(
        res.body.pending?.target_item?.toLowerCase(),
        tc.expectUnknown.toLowerCase(),
        `[${tc.id}] target_item`
      );
      assert.ok(
        res.body.pending?.question_en.toLowerCase().includes(tc.expectUnknown.toLowerCase()),
        `[${tc.id}] question_en includes raw heard word`
      );
      // Strict rule: unknown word NEVER produces a bill line
      const actualItems = res.body.pending?.draft.items ?? [];
      assert.deepEqual(
        actualItems.map((it) => ({ item: it.item, qty: it.qty, unit: it.unit })),
        tc.expectedItems,
        `[${tc.id}] unknown item must not appear in draft.items`
      );
    } else {
      const actualItems =
        res.body.status === 'ready'
          ? res.body.actions[0]?.items ?? []
          : res.body.pending?.draft.items ?? [];
      assert.deepEqual(
        actualItems.map((it) => ({ item: it.item, qty: it.qty, unit: it.unit })),
        tc.expectedItems,
        `[${tc.id}] grounded items`
      );

      if (tc.expectedAmountInr !== undefined) {
        const actualAmt =
          res.body.status === 'ready'
            ? res.body.actions[0]?.amount_inr
            : res.body.pending?.draft.amount_inr;
        assert.equal(actualAmt, tc.expectedAmountInr, `[${tc.id}] explicit rupee amount`);
      }
    }
  }
});

test('Medium-confidence match ("pappu") asks "Did you mean <X>?", learns alias on confirmation, and resolves high next time', async () => {
  const step1 = await apiJson<{
    status: string;
    pending: {
      reason: string;
      question_en: string;
      target_item: string | null;
      catalog_suggestion?: { catalog_item_id: number; name_en: string };
      draft: { items: unknown[] };
    };
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({ text: '2 kg pappu 320 rupees cash' }),
  });

  assert.equal(step1.status, 200);
  assert.equal(step1.body.status, 'needs_clarification');
  assert.equal(step1.body.pending.reason, 'confirm_catalog_suggestion');
  assert.match(step1.body.pending.question_en, /Did you mean toor dal/i);
  assert.equal(step1.body.pending.draft.items.length, 0);

  // Confirm suggestion -> stores "pappu" as a 'learned' alias in item_aliases
  const step2 = await apiJson<{
    status: string;
    actions: Array<{ amount_inr: number; items: Array<{ item: string; qty: number; unit: string }> }>;
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({
      text: 'yes',
      context: { pending: step1.body.pending },
    }),
  });
  assert.equal(step2.status, 200);
  assert.equal(step2.body.status, 'ready');
  assert.equal(step2.body.actions[0].amount_inr, 320);
  assert.deepEqual(
    step2.body.actions[0].items.map((it) => ({ item: it.item, qty: it.qty, unit: it.unit })),
    [{ item: 'toor dal', qty: 2, unit: 'kg' }]
  );

  const catalogRes = await apiJson<{
    items: Array<{ name_en: string; aliases: Array<{ alias: string; source: string }> }>;
  }>('/api/catalog');
  const dal = catalogRes.body.items.find((i) => i.name_en === 'toor dal');
  assert.ok(dal?.aliases.some((a) => a.alias === 'pappu' && a.source === 'learned'));

  // Re-speaking "2 kg pappu 320 rupees cash" now resolves immediately at high confidence (no clarification)
  const nextTime = await apiJson<{
    status: string;
    actions: Array<{ items: Array<{ item: string; qty: number; unit: string }> }>;
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({ text: '2 kg pappu 320 rupees cash' }),
  });
  assert.equal(nextTime.status, 200);
  assert.equal(nextTime.body.status, 'ready');
  assert.deepEqual(
    nextTime.body.actions[0].items.map((it) => ({ item: it.item, qty: it.qty, unit: it.unit })),
    [{ item: 'toor dal', qty: 2, unit: 'kg' }]
  );
});

test('Unit mismatch prompts missing_price while compatible units preserve pricing without unit_mismatch', async () => {
  // "rice" default unit is 'kg'; ordering '1 packet rice' triggers unit_mismatch -> missing_price
  const mismatch = await apiJson<{
    status: string;
    pending: {
      reason: string;
      target_item: string | null;
      draft: { items: Array<{ item: string; price_unknown?: boolean; price_reason?: string }> };
    };
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({ text: '1 packet rice' }),
  });
  assert.equal(mismatch.status, 200);
  assert.equal(mismatch.body.status, 'needs_clarification');
  assert.equal(mismatch.body.pending.reason, 'missing_price');
  assert.equal(mismatch.body.pending.draft.items[0].price_reason, 'unit_mismatch');

  // Ordering '500 gram rice' is compatible with 'kg' -> server quotes exact price without unit_mismatch
  const compatible = await apiJson<{
    status: string;
    actions: Array<{
      amount_paise: number;
      items: Array<{ item: string; qty: number; unit: string; price_unknown?: boolean }>;
    }>;
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({ text: '500 gram rice cash' }),
  });
  assert.equal(compatible.status, 200);
  assert.equal(compatible.body.status, 'ready');
  assert.equal(compatible.body.actions[0].items[0].item, 'rice');
  assert.equal(compatible.body.actions[0].items[0].qty, 500);
  assert.equal(compatible.body.actions[0].items[0].unit, 'g');
  assert.equal(compatible.body.actions[0].items[0].price_unknown, undefined);
  assert.ok(compatible.body.actions[0].amount_paise > 0);
});

test('GET /api/catalog and POST /api/catalog/alias enforce auth/writable guards and teach aliases', async () => {
  const catalogBefore = await apiJson<{ items: Array<{ id: number; name_en: string }> }>('/api/catalog');
  assert.equal(catalogBefore.status, 200);
  const sugar = catalogBefore.body.items.find((i) => i.name_en === 'sugar');
  assert.ok(sugar);

  const postAlias = await apiJson<{
    ok: boolean;
    created: boolean;
    alias: { alias: string; source: string };
  }>('/api/catalog/alias', {
    method: 'POST',
    body: JSON.stringify({ item_id: sugar.id, alias: 'bura' }),
  });
  assert.equal(postAlias.status, 201);
  assert.equal(postAlias.body.ok, true);
  assert.equal(postAlias.body.alias.alias, 'bura');
  assert.equal(postAlias.body.alias.source, 'learned');

  const postNew = await apiJson<{
    ok: boolean;
    created: boolean;
    item: { id: number; name_en: string; default_price_inr: number | null };
  }>('/api/catalog/alias', {
    method: 'POST',
    body: JSON.stringify({
      new_item: { name_en: 'jeera', name_ta: 'சீரகம்', unit: 'g', alias: 'jeeragam' },
    }),
  });
  assert.equal(postNew.status, 201);
  assert.equal(postNew.body.item.default_price_inr, null);

  // Confirm passcode guard protects /api/catalog and /api/catalog/alias
  const securedConfig = {
    ...noKeyConfig,
    shopPasscode: '5555',
    sessionSecret: 'catalog-auth-test-secret-0123456789',
  };
  const secApp = createApp({ pool, config: securedConfig, isReady: () => true });
  const secSrv = http.createServer(secApp);
  await new Promise<void>((resolve) => secSrv.listen(0, '127.0.0.1', () => resolve()));
  const secAddr = secSrv.address();
  if (!secAddr || typeof secAddr === 'string') throw new Error('Bind failed');

  try {
    const unauth = await fetch(`http://127.0.0.1:${secAddr.port}/api/catalog`);
    assert.equal(unauth.status, 401);
    const unauthPost = await fetch(`http://127.0.0.1:${secAddr.port}/api/catalog/alias`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ item_id: sugar.id, alias: 'x' }),
    });
    assert.equal(unauthPost.status, 401);
  } finally {
    await new Promise<void>((resolve) => secSrv.close(() => resolve()));
  }
});

test('matchItemWithGemini & resolveActions strictly validate candidate_ids and reject hallucinated IDs', async () => {
  const items = await listCatalogItems(pool);
  const onion = items.find((i) => i.name_en === 'onion')!;
  const candRes = matchCatalogCandidates('vengam', items, 5);

  // 1. Valid candidate pick via generateFn mock
  const validPick = await matchItemWithGemini({
    apiKey: 'fake-key',
    model: noKeyConfig.geminiModel,
    spokenPhrase: 'vengam',
    candidates: candRes.candidates,
    generateFn: async () => ({ chosen_id: String(onion.id) }),
  });
  assert.equal(validPick.chosenId, onion.id);
  assert.equal(validPick.rejectedInvalid, false);

  // 2. Hallucinated ID not in candidate_ids[] is strictly rejected
  const hallucinated = await matchItemWithGemini({
    apiKey: 'fake-key',
    model: noKeyConfig.geminiModel,
    spokenPhrase: 'vengam',
    candidates: candRes.candidates,
    generateFn: async () => ({ chosen_id: '99999' }),
  });
  assert.equal(hallucinated.chosenId, null);
  assert.equal(hallucinated.rejectedInvalid, true);

  // 3. When match_item returns 'unknown' on medium-scored phrase in resolveActions, prompt confirm_new_catalog_item
  const resolvedUnknown = await resolveActions({
    pool,
    shopName: noKeyConfig.shopName,
    drafts: [
      {
        intent: 'general_sale',
        customer_name: null,
        customer_area_hint: null,
        is_new_customer: false,
        items: [{ item: 'vengam', qty: 1, unit: 'kg' }],
        spoken_aliases: ['vengam'],
        amount_inr: null,
        payment_mode: null,
        confidence: 0.9,
        raw_clause: '1 kg vengam',
      },
    ],
    parserMode: 'gemini',
    notice: null,
    rawText: '1 kg vengam',
    geminiConfig: { geminiApiKey: 'fake-key', geminiModel: noKeyConfig.geminiModel },
    matchItemFn: async () => ({ chosenId: 'unknown', rejectedInvalid: false, rawSelection: 'unknown' }),
  });

  assert.equal(resolvedUnknown.status, 'needs_clarification');
  assert.equal(resolvedUnknown.pending?.reason, 'confirm_new_catalog_item');
  assert.equal(resolvedUnknown.pending?.draft.items.length, 0);
});

test('Cross-script Devanagari/Tamil/Latin phonetic matching resolves unlisted spellings and flags ambiguous बेंगाल', () => {
  const catalog = buildCatalogFromLexicon();

  // Unlisted Devanagari phonetic spelling of thakkali ("थक्काली") -> high match to tomato without alias entry
  const unlistedTomato = matchCatalogCandidates('थक्काली', catalog);
  assert.equal(unlistedTomato.tier, 'high', `Expected high for थक्काली, got ${unlistedTomato.tier} (${unlistedTomato.top?.score})`);
  assert.equal(unlistedTomato.top?.item.name_en, 'tomato');

  // Unlisted Devanagari phonetic spelling of pacharisi ("पच्चरसी") -> high match to raw rice
  const unlistedRawRice = matchCatalogCandidates('पचरसी', catalog);
  assert.equal(unlistedRawRice.tier, 'high');
  assert.equal(unlistedRawRice.top?.item.name_en, 'raw rice');

  // Ambiguous truncated "बेंगाल" -> medium match to chana dal (via "bengal gram" token overlap), never blind guess
  const bengal = matchCatalogCandidates('बेंगाल', catalog);
  assert.equal(bengal.tier, 'medium', `Expected medium for बेंगाल, got ${bengal.tier} (${bengal.top?.score})`);
  assert.equal(bengal.top?.item.name_en, 'chana dal');
});

test('Mixed-script HTTP /api/parse resolves तकली, बेंगाल (confirm+learn), पचरसी, and bare பச்சரிசி missing_quantity', async () => {
  // 1. Bare "பச்சரிசி" -> asks missing_quantity (never needs_repeat or invented 1 kg)
  const bareStep1 = await apiJson<{
    status: string;
    pending: { reason: string; target_item: string | null; question_en: string; draft: { items: Array<{ item: string; missing_quantity?: boolean }> } };
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({ text: 'பச்சரிசி' }),
  });
  assert.equal(bareStep1.status, 200);
  assert.equal(bareStep1.body.status, 'needs_clarification');
  assert.equal(bareStep1.body.pending.reason, 'missing_quantity');
  assert.equal(bareStep1.body.pending.target_item, 'raw rice');
  assert.equal(bareStep1.body.pending.draft.items[0]?.missing_quantity, true);

  // Follow-up quantity answer "2 kg" resolves raw rice 2 kg
  const bareStep2 = await apiJson<{
    status: string;
    pending: { reason: string; draft: { items: Array<{ item: string; qty: number; unit: string; missing_quantity?: boolean }> } };
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({ text: '2 kg', context: { pending: bareStep1.body.pending } }),
  });
  assert.equal(bareStep2.status, 200);
  assert.equal(bareStep2.body.status, 'needs_clarification');
  assert.equal(bareStep2.body.pending.reason, 'missing_payment_mode');
  assert.deepEqual(
    bareStep2.body.pending.draft.items.map((it) => ({ item: it.item, qty: it.qty, unit: it.unit })),
    [{ item: 'raw rice', qty: 2, unit: 'kg' }]
  );

  // 2. Combined mixed-script utterance: "half kilo तकली, three kilo बेंगाल, पचरसी two kilo"
  const combo1 = await apiJson<{
    status: string;
    pending: {
      reason: string;
      target_item: string | null;
      catalog_suggestion?: { name_en: string };
      draft: { items: Array<{ item: string; qty: number; unit: string }> };
      remaining_unresolved_items?: Array<{ spoken_phrase: string; qty: number; unit: string }>;
    };
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({ text: 'half kilo तकली, three kilo बेंगाल, पचरसी two kilo' }),
  });
  assert.equal(combo1.status, 200);
  assert.equal(combo1.body.status, 'needs_clarification');
  assert.equal(combo1.body.pending.reason, 'confirm_catalog_suggestion');
  assert.equal(combo1.body.pending.target_item, 'बेंगाल');
  assert.equal(combo1.body.pending.catalog_suggestion?.name_en, 'chana dal');
  // Tomato already grounded in draft while awaiting confirmation of बेंगाल
  assert.deepEqual(
    combo1.body.pending.draft.items.map((it) => ({ item: it.item, qty: it.qty, unit: it.unit })),
    [{ item: 'tomato', qty: 0.5, unit: 'kg' }]
  );
  assert.equal(combo1.body.pending.remaining_unresolved_items?.[0]?.spoken_phrase, 'पचरसी');

  // Confirming "yes" learns "बेंगाल" -> chana dal and immediately grounds पचरसी -> raw rice 2 kg
  const combo2 = await apiJson<{
    status: string;
    pending: {
      reason: string;
      draft: { items: Array<{ item: string; qty: number; unit: string }> };
    };
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({ text: 'yes', context: { pending: combo1.body.pending } }),
  });
  assert.equal(combo2.status, 200);
  assert.equal(combo2.body.status, 'needs_clarification');
  assert.equal(combo2.body.pending.reason, 'missing_payment_mode');
  assert.deepEqual(
    combo2.body.pending.draft.items.map((it) => ({ item: it.item, qty: it.qty, unit: it.unit })),
    [
      { item: 'tomato', qty: 0.5, unit: 'kg' },
      { item: 'chana dal', qty: 3, unit: 'kg' },
      { item: 'raw rice', qty: 2, unit: 'kg' },
    ]
  );

  // Subsequent utterance with "बेंगाल" now resolves all 3 immediately without asking again
  const comboRepeat = await apiJson<{
    status: string;
    actions: Array<{ items: Array<{ item: string; qty: number; unit: string }> }>;
  }>('/api/parse', {
    method: 'POST',
    body: JSON.stringify({ text: 'half kilo तकली, three kilo बेंगाल, पचरसी two kilo cash' }),
  });
  assert.equal(comboRepeat.status, 200);
  assert.equal(comboRepeat.body.status, 'ready');
  assert.deepEqual(
    comboRepeat.body.actions[0].items.map((it) => ({ item: it.item, qty: it.qty, unit: it.unit })),
    [
      { item: 'tomato', qty: 0.5, unit: 'kg' },
      { item: 'chana dal', qty: 3, unit: 'kg' },
      { item: 'raw rice', qty: 2, unit: 'kg' },
    ]
  );
});

