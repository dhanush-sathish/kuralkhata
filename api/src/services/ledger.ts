import crypto from 'node:crypto';
import type pg from 'pg';
import { DEFAULT_SHOP_ID } from '../config.js';
import type {
  ConsistencyReport,
  CustomerWithBalance,
  DashboardSummary,
  LedgerEntryRecord,
  LedgerItem,
  PaymentMode,
  SalesHourBucket,
} from '../types.js';
import { formatInr } from '../utils/format.js';
import {
  levenshteinDistance,
  normalizeTamilText,
  normalizeTanglishText,
  tamilPhoneticKey,
  tanglishPhoneticKey,
} from './catalog.js';
import { formatPaiseInr, paiseToRoundedRupees, rupeesToPaise } from './pricing.js';

export const MAX_AMOUNT_INR = 1_000_000;
export const MAX_AMOUNT_PAISE = MAX_AMOUNT_INR * 100;
export const IST_TIMEZONE = 'Asia/Kolkata';
export const IST_OFFSET_MS = 330 * 60 * 1000; // UTC+05:30 fixed (no DST in India)

export function getIstDateKey(date: Date): string {
  const shifted = new Date(date.getTime() + IST_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getIstHour(date: Date): number {
  const shifted = new Date(date.getTime() + IST_OFFSET_MS);
  return shifted.getUTCHours();
}

export function getIstDayBounds(dateOrKey?: Date | string): {
  dateIst: string;
  startUtc: Date;
  endUtcExclusive: Date;
} {
  let dateIst: string;
  if (typeof dateOrKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateOrKey)) {
    dateIst = dateOrKey;
  } else {
    const ref = dateOrKey instanceof Date ? dateOrKey : new Date();
    dateIst = getIstDateKey(ref);
  }
  const [year, month, day] = dateIst.split('-').map(Number);
  const startUtcMs = Date.UTC(year, month - 1, day, 0, 0, 0, 0) - IST_OFFSET_MS;
  const endUtcExclusiveMs = startUtcMs + 24 * 60 * 60 * 1000;
  return {
    dateIst,
    startUtc: new Date(startUtcMs),
    endUtcExclusive: new Date(endUtcExclusiveMs),
  };
}

function assertInteger(value: unknown, label = 'amount'): number {
  const num =
    typeof value === 'string' && /^-?\d+$/.test(value.trim()) ? Number(value) : value;
  if (typeof num !== 'number' || !Number.isSafeInteger(num)) {
    throw new AppError(`${label} must be an integer.`);
  }
  return num;
}

const UNIT_ALIASES: Record<string, string> = {
  kg: 'kg',
  kilo: 'kg',
  kilos: 'kg',
  kilogram: 'kg',
  kilograms: 'kg',
  g: 'g',
  gm: 'g',
  gms: 'g',
  gram: 'g',
  grams: 'g',
  l: 'litre',
  ltr: 'litre',
  liter: 'litre',
  liters: 'litre',
  litre: 'litre',
  litres: 'litre',
  ml: 'ml',
  packet: 'packet',
  packets: 'packet',
  pkt: 'packet',
  pkts: 'packet',
  pack: 'packet',
  piece: 'piece',
  pieces: 'piece',
  pc: 'piece',
  pcs: 'piece',
  unit: 'unit',
  units: 'unit',
  dozen: 'dozen',
  bag: 'bag',
  bags: 'bag',
  bottle: 'bottle',
  bottles: 'bottle',
};

export const ALLOWED_UNITS = new Set(Object.values(UNIT_ALIASES));

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(message: string, statusCode = 400, code = 'VALIDATION_ERROR') {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

let defaultPool: pg.Pool | null = null;
let defaultShopName = 'Sri Murugan Maligai';
let defaultTimezone = IST_TIMEZONE;

export function configureLedgerService(opts: {
  pool: pg.Pool;
  shopId?: string;
  shopName?: string;
  timezone?: string;
}): void {
  defaultPool = opts.pool;
  if (opts.shopName) defaultShopName = opts.shopName;
  if (opts.timezone) defaultTimezone = opts.timezone;
}

function resolvePool(pool?: pg.Pool): pg.Pool {
  const target = pool ?? defaultPool;
  if (!target) {
    throw new Error('Ledger service database pool is not configured');
  }
  return target;
}

export function normalizeUnit(unit: string | undefined | null): string {
  const raw = (unit || 'unit').trim().toLowerCase();
  const mapped = UNIT_ALIASES[raw];
  if (!mapped) {
    throw new AppError(
      `Unsupported unit "${unit}". Allowed: kg, g, litre, ml, packet, piece, unit, dozen, bag, bottle.`
    );
  }
  return mapped;
}

export function validateAmountInr(amount: unknown, label = 'amount_inr'): number {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || !Number.isSafeInteger(amount)) {
    throw new AppError(`${label} must be a whole integer in INR.`);
  }
  if (amount <= 0 || amount > MAX_AMOUNT_INR) {
    throw new AppError(`${label} must be between 1 and ${MAX_AMOUNT_INR}.`);
  }
  return amount;
}

export function validateAmountPaise(amountPaise: unknown, label = 'amount_paise'): number {
  if (
    typeof amountPaise !== 'number' ||
    !Number.isFinite(amountPaise) ||
    !Number.isSafeInteger(amountPaise)
  ) {
    throw new AppError(`${label} must be a whole integer in paise.`);
  }
  if (amountPaise <= 0 || amountPaise > MAX_AMOUNT_PAISE) {
    throw new AppError(`${label} must be between 1 and ${MAX_AMOUNT_PAISE}.`);
  }
  return amountPaise;
}

function resolveAmounts(
  amountInr: number,
  amountPaiseOption?: number
): { amountPaise: number; amountInrRounded: number } {
  if (amountPaiseOption !== undefined) {
    const validPaise = validateAmountPaise(amountPaiseOption);
    return {
      amountPaise: validPaise,
      amountInrRounded: Math.max(1, paiseToRoundedRupees(validPaise)),
    };
  }
  const validInr = validateAmountInr(amountInr);
  return {
    amountPaise: rupeesToPaise(validInr),
    amountInrRounded: validInr,
  };
}

function validateQty(qty: unknown): number {
  if (typeof qty !== 'number' || !Number.isFinite(qty) || qty <= 0 || qty > 10_000) {
    throw new AppError('qty must be a positive number up to 10,000.');
  }
  return Math.round(qty * 1000) / 1000;
}

export function normalizeItemsList(
  items: LedgerItem[],
  totalAmountInr: number,
  totalAmountPaise?: number
): LedgerItem[] {
  const effectivePaise = totalAmountPaise ?? rupeesToPaise(totalAmountInr);
  if (!Array.isArray(items) || items.length === 0) {
    return [
      {
        item: 'groceries',
        qty: 1,
        unit: 'unit',
        amount_inr: totalAmountInr,
        amount_paise: effectivePaise,
      },
    ];
  }
  return items.map((entry) => {
    const itemName = typeof entry.item === 'string' ? entry.item.trim() : '';
    if (!itemName) {
      throw new AppError('Each item must have a non-empty name.');
    }
    const qty = entry.qty === undefined ? 1 : validateQty(entry.qty);
    const unit = normalizeUnit(entry.unit);
    const linePaise =
      entry.amount_paise !== undefined
        ? validateAmountPaise(entry.amount_paise, 'item.amount_paise')
        : entry.amount_inr !== undefined
          ? rupeesToPaise(validateAmountInr(entry.amount_inr, 'item.amount_inr'))
          : undefined;
    return {
      item: itemName,
      qty,
      unit,
      ...(entry.qty_milli !== undefined ? { qty_milli: entry.qty_milli } : {}),
      ...(entry.display_qty ? { display_qty: entry.display_qty } : {}),
      ...(entry.catalog_item_id !== undefined ? { catalog_item_id: entry.catalog_item_id } : {}),
      ...(entry.unit_price_paise !== undefined ? { unit_price_paise: entry.unit_price_paise } : {}),
      ...(linePaise !== undefined
        ? {
            amount_paise: linePaise,
            amount_inr: Math.max(1, paiseToRoundedRupees(linePaise)),
          }
        : {}),
      ...(entry.explicit_price ? { explicit_price: true } : {}),
      ...(entry.unit_assumed ? { unit_assumed: true } : {}),
      ...(entry.quantity_confirmed ? { quantity_confirmed: true } : {}),
    };
  });
}

function mapEntryRow(row: Record<string, unknown>): LedgerEntryRecord {
  const amountInr = assertInteger(row.amount_inr, 'row.amount_inr');
  const amountPaise =
    row.amount_paise !== undefined && row.amount_paise !== null
      ? assertInteger(row.amount_paise, 'row.amount_paise')
      : amountInr * 100;
  return {
    id: Number(row.id),
    shop_id: String(row.shop_id ?? DEFAULT_SHOP_ID),
    ledger: row.ledger as 'general' | 'khata',
    customer_id: row.customer_id === null ? null : Number(row.customer_id),
    customer_name: (row.customer_name as string | null | undefined) ?? null,
    customer_name_ta: (row.customer_name_ta as string | null | undefined) ?? null,
    customer_area: (row.customer_area as string | null | undefined) ?? null,
    entry_type: row.entry_type as LedgerEntryRecord['entry_type'],
    items: Array.isArray(row.items) ? (row.items as LedgerItem[]) : [],
    amount_inr: amountInr,
    amount_paise: amountPaise,
    payment_mode: row.payment_mode as PaymentMode,
    idempotency_key: String(row.idempotency_key),
    reverses_entry_id: row.reverses_entry_id === null ? null : Number(row.reverses_entry_id),
    is_reversed: Boolean(row.is_reversed),
    notes: String(row.notes ?? ''),
    created_at:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

export interface LedgerWriteOptions {
  pool?: pg.Pool;
  shop_id?: string;
  idempotency_key?: string;
  notes?: string;
  payment_mode?: 'cash' | 'upi';
  shop_name?: string;
  items?: LedgerItem[];
  amount_paise?: number;
  created_at?: Date;
}

function isUniqueIdempotencyViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: string }).code;
  const msg = err instanceof Error ? err.message : String(err);
  return code === '23505' && (msg.includes('idempotency_key') || msg.includes('ledger_entries'));
}

