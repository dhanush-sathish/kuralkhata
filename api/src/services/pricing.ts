/**
 * Deterministic server-side integer-paise pricing calculator for KuralKhata.
 *
 * Non-negotiable money rules:
 *  - All currency calculations happen in integer paise (1 INR = 100 paise).
 *  - Fixed-precision milli-units (1 kg = 1000 g, 1 litre = 1000 ml, 1.75 kg = 1750 g).
 *  - Line-level round-half-up to nearest paise using BigInt arithmetic (ZERO floating-point drift).
 *  - Bill total is the exact sum of rounded line paise.
 *  - ZERO ₹50 fallback: missing catalog price or incompatible unit sets price_unknown = true and blocks commit.
 */

import type { LedgerItem } from '../types.js';
import type { CatalogItemRecord } from './catalog.js';
import {
  areUnitsCompatible,
  checkQuantitySanity,
  formatCanonicalDisplayQty,
  normalizeCanonicalUnit,
  toMilliUnits,
} from './quantityGrammar.js';

export interface PricedLineInput {
  item: string;
  qty: number;
  unit: string;
  catalog_item_id?: number;
  explicit_price_paise?: number | null;
  explicit_price_inr?: number | null;
  explicit_price?: boolean;
  unit_assumed?: boolean;
  quantity_confirmed?: boolean;
}

export interface CatalogPriceSnapshotEntry {
  catalog_item_id: number;
  name_en: string;
  unit: string;
  default_price_paise: number;
  pack_size_milli: number | null;
}

export interface DraftQuoteResult {
  items: LedgerItem[];
  total_paise: number;
  total_inr: number;
  has_blockers: boolean;
  blockers: string[];
  catalog_snapshot: CatalogPriceSnapshotEntry[];
}

/**
 * Exact integer round-half-up division for non-negative BigInt numerator & positive BigInt denominator.
 * Example: 7962500 / 1000 -> 7962.5 -> 7963.
 */
export function roundHalfUpDiv(numerator: bigint, denominator: bigint): number {
  if (denominator <= 0n) {
    throw new Error('Denominator must be positive');
  }
  if (numerator <= 0n) return 0;
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  const rounded = remainder * 2n >= denominator ? quotient + 1n : quotient;
  return Number(rounded);
}

/**
 * Converts a rupee value (e.g. 45.50 or 60) to integer paise cleanly.
 */
export function rupeesToPaise(rupees: number): number {
  if (!Number.isFinite(rupees)) return 0;
  return Math.round(rupees * 100);
}

/**
 * Converts integer paise to nearest integer rupee (for legacy `*_inr` fields).
 */
export function paiseToRoundedRupees(paise: number): number {
  if (!Number.isFinite(paise) || paise <= 0) return 0;
  return roundHalfUpDiv(BigInt(Math.round(paise)), 100n);
}

/**
 * Formats integer paise for user-facing display:
 * - Always shows 2 decimal places when fractional paise exist (`6775 -> "67.75"`).
 * - Uses Indian grouping (`121500 -> "1,215.00"` when `alwaysDecimals = true`, else `"1,215"`).
 */
export function formatPaiseInr(paise: number, alwaysDecimals = false): string {
  const safe = Math.round(Number.isFinite(paise) ? paise : 0);
  const negative = safe < 0;
  const abs = Math.abs(safe);
  const whole = Math.floor(abs / 100);
  const rem = abs % 100;
  const formattedWhole = whole.toLocaleString('en-IN');
  const sign = negative ? '-' : '';
  if (alwaysDecimals || rem !== 0) {
    return `${sign}${formattedWhole}.${String(rem).padStart(2, '0')}`;
  }
  return `${sign}${formattedWhole}`;
}

export function getCatalogPricePaise(cat: CatalogItemRecord | undefined | null): number | null {
  if (!cat) return null;
  if (
    typeof cat.default_price_paise === 'number' &&
    Number.isSafeInteger(cat.default_price_paise) &&
    cat.default_price_paise > 0
  ) {
    return cat.default_price_paise;
  }
  if (
    typeof cat.default_price_inr === 'number' &&
    Number.isFinite(cat.default_price_inr) &&
    cat.default_price_inr > 0
  ) {
    return rupeesToPaise(cat.default_price_inr);
  }
  return null;
}

/**
 * Computes exact integer-paise price for a single bill line using fixed-precision milli-units.
 */
