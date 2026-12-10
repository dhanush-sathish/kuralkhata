import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_GEMINI_MODEL } from '../src/config.js';
import {
  convertSpokenNumbersToDigits,
  extractActions,
  parseStrictVoiceWithRules,
  parseVoiceTranscriptStrict,
  parseWithRules,
  splitMultiCommands,
  validateStrictVoiceParseOutput,
} from '../src/services/parser.js';
import { loadTamilLexicon } from '../src/services/skillLoader.js';

test('Tamil and Tanglish number words convert accurately', () => {
  assert.equal(convertSpokenNumbersToDigits('nooru muppadhu'), '130');
  assert.equal(convertSpokenNumbersToDigits('irunooru'), '200');
  assert.equal(convertSpokenNumbersToDigits('aayiram'), '1000');
  assert.equal(convertSpokenNumbersToDigits('oru aayiram irunooru'), '1200');
  assert.equal(convertSpokenNumbersToDigits('arai kilo arisi'), '0.5 kilo arisi');
  assert.equal(convertSpokenNumbersToDigits('rendu packet paal'), '2 packet paal');
  assert.equal(convertSpokenNumbersToDigits('நூறு முப்பது ரூபாய்'), '130 ரூபாய்');
});

test('Thousand-separator commas do not split commands while multi-commands do', () => {
  const single = splitMultiCommands('Murugan-ku 1,380 rupees credit podu');
  assert.equal(single.length, 1);

  const multi = splitMultiCommands(
    'Murugan account-la 130 rupees credit podu, general ledger-la 45 rupees milk cash sale add pannu'
  );
  assert.equal(multi.length, 2);
});

test('Two-command Tanglish sentence produces two independent actions', () => {
  const actions = parseWithRules(
    'Murugan account-la 130 rupees credit podu, general ledger-la 45 rupees milk cash sale add pannu'
  );
  assert.equal(actions.length, 2);

  assert.equal(actions[0].intent, 'khata_credit');
  assert.equal(actions[0].customer_name?.toLowerCase(), 'murugan');
  assert.equal(actions[0].amount_inr, 130);

  assert.equal(actions[1].intent, 'general_sale');
  assert.equal(actions[1].amount_inr, 45);
  assert.equal(actions[1].payment_mode, 'cash');
  assert.equal(actions[1].items[0]?.item, 'milk');
});

test('Item aliases, fractions, units, and customer suffixes parse accurately', () => {
  const credit = parseWithRules('Murugan-ku arai kilo sakkarai nooru muppadhu rupees credit podu');
  assert.equal(credit.length, 1);
  assert.equal(credit[0].intent, 'khata_credit');
  assert.equal(credit[0].customer_name?.toLowerCase(), 'murugan');
  assert.equal(credit[0].amount_inr, 130);
  assert.equal(credit[0].items[0]?.item, 'sugar');
  assert.equal(credit[0].items[0]?.qty, 0.5);
  assert.equal(credit[0].items[0]?.unit, 'kg');

  const repay = parseWithRules('Anvar irunooru rupees thandhaanga');
  assert.equal(repay[0].intent, 'khata_repayment');
  assert.equal(repay[0].customer_name?.toLowerCase(), 'anvar');
  assert.equal(repay[0].amount_inr, 200);

  const bal = parseWithRules('Muruganoda baakki evlo');
  assert.equal(bal[0].intent, 'balance_query');
  assert.equal(bal[0].customer_name?.toLowerCase(), 'murugan');

  const rem = parseWithRules('Selvi-ku whatsapp reminder anuppu');
  assert.equal(rem[0].intent, 'whatsapp_reminder');
  assert.equal(rem[0].customer_name?.toLowerCase(), 'selvi');

  const undo = parseWithRules('last entry cancel pannu undo');
  assert.equal(undo[0].intent, 'undo');
});