const COMMON_TAMIL_NAME_PAIRS: Array<[string, string]> = [
  ['murugan', 'முருகன்'],
  ['arjun', 'அர்ஜுன்'],
  ['karthik', 'கார்த்திக்'],
  ['selvam', 'செல்வம்'],
  ['lakshmi', 'லட்சுமி'],
  ['meena', 'மீனா'],
  ['kumar', 'குமார்'],
  ['raja', 'ராஜா'],
  ['ravi', 'ரவி'],
  ['suresh', 'சுரேஷ்'],
  ['ramesh', 'ரமேஷ்'],
  ['ganesh', 'கணேஷ்'],
  ['priya', 'பிரியா'],
  ['kavitha', 'கவிதா'],
  ['anitha', 'அனிதா'],
  ['senthil', 'செந்தில்'],
  ['velu', 'வேலு'],
  ['bala', 'பாலா'],
  ['mani', 'மணி'],
  ['siva', 'சிவா'],
  ['shiva', 'சிவா'],
  ['devi', 'தேவி'],
  ['vijay', 'விஜய்'],
  ['ajith', 'அஜித்'],
  ['prakash', 'பிரகாஷ்'],
  ['mahesh', 'மகேஷ்'],
  ['saravanan', 'சரவணன்'],
  ['vignesh', 'விக்னேஷ்'],
  ['deepa', 'தீபா'],
];

/**
 * Produces an editable Tamil + English customer name pair from spoken Tamil or Latin input.
 */
export function buildCustomerNamePair(rawName: string): { name_en: string; name_ta: string } {
  const clean = rawName.trim();
  if (!clean) return { name_en: '', name_ta: '' };
  const isTamil = /[\u0B80-\u0BFF]/.test(clean);
  if (isTamil) {
    const normTa = normalizeTamilText(clean);
    const pair = COMMON_TAMIL_NAME_PAIRS.find(([, ta]) => normalizeTamilText(ta) === normTa);
    if (pair) {
      const cap = pair[0][0].toUpperCase() + pair[0].slice(1);
      return { name_en: cap, name_ta: clean };
    }
    return { name_en: clean, name_ta: clean };
  }
  const lower = clean.toLowerCase();
  const cap = clean
    .split(/\s+/)
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ''))
    .join(' ');
  const pair = COMMON_TAMIL_NAME_PAIRS.find(([en]) => en === lower);
  return { name_en: cap, name_ta: pair ? pair[1] : cap };
}

/**
 * Fuzzy & phonetic cross-script customer matcher (Tamil + Latin/Tanglish).
 * Matches "Murugan", "முருகன்", "Murugn", "Murukan" to existing Murugan without false-matching "Arjun".
 */
export function findFuzzyCustomerMatches(
  rawName: string,
  customers: CustomerWithBalance[],
  areaHint?: string | null
): CustomerWithBalance[] {
  const clean = rawName.trim();
  if (!clean || customers.length === 0) return [];

  const pair = buildCustomerNamePair(clean);
  const queryTerms = Array.from(new Set([clean, pair.name_en, pair.name_ta].filter(Boolean)));

  const scored: Array<{ customer: CustomerWithBalance; score: number }> = [];

  for (const c of customers) {
    const cNames = [c.name, c.name_ta, ...(c.aliases ?? [])].filter(Boolean);
    let best = 0;

    for (const q of queryTerms) {
      const qLower = q.toLowerCase();
      const qHasTamil = /[\u0B80-\u0BFF]/.test(q);
      const qNorm = qHasTamil ? normalizeTamilText(q) : normalizeTanglishText(q);
      const qPhon = qHasTamil ? tamilPhoneticKey(q) : tanglishPhoneticKey(q);

      for (const target of cNames) {
        const tLower = target.toLowerCase();
        if (qLower === tLower) {
          best = Math.max(best, 1.0);
          continue;
        }
        const tHasTamil = /[\u0B80-\u0BFF]/.test(target);
        if (qHasTamil !== tHasTamil) continue;

        const tNorm = tHasTamil ? normalizeTamilText(target) : normalizeTanglishText(target);
        if (qNorm && tNorm && qNorm === tNorm) {
          best = Math.max(best, 0.96);
          continue;
        }

        const tPhon = tHasTamil ? tamilPhoneticKey(target) : tanglishPhoneticKey(target);
        const maxLen = Math.max(qNorm.length, tNorm.length);
        const charSim = maxLen > 0 ? 1 - levenshteinDistance(qNorm, tNorm) / maxLen : 0;

        if (qPhon && tPhon && qPhon === tPhon && qNorm.length >= 4 && charSim >= 0.65) {
          best = Math.max(best, 0.9);
          continue;
        }

        if (qNorm.length >= 4 && tNorm.length >= 4 && charSim >= 0.78) {
          best = Math.max(best, charSim);
        }
      }
    }

    if (best >= 0.78) {
      scored.push({ customer: c, score: best });
    }
  }

  if (scored.length === 0) return [];
  const topScore = Math.max(...scored.map((s) => s.score));
  let matched = scored
    .filter((s) => s.score >= topScore - 0.08)
    .map((s) => s.customer);

  if (matched.length > 1 && areaHint) {
    const hint = areaHint.trim().toLowerCase();
    const filtered = matched.filter((c) => c.area.toLowerCase().includes(hint));
    if (filtered.length > 0) {
      matched = filtered;
    }
  }

  return matched;
}