export function computeLineAmountPaise(params: {
  qty: number;
  spokenUnit: string;
  catalogUnit: string;
  unitPricePaise: number;
  packSizeMilli?: number | null;
}): number | null {
  const { qty, spokenUnit, catalogUnit, unitPricePaise, packSizeMilli } = params;
  if (!Number.isFinite(qty) || qty <= 0 || !Number.isSafeInteger(unitPricePaise) || unitPricePaise <= 0) {
    return null;
  }
  const c = normalizeCanonicalUnit(catalogUnit);
  const s = normalizeCanonicalUnit(spokenUnit);
  if (!c || !s || !areUnitsCompatible(c, s, packSizeMilli)) {
    return null;
  }

  const priceBig = BigInt(unitPricePaise);
  const qtyMilli = BigInt(Math.round(qty * 1000));

  if (c === s) {
    // qty * unitPricePaise = (qtyMilli * priceBig) / 1000
    return roundHalfUpDiv(qtyMilli * priceBig, 1000n);
  }

  // kg <-> g
  if (c === 'kg' && s === 'g') {
    // (qty_g / 1000) * price_per_kg = (qtyMilli * priceBig) / 1_000_000
    return roundHalfUpDiv(qtyMilli * priceBig, 1_000_000n);
  }
  if (c === 'g' && s === 'kg') {
    // qty_kg * 1000 * price_per_g = qtyMilli * priceBig
    return Number(qtyMilli * priceBig);
  }

  // litre <-> ml
  if (c === 'litre' && s === 'ml') {
    return roundHalfUpDiv(qtyMilli * priceBig, 1_000_000n);
  }
  if (c === 'ml' && s === 'litre') {
    return Number(qtyMilli * priceBig);
  }

  // Configured pack size (packSizeMilli = grams or ml per bag/packet)
  if (typeof packSizeMilli === 'number' && packSizeMilli > 0) {
    const packBig = BigInt(Math.round(packSizeMilli));
    const isPack = (u: string) => u === 'bag' || u === 'packet';
    if (isPack(c) && (s === 'g' || s === 'ml')) {
      // (qty_g / packSizeMilli) * price_per_pack = (qtyMilli * priceBig) / (packBig * 1000)
      return roundHalfUpDiv(qtyMilli * priceBig, packBig * 1000n);
    }
    if (isPack(c) && (s === 'kg' || s === 'litre')) {
      // (qty_kg * 1000 / packSizeMilli) * price_per_pack = (qtyMilli * priceBig) / packBig
      return roundHalfUpDiv(qtyMilli * priceBig, packBig);
    }
    if ((c === 'kg' || c === 'litre') && isPack(s)) {
      // qty_packs * (packSizeMilli / 1000) * price_per_kg = (qtyMilli * packBig * priceBig) / 1_000_000
      return roundHalfUpDiv(qtyMilli * packBig * priceBig, 1_000_000n);
    }
    if ((c === 'g' || c === 'ml') && isPack(s)) {
      // qty_packs * packSizeMilli * price_per_g = (qtyMilli * packBig * priceBig) / 1000
      return roundHalfUpDiv(qtyMilli * packBig * priceBig, 1000n);
    }
  }

  return null;
}