test('Natural English commands parse accurately', () => {
  const enCredit = parseWithRules('Add 450 rupees credit for Murugan Kumaran');
  assert.equal(enCredit[0].intent, 'khata_credit');
  assert.equal(enCredit[0].customer_name?.toLowerCase(), 'murugan');
  assert.equal(enCredit[0].customer_area_hint, 'Kumaran Road');
  assert.equal(enCredit[0].amount_inr, 450);

  const enSale = parseWithRules('Sold 2 packets of milk for 90 rupees cash');
  assert.equal(enSale[0].intent, 'general_sale');
  assert.equal(enSale[0].amount_inr, 90);
  assert.equal(enSale[0].payment_mode, 'cash');
  assert.equal(enSale[0].items[0]?.item, 'milk');
  assert.equal(enSale[0].items[0]?.qty, 2);

  const enBalance = parseWithRules('Check Selvi balance');
  assert.equal(enBalance[0].intent, 'balance_query');
  assert.equal(enBalance[0].customer_name?.toLowerCase(), 'selvi');
});

test('500 g quantity is not confused with amount_inr', () => {
  const actions = parseWithRules('500 g paruppu 90 rupees upi sale');
  assert.equal(actions[0].intent, 'general_sale');
  assert.equal(actions[0].amount_inr, 90);
  assert.equal(actions[0].payment_mode, 'upi');
  assert.equal(actions[0].items[0]?.item, 'toor dal');
  assert.equal(actions[0].items[0]?.qty, 500);
  assert.equal(actions[0].items[0]?.unit, 'g');
});

test('Gemini failure or missing key falls back silently to rule-based parser', async () => {
  const noKey = await extractActions('Selvi 150 credit podu', {
    geminiApiKey: '',
    geminiModel: 'gemini-2.5-flash',
  });
  assert.equal(noKey.parser_mode, 'rules');
  assert.equal(noKey.actions[0].intent, 'khata_credit');
  assert.equal(noKey.actions[0].amount_inr, 150);

  const failingFetch = (async () =>
    new Response('Upstream error', { status: 500 })) as unknown as typeof fetch;
  const httpFail = await extractActions(
    'Selvi 150 credit podu',
    { geminiApiKey: 'fake-key', geminiModel: 'gemini-2.5-flash' },
    failingFetch
  );
  assert.equal(httpFail.parser_mode, 'rules');
  assert.equal(httpFail.notice, 'Basic mode');
  assert.equal(httpFail.actions[0].amount_inr, 150);

  const badJsonFetch = (async () =>
    new Response(
      JSON.stringify({ candidates: [{ content: { parts: [{ text: '{not-valid-json' }] } }] }),
      { status: 200 }
    )) as unknown as typeof fetch;
  const badJson = await extractActions(
    'Selvi 200 credit podu',
    { geminiApiKey: 'fake-key', geminiModel: 'gemini-2.5-flash' },
    badJsonFetch
  );
  assert.equal(badJson.parser_mode, 'rules');
  assert.equal(badJson.actions[0].amount_inr, 200);
});

test('Required 4-item Kongu Tamil sentence with filler produces exact 4 items and quantities', () => {
  const input =
    'அஞ்சு கிலோ பருப்பு, ஆ... பத்து கிலோ அரிசி, மூணு கிலோ வெங்காயம், ஒன்றரை கிலோ தக்காளி';
  const actions = parseWithRules(input);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].items.length, 4);
  assert.deepEqual(actions[0].items, [
    { item: 'toor dal', qty: 5, unit: 'kg' },
    { item: 'rice', qty: 10, unit: 'kg' },
    { item: 'onion', qty: 3, unit: 'kg' },
    { item: 'tomato', qty: 1.5, unit: 'kg' },
  ]);
});

test('Kongu colloquial numbers, units, and Tamil intents parse accurately', () => {
  const repay = parseWithRules('அன்வர் இருநூறு ரூவா குடுத்தாங்க');
  assert.equal(repay[0].intent, 'khata_repayment');
  assert.equal(repay[0].customer_name, 'Anwar');
  assert.equal(repay[0].amount_inr, 200);

  const credit = parseWithRules('செல்வி கணக்கில் ஒண்ணு மூட்டை அரிசி ஆயிரம் ரூபா எழுதிக்கோ');
  assert.equal(credit[0].intent, 'khata_credit');
  assert.equal(credit[0].customer_name, 'Selvi');
  assert.equal(credit[0].amount_inr, 1000);
  assert.equal(credit[0].items[0]?.unit, 'bag');
});

