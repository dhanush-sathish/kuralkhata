/**
 * Pure, deterministic bill-draft state transitions shared across Live actions,
 * typed commands, quick replies, and delayed server quotes.
 *
 * Guarantees:
 * 1. Synchronous ref-backed updates prevent stale-closure overwrites across consecutive events.
 * 2. Event-ID deduplication makes replayed acknowledgements strictly idempotent while
 *    preserving intentional second purchases (distinct event_id).
 * 3. Deleted rows are tracked in `removedLineIds` so delayed quotes or replayed acks never
 *    resurrect removed rows.
 * 4. Catalog-only edits outside billing (`for_bill_line === false`) NEVER append cart rows.
 * 5. Brand replacements update the exact correlated row in-place, preserving `row.id` and qty/unit.
 */

import type { LiveBillRow } from '../types';

export interface BillDraftState {
  billId: string;
  rows: LiveBillRow[];
  appliedEventIds: string[];
  removedLineIds: string[];
}

export interface AddBillItemInput {
  line_id?: string | null;
  canonical_item: string;
  tamil_label?: string;
  spoken_alias?: string | null;
  quantity: number;
  unit: string;
  qty_milli?: number;
  display_qty?: string;
  catalog_item_id?: number | null;
  unit_price_inr?: number;
  unit_price_paise?: number;
  amount_paise?: number;
  line_total_inr?: number;
  explicit_price?: boolean;
  price_unknown?: boolean;
  price_reason?: 'unknown_item' | 'unit_mismatch';
  needs_quantity_check?: boolean;
  sanity_warning?: string | null;
  pending_key?: string | null;
}

export interface ProposeNewProductInput {
  event_id?: string | null;
  line_id?: string | null;
  spoken_phrase: string;
  name_ta: string;
  name_en: string;
  quantity: number;
  unit: string;
}

export interface ProductLearnedInput {
  event_id?: string | null;
  line_id?: string | null;
  for_bill_line?: boolean;
  is_correction?: boolean;
  spoken_phrase?: string;
  catalog_item: {
    id: number;
    name_ta: string;
    name_en: string;
    unit: string;
    default_price_paise: number | null;
    default_price_inr: number | null;
  };
  item?: {
    line_id?: string | null;
    canonical_item: string;
    name_ta: string;
    spoken_alias?: string;
    quantity: number;
    unit: string;
    qty_milli?: number;
    display_qty?: string;
    catalog_item_id?: number;
    price_unknown?: boolean;
    unit_price_paise?: number;
    amount_paise?: number;
    estimated_unit_price_inr?: number;
    estimated_line_total_inr?: number;
  } | null;
}

export interface ReplaceBillItemInput {
  event_id?: string | null;
  target_line_id?: string | null;
  target_item?: string | null;
  item: {
    line_id?: string | null;
    canonical_item: string;
    name_ta?: string;
    spoken_alias?: string | null;
    quantity?: number;
    unit?: string;
    qty_milli?: number;
    display_qty?: string;
    catalog_item_id?: number | null;
    price_unknown?: boolean;
    price_reason?: 'unknown_item' | 'unit_mismatch';
    unit_price_paise?: number;
    amount_paise?: number;
    estimated_unit_price_inr?: number;
    estimated_line_total_inr?: number;
  };
}

export interface QuoteRowSnapshot {
  id: string;
  item: string;
  qty: number;
  unit: string;
  explicitPrice?: boolean;
}

export interface QuotedLinePayload {
  item: string;
  qty: number;
  unit: string;
  qty_milli?: number;
  display_qty?: string;
  catalog_item_id?: number | null;
  unit_price_paise?: number;
  amount_paise?: number;
  amount_inr?: number;
  price_unknown?: boolean;
  price_reason?: 'unknown_item' | 'unit_mismatch';
  needs_quantity_check?: boolean;
  sanity_warning?: string | null;
}

const MAX_BOUNDED_IDS = 200;

function pushBounded(list: string[], id: string): string[] {
  if (!id || list.includes(id)) return list;
  const next = [...list, id];
  return next.length > MAX_BOUNDED_IDS ? next.slice(next.length - MAX_BOUNDED_IDS) : next;
}