export function priceBillLine(
  input: PricedLineInput,
  catalogItem?: CatalogItemRecord | null
): { line: LedgerItem; snapshot?: CatalogPriceSnapshotEntry; blockers: string[] } {
  const canonicalUnit = normalizeCanonicalUnit(input.unit) ?? input.unit;
  const qty = Math.round(input.qty * 1000) / 1000;
  const qtyMilli = toMilliUnits(qty, canonicalUnit);
  const displayQty = formatCanonicalDisplayQty(qty, canonicalUnit);
  const sanity = checkQuantitySanity(qty, canonicalUnit);
  const blockers: string[] = [];

  if (sanity.needsCheck && !input.quantity_confirmed) {
    blockers.push(sanity.warning || `Check quantity for ${input.item}`);
  }

  const explicitPaise =
    typeof input.explicit_price_paise === 'number' &&
    Number.isSafeInteger(input.explicit_price_paise) &&
    input.explicit_price_paise > 0
      ? input.explicit_price_paise
      : input.explicit_price &&
          typeof input.explicit_price_inr === 'number' &&
          Number.isFinite(input.explicit_price_inr) &&
          input.explicit_price_inr > 0
        ? rupeesToPaise(input.explicit_price_inr)
        : null;

  if (explicitPaise !== null) {
    const unitPricePaise = qty > 0 ? Math.round(explicitPaise / qty) : explicitPaise;
    const line: LedgerItem = {
      item: input.item,
      qty,
      unit: canonicalUnit,
      qty_milli: qtyMilli,
      display_qty: displayQty,
      unit_price_paise: unitPricePaise,
      amount_paise: explicitPaise,
      amount_inr: paiseToRoundedRupees(explicitPaise),
      explicit_price: true,
      ...(catalogItem ? { catalog_item_id: catalogItem.id } : {}),
      ...(input.unit_assumed ? { unit_assumed: true } : {}),
      ...(sanity.needsCheck
        ? {
            needs_quantity_check: !input.quantity_confirmed,
            quantity_confirmed: Boolean(input.quantity_confirmed),
            sanity_warning: sanity.warning,
          }
        : {}),
    };
    return { line, blockers };
  }

  const catalogPricePaise = getCatalogPricePaise(catalogItem);
  if (!catalogItem || catalogPricePaise === null) {
    blockers.push(`Price unknown for "${input.item}"`);
    return {
      line: {
        item: input.item,
        qty,
        unit: canonicalUnit,
        qty_milli: qtyMilli,
        display_qty: displayQty,
        price_unknown: true,
        price_reason: 'unknown_item',
        ...(catalogItem ? { catalog_item_id: catalogItem.id } : {}),
        ...(input.unit_assumed ? { unit_assumed: true } : {}),
        ...(sanity.needsCheck
          ? {
              needs_quantity_check: !input.quantity_confirmed,
              quantity_confirmed: Boolean(input.quantity_confirmed),
              sanity_warning: sanity.warning,
            }
          : {}),
      },
      blockers,
    };
  }

  const computedPaise = computeLineAmountPaise({
    qty,
    spokenUnit: canonicalUnit,
    catalogUnit: catalogItem.unit,
    unitPricePaise: catalogPricePaise,
    packSizeMilli: catalogItem.pack_size_milli ?? null,
  });

  if (computedPaise === null) {
    blockers.push(
      `Incompatible unit for "${catalogItem.name_en}": catalog uses ${catalogItem.unit}, bill has ${canonicalUnit}`
    );
    return {
      line: {
        item: catalogItem.name_en,
        qty,
        unit: canonicalUnit,
        qty_milli: qtyMilli,
        display_qty: displayQty,
        catalog_item_id: catalogItem.id,
        unit_price_paise: catalogPricePaise,
        price_unknown: true,
        price_reason: 'unit_mismatch',
        ...(input.unit_assumed ? { unit_assumed: true } : {}),
        ...(sanity.needsCheck
          ? {
              needs_quantity_check: !input.quantity_confirmed,
              quantity_confirmed: Boolean(input.quantity_confirmed),
              sanity_warning: sanity.warning,
            }
          : {}),
      },
      blockers,
    };
  }

  return {
    line: {
      item: catalogItem.name_en,
      qty,
      unit: canonicalUnit,
      qty_milli: qtyMilli,
      display_qty: displayQty,
      catalog_item_id: catalogItem.id,
      unit_price_paise: catalogPricePaise,
      amount_paise: computedPaise,
      amount_inr: paiseToRoundedRupees(computedPaise),
      ...(input.unit_assumed ? { unit_assumed: true } : {}),
      ...(sanity.needsCheck
        ? {
            needs_quantity_check: !input.quantity_confirmed,
            quantity_confirmed: Boolean(input.quantity_confirmed),
            sanity_warning: sanity.warning,
          }
        : {}),
    },
    snapshot: {
      catalog_item_id: catalogItem.id,
      name_en: catalogItem.name_en,
      unit: catalogItem.unit,
      default_price_paise: catalogPricePaise,
      pack_size_milli: catalogItem.pack_size_milli ?? null,
    },
    blockers,
  };
}

/**
 * Quotes an entire bill draft deterministically against the shop's server-owned catalog.
 * Line-level round-half-up is applied to each line before summing.
 */
export function quoteBillDraft(
  inputs: PricedLineInput[],
  catalogItems: CatalogItemRecord[]
): DraftQuoteResult {
  const byId = new Map<number, CatalogItemRecord>();
  const byName = new Map<string, CatalogItemRecord>();
  for (const cat of catalogItems) {
    byId.set(cat.id, cat);
    byName.set(cat.name_en.trim().toLowerCase(), cat);
    byName.set(cat.name_ta.trim().toLowerCase(), cat);
    for (const al of cat.aliases ?? []) {
      const k = al.alias.trim().toLowerCase();
      if (k && !byName.has(k)) byName.set(k, cat);
    }
  }

  const items: LedgerItem[] = [];
  const blockers: string[] = [];
  const snapshotMap = new Map<number, CatalogPriceSnapshotEntry>();
  let totalPaise = 0;

  for (const raw of inputs) {
    const clean = raw.item.trim().toLowerCase();
    const cat =
      (typeof raw.catalog_item_id === 'number' ? byId.get(raw.catalog_item_id) : undefined) ??
      byName.get(clean) ??
      null;

    const priced = priceBillLine(raw, cat);
    items.push(priced.line);
    blockers.push(...priced.blockers);
    if (priced.snapshot) {
      snapshotMap.set(priced.snapshot.catalog_item_id, priced.snapshot);
    }
    if (typeof priced.line.amount_paise === 'number' && !priced.line.price_unknown) {
      totalPaise += priced.line.amount_paise;
    }
  }

  return {
    items,
    total_paise: totalPaise,
    total_inr: paiseToRoundedRupees(totalPaise),
    has_blockers: blockers.length > 0,
    blockers,
    catalog_snapshot: Array.from(snapshotMap.values()),
  };
}