test('Strict voice parser validates model output and ignores invalid units or quantities', async () => {
  const validated = validateStrictVoiceParseOutput({
    customer_name: null,
    is_new_customer: false,
    items: [
      { canonical_item: 'atta', spoken_alias: 'ஆட்டா', quantity: 2, unit: 'kg' },
      { canonical_item: 'rice', spoken_alias: 'rice', quantity: 0, unit: 'kg' },
      { canonical_item: 'tomato', spoken_alias: 'tomato', quantity: 3, unit: 'buckets' },
      { canonical_item: 'cheeni', spoken_alias: 'cheeni', quantity: 1.5, unit: 'கிலோ' },
      { canonical_item: 'thayir', spoken_alias: 'தயிர்', quantity: -1, unit: 'packet' },
      { canonical_item: 'dahi', spoken_alias: 'தயிர்', quantity: 2, unit: 'packet' },
    ],
    cancellations: [{ canonical_item: 'tomato', cancel_all: true, quantity_to_remove: null }],
    payment_type: 'cash',
    intent: 'sale',
    clarification_question: null,
    confidence: 0.94,
  });

  assert.ok(validated);
  assert.equal(validated.items.length, 3);
  assert.deepEqual(
    validated.items.map((i) => [i.canonical_item, i.quantity, i.unit]),
    [
      ['wheat flour', 2, 'kg'],
      ['sugar', 1.5, 'kg'],
      ['curd', 2, 'packet'],
    ]
  );
  assert.equal(validated.cancellations.length, 1);
  assert.equal(validated.confidence, 0.94);

  const noKeyStrict = await parseVoiceTranscriptStrict('ஆ... ஒன்றரை கிலோ ஆட்டா, கால் கிலோ சர்க்கரை, அரை பாக்கெட் தயிர்', {
    geminiApiKey: '',
    geminiModel: 'gemini-2.5-flash',
  });
  assert.equal(noKeyStrict.parser_mode, 'rules');
  assert.equal(noKeyStrict.notice, 'Basic mode');
  assert.equal(noKeyStrict.strict.intent, 'sale');
  assert.deepEqual(
    noKeyStrict.strict.items.map((i) => [i.canonical_item, i.quantity, i.unit]),
    [
      ['wheat flour', 1.5, 'kg'],
      ['sugar', 0.25, 'kg'],
      ['curd', 0.5, 'packet'],
    ]
  );
});

test('Mid-sentence cancellations extract cancellations and update net items', () => {
  const res1 = parseStrictVoiceWithRules(
    'அஞ்சு கிலோ அரிசி, ரெண்டு கிலோ பருப்பு, தக்காளி வேண்டாம்'
  );
  assert.equal(res1.strict.cancellations.length, 1);
  assert.equal(res1.strict.cancellations[0].canonical_item, 'tomato');
  assert.equal(res1.strict.cancellations[0].cancel_all, true);
  assert.deepEqual(res1.drafts[0].items, [
    { item: 'rice', qty: 5, unit: 'kg' },
    { item: 'toor dal', qty: 2, unit: 'kg' },
  ]);

  const res2 = parseStrictVoiceWithRules(
    '10 kg rice, 2 kg dal, 1 kg dal cancel பண்ணுங்க'
  );
  assert.equal(res2.strict.cancellations.length, 1);
  assert.equal(res2.strict.cancellations[0].canonical_item, 'toor dal');
  assert.equal(res2.strict.cancellations[0].quantity_to_remove, 1);
  assert.deepEqual(res2.drafts[0].items, [
    { item: 'rice', qty: 10, unit: 'kg' },
    { item: 'toor dal', qty: 1, unit: 'kg' },
  ]);
});