function makeBillId(): string {
  return `bill-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function createInitialBillDraftState(billId?: string): BillDraftState {
  return {
    billId: billId || makeBillId(),
    rows: [],
    appliedEventIds: [],
    removedLineIds: [],
  };
}

export function clearBillDraftState(): BillDraftState {
  return createInitialBillDraftState();
}

export function setBillDraftRows(state: BillDraftState, rows: LiveBillRow[]): BillDraftState {
  return {
    ...state,
    rows,
  };
}

export function removeBillDraftRow(state: BillDraftState, rowId: string): BillDraftState {
  const target = state.rows.find((r) => r.id === rowId);
  let removed = pushBounded(state.removedLineIds, rowId);
  if (target?.pendingKey) {
    removed = pushBounded(removed, target.pendingKey);
  }
  return {
    ...state,
    rows: state.rows.filter((r) => r.id !== rowId),
    removedLineIds: removed,
  };
}

function norm(s: string | null | undefined): string {
  return (s || '').trim().toLowerCase();
}

function paiseToRupees(paise: number): number {
  return Math.round(paise) / 100;
}

function hasEventBeenApplied(state: BillDraftState, eventId?: string | null): boolean {
  return Boolean(eventId && state.appliedEventIds.includes(eventId));
}

function wasLineRemoved(state: BillDraftState, lineId?: string | null): boolean {
  return Boolean(lineId && state.removedLineIds.includes(lineId));
}

export function applyAddItemsToBill(
  state: BillDraftState,
  items: AddBillItemInput[],
  opts?: {
    eventId?: string | null;
    mergeSameCatalogUnit?: boolean;
  }
): BillDraftState {
  if (hasEventBeenApplied(state, opts?.eventId)) {
    return state;
  }
  if (!items || items.length === 0) return state;

  const mergeSame = opts?.mergeSameCatalogUnit !== false;
  const nextRows = [...state.rows];

  for (const incoming of items) {
    if (!incoming.canonical_item || !Number.isFinite(incoming.quantity) || incoming.quantity <= 0) {
      continue;
    }
    if (incoming.line_id && wasLineRemoved(state, incoming.line_id)) {
      continue;
    }

    const rowId =
      incoming.line_id ||
      `row-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    // Deduplicate if the exact line_id already exists
    const existingByIdIdx = incoming.line_id
      ? nextRows.findIndex((r) => r.id === incoming.line_id || r.pendingKey === incoming.line_id)
      : -1;

    const priceUnknown = Boolean(incoming.price_unknown);
    const unitPriceInr = priceUnknown
      ? 0
      : typeof incoming.unit_price_paise === 'number'
        ? paiseToRupees(incoming.unit_price_paise)
        : incoming.unit_price_inr ?? 0;
    const lineTotalPaise = priceUnknown
      ? 0
      : typeof incoming.amount_paise === 'number'
        ? incoming.amount_paise
        : Math.round((incoming.line_total_inr ?? 0) * 100);
    const lineTotalInr = priceUnknown ? 0 : Math.round(lineTotalPaise / 100);

    if (existingByIdIdx >= 0) {
      const prev = nextRows[existingByIdIdx];
      nextRows[existingByIdIdx] = {
        ...prev,
        item: incoming.canonical_item,
        tamilLabel: incoming.tamil_label || prev.tamilLabel,
        spokenAlias: incoming.spoken_alias ?? prev.spokenAlias,
        catalogItemId: incoming.catalog_item_id ?? prev.catalogItemId,
        qty: incoming.quantity,
        qtyMilli: incoming.qty_milli ?? prev.qtyMilli,
        displayQty: incoming.display_qty ?? prev.displayQty,
        unit: incoming.unit,
        unitPrice: unitPriceInr,
        unitPricePaise: incoming.unit_price_paise ?? prev.unitPricePaise,
        lineTotal: lineTotalInr,
        lineTotalPaise,
        explicitPrice: incoming.explicit_price ?? prev.explicitPrice,
        priceUnknown,
        priceReason: priceUnknown ? incoming.price_reason : undefined,
        needsQuantityCheck: incoming.needs_quantity_check,
        sanityWarning: incoming.sanity_warning ?? undefined,
        pendingKey: incoming.pending_key ?? prev.pendingKey,
        pendingClarification: priceUnknown,
        quotePending: false,
        quoteError: null,
      };
      continue;
    }

    // Intentional second purchase or addition: merge into matching non-pending row if same SKU + unit
    const matchIdx =
      mergeSame && !priceUnknown && !incoming.explicit_price
        ? nextRows.findIndex(
            (r) =>
              !r.priceUnknown &&
              !r.explicitPrice &&
              ((incoming.catalog_item_id &&
                r.catalogItemId &&
                r.catalogItemId === incoming.catalog_item_id) ||
                norm(r.item) === norm(incoming.canonical_item)) &&
              norm(r.unit) === norm(incoming.unit)
          )
        : -1;

    if (matchIdx >= 0) {
      const prev = nextRows[matchIdx];
      const combinedQty = Math.round((prev.qty + incoming.quantity) * 1000) / 1000;
      const combinedPaise = (prev.lineTotalPaise ?? prev.lineTotal * 100) + lineTotalPaise;
      nextRows[matchIdx] = {
        ...prev,
        qty: combinedQty,
        qtyMilli:
          typeof prev.qtyMilli === 'number' && typeof incoming.qty_milli === 'number'
            ? prev.qtyMilli + incoming.qty_milli
            : undefined,
        displayQty: undefined,
        unitPrice: unitPriceInr || prev.unitPrice,
        unitPricePaise: incoming.unit_price_paise ?? prev.unitPricePaise,
        lineTotal: Math.round(combinedPaise / 100),
        lineTotalPaise: combinedPaise,
        catalogItemId: incoming.catalog_item_id ?? prev.catalogItemId,
        quotePending: false,
        quoteError: null,
      };
      continue;
    }

    nextRows.push({
      id: rowId,
      item: incoming.canonical_item,
      tamilLabel: incoming.tamil_label || incoming.canonical_item,
      spokenAlias: incoming.spoken_alias ?? null,
      catalogItemId: incoming.catalog_item_id ?? null,
      qty: incoming.quantity,
      qtyMilli: incoming.qty_milli,
      displayQty: incoming.display_qty,
      unit: incoming.unit,
      unitPrice: unitPriceInr,
      unitPricePaise: incoming.unit_price_paise,
      lineTotal: lineTotalInr,
      lineTotalPaise,
      explicitPrice: Boolean(incoming.explicit_price),
      priceUnknown,
      priceReason: priceUnknown ? incoming.price_reason : undefined,
      needsQuantityCheck: incoming.needs_quantity_check,
      sanityWarning: incoming.sanity_warning ?? undefined,
      pendingKey: incoming.pending_key ?? (priceUnknown ? rowId : null),
      pendingClarification: priceUnknown,
      quotePending: false,
      quoteError: null,
    });
  }

  return {
    ...state,
    rows: nextRows,
    appliedEventIds: opts?.eventId
      ? pushBounded(state.appliedEventIds, opts.eventId)
      : state.appliedEventIds,
  };
}

