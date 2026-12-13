import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyAddItemsToBill,
  applyCorrelatedServerQuote,
  applyProductLearnedToBill,
  applyProposeNewProductToBill,
  applyReplaceBillItemToBill,
  clearBillDraftState,
  createInitialBillDraftState,
  markRowsQuoteFailed,
  removeBillDraftRow,
  type QuoteRowSnapshot,
} from '../src/utils/billDraftState.ts';

test('billDraftState: pending new product appears immediately, prices to ₹40, and replayed ack stays idempotent at ₹40', () => {
  let state = createInitialBillDraftState('bill-1');

  state = applyProposeNewProductToBill(state, {
    event_id: 'evt-propose-1',
    line_id: 'line-millet',
    spoken_phrase: 'millet bites',
    name_ta: 'millet bites',
    name_en: 'millet bites',
    quantity: 2,
    unit: 'packet',
  });

  assert.equal(state.rows.length, 1);
  assert.equal(state.rows[0].id, 'line-millet');
  assert.equal(state.rows[0].priceUnknown, true);
  assert.equal(state.rows[0].qty, 2);

  const learnedPayload = {
    event_id: 'evt-learned-1',
    line_id: 'line-millet',
    for_bill_line: true,
    spoken_phrase: 'millet bites',
    catalog_item: {
      id: 99,
      name_ta: 'millet bites',
      name_en: 'millet bites',
      unit: 'packet',
      default_price_paise: 2000,
      default_price_inr: 20,
    },
    item: {
      line_id: 'line-millet',
      canonical_item: 'millet bites',
      name_ta: 'millet bites',
      quantity: 2,
      unit: 'packet',
      catalog_item_id: 99,
      unit_price_paise: 2000,
      amount_paise: 4000,
    },
  };

  state = applyProductLearnedToBill(state, learnedPayload);
  assert.equal(state.rows.length, 1);
  assert.equal(state.rows[0].priceUnknown, false);
  assert.equal(state.rows[0].lineTotalPaise, 4000);
  assert.equal(state.rows[0].catalogItemId, 99);

  // Replayed acknowledgement with same event_id must NOT duplicate or double total
  state = applyProductLearnedToBill(state, learnedPayload);
  assert.equal(state.rows.length, 1);
  assert.equal(state.rows[0].lineTotalPaise, 4000);

  // Intentional second purchase (distinct event_id) merges quantity cleanly
  state = applyAddItemsToBill(
    state,
    [
      {
        canonical_item: 'millet bites',
        tamil_label: 'millet bites',
        quantity: 1,
        unit: 'packet',
        catalog_item_id: 99,
        unit_price_paise: 2000,
        amount_paise: 2000,
      },
    ],
    { eventId: 'evt-second-buy' }
  );
  assert.equal(state.rows.length, 1);
  assert.equal(state.rows[0].qty, 3);
  assert.equal(state.rows[0].lineTotalPaise, 6000);
});

test('billDraftState: catalog-only edit (for_bill_line=false) NEVER appends cart rows', () => {
  const empty = createInitialBillDraftState('bill-empty');
  const next = applyProductLearnedToBill(empty, {
    event_id: 'evt-cat-only',
    for_bill_line: false,
    is_correction: true,
    catalog_item: {
      id: 1,
      name_ta: 'அரிசி',
      name_en: 'rice',
      unit: 'kg',
      default_price_paise: 7200,
      default_price_inr: 72,
    },
    item: null,
  });
  assert.equal(next.rows.length, 0);
});

test('billDraftState: delayed server quote correlates by row.id without dropping updates, clobbering edits, or resurrecting deleted rows', () => {
  let state = createInitialBillDraftState('bill-quote');
  state = applyAddItemsToBill(state, [
    { line_id: 'r1', canonical_item: 'rice', tamil_label: 'அரிசி', quantity: 1, unit: 'kg', amount_paise: 6000 },
    { line_id: 'r2', canonical_item: 'noodles', tamil_label: 'நூடுல்ஸ்', quantity: 2, unit: 'packet', amount_paise: 3000 },
  ]);

  const snapshots: QuoteRowSnapshot[] = state.rows.map((r) => ({
    id: r.id,
    item: r.item,
    qty: r.qty,
    unit: r.unit,
  }));

  // While quote is in flight:
  // 1) A 3rd row is added
  state = applyAddItemsToBill(state, [
    { line_id: 'r3', canonical_item: 'sugar', tamil_label: 'சர்க்கரை', quantity: 1, unit: 'kg', amount_paise: 4800 },
  ]);
  // 2) r2 is replaced with Maggi Noodles
  state = applyReplaceBillItemToBill(state, {
    target_line_id: 'r2',
    item: {
      canonical_item: 'Maggi Noodles',
      name_ta: 'மேகி நூடுல்ஸ்',
      quantity: 2,
      unit: 'packet',
      catalog_item_id: 42,
      unit_price_paise: 1400,
      amount_paise: 2800,
    },
  });
  // 3) r1 is deleted by the shopkeeper
  state = removeBillDraftRow(state, 'r1');

  // Delayed quote for original [r1, r2] arrives
  const afterQuote = applyCorrelatedServerQuote(state, 'bill-quote', snapshots, [
    { item: 'rice', qty: 1, unit: 'kg', amount_paise: 6500, unit_price_paise: 6500 },
    { item: 'noodles', qty: 2, unit: 'packet', amount_paise: 3000, unit_price_paise: 1500 },
  ]);

  // r1 must NOT be resurrected, r2 must NOT be clobbered back to generic noodles, r3 remains intact
  assert.equal(afterQuote.rows.length, 2);
  assert.equal(afterQuote.rows.find((r) => r.id === 'r1'), undefined);
  const r2 = afterQuote.rows.find((r) => r.id === 'r2');
  assert.equal(r2?.item, 'Maggi Noodles');
  assert.equal(r2?.lineTotalPaise, 2800);
  assert.ok(afterQuote.rows.find((r) => r.id === 'r3'));

  // Cleared bill ignores late quotes completely
  const cleared = clearBillDraftState();
  const afterStaleBillQuote = applyCorrelatedServerQuote(cleared, 'bill-quote', snapshots, [
    { item: 'rice', qty: 1, unit: 'kg', amount_paise: 6500 },
  ]);
  assert.equal(afterStaleBillQuote.rows.length, 0);
});

test('billDraftState: failed quote marks recoverable error and retry quote clears it', () => {
  let state = createInitialBillDraftState('bill-retry');
  state = applyAddItemsToBill(state, [
    { line_id: 'r1', canonical_item: 'millet bites', tamil_label: 'millet bites', quantity: 2, unit: 'packet', amount_paise: 4000 },
  ]);
  state = markRowsQuoteFailed(state, 'bill-retry', ['r1'], 'Quote failed');
  assert.equal(state.rows[0].quotePending, true);
  assert.equal(state.rows[0].quoteError, 'Quote failed');

  state = applyCorrelatedServerQuote(
    state,
    'bill-retry',
    [{ id: 'r1', item: 'millet bites', qty: 2, unit: 'packet' }],
    [{ item: 'millet bites', qty: 2, unit: 'packet', catalog_item_id: 99, unit_price_paise: 2000, amount_paise: 4000 }]
  );
  assert.equal(state.rows[0].quotePending, false);
  assert.equal(state.rows[0].quoteError, null);
  assert.equal(state.rows[0].lineTotalPaise, 4000);
});