test('Price list multiplication: "10 kg rice, 1 kg dal, 1 kg tomato" computes line prices and total accurately', () => {
  const actions = parseWithRules('10 kg rice, 1 kg dal, 1 kg tomato');
  assert.equal(actions.length, 1);
  assert.equal(actions[0].amount_inr, null);
  assert.deepEqual(actions[0].items, [
    { item: 'rice', qty: 10, unit: 'kg' },
    { item: 'toor dal', qty: 1, unit: 'kg' },
    { item: 'tomato', qty: 1, unit: 'kg' },
  ]);

  // Also ensure "1 kg rice" never gets a stray ₹10 amount_inr
  const oneKg = parseWithRules('1 kg rice');
  assert.equal(oneKg[0].amount_inr, null);
  assert.deepEqual(oneKg[0].items, [{ item: 'rice', qty: 1, unit: 'kg' }]);

  // Price list multiplication (unitPrice * qty from lexicon defaults)
  const lexicon = loadTamilLexicon();
  const priceMap = new Map(lexicon.items.map((it) => [it.canonical, it.defaultPriceInr]));
  const linePrices = actions[0].items.map((it) => {
    const unitPrice = priceMap.get(it.item) ?? 0;
    return Math.round(unitPrice * it.qty);
  });
  assert.deepEqual(linePrices, [650, 160, 40]);
  const total = linePrices.reduce((sum, p) => sum + p, 0);
  assert.equal(total, 850);
});

test('Gemini runs first when key is valid, and lexicon backup runs when no key is set', async () => {
  let calledUrl = '';
  let sentThinkingBudget: number | undefined;
  const geminiFetch = (async (url: string | URL, init?: RequestInit) => {
    calledUrl = String(url);
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      generationConfig?: { thinkingConfig?: { thinkingBudget?: number } };
    };
    sentThinkingBudget = body.generationConfig?.thinkingConfig?.thinkingBudget;
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    customer_name: 'Selvi',
                    is_new_customer: false,
                    items: [
                      { canonical_item: 'wheat flour', spoken_alias: 'atta', quantity: 3, unit: 'kg' },
                      { canonical_item: 'sugar', spoken_alias: 'cheeni', quantity: 2, unit: 'kg' },
                    ],
                    cancellations: [],
                    payment_type: 'credit',
                    intent: 'sale',
                    clarification_question: null,
                    confidence: 0.95,
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200 }
    );
  }) as unknown as typeof fetch;

  // Even for multi-item speech, Gemini MUST run first when key is set
  const withKey = await extractActions(
    '3 kg atta, 2 kg cheeni, Selvi credit',
    { geminiApiKey: 'valid-test-key', geminiModel: 'gemini-2.5-flash' },
    geminiFetch
  );
  assert.match(calledUrl, /gemini-2\.5-flash:generateContent/);
  assert.equal(sentThinkingBudget, 0);
  assert.equal(withKey.parser_mode, 'gemini');
  assert.equal(withKey.notice, null);
  assert.equal(withKey.actions[0].intent, 'khata_credit');
  assert.equal(withKey.actions[0].customer_name, 'Selvi');
  assert.deepEqual(withKey.actions[0].items, [
    { item: 'wheat flour', qty: 3, unit: 'kg' },
    { item: 'sugar', qty: 2, unit: 'kg' },
  ]);

  // With no key, lexicon backup is used cleanly without crashing
  const withoutKey = await extractActions('3 kg atta, 2 kg cheeni, Selvi credit', {
    geminiApiKey: '',
    geminiModel: 'gemini-2.5-flash',
  });
  assert.equal(withoutKey.parser_mode, 'rules');
  assert.equal(withoutKey.notice, 'Basic mode');
  assert.equal(withoutKey.actions[0].items[0]?.item, 'wheat flour');
  assert.equal(withoutKey.actions[0].items[1]?.item, 'sugar');
});