export function applyProposeNewProductToBill(
  state: BillDraftState,
  payload: ProposeNewProductInput
): BillDraftState {
  if (hasEventBeenApplied(state, payload.event_id)) {
    return state;
  }
  if (payload.line_id && wasLineRemoved(state, payload.line_id)) {
    return state;
  }

  const nameTa = (payload.name_ta || payload.spoken_phrase || '').trim();
  const nameEn = (payload.name_en || nameTa).trim();
  if (!nameTa) return state;

  const qty = Number(payload.quantity) > 0 ? Number(payload.quantity) : 1;
  const unit = (payload.unit || 'piece').trim();
  const lineId =
    payload.line_id ||
    `live-pending-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

  const existingIdx = state.rows.findIndex(
    (r) =>
      (payload.line_id && (r.id === payload.line_id || r.pendingKey === payload.line_id)) ||
      (r.priceUnknown &&
        (norm(r.tamilLabel) === norm(nameTa) ||
          norm(r.item) === norm(nameEn) ||
          norm(r.spokenAlias) === norm(payload.spoken_phrase)))
  );

  const nextRows = [...state.rows];
  if (existingIdx >= 0) {
    const prev = nextRows[existingIdx];
    nextRows[existingIdx] = {
      ...prev,
      item: nameEn,
      tamilLabel: nameTa,
      spokenAlias: payload.spoken_phrase || prev.spokenAlias,
      qty,
      unit,
      unitPrice: 0,
      lineTotal: 0,
      lineTotalPaise: 0,
      priceUnknown: true,
      priceReason: 'unknown_item',
      pendingKey: payload.line_id || prev.pendingKey || prev.id,
      pendingClarification: true,
    };
  } else {
    nextRows.push({
      id: lineId,
      item: nameEn,
      tamilLabel: nameTa,
      spokenAlias: payload.spoken_phrase || nameTa,
      catalogItemId: null,
      qty,
      unit,
      unitPrice: 0,
      lineTotal: 0,
      lineTotalPaise: 0,
      priceUnknown: true,
      priceReason: 'unknown_item',
      pendingKey: lineId,
      pendingClarification: true,
    });
  }

  return {
    ...state,
    rows: nextRows,
    appliedEventIds: payload.event_id
      ? pushBounded(state.appliedEventIds, payload.event_id)
      : state.appliedEventIds,
  };
}

export function applyProductLearnedToBill(
  state: BillDraftState,
  payload: ProductLearnedInput
): BillDraftState {
  if (hasEventBeenApplied(state, payload.event_id)) {
    return state;
  }

  const cat = payload.catalog_item;
  if (!cat) return state;

  const unitPricePaise = cat.default_price_paise ?? (cat.default_price_inr ?? 0) * 100;
  const unitPriceInr = paiseToRupees(unitPricePaise);
  const correlatedLineId = payload.line_id || payload.item?.line_id || null;

  // Catalog-only edit outside billing: NEVER append a new cart row!
  // Only reprice rows that are ALREADY on the current bill matching this catalog item.
  if (payload.for_bill_line === false) {
    const nextRows = state.rows.map((row) => {
      const sameProduct =
        (row.catalogItemId && row.catalogItemId === cat.id) ||
        norm(row.item) === norm(cat.name_en) ||
        norm(row.tamilLabel) === norm(cat.name_ta);
      if (!sameProduct || row.explicitPrice) return row;
      const newTotalPaise = Math.max(100, Math.round(unitPricePaise * row.qty));
      return {
        ...row,
        catalogItemId: cat.id,
        tamilLabel: cat.name_ta,
        item: cat.name_en,
        unitPrice: unitPriceInr,
        unitPricePaise,
        lineTotalPaise: newTotalPaise,
        lineTotal: Math.round(newTotalPaise / 100),
        priceUnknown: false,
        priceReason: undefined,
        pendingClarification: false,
      };
    });
    return {
      ...state,
      rows: nextRows,
      appliedEventIds: payload.event_id
        ? pushBounded(state.appliedEventIds, payload.event_id)
        : state.appliedEventIds,
    };
  }

  // Never resurrect a row that the shopkeeper explicitly deleted
  if (correlatedLineId && wasLineRemoved(state, correlatedLineId)) {
    return {
      ...state,
      appliedEventIds: payload.event_id
        ? pushBounded(state.appliedEventIds, payload.event_id)
        : state.appliedEventIds,
    };
  }

  const spokenLc = norm(payload.spoken_phrase);
  const nameTaLc = norm(cat.name_ta);
  const nameEnLc = norm(cat.name_en);

  // Locate correlated row in priority order:
  // 1. Exact line_id / pendingKey match
  // 2. Unpriced / pending row matching spoken_phrase, name_ta, or name_en
  // 3. Existing row matching catalog_item_id or canonical/tamil name (for price corrections or replayed acks without event_id)
  let targetIdx = -1;
  if (correlatedLineId) {
    targetIdx = state.rows.findIndex(
      (r) => r.id === correlatedLineId || r.pendingKey === correlatedLineId
    );
  }
  if (targetIdx < 0) {
    targetIdx = state.rows.findIndex(
      (r) =>
        r.priceUnknown &&
        ((spokenLc &&
          (norm(r.spokenAlias) === spokenLc ||
            norm(r.item) === spokenLc ||
            norm(r.tamilLabel) === spokenLc)) ||
          norm(r.tamilLabel) === nameTaLc ||
          norm(r.item) === nameEnLc)
    );
  }
  if (targetIdx < 0) {
    targetIdx = state.rows.findIndex(
      (r) =>
        (r.catalogItemId && r.catalogItemId === cat.id) ||
        norm(r.item) === nameEnLc ||
        norm(r.tamilLabel) === nameTaLc ||
        (spokenLc && norm(r.spokenAlias) === spokenLc)
    );
  }

  const nextRows = [...state.rows];
  if (targetIdx >= 0) {
    const prev = nextRows[targetIdx];
    const lineItem = payload.item;
    const qty =
      typeof lineItem?.quantity === 'number' && lineItem.quantity > 0 && prev.priceUnknown
        ? lineItem.quantity
        : prev.qty;
    const unit = lineItem?.unit && prev.priceUnknown ? lineItem.unit : prev.unit;
    const serverPaise =
      typeof lineItem?.amount_paise === 'number' &&
      lineItem.amount_paise > 0 &&
      Math.abs((lineItem.quantity ?? qty) - qty) < 0.0001
        ? lineItem.amount_paise
        : Math.max(100, Math.round(unitPricePaise * qty));

    nextRows[targetIdx] = {
      ...prev,
      item: cat.name_en,
      tamilLabel: cat.name_ta,
      catalogItemId: cat.id,
      qty,
      unit,
      qtyMilli: lineItem?.qty_milli ?? prev.qtyMilli,
      displayQty: lineItem?.display_qty ?? prev.displayQty,
      unitPrice: unitPriceInr,
      unitPricePaise,
      lineTotal: Math.round(serverPaise / 100),
      lineTotalPaise: serverPaise,
      priceUnknown: false,
      priceReason: undefined,
      pendingClarification: false,
      quotePending: false,
      quoteError: null,
    };
  } else if (payload.item) {
    const line = payload.item;
    const lineTotalPaise =
      line.amount_paise ?? Math.max(100, Math.round(unitPricePaise * line.quantity));
    const newId =
      correlatedLineId || `live-learned-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    nextRows.push({
      id: newId,
      item: cat.name_en,
      tamilLabel: cat.name_ta,
      spokenAlias: line.spoken_alias || payload.spoken_phrase || cat.name_ta,
      catalogItemId: cat.id,
      qty: line.quantity,
      qtyMilli: line.qty_milli,
      displayQty: line.display_qty,
      unit: line.unit,
      unitPrice: unitPriceInr,
      unitPricePaise,
      lineTotal: Math.round(lineTotalPaise / 100),
      lineTotalPaise,
      priceUnknown: false,
      pendingKey: correlatedLineId,
      pendingClarification: false,
      quotePending: false,
      quoteError: null,
    });
  }

  return {
    ...state,
    rows: nextRows,
    appliedEventIds: payload.event_id
      ? pushBounded(state.appliedEventIds, payload.event_id)
      : state.appliedEventIds,
  };
}