export async function log_general_ledger(
  item: string,
  qty: number,
  unit: string,
  amount_inr: number,
  payment_mode: 'cash' | 'upi',
  options: LedgerWriteOptions = {}
): Promise<{
  entry: LedgerEntryRecord;
  duplicate: boolean;
  message_ta: string;
  message_en: string;
}> {
  const itemClean = typeof item === 'string' ? item.trim() : '';
  if (!itemClean) {
    throw new AppError('Item name is required for general ledger sale.');
  }
  const validQty = validateQty(qty);
  const validUnit = normalizeUnit(unit);
  const { amountPaise, amountInrRounded } = resolveAmounts(amount_inr, options.amount_paise);
  if (payment_mode !== 'cash' && payment_mode !== 'upi') {
    throw new AppError('General ledger sales only accept cash or upi payment_mode.');
  }

  const shopId = options.shop_id || DEFAULT_SHOP_ID;
  const pool = resolvePool(options.pool);
  const idempotencyKey = (options.idempotency_key || crypto.randomUUID()).trim();
  const normalizedItems =
    options.items && options.items.length > 0
      ? normalizeItemsList(options.items, amountInrRounded, amountPaise)
      : [
          {
            item: itemClean,
            qty: validQty,
            unit: validUnit,
            amount_inr: amountInrRounded,
            amount_paise: amountPaise,
          },
        ];
  const itemsJson = JSON.stringify(normalizedItems);
  const createdAtIso = options.created_at ? options.created_at.toISOString() : null;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const existing = await client.query(
      'SELECT * FROM ledger_entries WHERE idempotency_key = $1 AND shop_id = $2',
      [idempotencyKey, shopId]
    );
    if (existing.rows.length > 0) {
      await client.query('COMMIT');
      const entry = mapEntryRow(existing.rows[0]);
      const amtText = formatPaiseInr(entry.amount_paise);
      return {
        entry,
        duplicate: true,
        message_ta: `${itemClean} ₹${amtText} (${entry.payment_mode.toUpperCase()}) ஏற்கனவே பதிவு செய்யப்பட்டுள்ளது.`,
        message_en: `Already recorded ${itemClean} Rs ${amtText} (${entry.payment_mode.toUpperCase()}) sale.`,
      };
    }

    const inserted = createdAtIso
      ? await client.query(
          `INSERT INTO ledger_entries
            (shop_id, ledger, customer_id, entry_type, items, amount_inr, amount_paise, payment_mode, idempotency_key, notes, created_at)
           VALUES ($1, 'general', NULL, 'sale', $2::jsonb, $3, $4, $5, $6, $7, $8::timestamptz)
           RETURNING *`,
          [
            shopId,
            itemsJson,
            amountInrRounded,
            amountPaise,
            payment_mode,
            idempotencyKey,
            options.notes || '',
            createdAtIso,
          ]
        )
      : await client.query(
          `INSERT INTO ledger_entries
            (shop_id, ledger, customer_id, entry_type, items, amount_inr, amount_paise, payment_mode, idempotency_key, notes)
           VALUES ($1, 'general', NULL, 'sale', $2::jsonb, $3, $4, $5, $6, $7)
           RETURNING *`,
          [
            shopId,
            itemsJson,
            amountInrRounded,
            amountPaise,
            payment_mode,
            idempotencyKey,
            options.notes || '',
          ]
        );
    await client.query('COMMIT');
    const entry = mapEntryRow(inserted.rows[0]);
    const modeTa = payment_mode === 'upi' ? 'யுபிஐ' : 'ரொக்கம்';
    const amtText = formatPaiseInr(entry.amount_paise);
    return {
      entry,
      duplicate: false,
      message_ta: `பொது விற்பனை பதிவு செய்யப்பட்டது: ${itemClean} ₹${amtText} (${modeTa}).`,
      message_en: `Saved general sale: ${itemClean} Rs ${amtText} (${payment_mode.toUpperCase()}).`,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (isUniqueIdempotencyViolation(err)) {
      const existing = await pool.query(
        'SELECT * FROM ledger_entries WHERE idempotency_key = $1 AND shop_id = $2',
        [idempotencyKey, shopId]
      );
      if (existing.rows.length > 0) {
        const entry = mapEntryRow(existing.rows[0]);
        const amtText = formatPaiseInr(entry.amount_paise);
        return {
          entry,
          duplicate: true,
          message_ta: `${itemClean} ₹${amtText} (${entry.payment_mode.toUpperCase()}) ஏற்கனவே பதிவு செய்யப்பட்டுள்ளது.`,
          message_en: `Already recorded ${itemClean} Rs ${amtText} (${entry.payment_mode.toUpperCase()}) sale.`,
        };
      }
    }
    throw err;
  } finally {
    client.release();
  }
}

async function computeCustomerBalancePaise(
  queryable: pg.Pool | pg.PoolClient,
  customerId: number,
  shopId = DEFAULT_SHOP_ID
): Promise<number> {
  const res = await queryable.query<{ balance_paise: number }>(
    `SELECT COALESCE(
       SUM(
         CASE
           WHEN entry_type = 'credit' THEN amount_paise
           WHEN entry_type = 'repayment' THEN -amount_paise
           ELSE 0
         END
       ), 0
     )::bigint AS balance_paise
     FROM effective_entries
     WHERE customer_id = $1 AND shop_id = $2 AND ledger = 'khata'`,
    [customerId, shopId]
  );
  return Number(res.rows[0]?.balance_paise ?? 0);
}