test('Misspelled "1 kilo perppu" resolves to 1 kg toor dal in both backup and Gemini context', async () => {
  const backup = await extractActions('1 kilo perppu', {
    geminiApiKey: '',
    geminiModel: 'gemini-2.5-flash',
  });
  assert.equal(backup.parser_mode, 'rules');
  assert.equal(backup.notice, 'Basic mode');
  assert.deepEqual(backup.actions[0].items, [{ item: 'toor dal', qty: 1, unit: 'kg' }]);

  const geminiFetch = (async () =>
    new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    customer_name: null,
                    is_new_customer: false,
                    items: [{ canonical_item: 'toor dal', spoken_alias: 'perppu', quantity: 1, unit: 'kg' }],
                    cancellations: [],
                    payment_type: null,
                    intent: 'sale',
                    clarification_question: null,
                    confidence: 0.96,
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200 }
    )) as unknown as typeof fetch;

  const geminiRes = await extractActions(
    '1 kilo perppu',
    { geminiApiKey: 'valid-test-key', geminiModel: 'gemini-2.5-flash' },
    geminiFetch
  );
  assert.equal(geminiRes.parser_mode, 'gemini');
  assert.equal(geminiRes.notice, null);
  assert.deepEqual(geminiRes.actions[0].items, [{ item: 'toor dal', qty: 1, unit: 'kg' }]);
});

test('Audio + shop context are forwarded to Gemini 2.5 Flash and cancellations/new-customer fields are preserved', async () => {
  let capturedParts: Array<{ text?: string; inlineData?: { mimeType: string; data: string } }> = [];
  const geminiFetch = (async (_url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      contents?: Array<{ parts?: Array<{ text?: string; inlineData?: { mimeType: string; data: string } }> }>;
    };
    capturedParts = body.contents?.[0]?.parts ?? [];
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    customer_name: 'Ramesh',
                    is_new_customer: true,
                    items: [
                      { canonical_item: 'toor dal', spoken_alias: 'perppu', quantity: 1, unit: 'kg' },
                      { canonical_item: 'rice', spoken_alias: 'arisi', quantity: 2, unit: 'kg' },
                    ],
                    cancellations: [
                      { canonical_item: 'rice', cancel_all: true, quantity_to_remove: null },
                    ],
                    payment_type: 'credit',
                    intent: 'sale',
                    clarification_question: null,
                    confidence: 0.92,
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200 }
    );
  }) as unknown as typeof fetch;

  const res = await extractActions(
    '',
    { geminiApiKey: 'valid-test-key', geminiModel: 'gemini-2.5-flash' },
    geminiFetch,
    {
      audioBase64: 'ZmFrZWF1ZGlv',
      audioMimeType: 'audio/webm',
      shopContext: {
        priceListItems: [{ canonical: 'toor dal', tamil: 'துவரம் பருப்பு', unit: 'kg', price_inr: 160 }],
        customerNames: [{ name: 'Murugan', name_ta: 'முருகன்', area: 'Kumaran Road' }],
      },
    }
  );

  assert.equal(res.parser_mode, 'gemini');
  assert.equal(capturedParts.length, 2);
  assert.equal(capturedParts[0].inlineData?.mimeType, 'audio/webm');
  assert.equal(capturedParts[0].inlineData?.data, 'ZmFrZWF1ZGlv');
  assert.match(capturedParts[1].text ?? '', /Shop Price List items:/);
  assert.match(capturedParts[1].text ?? '', /toor dal/);
  assert.match(capturedParts[1].text ?? '', /Existing customers:/);
  assert.match(capturedParts[1].text ?? '', /Murugan \(முருகன், Kumaran Road\)/);

  assert.equal(res.actions[0].intent, 'khata_credit');
  assert.equal(res.actions[0].is_new_customer, true);
  assert.equal(res.actions[0].customer_name, 'Ramesh');
  // Cancellation removed rice from net items
  assert.deepEqual(res.actions[0].items, [{ item: 'toor dal', qty: 1, unit: 'kg' }]);
  assert.equal(res.cancellations.length, 1);
  assert.equal(res.cancellations[0].canonical_item, 'rice');
});

