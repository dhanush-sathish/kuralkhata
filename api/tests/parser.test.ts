import assert from 'node:assert/strict';
import test from 'node:test';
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
  assert.equal(httpFail.notice, 'Basic mode (no internet or key)');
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

  const noKeyStrict = await parseVoiceTranscriptStrict('ஆ... ஒன்றரை கிலோ ஆட்டா, கால் கிலோ சர்க்கரை, அரை பாக்கெட் தயிர்', {
    geminiApiKey: '',
    geminiModel: 'gemini-2.5-flash',
  });
  assert.equal(noKeyStrict.parser_mode, 'rules');
  assert.equal(noKeyStrict.notice, 'Basic mode (no internet or key)');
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
                    items: [
                      { canonical_item: 'wheat flour', spoken_alias: 'atta', quantity: 3, unit: 'kg' },
                      { canonical_item: 'sugar', spoken_alias: 'cheeni', quantity: 2, unit: 'kg' },
                    ],
                    cancellations: [],
                    payment_type: 'credit',
                    intent: 'sale',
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
  assert.equal(withoutKey.notice, 'Basic mode (no internet or key)');
  assert.equal(withoutKey.actions[0].items[0]?.item, 'wheat flour');
  assert.equal(withoutKey.actions[0].items[1]?.item, 'sugar');
});