export function applyReplaceBillItemToBill(
  state: BillDraftState,
  payload: ReplaceBillItemInput
): BillDraftState {
  if (hasEventBeenApplied(state, payload.event_id)) {
    return state;
  }

  let targetIdx = -1;
  if (payload.target_line_id) {
    targetIdx = state.rows.findIndex(
      (r) => r.id === payload.target_line_id || r.pendingKey === payload.target_line_id
    );
  }
  if (targetIdx < 0 && payload.target_item) {
    const targetLc = norm(payload.target_item);
    targetIdx = state.rows.findIndex(
      (r) => norm(r.item) === targetLc || norm(r.tamilLabel) === targetLc
    );
  }
  if (targetIdx < 0) return state;

  const prev = state.rows[targetIdx];
  const nextItem = payload.item;
  const priceUnknown = Boolean(nextItem.price_unknown);
  const nextQty =
    typeof nextItem.quantity === 'number' && nextItem.quantity > 0 ? nextItem.quantity : prev.qty;
  const nextUnit = nextItem.unit && nextItem.unit.trim() ? nextItem.unit.trim() : prev.unit;
  const unitPriceInr = priceUnknown
    ? 0
    : typeof nextItem.unit_price_paise === 'number'
      ? paiseToRupees(nextItem.unit_price_paise)
      : nextItem.estimated_unit_price_inr ?? 0;
  const lineTotalPaise = priceUnknown
    ? 0
    : typeof nextItem.amount_paise === 'number'
      ? nextItem.amount_paise
      : Math.round((nextItem.estimated_line_total_inr ?? 0) * 100);

  const nextRows = [...state.rows];
  nextRows[targetIdx] = {
    ...prev,
    // Strictly preserve row ID so correlated edits, quotes, and UI keys stay bound to this line!
    id: prev.id,
    item: nextItem.canonical_item,
    tamilLabel: nextItem.name_ta || nextItem.canonical_item,
    spokenAlias: nextItem.spoken_alias ?? nextItem.canonical_item,
    catalogItemId: nextItem.catalog_item_id ?? null,
    qty: nextQty,
    unit: nextUnit,
    qtyMilli: nextItem.qty_milli,
    displayQty: nextItem.display_qty,
    unitPrice: unitPriceInr,
    unitPricePaise: nextItem.unit_price_paise,
    lineTotal: priceUnknown ? 0 : Math.round(lineTotalPaise / 100),
    lineTotalPaise,
    explicitPrice: false,
    priceUnknown,
    priceReason: priceUnknown ? nextItem.price_reason ?? 'unknown_item' : undefined,
    pendingKey: priceUnknown ? prev.id : prev.pendingKey,
    pendingClarification: priceUnknown,
    quotePending: false,
    quoteError: null,
  };

  return {
    ...state,
    rows: nextRows,
    appliedEventIds: payload.event_id
      ? pushBounded(state.appliedEventIds, payload.event_id)
      : state.appliedEventIds,
  };
}