test('No-key backup parses new customer creation and cancellation removal accurately', () => {
  const addOnly = parseStrictVoiceWithRules('pudhu customer add pannu, Ragu');
  assert.equal(addOnly.strict.intent, 'add_customer');
  assert.equal(addOnly.strict.is_new_customer, true);
  assert.equal(addOnly.strict.customer_name, 'Ragu');

  const newCredit = parseStrictVoiceWithRules('new customer Ramesh, 1 kilo perppu credit podu');
  assert.equal(newCredit.drafts[0].intent, 'khata_credit');
  assert.equal(newCredit.drafts[0].is_new_customer, true);
  assert.equal(newCredit.drafts[0].customer_name, 'Ramesh');
  assert.deepEqual(newCredit.drafts[0].items, [{ item: 'toor dal', qty: 1, unit: 'kg' }]);

  const cancelRes = parseStrictVoiceWithRules('1 kilo perppu, 1 kg rice, rice வேண்டாம்');
  assert.equal(cancelRes.strict.cancellations.length, 1);
  assert.equal(cancelRes.strict.cancellations[0].canonical_item, 'rice');
  assert.deepEqual(cancelRes.drafts[0].items, [{ item: 'toor dal', qty: 1, unit: 'kg' }]);
});

test('Default GEMINI_MODEL returns transcript + strict JSON with minimal thinking and falls back on 404 model error', async () => {
  let calledUrl = '';
  let capturedThinkingConfig: { thinkingBudget?: number; thinkingLevel?: string } | undefined;
  const geminiFetch = (async (url: string | URL, init?: RequestInit) => {
    calledUrl = String(url);
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      generationConfig?: { thinkingConfig?: { thinkingBudget?: number; thinkingLevel?: string } };
    };
    capturedThinkingConfig = body.generationConfig?.thinkingConfig;
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    transcript: '1 kilo toor dal',
                    customer_name: null,
                    is_new_customer: false,
                    items: [{ canonical_item: 'toor dal', spoken_alias: 'perppu', quantity: 1, unit: 'kg' }],
                    cancellations: [],
                    payment_type: 'cash',
                    intent: 'sale',
                    clarification_question: null,
                    confidence: 0.96,
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200 }
    );
  }) as unknown as typeof fetch;

  const okRes = await extractActions(
    '',
    { geminiApiKey: 'valid-test-key', geminiModel: DEFAULT_GEMINI_MODEL },
    geminiFetch,
    { audioBase64: 'ZmFrZWF1ZGlv', audioMimeType: 'audio/webm' }
  );
  assert.match(calledUrl, new RegExp(`${DEFAULT_GEMINI_MODEL}:generateContent`));
  assert.equal(
    capturedThinkingConfig?.thinkingBudget === 0 || capturedThinkingConfig?.thinkingLevel === 'LOW',
    true
  );
  assert.equal(okRes.parser_mode, 'gemini');
  assert.equal(okRes.notice, null);
  assert.equal(okRes.strict?.transcript, '1 kilo toor dal');
  assert.deepEqual(okRes.actions[0].items, [{ item: 'toor dal', qty: 1, unit: 'kg' }]);

  const notFoundFetch = (async () =>
    new Response(JSON.stringify({ error: { code: 404, message: 'Model not found' } }), {
      status: 404,
    })) as unknown as typeof fetch;
  const fallbackRes = await extractActions(
    '1 kilo perppu',
    { geminiApiKey: 'valid-test-key', geminiModel: 'unavailable-model' },
    notFoundFetch
  );
  assert.equal(fallbackRes.parser_mode, 'rules');
  assert.equal(fallbackRes.notice, 'Basic mode');
  assert.deepEqual(fallbackRes.actions[0].items, [{ item: 'toor dal', qty: 1, unit: 'kg' }]);
});

test('Explicit item price ("20 ரூபா கொத்தமல்லி") and mixed items preserve exact pricing without guessing', () => {
  const singleRes = parseStrictVoiceWithRules('20 ரூபா கொத்தமல்லி');
  assert.equal(singleRes.drafts[0].intent, 'general_sale');
  assert.equal(singleRes.drafts[0].amount_inr, 20);
  assert.equal(singleRes.drafts[0].items[0]?.item, 'கொத்தமல்லி');
  assert.equal(singleRes.drafts[0].items[0]?.explicit_price, true);
  assert.equal(singleRes.drafts[0].items[0]?.amount_inr, 20);

  const mixedRes = parseStrictVoiceWithRules('1 kg rice, 20 ரூபா கொத்தமல்லி');
  assert.equal(mixedRes.drafts[0].items.length, 2);
  assert.equal(mixedRes.drafts[0].amount_inr, null);
  assert.equal(mixedRes.drafts[0].items[0]?.item, 'rice');
  assert.equal(mixedRes.drafts[0].items[1]?.item, 'கொத்தமல்லி');
  assert.equal(mixedRes.drafts[0].items[1]?.amount_inr, 20);
});