export async function log_customer_khata(
  customer_id: number,
  items_list: LedgerItem[],
  total_amount_inr: number,
  entry_type: 'credit' | 'repayment',
  options: LedgerWriteOptions = {}
): Promise<{
  entry: LedgerEntryRecord;
  customer: { id: number; name: string; name_ta: string; area: string };
  balance_inr: number;
  balance_paise: number;
  duplicate: boolean;
  message_ta: string;
  message_en: string;
}> {
  if (!Number.isInteger(customer_id) || customer_id <= 0) {
    throw new AppError('Valid customer_id is required.');
  }
  if (entry_type !== 'credit' && entry_type !== 'repayment') {
    throw new AppError("entry_type must be 'credit' or 'repayment'.");
  }
  const { amountPaise, amountInrRounded } = resolveAmounts(total_amount_inr, options.amount_paise);
  const defaultItemName = entry_type === 'repayment' ? 'repayment' : 'groceries';
  const normalizedItems = normalizeItemsList(
    items_list && items_list.length > 0
      ? items_list
      : [
          {
            item: defaultItemName,
            qty: 1,
            unit: 'unit',
            amount_inr: amountInrRounded,
            amount_paise: amountPaise,
          },
        ],
    amountInrRounded,
    amountPaise
  );

  const paymentMode: PaymentMode =
    entry_type === 'credit' ? 'credit' : options.payment_mode === 'upi' ? 'upi' : 'cash';

  const shopId = options.shop_id || DEFAULT_SHOP_ID;
  const pool = resolvePool(options.pool);
  const idempotencyKey = (options.idempotency_key || crypto.randomUUID()).trim();

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const custRes = await client.query<{
      id: number;
      name: string;
      name_ta: string;
      area: string;
    }>('SELECT id, name, name_ta, area FROM customers WHERE id = $1 AND shop_id = $2 FOR UPDATE', [
      customer_id,
      shopId,
    ]);

    if (custRes.rows.length === 0) {
      throw new AppError(`Customer #${customer_id} not found.`, 404, 'NOT_FOUND');
    }
    const customer = custRes.rows[0];

    const existing = await client.query(
      'SELECT * FROM ledger_entries WHERE idempotency_key = $1 AND shop_id = $2',
      [idempotencyKey, shopId]
    );
    if (existing.rows.length > 0) {
      const balancePaise = await computeCustomerBalancePaise(client, customer_id, shopId);
      const balanceInr = paiseToRoundedRupees(balancePaise);
      await client.query('COMMIT');
      const entry = mapEntryRow(existing.rows[0]);
      const balText = formatPaiseInr(balancePaise);
      return {
        entry,
        customer,
        balance_inr: balanceInr,
        balance_paise: balancePaise,
        duplicate: true,
        message_ta: `${customer.name_ta}-உடைய மொத்த பாக்கி ₹${balText} (ஏற்கனவே பதிவு செய்யப்பட்டது).`,
        message_en: `Already recorded for ${customer.name}. Total balance: Rs ${balText}.`,
      };
    }

    const currentBalancePaise = await computeCustomerBalancePaise(client, customer_id, shopId);
    if (entry_type === 'repayment' && amountPaise > currentBalancePaise) {
      throw new AppError(
        `Repayment Rs ${formatPaiseInr(amountPaise)} exceeds ${customer.name}'s outstanding balance of Rs ${formatPaiseInr(currentBalancePaise)}.`,
        400,
        'REPAYMENT_EXCEEDS_BALANCE'
      );
    }

    const createdAtIso = options.created_at ? options.created_at.toISOString() : null;
    const inserted = createdAtIso
      ? await client.query(
          `INSERT INTO ledger_entries
            (shop_id, ledger, customer_id, entry_type, items, amount_inr, amount_paise, payment_mode, idempotency_key, notes, created_at)
           VALUES ($1, 'khata', $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10::timestamptz)
           RETURNING *`,
          [
            shopId,
            customer_id,
            entry_type,
            JSON.stringify(normalizedItems),
            amountInrRounded,
            amountPaise,
            paymentMode,
            idempotencyKey,
            options.notes || '',
            createdAtIso,
          ]
        )
      : await client.query(
          `INSERT INTO ledger_entries
            (shop_id, ledger, customer_id, entry_type, items, amount_inr, amount_paise, payment_mode, idempotency_key, notes)
           VALUES ($1, 'khata', $2, $3, $4::jsonb, $5, $6, $7, $8, $9)
           RETURNING *`,
          [
            shopId,
            customer_id,
            entry_type,
            JSON.stringify(normalizedItems),
            amountInrRounded,
            amountPaise,
            paymentMode,
            idempotencyKey,
            options.notes || '',
          ]
        );

    const newBalancePaise = await computeCustomerBalancePaise(client, customer_id, shopId);
    const newBalanceInr = paiseToRoundedRupees(newBalancePaise);
    await client.query('COMMIT');

    const entry = mapEntryRow(inserted.rows[0]);
    const formattedBal = formatPaiseInr(newBalancePaise);
    const formattedAmt = formatPaiseInr(amountPaise);

    const message_ta =
      entry_type === 'credit'
        ? `${customer.name_ta} கணக்கில் ₹${formattedAmt} கடன் சேர்க்கப்பட்டது. ${customer.name_ta}-உடைய மொத்த பாக்கி ₹${formattedBal}.`
        : `${customer.name_ta} ₹${formattedAmt} செலுத்தினார். ${customer.name_ta}-உடைய மொத்த பாக்கி ₹${formattedBal}.`;

    const message_en =
      entry_type === 'credit'
        ? `Added Rs ${formattedAmt} credit for ${customer.name} (${customer.area}). ${customer.name}'s total balance: Rs ${formattedBal}.`
        : `Recorded Rs ${formattedAmt} repayment from ${customer.name} (${customer.area}). ${customer.name}'s total balance: Rs ${formattedBal}.`;

    return {
      entry,
      customer,
      balance_inr: newBalanceInr,
      balance_paise: newBalancePaise,
      duplicate: false,
      message_ta,
      message_en,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (isUniqueIdempotencyViolation(err)) {
      const existing = await pool.query(
        'SELECT * FROM ledger_entries WHERE idempotency_key = $1 AND shop_id = $2',
        [idempotencyKey, shopId]
      );
      if (existing.rows.length > 0) {
        const custRes = await pool.query<{
          id: number;
          name: string;
          name_ta: string;
          area: string;
        }>('SELECT id, name, name_ta, area FROM customers WHERE id = $1 AND shop_id = $2', [
          customer_id,
          shopId,
        ]);
        const customer = custRes.rows[0] ?? {
          id: customer_id,
          name: 'Customer',
          name_ta: 'வாடிக்கையாளர்',
          area: '',
        };
        const balancePaise = await computeCustomerBalancePaise(pool, customer_id, shopId);
        const balanceInr = paiseToRoundedRupees(balancePaise);
        const entry = mapEntryRow(existing.rows[0]);
        const balText = formatPaiseInr(balancePaise);
        return {
          entry,
          customer,
          balance_inr: balanceInr,
          balance_paise: balancePaise,
          duplicate: true,
          message_ta: `${customer.name_ta}-உடைய மொத்த பாக்கி ₹${balText} (ஏற்கனவே பதிவு செய்யப்பட்டது).`,
          message_en: `Already recorded for ${customer.name}. Total balance: Rs ${balText}.`,
        };
      }
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function log_new_customer_and_khata_credit(
  customerParams: {
    name: string;
    name_ta?: string;
    area?: string;
    phone?: string;
    notes?: string;
  },
  items_list: LedgerItem[],
  total_amount_inr: number,
  options: LedgerWriteOptions = {}
): Promise<{
  entry: LedgerEntryRecord;
  customer: { id: number; name: string; name_ta: string; area: string };
  balance_inr: number;
  balance_paise: number;
  created_customer: boolean;
  duplicate: boolean;
  message_ta: string;
  message_en: string;
}> {
  const cleanName = typeof customerParams.name === 'string' ? customerParams.name.trim() : '';
  if (!cleanName) {
    throw new AppError('Customer name is required for new khata customer.');
  }
  const { amountPaise, amountInrRounded } = resolveAmounts(total_amount_inr, options.amount_paise);
  const normalizedItems = normalizeItemsList(
    items_list && items_list.length > 0
      ? items_list
      : [
          {
            item: 'groceries',
            qty: 1,
            unit: 'unit',
            amount_inr: amountInrRounded,
            amount_paise: amountPaise,
          },
        ],
    amountInrRounded,
    amountPaise
  );

  const shopId = options.shop_id || DEFAULT_SHOP_ID;
  const pool = resolvePool(options.pool);
  const idempotencyKey = (options.idempotency_key || crypto.randomUUID()).trim();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const existingEntry = await client.query(
      'SELECT * FROM ledger_entries WHERE idempotency_key = $1 AND shop_id = $2',
      [idempotencyKey, shopId]
    );
    if (existingEntry.rows.length > 0) {
      const entry = mapEntryRow(existingEntry.rows[0]);
      const cid = entry.customer_id ?? 0;
      const custRes = await client.query<{
        id: number;
        name: string;
        name_ta: string;
        area: string;
      }>('SELECT id, name, name_ta, area FROM customers WHERE id = $1 AND shop_id = $2', [
        cid,
        shopId,
      ]);
      const pair = buildCustomerNamePair(cleanName);
      const customer = custRes.rows[0] ?? {
        id: cid,
        name: cleanName,
        name_ta: (customerParams.name_ta || pair.name_ta).trim(),
        area: (customerParams.area || 'Local').trim(),
      };
      const balancePaise =
        cid > 0 ? await computeCustomerBalancePaise(client, cid, shopId) : amountPaise;
      await client.query('COMMIT');
      const balText = formatPaiseInr(balancePaise);
      return {
        entry,
        customer,
        balance_inr: paiseToRoundedRupees(balancePaise),
        balance_paise: balancePaise,
        created_customer: false,
        duplicate: true,
        message_ta: `${customer.name_ta}-உடைய மொத்த பாக்கி ₹${balText} (ஏற்கனவே பதிவு செய்யப்பட்டது).`,
        message_en: `Already recorded for ${customer.name}. Total balance: Rs ${balText}.`,
      };
    }

    const allCustRes = await client.query<{
      id: number;
      name: string;
      name_ta: string;
      area: string;
      aliases: string[];
    }>('SELECT id, name, name_ta, area, aliases FROM customers WHERE shop_id = $1 ORDER BY id ASC FOR UPDATE', [
      shopId,
    ]);

    const existingCust = allCustRes.rows.find(
      (c) =>
        c.name.toLowerCase() === cleanName.toLowerCase() ||
        c.name_ta === cleanName ||
        (Array.isArray(c.aliases) &&
          c.aliases.some((a) => String(a).toLowerCase() === cleanName.toLowerCase()))
    );

    let customer: { id: number; name: string; name_ta: string; area: string };
    let created_customer = false;
    if (existingCust) {
      customer = {
        id: Number(existingCust.id),
        name: String(existingCust.name),
        name_ta: String(existingCust.name_ta),
        area: String(existingCust.area),
      };
    } else {
      const pair = buildCustomerNamePair(cleanName);
      const nameTa = (customerParams.name_ta || pair.name_ta).trim();
      const area = (customerParams.area || 'Local').trim();
      const phone = (customerParams.phone || '').trim();
      const notes = (customerParams.notes || '').trim();
      const aliases = Array.from(new Set([cleanName, cleanName.toLowerCase(), nameTa]));
      const insertedCust = await client.query<{ id: number }>(
        `INSERT INTO customers (shop_id, name, name_ta, aliases, phone, area, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id`,
        [shopId, cleanName, nameTa, aliases, phone, area, notes]
      );
      customer = {
        id: Number(insertedCust.rows[0].id),
        name: cleanName,
        name_ta: nameTa,
        area,
      };
      created_customer = true;
    }

    const createdAtIso = options.created_at ? options.created_at.toISOString() : null;
    const insertedEntry = createdAtIso
      ? await client.query(
          `INSERT INTO ledger_entries
            (shop_id, ledger, customer_id, entry_type, items, amount_inr, amount_paise, payment_mode, idempotency_key, notes, created_at)
           VALUES ($1, 'khata', $2, 'credit', $3::jsonb, $4, $5, 'credit', $6, $7, $8::timestamptz)
           RETURNING *`,
          [
            shopId,
            customer.id,
            JSON.stringify(normalizedItems),
            amountInrRounded,
            amountPaise,
            idempotencyKey,
            options.notes || '',
            createdAtIso,
          ]
        )
      : await client.query(
          `INSERT INTO ledger_entries
            (shop_id, ledger, customer_id, entry_type, items, amount_inr, amount_paise, payment_mode, idempotency_key, notes)
           VALUES ($1, 'khata', $2, 'credit', $3::jsonb, $4, $5, 'credit', $6, $7)
           RETURNING *`,
          [
            shopId,
            customer.id,
            JSON.stringify(normalizedItems),
            amountInrRounded,
            amountPaise,
            idempotencyKey,
            options.notes || '',
          ]
        );

    const newBalancePaise = await computeCustomerBalancePaise(client, customer.id, shopId);
    await client.query('COMMIT');

    const entry = mapEntryRow(insertedEntry.rows[0]);
    const formattedBal = formatPaiseInr(newBalancePaise);
    const formattedAmt = formatPaiseInr(amountPaise);

    return {
      entry,
      customer,
      balance_inr: paiseToRoundedRupees(newBalancePaise),
      balance_paise: newBalancePaise,
      created_customer,
      duplicate: false,
      message_ta: `${customer.name_ta} கணக்கில் ₹${formattedAmt} கடன் சேர்க்கப்பட்டது. ${customer.name_ta}-உடைய மொத்த பாக்கி ₹${formattedBal}.`,
      message_en: `Added Rs ${formattedAmt} credit for ${customer.name} (${customer.area}). ${customer.name}'s total balance: Rs ${formattedBal}.`,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (isUniqueIdempotencyViolation(err)) {
      const existing = await pool.query(
        'SELECT * FROM ledger_entries WHERE idempotency_key = $1 AND shop_id = $2',
        [idempotencyKey, shopId]
      );
      if (existing.rows.length > 0) {
        const entry = mapEntryRow(existing.rows[0]);
        const cid = entry.customer_id ?? 0;
        const custRes = await pool.query<{
          id: number;
          name: string;
          name_ta: string;
          area: string;
        }>('SELECT id, name, name_ta, area FROM customers WHERE id = $1 AND shop_id = $2', [
          cid,
          shopId,
        ]);
        const customer = custRes.rows[0] ?? {
          id: cid,
          name: cleanName,
          name_ta: (customerParams.name_ta || cleanName).trim(),
          area: (customerParams.area || 'Local').trim(),
        };
        const balancePaise =
          cid > 0 ? await computeCustomerBalancePaise(pool, cid, shopId) : amountPaise;
        const balText = formatPaiseInr(balancePaise);
        return {
          entry,
          customer,
          balance_inr: paiseToRoundedRupees(balancePaise),
          balance_paise: balancePaise,
          created_customer: false,
          duplicate: true,
          message_ta: `${customer.name_ta}-உடைய மொத்த பாக்கி ₹${balText} (ஏற்கனவே பதிவு செய்யப்பட்டது).`,
          message_en: `Already recorded for ${customer.name}. Total balance: Rs ${balText}.`,
        };
      }
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function query_customer_balance(
  customer_id: number,
  options: { pool?: pg.Pool; shop_id?: string } = {}
): Promise<{
  customer_id: number;
  name: string;
  name_ta: string;
  area: string;
  phone: string;
  balance_inr: number;
  balance_paise: number;
  message_ta: string;
  message_en: string;
}> {
  if (!Number.isInteger(customer_id) || customer_id <= 0) {
    throw new AppError('Valid customer_id is required.');
  }
  const shopId = options.shop_id || DEFAULT_SHOP_ID;
  const pool = resolvePool(options.pool);
  const custRes = await pool.query<{
    id: number;
    name: string;
    name_ta: string;
    area: string;
    phone: string | null;
  }>('SELECT id, name, name_ta, area, phone FROM customers WHERE id = $1 AND shop_id = $2', [
    customer_id,
    shopId,
  ]);

  if (custRes.rows.length === 0) {
    throw new AppError(`Customer #${customer_id} not found.`, 404, 'NOT_FOUND');
  }
  const c = custRes.rows[0];
  const balance_paise = await computeCustomerBalancePaise(pool, customer_id, shopId);
  const balance_inr = paiseToRoundedRupees(balance_paise);
  const balText = formatPaiseInr(balance_paise);

  const message_ta =
    balance_paise === 0
      ? `${c.name_ta} (${c.area}) கணக்கில் பாக்கி எதுவும் இல்லை (₹0).`
      : `${c.name_ta} (${c.area})-உடைய மொத்த பாக்கி ₹${balText}.`;
  const message_en =
    balance_paise === 0
      ? `${c.name} (${c.area}) has no dues (Rs 0).`
      : `${c.name} (${c.area})'s total pending balance is Rs ${balText}.`;

  return {
    customer_id: Number(c.id),
    name: c.name,
    name_ta: c.name_ta,
    area: c.area,
    phone: c.phone ?? '',
    balance_inr,
    balance_paise,
    message_ta,
    message_en,
  };
}

export async function generate_whatsapp_reminder(
  customer_id: number,
  options: { pool?: pg.Pool; shop_name?: string; shop_id?: string } = {}
): Promise<{
  customer_id: number;
  name: string;
  name_ta: string;
  area: string;
  balance_inr: number;
  balance_paise: number;
  has_dues: boolean;
  whatsapp_url: string | null;
  message_ta: string;
  message_en: string;
}> {
  const balanceInfo = await query_customer_balance(customer_id, options);
  const shopName = options.shop_name || defaultShopName;

  if (balanceInfo.balance_paise <= 0) {
    return {
      customer_id: balanceInfo.customer_id,
      name: balanceInfo.name,
      name_ta: balanceInfo.name_ta,
      area: balanceInfo.area,
      balance_inr: 0,
      balance_paise: 0,
      has_dues: false,
      whatsapp_url: null,
      message_ta: `${balanceInfo.name_ta} கணக்கில் பாக்கி எதுவும் இல்லை (No dues).`,
      message_en: `${balanceInfo.name} has no dues pending.`,
    };
  }

  const digits = balanceInfo.phone.replace(/\D/g, '');
  const waPhone = digits.length === 10 ? `91${digits}` : digits;
  const balText = formatPaiseInr(balanceInfo.balance_paise);

  const message_ta = `வணக்கம் ${balanceInfo.name_ta}, ${shopName} கடையில் உங்கள் பாக்கி தொகை ₹${balText}. நன்றி!`;
  const message_en = `Hello ${balanceInfo.name}, your pending balance at ${shopName} is Rs ${balText}. Thank you!`;
  const combined = `${message_ta}\n${message_en}`;
  const whatsapp_url = waPhone
    ? `https://wa.me/${waPhone}?text=${encodeURIComponent(combined)}`
    : `https://wa.me/?text=${encodeURIComponent(combined)}`;

  return {
    customer_id: balanceInfo.customer_id,
    name: balanceInfo.name,
    name_ta: balanceInfo.name_ta,
    area: balanceInfo.area,
    balance_inr: balanceInfo.balance_inr,
    balance_paise: balanceInfo.balance_paise,
    has_dues: true,
    whatsapp_url,
    message_ta,
    message_en,
  };
}

/**
 * STRICT EXPLICIT REVERSAL ONLY:
 * Implicit "undo latest" is intentionally removed to prevent accidental cross-transaction reversals.
 * Caller MUST supply a valid explicit `entry_id` belonging to the shop.
 */
export async function undo_entry(
  entry_id?: number,
  options: { pool?: pg.Pool; shop_id?: string; idempotency_key?: string } = {}
): Promise<{
  reversal_entry: LedgerEntryRecord;
  reversed_entry_id: number;
  customer_balance_inr: number | null;
  customer_balance_paise: number | null;
  duplicate: boolean;
  message_ta: string;
  message_en: string;
}> {
  if (entry_id === undefined || !Number.isInteger(entry_id) || entry_id <= 0) {
    throw new AppError(
      'Explicit entry_id is required to reverse a ledger entry. Implicit undo-latest is disabled.',
      400,
      'ENTRY_ID_REQUIRED'
    );
  }

  const shopId = options.shop_id || DEFAULT_SHOP_ID;
  const pool = resolvePool(options.pool);
  const idempotencyKey = (options.idempotency_key || crypto.randomUUID()).trim();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const existingDup = await client.query(
      'SELECT * FROM ledger_entries WHERE idempotency_key = $1 AND shop_id = $2',
      [idempotencyKey, shopId]
    );
    if (existingDup.rows.length > 0) {
      const existingRow = mapEntryRow(existingDup.rows[0]);
      const balPaise = existingRow.customer_id
        ? await computeCustomerBalancePaise(client, existingRow.customer_id, shopId)
        : null;
      await client.query('COMMIT');
      return {
        reversal_entry: existingRow,
        reversed_entry_id: existingRow.reverses_entry_id ?? existingRow.id,
        customer_balance_inr: balPaise !== null ? paiseToRoundedRupees(balPaise) : null,
        customer_balance_paise: balPaise,
        duplicate: true,
        message_ta: `பதிவு #${existingRow.reverses_entry_id} ஏற்கனவே ரத்து செய்யப்பட்டது.`,
        message_en: `Entry #${existingRow.reverses_entry_id} was already reversed.`,
      };
    }

    const rawRes = await client.query(
      'SELECT * FROM ledger_entries WHERE id = $1 AND shop_id = $2 FOR UPDATE',
      [entry_id, shopId]
    );
    if (rawRes.rows.length === 0) {
      throw new AppError(`Entry #${entry_id} not found.`, 404, 'NOTHING_TO_UNDO');
    }
    if (rawRes.rows[0].entry_type === 'reversal') {
      throw new AppError(
        `Entry #${entry_id} is a reversal and cannot be reversed again.`,
        409,
        'CANNOT_REVERSE_REVERSAL'
      );
    }

    const target = mapEntryRow(rawRes.rows[0]);

    const alreadyReversed = await client.query(
      'SELECT id FROM ledger_entries WHERE reverses_entry_id = $1 AND shop_id = $2',
      [target.id, shopId]
    );
    if (alreadyReversed.rows.length > 0) {
      throw new AppError(`Entry #${target.id} is already reversed.`, 409, 'ALREADY_REVERSED');
    }

    if (target.customer_id) {
      await client.query('SELECT id FROM customers WHERE id = $1 AND shop_id = $2 FOR UPDATE', [
        target.customer_id,
        shopId,
      ]);
      if (target.ledger === 'khata' && target.entry_type === 'credit') {
        const currentBalPaise = await computeCustomerBalancePaise(client, target.customer_id, shopId);
        if (currentBalPaise - target.amount_paise < 0) {
          throw new AppError(
            `Cannot reverse credit #${target.id} (Rs ${formatPaiseInr(target.amount_paise)}): repayments have already reduced balance to Rs ${formatPaiseInr(currentBalPaise)}.`,
            409,
            'UNDO_WOULD_CAUSE_NEGATIVE_BALANCE'
          );
        }
      }
    }

    const inserted = await client.query(
      `INSERT INTO ledger_entries
        (shop_id, ledger, customer_id, entry_type, items, amount_inr, amount_paise, payment_mode, idempotency_key, reverses_entry_id, notes)
       VALUES ($1, $2, $3, 'reversal', $4::jsonb, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [
        shopId,
        target.ledger,
        target.customer_id,
        JSON.stringify(target.items),
        target.amount_inr,
        target.amount_paise,
        target.payment_mode,
        idempotencyKey,
        target.id,
        `Reversal of entry #${target.id}`,
      ]
    );

    const newBalancePaise = target.customer_id
      ? await computeCustomerBalancePaise(client, target.customer_id, shopId)
      : null;

    await client.query('COMMIT');
    const reversal = mapEntryRow(inserted.rows[0]);
    const amtText = formatPaiseInr(target.amount_paise);

    return {
      reversal_entry: reversal,
      reversed_entry_id: target.id,
      customer_balance_inr: newBalancePaise !== null ? paiseToRoundedRupees(newBalancePaise) : null,
      customer_balance_paise: newBalancePaise,
      duplicate: false,
      message_ta: `பதிவு #${target.id} (₹${amtText}) ரத்து செய்யப்பட்டது.`,
      message_en: `Reversed entry #${target.id} (Rs ${amtText}).`,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (isUniqueIdempotencyViolation(err)) {
      const existingDup = await pool.query(
        'SELECT * FROM ledger_entries WHERE idempotency_key = $1 AND shop_id = $2',
        [idempotencyKey, shopId]
      );
      if (existingDup.rows.length > 0) {
        const existingRow = mapEntryRow(existingDup.rows[0]);
        const balPaise = existingRow.customer_id
          ? await computeCustomerBalancePaise(pool, existingRow.customer_id, shopId)
          : null;
        return {
          reversal_entry: existingRow,
          reversed_entry_id: existingRow.reverses_entry_id ?? existingRow.id,
          customer_balance_inr: balPaise !== null ? paiseToRoundedRupees(balPaise) : null,
          customer_balance_paise: balPaise,
          duplicate: true,
          message_ta: `பதிவு #${existingRow.reverses_entry_id} ஏற்கனவே ரத்து செய்யப்பட்டது.`,
          message_en: `Entry #${existingRow.reverses_entry_id} was already reversed.`,
        };
      }
    }
    throw err;
  } finally {
    client.release();
  }
}

export interface SummaryOptions {
  pool?: pg.Pool;
  shop_id?: string;
  timezone?: string;
  dateRange?: {
    dateIst?: string;
    referenceDate?: Date;
    startUtc?: Date;
    endUtcExclusive?: Date;
  };
}

function formatHour12(hour: number): string {
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  const suffix = hour < 12 ? 'AM' : 'PM';
  return `${h12}:00 ${suffix}`;
}

function formatIstShortDate(dateIst: string): string {
  const [y, m, d] = dateIst.split('-').map(Number);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${d} ${months[(m - 1) % 12] ?? ''} ${y}`.trim();
}

/**
 * SINGLE SOURCE OF TRUTH FOR MONEY METRICS (integer paise + INR compatibility).
 * "Today" is always 00:00–23:59 Asia/Kolkata (IST).
 */
export async function getSummary(options: SummaryOptions = {}): Promise<DashboardSummary> {
  const shopId = options.shop_id || DEFAULT_SHOP_ID;
  const pool = resolvePool(options.pool);
  const timezone = options.timezone || defaultTimezone || IST_TIMEZONE;

  const bounds =
    options.dateRange?.startUtc && options.dateRange?.endUtcExclusive
      ? {
          dateIst: options.dateRange.dateIst || getIstDateKey(options.dateRange.startUtc),
          startUtc: options.dateRange.startUtc,
          endUtcExclusive: options.dateRange.endUtcExclusive,
        }
      : getIstDayBounds(options.dateRange?.dateIst ?? options.dateRange?.referenceDate ?? new Date());

  const todayRes = await pool.query<{
    today_cash_paise: number;
    today_upi_paise: number;
    today_credit_given_paise: number;
    today_repayments_cash_paise: number;
    today_repayments_upi_paise: number;
  }>(
    `SELECT
       COALESCE(SUM(CASE WHEN ledger = 'general' AND entry_type = 'sale' AND payment_mode = 'cash' THEN amount_paise ELSE 0 END), 0)::bigint AS today_cash_paise,
       COALESCE(SUM(CASE WHEN ledger = 'general' AND entry_type = 'sale' AND payment_mode = 'upi' THEN amount_paise ELSE 0 END), 0)::bigint AS today_upi_paise,
       COALESCE(SUM(CASE WHEN ledger = 'khata' AND entry_type = 'credit' THEN amount_paise ELSE 0 END), 0)::bigint AS today_credit_given_paise,
       COALESCE(SUM(CASE WHEN ledger = 'khata' AND entry_type = 'repayment' AND payment_mode = 'cash' THEN amount_paise ELSE 0 END), 0)::bigint AS today_repayments_cash_paise,
       COALESCE(SUM(CASE WHEN ledger = 'khata' AND entry_type = 'repayment' AND payment_mode = 'upi' THEN amount_paise ELSE 0 END), 0)::bigint AS today_repayments_upi_paise
     FROM effective_entries
     WHERE shop_id = $3 AND created_at >= $1::timestamptz AND created_at < $2::timestamptz`,
    [bounds.startUtc.toISOString(), bounds.endUtcExclusive.toISOString(), shopId]
  );

  const pendingRes = await pool.query<{ total_pending_credit_paise: number }>(
    `SELECT COALESCE(
       SUM(
         CASE
           WHEN entry_type = 'credit' THEN amount_paise
           WHEN entry_type = 'repayment' THEN -amount_paise
           ELSE 0
         END
       ), 0
     )::bigint AS total_pending_credit_paise
     FROM effective_entries
     WHERE ledger = 'khata' AND shop_id = $1`,
    [shopId]
  );

  const salesEntriesRes = await pool.query<{
    id: number;
    amount_inr: number;
    amount_paise?: number;
    payment_mode: PaymentMode;
    created_at: Date | string;
  }>(
    `SELECT id, amount_inr, amount_paise, payment_mode, created_at
     FROM effective_entries
     WHERE ledger = 'general' AND entry_type = 'sale' AND shop_id = $1
     ORDER BY created_at DESC, id DESC
     LIMIT 200`,
    [shopId]
  );

  const row = todayRes.rows[0] ?? {
    today_cash_paise: 0,
    today_upi_paise: 0,
    today_credit_given_paise: 0,
    today_repayments_cash_paise: 0,
    today_repayments_upi_paise: 0,
  };

  const today_cash_paise = assertInteger(Number(row.today_cash_paise ?? 0), 'today_cash_paise');
  const today_upi_paise = assertInteger(Number(row.today_upi_paise ?? 0), 'today_upi_paise');
  const today_credit_given_paise = assertInteger(
    Number(row.today_credit_given_paise ?? 0),
    'today_credit_given_paise'
  );
  const today_repayments_cash_paise = assertInteger(
    Number(row.today_repayments_cash_paise ?? 0),
    'today_repayments_cash_paise'
  );
  const today_repayments_upi_paise = assertInteger(
    Number(row.today_repayments_upi_paise ?? 0),
    'today_repayments_upi_paise'
  );
  const today_repayments_paise = today_repayments_cash_paise + today_repayments_upi_paise;
  const today_total_sales_paise = today_cash_paise + today_upi_paise + today_credit_given_paise;
  const today_cash_in_hand_paise = today_cash_paise + today_repayments_cash_paise;
  const total_pending_credit_paise = assertInteger(
    Number(pendingRes.rows[0]?.total_pending_credit_paise ?? 0),
    'total_pending_credit_paise'
  );

  const sales_hour_totals: SalesHourBucket[] = [];
  const bucketMap = new Map<string, SalesHourBucket>();

  for (const s of salesEntriesRes.rows) {
    const dt = s.created_at instanceof Date ? s.created_at : new Date(String(s.created_at));
    const entryDateIst = getIstDateKey(dt);
    const hourIst = getIstHour(dt);
    const isToday = entryDateIst === bounds.dateIst;
    const bucketKey = isToday
      ? `${entryDateIst}-h${String(hourIst).padStart(2, '0')}`
      : `day-${entryDateIst}`;

    let bucket = bucketMap.get(bucketKey);
    if (!bucket) {
      const nextHour = (hourIst + 1) % 24;
      const shortDate = formatIstShortDate(entryDateIst);
      bucket = {
        bucket_key: bucketKey,
        date_ist: entryDateIst,
        hour_ist: isToday ? hourIst : -1,
        is_today: isToday,
        label_ta: isToday
          ? `${formatHour12(hourIst)} – ${formatHour12(nextHour)}`
          : `முந்தைய நாள் (${shortDate})`,
        label_en: isToday ? `Today · ${bounds.dateIst} IST` : `Earlier · ${shortDate}`,
        bill_count: 0,
        all_inr: 0,
        cash_inr: 0,
        upi_inr: 0,
        all_paise: 0,
        cash_paise: 0,
        upi_paise: 0,
      };
      bucketMap.set(bucketKey, bucket);
      sales_hour_totals.push(bucket);
    }

    const amtPaise =
      s.amount_paise !== undefined && s.amount_paise !== null
        ? assertInteger(Number(s.amount_paise), 'sale.amount_paise')
        : assertInteger(Number(s.amount_inr), 'sale.amount_inr') * 100;
    bucket.bill_count += 1;
    bucket.all_paise += amtPaise;
    if (s.payment_mode === 'cash') {
      bucket.cash_paise += amtPaise;
    } else if (s.payment_mode === 'upi') {
      bucket.upi_paise += amtPaise;
    }
    bucket.all_inr = paiseToRoundedRupees(bucket.all_paise);
    bucket.cash_inr = paiseToRoundedRupees(bucket.cash_paise);
    bucket.upi_inr = paiseToRoundedRupees(bucket.upi_paise);
  }

  const today_cash_inr = paiseToRoundedRupees(today_cash_paise);
  const today_upi_inr = paiseToRoundedRupees(today_upi_paise);
  const today_credit_given_inr = paiseToRoundedRupees(today_credit_given_paise);
  const today_repayments_cash_inr = paiseToRoundedRupees(today_repayments_cash_paise);
  const today_repayments_upi_inr = paiseToRoundedRupees(today_repayments_upi_paise);
  const today_repayments_inr = paiseToRoundedRupees(today_repayments_paise);
  const today_total_sales_inr = paiseToRoundedRupees(today_total_sales_paise);
  const today_cash_in_hand_inr = paiseToRoundedRupees(today_cash_in_hand_paise);
  const total_pending_credit_inr = paiseToRoundedRupees(total_pending_credit_paise);

  return {
    today_total_sales_inr,
    today_cash_inr,
    today_upi_inr,
    today_credit_given_inr,
    today_repayments_inr,
    today_repayments_cash_inr,
    today_repayments_upi_inr,
    today_cash_in_hand_inr,
    total_pending_credit_inr,
    total_outstanding_inr: total_pending_credit_inr,
    today_total_sales_paise,
    today_cash_paise,
    today_upi_paise,
    today_credit_given_paise,
    today_repayments_paise,
    today_repayments_cash_paise,
    today_repayments_upi_paise,
    today_cash_in_hand_paise,
    total_pending_credit_paise,
    total_outstanding_paise: total_pending_credit_paise,
    date_ist: bounds.dateIst,
    timezone,
    sales_hour_totals,
  };
}

export async function get_dashboard_summary(
  options: SummaryOptions = {}
): Promise<DashboardSummary> {
  return getSummary(options);
}

export async function checkLedgerConsistency(
  options: SummaryOptions = {}
): Promise<ConsistencyReport> {
  const shopId = options.shop_id || DEFAULT_SHOP_ID;
  const pool = resolvePool(options.pool);
  const summary = await getSummary({ ...options, shop_id: shopId });
  const customers = await list_customers('', { pool, shop_id: shopId });

  const allRowsRes = await pool.query<{
    id: number;
    ledger: 'general' | 'khata';
    customer_id: number | null;
    entry_type: 'sale' | 'credit' | 'repayment' | 'reversal';
    amount_inr: number;
    amount_paise?: number;
    payment_mode: PaymentMode;
    idempotency_key: string;
    reverses_entry_id: number | null;
  }>(
    `SELECT id, ledger, customer_id, entry_type, amount_inr, amount_paise, payment_mode, idempotency_key, reverses_entry_id
     FROM ledger_entries
     WHERE shop_id = $1`,
    [shopId]
  );

  const rawRows = allRowsRes.rows;

  const sum_customer_balances_paise = customers.reduce((sum, c) => sum + c.balance_paise, 0);
  const sum_customer_balances_inr = paiseToRoundedRupees(sum_customer_balances_paise);
  const customerBalancesMatch =
    sum_customer_balances_paise === summary.total_outstanding_paise;

  const seenIds = new Set<number>();
  const seenKeys = new Set<string>();
  const reversedTargetCounts = new Map<number, number>();
  let duplicate_ids = 0;
  let duplicate_idempotency_keys = 0;
  let invalid_entry_count = 0;

  for (const row of rawRows) {
    const id = Number(row.id);
    if (seenIds.has(id)) duplicate_ids += 1;
    seenIds.add(id);

    const key = String(row.idempotency_key);
    if (seenKeys.has(key)) duplicate_idempotency_keys += 1;
    seenKeys.add(key);

    if (row.reverses_entry_id !== null && row.reverses_entry_id !== undefined) {
      const targetId = Number(row.reverses_entry_id);
      reversedTargetCounts.set(targetId, (reversedTargetCounts.get(targetId) ?? 0) + 1);
    }

    const amtPaise =
      row.amount_paise !== undefined && row.amount_paise !== null
        ? Number(row.amount_paise)
        : Number(row.amount_inr) * 100;
    if (!Number.isSafeInteger(amtPaise) || amtPaise <= 0) {
      invalid_entry_count += 1;
    }
  }

  let double_reversals = 0;
  for (const count of reversedTargetCounts.values()) {
    if (count > 1) double_reversals += 1;
  }

  let all_time_credit_paise = 0;
  let all_time_repayments_paise = 0;
  let reversed_entries_in_effective = 0;

  for (const row of rawRows) {
    const id = Number(row.id);
    const isReversed = reversedTargetCounts.has(id);
    if (row.entry_type === 'reversal' || isReversed) {
      continue;
    }
    const amtPaise =
      row.amount_paise !== undefined && row.amount_paise !== null
        ? Number(row.amount_paise)
        : Number(row.amount_inr) * 100;
    if (row.ledger === 'khata' && row.entry_type === 'credit') {
      all_time_credit_paise += amtPaise;
    } else if (row.ledger === 'khata' && row.entry_type === 'repayment') {
      all_time_repayments_paise += amtPaise;
    }
  }

  const leakedRes = await pool.query<{ leaked_count: number }>(
    `SELECT COUNT(*)::int AS leaked_count
     FROM effective_entries ee
     WHERE ee.shop_id = $1
       AND (ee.entry_type = 'reversal'
         OR EXISTS (SELECT 1 FROM ledger_entries rev WHERE rev.reverses_entry_id = ee.id))`,
    [shopId]
  );
  reversed_entries_in_effective = Number(leakedRes.rows[0]?.leaked_count ?? 0);

  const computed_outstanding_paise = all_time_credit_paise - all_time_repayments_paise;
  const outstandingMatchesAllTime = computed_outstanding_paise === summary.total_outstanding_paise;

  const cash_plus_upi_plus_credit_paise =
    summary.today_cash_paise + summary.today_upi_paise + summary.today_credit_given_paise;
  const todaySalesMatch = summary.today_total_sales_paise === cash_plus_upi_plus_credit_paise;

  const negative_balance_customers = customers.filter(
    (c) => !Number.isSafeInteger(c.balance_paise) || c.balance_paise < 0
  ).length;
  const noDuplicateTransactions =
    duplicate_ids === 0 &&
    duplicate_idempotency_keys === 0 &&
    double_reversals === 0 &&
    reversed_entries_in_effective === 0;
  const validIntegerAmounts = invalid_entry_count === 0 && negative_balance_customers === 0;

  const ok =
    customerBalancesMatch &&
    outstandingMatchesAllTime &&
    todaySalesMatch &&
    noDuplicateTransactions &&
    validIntegerAmounts;

  return {
    ok,
    date_ist: summary.date_ist,
    timezone: summary.timezone,
    summary,
    invariants: {
      customer_balances_match_outstanding: {
        pass: customerBalancesMatch,
        sum_customer_balances_inr,
        total_outstanding_inr: summary.total_outstanding_inr,
        sum_customer_balances_paise,
        total_outstanding_paise: summary.total_outstanding_paise,
      },
      outstanding_matches_credit_minus_repayments: {
        pass: outstandingMatchesAllTime,
        all_time_credit_inr: paiseToRoundedRupees(all_time_credit_paise),
        all_time_repayments_inr: paiseToRoundedRupees(all_time_repayments_paise),
        computed_outstanding_inr: paiseToRoundedRupees(computed_outstanding_paise),
        total_outstanding_inr: summary.total_outstanding_inr,
        all_time_credit_paise,
        all_time_repayments_paise,
        computed_outstanding_paise,
        total_outstanding_paise: summary.total_outstanding_paise,
      },
      today_sales_matches_cash_upi_credit: {
        pass: todaySalesMatch,
        today_total_sales_inr: summary.today_total_sales_inr,
        cash_plus_upi_plus_credit_inr: paiseToRoundedRupees(cash_plus_upi_plus_credit_paise),
        today_total_sales_paise: summary.today_total_sales_paise,
        cash_plus_upi_plus_credit_paise,
      },
      no_duplicate_transactions: {
        pass: noDuplicateTransactions,
        duplicate_ids,
        duplicate_idempotency_keys,
        double_reversals,
        reversed_entries_in_effective,
      },
      valid_integer_non_negative_amounts: {
        pass: validIntegerAmounts,
        invalid_entry_count,
        negative_balance_customers,
      },
    },
  };
}

export async function list_customers(
  search = '',
  options: { pool?: pg.Pool; shop_id?: string } = {}
): Promise<CustomerWithBalance[]> {
  const shopId = options.shop_id || DEFAULT_SHOP_ID;
  const pool = resolvePool(options.pool);
  const q = search.trim().toLowerCase();

  const res = await pool.query(
    `SELECT
       c.id,
       c.shop_id,
       c.name,
       c.name_ta,
       c.aliases,
       c.phone,
       c.area,
       c.notes,
       c.created_at,
       COALESCE(
         SUM(
           CASE
             WHEN ee.entry_type = 'credit' THEN ee.amount_paise
             WHEN ee.entry_type = 'repayment' THEN -ee.amount_paise
             ELSE 0
           END
         ), 0
       )::bigint AS balance_paise,
       (
         SELECT
           CASE
             WHEN le2.entry_type = 'repayment' THEN 'Paid ₹' || le2.amount_inr
             ELSE COALESCE((le2.items->0->>'item'), 'groceries') || ' ₹' || le2.amount_inr
           END
         FROM effective_entries le2
         WHERE le2.customer_id = c.id AND le2.shop_id = c.shop_id
         ORDER BY le2.created_at DESC, le2.id DESC
         LIMIT 1
       ) AS last_purchase
     FROM customers c
     LEFT JOIN effective_entries ee ON ee.customer_id = c.id AND ee.shop_id = c.shop_id AND ee.ledger = 'khata'
     WHERE c.shop_id = $2
       AND ($1 = ''
         OR LOWER(c.name) LIKE '%' || $1 || '%'
         OR c.name_ta LIKE '%' || $1 || '%'
         OR LOWER(c.area) LIKE '%' || $1 || '%'
         OR EXISTS (SELECT 1 FROM unnest(c.aliases) a WHERE LOWER(a) LIKE '%' || $1 || '%'))
     GROUP BY c.id
     ORDER BY balance_paise DESC, c.name ASC, c.area ASC`,
    [q, shopId]
  );

  return res.rows.map((r) => {
    const balPaise =
      r.balance_paise !== undefined && r.balance_paise !== null
        ? Number(r.balance_paise)
        : Number(r.balance_inr ?? 0) * 100;
    return {
      id: Number(r.id),
      shop_id: String(r.shop_id ?? shopId),
      name: String(r.name),
      name_ta: String(r.name_ta),
      aliases: Array.isArray(r.aliases) ? (r.aliases as string[]) : [],
      phone: String(r.phone ?? ''),
      area: String(r.area),
      notes: String(r.notes ?? ''),
      created_at: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      balance_inr: paiseToRoundedRupees(balPaise),
      balance_paise: balPaise,
      last_purchase: (r.last_purchase as string | null) ?? null,
    };
  });
}

export async function list_entries(
  opts: {
    pool?: pg.Pool;
    shop_id?: string;
    ledger?: 'general' | 'khata';
    customer_id?: number;
    limit?: number;
  } = {}
): Promise<LedgerEntryRecord[]> {
  const shopId = opts.shop_id || DEFAULT_SHOP_ID;
  const pool = resolvePool(opts.pool);
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);

  const res = await pool.query(
    `SELECT
       le.*,
       c.name AS customer_name,
       c.name_ta AS customer_name_ta,
       c.area AS customer_area,
       EXISTS (
         SELECT 1 FROM ledger_entries rev WHERE rev.reverses_entry_id = le.id AND rev.shop_id = le.shop_id
       ) AS is_reversed
     FROM ledger_entries le
     LEFT JOIN customers c ON c.id = le.customer_id AND c.shop_id = le.shop_id
     WHERE le.shop_id = $4
       AND ($1::text IS NULL OR le.ledger = $1)
       AND ($2::int IS NULL OR le.customer_id = $2)
     ORDER BY le.created_at DESC, le.id DESC
     LIMIT $3`,
    [opts.ledger ?? null, opts.customer_id ?? null, limit, shopId]
  );

  return res.rows.map(mapEntryRow);
}

export async function get_customer_history(
  customer_id: number,
  options: { pool?: pg.Pool; shop_id?: string } = {}
) {
  const balance = await query_customer_balance(customer_id, options);
  const entries = await list_entries({
    pool: options.pool,
    shop_id: options.shop_id,
    customer_id,
    limit: 100,
  });
  return {
    customer: balance,
    entries,
  };
}

export async function create_customer(params: {
  name: string;
  name_ta?: string;
  area?: string;
  phone?: string;
  notes?: string;
  pool?: pg.Pool;
  shop_id?: string;
}): Promise<{
  customer: CustomerWithBalance;
  created: boolean;
  message_ta: string;
  message_en: string;
}> {
  const shopId = params.shop_id || DEFAULT_SHOP_ID;
  const pool = resolvePool(params.pool);
  const cleanName = params.name.trim();
  if (!cleanName) {
    throw new AppError('Customer name is required.');
  }

  const requestedArea = (params.area || '').trim().toLowerCase();
  const existing = await list_customers('', { pool, shop_id: shopId });
  const duplicate = existing.find((c) => {
    const nameMatches =
      c.name.toLowerCase() === cleanName.toLowerCase() ||
      c.name_ta === cleanName ||
      c.aliases.some((a) => a.toLowerCase() === cleanName.toLowerCase());
    if (!nameMatches) return false;
    if (!requestedArea) return true;
    return c.area.trim().toLowerCase() === requestedArea;
  });
  if (duplicate) {
    return {
      customer: duplicate,
      created: false,
      message_ta: `${duplicate.name_ta} ஏற்கனவே கணக்கில் உள்ளார்.`,
      message_en: `${duplicate.name} already exists in customers.`,
    };
  }

  const pair = buildCustomerNamePair(cleanName);
  const nameTa = (params.name_ta || pair.name_ta).trim();
  const area = (params.area || 'Local').trim();
  const phone = (params.phone || '').trim();
  const notes = (params.notes || '').trim();
  const aliases = Array.from(new Set([cleanName, cleanName.toLowerCase(), nameTa]));

  const inserted = await pool.query<{ id: number }>(
    `INSERT INTO customers (shop_id, name, name_ta, aliases, phone, area, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id`,
    [shopId, cleanName, nameTa, aliases, phone, area, notes]
  );

  const newId = Number(inserted.rows[0].id);
  const customer: CustomerWithBalance = {
    id: newId,
    shop_id: shopId,
    name: cleanName,
    name_ta: nameTa,
    aliases,
    phone,
    area,
    notes,
    created_at: new Date().toISOString(),
    balance_inr: 0,
    balance_paise: 0,
    last_purchase: null,
  };

  return {
    customer,
    created: true,
    message_ta: `புதிய வாடிக்கையாளர் ${nameTa} சேர்க்கப்பட்டார்.`,
    message_en: `Added new customer ${cleanName}.`,
  };
}