/**
 * Applies a delayed server quote response correlated by billId + row.id + unchanged snapshot.
 * - Ignores responses for a cleared/previous bill (`requestedBillId !== state.billId`).
 * - Applies quote updates even if OTHER rows were added or removed while the quote was in flight!
 * - Never overwrites a row whose item/qty/unit changed after the quote was requested.
 * - Never resurrects rows that were deleted while the quote was in flight.
 */
export function applyCorrelatedServerQuote(
  state: BillDraftState,
  requestedBillId: string,
  snapshots: QuoteRowSnapshot[],
  quotedItems: QuotedLinePayload[]
): BillDraftState {
  if (requestedBillId !== state.billId) {
    return state;
  }

  const quoteByRowId = new Map<string, { snap: QuoteRowSnapshot; quoted: QuotedLinePayload }>();
  snapshots.forEach((snap, idx) => {
    const quoted = quotedItems[idx];
    if (quoted) {
      quoteByRowId.set(snap.id, { snap, quoted });
    }
  });

  if (quoteByRowId.size === 0) return state;

  let changed = false;
  const nextRows = state.rows.map((row) => {
    const entry = quoteByRowId.get(row.id);
    if (!entry) return row;

    const { snap, quoted } = entry;
    // Do not clobber newer edits (e.g. brand replacement or qty change) made while quote was in flight!
    if (
      norm(row.item) !== norm(snap.item) ||
      Math.abs(row.qty - snap.qty) > 0.0001 ||
      norm(row.unit) !== norm(snap.unit)
    ) {
      return row;
    }

    const priceUnknown = Boolean(quoted.price_unknown);
    const amountPaise = priceUnknown ? 0 : quoted.amount_paise ?? 0;
    const unitPriceInr = priceUnknown
      ? 0
      : typeof quoted.unit_price_paise === 'number'
        ? paiseToRupees(quoted.unit_price_paise)
        : row.unitPrice;
    const lineTotalInr = priceUnknown
      ? 0
      : typeof quoted.amount_inr === 'number'
        ? quoted.amount_inr
        : Math.round(amountPaise / 100);

    changed = true;
    return {
      ...row,
      catalogItemId: quoted.catalog_item_id ?? row.catalogItemId,
      qtyMilli: quoted.qty_milli ?? row.qtyMilli,
      displayQty: quoted.display_qty ?? row.displayQty,
      unitPrice: unitPriceInr,
      unitPricePaise: quoted.unit_price_paise ?? row.unitPricePaise,
      lineTotal: lineTotalInr,
      lineTotalPaise: amountPaise,
      priceUnknown,
      priceReason: priceUnknown ? quoted.price_reason : undefined,
      needsQuantityCheck: quoted.needs_quantity_check,
      sanityWarning: quoted.sanity_warning ?? undefined,
      pendingClarification: priceUnknown ? row.pendingClarification : false,
      quotePending: false,
      quoteError: null,
    };
  });

  return changed ? { ...state, rows: nextRows } : state;
}

export function markRowsQuoteFailed(
  state: BillDraftState,
  requestedBillId: string,
  rowIds: string[],
  errorMessage: string
): BillDraftState {
  if (requestedBillId !== state.billId || rowIds.length === 0) return state;
  const targetSet = new Set(rowIds);
  return {
    ...state,
    rows: state.rows.map((row) =>
      targetSet.has(row.id)
        ? { ...row, quotePending: true, quoteError: errorMessage }
        : row
    ),
  };
}