test('Conflicting explicit bill total vs summed item prices flags conflicting_amount', () => {
  const res = parseWithRules('20 ரூபா கொத்தமல்லி, 30 ரூபா பால் total 99 rupees');
  assert.equal(res[0].conflicting_amount, true);
  assert.equal(res[0].amount_inr, null);
  assert.match(res[0].conflict_details ?? '', /50/);
  assert.match(res[0].conflict_details ?? '', /99/);
});

test('Unlisted item ("2 kg dragonfruit") preserves item without inventing Rs 50 price', () => {
  const res = parseWithRules('2 kg dragonfruit');
  assert.equal(res[0].intent, 'general_sale');
  assert.equal(res[0].amount_inr, null);
  assert.deepEqual(res[0].items, [{ item: 'dragonfruit', qty: 2, unit: 'kg' }]);
});

test('Fractional Tamil quantities (அரை, ஒன்றரை, கால்) parse accurately in strict mode', () => {
  const res = parseStrictVoiceWithRules('அரை கிலோ தக்காளி, ஒன்றரை கிலோ வெங்காயம், கால் கிலோ சர்க்கரை');
  assert.deepEqual(
    res.drafts[0].items.map((it) => [it.item, it.qty, it.unit]),
    [
      ['tomato', 0.5, 'kg'],
      ['onion', 1.5, 'kg'],
      ['sugar', 0.25, 'kg'],
    ]
  );
});

test('Mixed Tamil/Hindi/Devanagari/English phrases normalize and extract items without corruption', () => {
  const thakkaliDev = parseStrictVoiceWithRules('half kilo तकली');
  assert.deepEqual(
    thakkaliDev.drafts[0].items.map((it) => [it.item, it.qty, it.unit]),
    [['tomato', 0.5, 'kg']]
  );

  const chanaHindi = parseStrictVoiceWithRules('तीन किलो चना दाल');
  assert.deepEqual(
    chanaHindi.drafts[0].items.map((it) => [it.item, it.qty, it.unit]),
    [['chana dal', 3, 'kg']]
  );

  const bengalGram = parseStrictVoiceWithRules('three kilo bengal gram');
  assert.deepEqual(
    bengalGram.drafts[0].items.map((it) => [it.item, it.qty, it.unit]),
    [['chana dal', 3, 'kg']]
  );

  const kadalaiTa = parseStrictVoiceWithRules('மூணு கிலோ கடலைப்பருப்பு');
  assert.deepEqual(
    kadalaiTa.drafts[0].items.map((it) => [it.item, it.qty, it.unit]),
    [['chana dal', 3, 'kg']]
  );

  const pacharisiDev = parseStrictVoiceWithRules('two kilo पचरसी');
  assert.deepEqual(
    pacharisiDev.drafts[0].items.map((it) => [it.item, it.qty, it.unit]),
    [['raw rice', 2, 'kg']]
  );

  const indicDigits = parseStrictVoiceWithRules('३ किलो तकली, one and a half kg onion');
  assert.deepEqual(
    indicDigits.drafts[0].items.map((it) => [it.item, it.qty, it.unit]),
    [
      ['tomato', 3, 'kg'],
      ['onion', 1.5, 'kg'],
    ]
  );

  // Bare item without qty or explicit price flags missing_quantity instead of customer fallback
  for (const bare of ['பச்சரிசி', 'पचरसी', 'pacharisi']) {
    const bareRes = parseStrictVoiceWithRules(bare);
    assert.equal(bareRes.drafts[0].intent, 'general_sale', `bare "${bare}" intent`);
    assert.equal(bareRes.drafts[0].customer_name, null, `bare "${bare}" must not become customer_name`);
    assert.equal(bareRes.drafts[0].items[0]?.item, 'raw rice');
    assert.equal(bareRes.drafts[0].items[0]?.missing_quantity, true);
  }
});

test('Gemini empty items or low confidence (<0.55) without clarification falls back to rules parser', async () => {
  const emptyGeminiFetch = (async () =>
    new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    transcript: 'half kilo तकली',
                    customer_name: null,
                    is_new_customer: false,
                    items: [],
                    cancellations: [],
                    payment_type: null,
                    intent: 'sale',
                    clarification_question: null,
                    confidence: 0.9,
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200 }
    )) as unknown as typeof fetch;

  const emptyRes = await extractActions(
    'half kilo तकली',
    { geminiApiKey: 'valid-test-key', geminiModel: 'gemini-2.5-flash' },
    emptyGeminiFetch
  );
  assert.equal(emptyRes.parser_mode, 'rules');
  assert.equal(emptyRes.notice, 'Basic mode');
  assert.deepEqual(
    emptyRes.actions[0].items.map((it) => [it.item, it.qty, it.unit]),
    [['tomato', 0.5, 'kg']]
  );

  const lowConfGeminiFetch = (async () =>
    new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    transcript: 'two kilo पचरसी',
                    customer_name: null,
                    is_new_customer: false,
                    items: [{ canonical_item: 'sugar', spoken_alias: 'पचरसी', quantity: 1, unit: 'kg' }],
                    cancellations: [],
                    payment_type: null,
                    intent: 'sale',
                    clarification_question: null,
                    confidence: 0.35,
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200 }
    )) as unknown as typeof fetch;

  const lowRes = await extractActions(
    'two kilo पचरसी',
    { geminiApiKey: 'valid-test-key', geminiModel: 'gemini-2.5-flash' },
    lowConfGeminiFetch
  );
  assert.equal(lowRes.parser_mode, 'rules');
  assert.deepEqual(
    lowRes.actions[0].items.map((it) => [it.item, it.qty, it.unit]),
    [['raw rice', 2, 'kg']]
  );
});

test('Pure speech capture endpointing flushes interim text on silence or onend and blocks double-submit', async () => {
  const {
    createCaptureSegment,
    isTerminalSpeechError,
    onRecognitionEnd,
    onRecognitionResult,
    onSilenceTimeout,
  } = await import('../../web/src/hooks/speechCaptureState.ts');

  // 1. Interim speech -> silence timeout submits once, subsequent onend does NOT double-submit
  let seg = createCaptureSegment();
  const r1 = onRecognitionResult(seg, { finalText: '', interimText: 'half kilo तकली', confidence: 0.85 });
  seg = r1.next;
  assert.equal(r1.shouldSubmitNow, false);
  assert.equal(r1.shouldArmSilenceTimer, true);

  const t1 = onSilenceTimeout(seg);
  seg = t1.next;
  assert.equal(t1.shouldSubmit, true);
  assert.equal(t1.utterance, 'half kilo तकली');

  const endAfterTimeout = onRecognitionEnd(seg);
  assert.equal(endAfterTimeout.shouldSubmit, false);
  assert.equal(endAfterTimeout.shouldRestart, false);

  // 2. Android Chrome fires onend before isFinal -> flushes buffered interim text instead of discarding
  let seg2 = createCaptureSegment();
  const r2 = onRecognitionResult(seg2, { finalText: '', interimText: 'three kilo बेंगाल', confidence: 0.82 });
  seg2 = r2.next;
  const endFlushed = onRecognitionEnd(seg2);
  assert.equal(endFlushed.shouldSubmit, true);
  assert.equal(endFlushed.utterance, 'three kilo बेंगाल');
  assert.equal(endFlushed.shouldRestart, false);

  // 3. Empty onend -> restarts listening cleanly without submitting
  const emptyEnd = onRecognitionEnd(createCaptureSegment());
  assert.equal(emptyEnd.shouldSubmit, false);
  assert.equal(emptyEnd.shouldRestart, true);

  // 4. Terminal speech errors vs recoverable errors
  assert.equal(isTerminalSpeechError('not-allowed'), true);
  assert.equal(isTerminalSpeechError('service-not-allowed'), true);
  assert.equal(isTerminalSpeechError('audio-capture'), true);
  assert.equal(isTerminalSpeechError('no-speech'), false);
});


