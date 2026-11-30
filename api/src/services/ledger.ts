import crypto from 'node:crypto';
import type pg from 'pg';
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

export const MAX_AMOUNT_INR = 1_000_000;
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

function assertIntegerRupees(value: unknown, label = 'amount_inr'): number {
  const num = typeof value === 'string' && /^-?\d+$/.test(value.trim()) ? Number(value) : value;
  if (typeof num !== 'number' || !Number.isSafeInteger(num)) {
    throw new AppError(`${label} must be an integer in INR.`);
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
    throw new AppError(`Unsupported unit "${unit}". Allowed: kg, g, litre, ml, packet, piece, unit, dozen, bag, bottle.`);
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

function validateQty(qty: unknown): number {
  if (typeof qty !== 'number' || !Number.isFinite(qty) || qty <= 0 || qty > 10_000) {
    throw new AppError('qty must be a positive number up to 10,000.');
  }
  return Math.round(qty * 1000) / 1000;
}

export function normalizeItemsList(items: LedgerItem[], totalAmountInr: number): LedgerItem[] {
  if (!Array.isArray(items) || items.length === 0) {
    return [{ item: 'groceries', qty: 1, unit: 'unit', amount_inr: totalAmountInr }];
  }
  return items.map((entry) => {
    const itemName = typeof entry.item === 'string' ? entry.item.trim() : '';
    if (!itemName) {
      throw new AppError('Each item must have a non-empty name.');
    }
    const qty = entry.qty === undefined ? 1 : validateQty(entry.qty);
    const unit = normalizeUnit(entry.unit);
    return {
      item: itemName,
      qty,
      unit,
      ...(entry.amount_inr !== undefined ? { amount_inr: validateAmountInr(entry.amount_inr, 'item.amount_inr') } : {}),
    };
  });
}

function mapEntryRow(row: Record<string, unknown>): LedgerEntryRecord {
  return {
    id: Number(row.id),
    ledger: row.ledger as 'general' | 'khata',
    customer_id: row.customer_id === null ? null : Number(row.customer_id),
    customer_name: (row.customer_name as string | null | undefined) ?? null,
    customer_name_ta: (row.customer_name_ta as string | null | undefined) ?? null,
    customer_area: (row.customer_area as string | null | undefined) ?? null,
    entry_type: row.entry_type as LedgerEntryRecord['entry_type'],
    items: Array.isArray(row.items) ? (row.items as LedgerItem[]) : [],
    amount_inr: assertIntegerRupees(row.amount_inr, 'row.amount_inr'),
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
  idempotency_key?: string;
  notes?: string;
  payment_mode?: 'cash' | 'upi';
  shop_name?: string;
  items?: LedgerItem[];
  created_at?: Date;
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
  const validAmount = validateAmountInr(amount_inr);
  if (payment_mode !== 'cash' && payment_mode !== 'upi') {
    throw new AppError('General ledger sales only accept cash or upi payment_mode.');
  }

  const pool = resolvePool(options.pool);
  const idempotencyKey = (options.idempotency_key || crypto.randomUUID()).trim();
  const normalizedItems =
    options.items && options.items.length > 0
      ? normalizeItemsList(options.items, validAmount)
      : [{ item: itemClean, qty: validQty, unit: validUnit, amount_inr: validAmount }];
  const itemsJson = JSON.stringify(normalizedItems);
  const createdAtIso = options.created_at ? options.created_at.toISOString() : null;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const existing = await client.query(
      'SELECT * FROM ledger_entries WHERE idempotency_key = $1',
      [idempotencyKey]
    );
    if (existing.rows.length > 0) {
      await client.query('COMMIT');
      const entry = mapEntryRow(existing.rows[0]);
      return {
        entry,
        duplicate: true,
        message_ta: `${itemClean} ₹${formatInr(entry.amount_inr)} (${entry.payment_mode.toUpperCase()}) ஏற்கனவே பதிவு செய்யப்பட்டுள்ளது.`,
        message_en: `Already recorded ${itemClean} Rs ${formatInr(entry.amount_inr)} (${entry.payment_mode.toUpperCase()}) sale.`,
      };
    }

    const inserted = createdAtIso
      ? await client.query(
          `INSERT INTO ledger_entries
            (ledger, customer_id, entry_type, items, amount_inr, payment_mode, idempotency_key, notes, created_at)
           VALUES ('general', NULL, 'sale', $1::jsonb, $2, $3, $4, $5, $6::timestamptz)
           RETURNING *`,
          [itemsJson, validAmount, payment_mode, idempotencyKey, options.notes || '', createdAtIso]
        )
      : await client.query(
          `INSERT INTO ledger_entries
            (ledger, customer_id, entry_type, items, amount_inr, payment_mode, idempotency_key, notes)
           VALUES ('general', NULL, 'sale', $1::jsonb, $2, $3, $4, $5)
           RETURNING *`,
          [itemsJson, validAmount, payment_mode, idempotencyKey, options.notes || '']
        );
    await client.query('COMMIT');
    const entry = mapEntryRow(inserted.rows[0]);
    const modeTa = payment_mode === 'upi' ? 'யுபிஐ' : 'ரொக்கம்';
    return {
      entry,
      duplicate: false,
      message_ta: `பொது விற்பனை பதிவு செய்யப்பட்டது: ${itemClean} ₹${formatInr(validAmount)} (${modeTa}).`,
      message_en: `Saved general sale: ${itemClean} Rs ${formatInr(validAmount)} (${payment_mode.toUpperCase()}).`,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function computeCustomerBalance(
  queryable: pg.Pool | pg.PoolClient,
  customerId: number
): Promise<number> {
  const res = await queryable.query<{ balance_inr: number }>(
    `SELECT COALESCE(
       SUM(
         CASE
           WHEN entry_type = 'credit' THEN amount_inr
           WHEN entry_type = 'repayment' THEN -amount_inr
           ELSE 0
         END
       ), 0
     )::int AS balance_inr
     FROM effective_entries
     WHERE customer_id = $1 AND ledger = 'khata'`,
    [customerId]
  );
  return Number(res.rows[0]?.balance_inr ?? 0);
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
  const validAmount = validateAmountInr(total_amount_inr, 'total_amount_inr');
  const defaultItemName = entry_type === 'repayment' ? 'repayment' : 'groceries';
  const normalizedItems = normalizeItemsList(
    items_list && items_list.length > 0
      ? items_list
      : [{ item: defaultItemName, qty: 1, unit: 'unit', amount_inr: validAmount }],
    validAmount
  );

  const paymentMode: PaymentMode =
    entry_type === 'credit' ? 'credit' : options.payment_mode === 'upi' ? 'upi' : 'cash';

  const pool = resolvePool(options.pool);
  const idempotencyKey = (options.idempotency_key || crypto.randomUUID()).trim();

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Lock the customer row first to serialize concurrent khata updates for the same customer
    const custRes = await client.query<{
      id: number;
      name: string;
      name_ta: string;
      area: string;
    }>('SELECT id, name, name_ta, area FROM customers WHERE id = $1 FOR UPDATE', [customer_id]);

    if (custRes.rows.length === 0) {
      throw new AppError(`Customer #${customer_id} not found.`, 404, 'NOT_FOUND');
    }
    const customer = custRes.rows[0];

    const existing = await client.query(
      'SELECT * FROM ledger_entries WHERE idempotency_key = $1',
      [idempotencyKey]
    );
    if (existing.rows.length > 0) {
      const balance = await computeCustomerBalance(client, customer_id);
      await client.query('COMMIT');
      const entry = mapEntryRow(existing.rows[0]);
      return {
        entry,
        customer,
        balance_inr: balance,
        duplicate: true,
        message_ta: `${customer.name_ta}-உடைய மொத்த பாக்கி ₹${formatInr(balance)} (ஏற்கனவே பதிவு செய்யப்பட்டது).`,
        message_en: `Already recorded for ${customer.name}. Total balance: Rs ${formatInr(balance)}.`,
      };
    }

    const currentBalance = await computeCustomerBalance(client, customer_id);
    if (entry_type === 'repayment' && validAmount > currentBalance) {
      throw new AppError(
        `Repayment Rs ${formatInr(validAmount)} exceeds ${customer.name}'s outstanding balance of Rs ${formatInr(currentBalance)}.`,
        400,
        'REPAYMENT_EXCEEDS_BALANCE'
      );
    }

    const createdAtIso = options.created_at ? options.created_at.toISOString() : null;
    const inserted = createdAtIso
      ? await client.query(
          `INSERT INTO ledger_entries
            (ledger, customer_id, entry_type, items, amount_inr, payment_mode, idempotency_key, notes, created_at)
           VALUES ('khata', $1, $2, $3::jsonb, $4, $5, $6, $7, $8::timestamptz)
           RETURNING *`,
          [
            customer_id,
            entry_type,
            JSON.stringify(normalizedItems),
            validAmount,
            paymentMode,
            idempotencyKey,
            options.notes || '',
            createdAtIso,
          ]
        )
      : await client.query(
          `INSERT INTO ledger_entries
            (ledger, customer_id, entry_type, items, amount_inr, payment_mode, idempotency_key, notes)
           VALUES ('khata', $1, $2, $3::jsonb, $4, $5, $6, $7)
           RETURNING *`,
          [
            customer_id,
            entry_type,
            JSON.stringify(normalizedItems),
            validAmount,
            paymentMode,
            idempotencyKey,
            options.notes || '',
          ]
        );

    const newBalance = await computeCustomerBalance(client, customer_id);
    await client.query('COMMIT');

    const entry = mapEntryRow(inserted.rows[0]);
    const formattedBal = formatInr(newBalance);
    const formattedAmt = formatInr(validAmount);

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
      balance_inr: newBalance,
      duplicate: false,
      message_ta,
      message_en,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function query_customer_balance(
  customer_id: number,
  options: { pool?: pg.Pool } = {}
): Promise<{
  customer_id: number;
  name: string;
  name_ta: string;
  area: string;
  phone: string;
  balance_inr: number;
  message_ta: string;
  message_en: string;
}> {
  if (!Number.isInteger(customer_id) || customer_id <= 0) {
    throw new AppError('Valid customer_id is required.');
  }
  const pool = resolvePool(options.pool);
  const custRes = await pool.query<{
    id: number;
    name: string;
    name_ta: string;
    area: string;
    phone: string;
  }>('SELECT id, name, name_ta, area, phone FROM customers WHERE id = $1', [customer_id]);

  if (custRes.rows.length === 0) {
    throw new AppError(`Customer #${customer_id} not found.`, 404, 'NOT_FOUND');
  }
  const c = custRes.rows[0];
  const balance_inr = await computeCustomerBalance(pool, customer_id);
  const balText = formatInr(balance_inr);

  const message_ta =
    balance_inr === 0
      ? `${c.name_ta} (${c.area}) கணக்கில் பாக்கி எதுவும் இல்லை (₹0).`
      : `${c.name_ta} (${c.area})-உடைய மொத்த பாக்கி ₹${balText}.`;
  const message_en =
    balance_inr === 0
      ? `${c.name} (${c.area}) has no dues (Rs 0).`
      : `${c.name} (${c.area})'s total pending balance is Rs ${balText}.`;

  return {
    customer_id: c.id,
    name: c.name,
    name_ta: c.name_ta,
    area: c.area,
    phone: c.phone,
    balance_inr,
    message_ta,
    message_en,
  };
}

export async function generate_whatsapp_reminder(
  customer_id: number,
  options: { pool?: pg.Pool; shop_name?: string } = {}
): Promise<{
  customer_id: number;
  name: string;
  name_ta: string;
  area: string;
  balance_inr: number;
  has_dues: boolean;
  whatsapp_url: string | null;
  message_ta: string;
  message_en: string;
}> {
  const balanceInfo = await query_customer_balance(customer_id, options);
  const shopName = options.shop_name || defaultShopName;

  if (balanceInfo.balance_inr <= 0) {
    return {
      customer_id: balanceInfo.customer_id,
      name: balanceInfo.name,
      name_ta: balanceInfo.name_ta,
      area: balanceInfo.area,
      balance_inr: 0,
      has_dues: false,
      whatsapp_url: null,
      message_ta: `${balanceInfo.name_ta} கணக்கில் பாக்கி எதுவும் இல்லை (No dues).`,
      message_en: `${balanceInfo.name} has no dues pending.`,
    };
  }

  const digits = balanceInfo.phone.replace(/\D/g, '');
  const waPhone = digits.length === 10 ? `91${digits}` : digits;
  const balText = formatInr(balanceInfo.balance_inr);

  const message_ta = `வணக்கம் ${balanceInfo.name_ta}, ${shopName} கடையில் உங்கள் பாக்கி தொகை ₹${balText}. நன்றி!`;
  const message_en = `Hello ${balanceInfo.name}, your pending balance at ${shopName} is Rs ${balText}. Thank you!`;
  const combined = `${message_ta}\n${message_en}`;
  const whatsapp_url = `https://wa.me/${waPhone}?text=${encodeURIComponent(combined)}`;

  return {
    customer_id: balanceInfo.customer_id,
    name: balanceInfo.name,
    name_ta: balanceInfo.name_ta,
    area: balanceInfo.area,
    balance_inr: balanceInfo.balance_inr,
    has_dues: true,
    whatsapp_url,
    message_ta,
    message_en,
  };
}

export async function undo_entry(
  entry_id?: number,
  options: { pool?: pg.Pool; idempotency_key?: string } = {}
): Promise<{
  reversal_entry: LedgerEntryRecord;
  reversed_entry_id: number;
  customer_balance_inr: number | null;
  duplicate: boolean;
  message_ta: string;
  message_en: string;
}> {
  const pool = resolvePool(options.pool);
  const idempotencyKey = (options.idempotency_key || crypto.randomUUID()).trim();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const existingDup = await client.query(
      'SELECT * FROM ledger_entries WHERE idempotency_key = $1',
      [idempotencyKey]
    );
    if (existingDup.rows.length > 0) {
      const existingRow = mapEntryRow(existingDup.rows[0]);
      const bal = existingRow.customer_id
        ? await computeCustomerBalance(client, existingRow.customer_id)
        : null;
      await client.query('COMMIT');
      return {
        reversal_entry: existingRow,
        reversed_entry_id: existingRow.reverses_entry_id ?? existingRow.id,
        customer_balance_inr: bal,
        duplicate: true,
        message_ta: `பதிவு #${existingRow.reverses_entry_id} ஏற்கனவே ரத்து செய்யப்பட்டது.`,
        message_en: `Entry #${existingRow.reverses_entry_id} was already undone.`,
      };
    }

    let targetRow: Record<string, unknown>;
    if (entry_id !== undefined) {
      if (!Number.isInteger(entry_id) || entry_id <= 0) {
        throw new AppError('Valid entry_id is required to undo.');
      }
      const rawRes = await client.query('SELECT * FROM ledger_entries WHERE id = $1 FOR UPDATE', [
        entry_id,
      ]);
      if (rawRes.rows.length === 0) {
        throw new AppError(`Entry #${entry_id} not found.`, 404, 'NOTHING_TO_UNDO');
      }
      if (rawRes.rows[0].entry_type === 'reversal') {
        throw new AppError(`Entry #${entry_id} is a reversal and cannot be reversed again.`, 409, 'CANNOT_REVERSE_REVERSAL');
      }
      targetRow = rawRes.rows[0];
    } else {
      const targetRes = await client.query(
        'SELECT * FROM effective_entries ORDER BY created_at DESC, id DESC LIMIT 1'
      );
      if (targetRes.rows.length === 0) {
        throw new AppError('No active ledger entry found to undo.', 404, 'NOTHING_TO_UNDO');
      }
      targetRow = targetRes.rows[0];
      await client.query('SELECT id FROM ledger_entries WHERE id = $1 FOR UPDATE', [targetRow.id]);
    }

    const target = mapEntryRow(targetRow);

    const alreadyReversed = await client.query(
      'SELECT id FROM ledger_entries WHERE reverses_entry_id = $1',
      [target.id]
    );
    if (alreadyReversed.rows.length > 0) {
      throw new AppError(`Entry #${target.id} is already reversed.`, 409, 'ALREADY_REVERSED');
    }

    if (target.customer_id) {
      await client.query('SELECT id FROM customers WHERE id = $1 FOR UPDATE', [target.customer_id]);
      if (target.ledger === 'khata' && target.entry_type === 'credit') {
        const currentBal = await computeCustomerBalance(client, target.customer_id);
        if (currentBal - target.amount_inr < 0) {
          throw new AppError(
            `Cannot undo credit #${target.id} (Rs ${formatInr(target.amount_inr)}): repayments have already reduced balance to Rs ${formatInr(currentBal)}.`,
            409,
            'UNDO_WOULD_CAUSE_NEGATIVE_BALANCE'
          );
        }
      }
    }

    const inserted = await client.query(
      `INSERT INTO ledger_entries
        (ledger, customer_id, entry_type, items, amount_inr, payment_mode, idempotency_key, reverses_entry_id, notes)
       VALUES ($1, $2, 'reversal', $3::jsonb, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        target.ledger,
        target.customer_id,
        JSON.stringify(target.items),
        target.amount_inr,
        target.payment_mode,
        idempotencyKey,
        target.id,
        `Reversal of entry #${target.id}`,
      ]
    );

    const newBalance = target.customer_id
      ? await computeCustomerBalance(client, target.customer_id)
      : null;

    await client.query('COMMIT');
    const reversal = mapEntryRow(inserted.rows[0]);

    return {
      reversal_entry: reversal,
      reversed_entry_id: target.id,
      customer_balance_inr: newBalance,
      duplicate: false,
      message_ta: `கடைசி பதிவு (#${target.id}, ₹${formatInr(target.amount_inr)}) ரத்து செய்யப்பட்டது.`,
      message_en: `Reversed entry #${target.id} (Rs ${formatInr(target.amount_inr)}).`,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export interface SummaryOptions {
  pool?: pg.Pool;
  timezone?: string;
  /** Optional IST calendar day ('YYYY-MM-DD') or reference Date (defaults to current IST day). */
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
 * SINGLE SOURCE OF TRUTH FOR MONEY METRICS.
 * Every screen (Home, Sales, Khata) and API summary endpoint reads this output.
 * All amounts are strictly integer rupees. "Today" is always 00:00–23:59 Asia/Kolkata (IST).
 */
export async function getSummary(options: SummaryOptions = {}): Promise<DashboardSummary> {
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
    today_cash_inr: number;
    today_upi_inr: number;
    today_credit_given_inr: number;
    today_repayments_cash_inr: number;
    today_repayments_upi_inr: number;
  }>(
    `SELECT
       COALESCE(SUM(CASE WHEN ledger = 'general' AND entry_type = 'sale' AND payment_mode = 'cash' THEN amount_inr ELSE 0 END), 0)::int AS today_cash_inr,
       COALESCE(SUM(CASE WHEN ledger = 'general' AND entry_type = 'sale' AND payment_mode = 'upi' THEN amount_inr ELSE 0 END), 0)::int AS today_upi_inr,
       COALESCE(SUM(CASE WHEN ledger = 'khata' AND entry_type = 'credit' THEN amount_inr ELSE 0 END), 0)::int AS today_credit_given_inr,
       COALESCE(SUM(CASE WHEN ledger = 'khata' AND entry_type = 'repayment' AND payment_mode = 'cash' THEN amount_inr ELSE 0 END), 0)::int AS today_repayments_cash_inr,
       COALESCE(SUM(CASE WHEN ledger = 'khata' AND entry_type = 'repayment' AND payment_mode = 'upi' THEN amount_inr ELSE 0 END), 0)::int AS today_repayments_upi_inr
     FROM effective_entries
     WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz`,
    [bounds.startUtc.toISOString(), bounds.endUtcExclusive.toISOString()]
  );

  const pendingRes = await pool.query<{ total_pending_credit_inr: number }>(
    `SELECT COALESCE(
       SUM(
         CASE
           WHEN entry_type = 'credit' THEN amount_inr
           WHEN entry_type = 'repayment' THEN -amount_inr
           ELSE 0
         END
       ), 0
     )::int AS total_pending_credit_inr
     FROM effective_entries
     WHERE ledger = 'khata'`
  );

  const salesEntriesRes = await pool.query<{
    id: number;
    amount_inr: number;
    payment_mode: PaymentMode;
    created_at: Date | string;
  }>(
    `SELECT id, amount_inr, payment_mode, created_at
     FROM effective_entries
     WHERE ledger = 'general' AND entry_type = 'sale'
     ORDER BY created_at DESC, id DESC
     LIMIT 200`
  );

  const row = todayRes.rows[0] ?? {
    today_cash_inr: 0,
    today_upi_inr: 0,
    today_credit_given_inr: 0,
    today_repayments_cash_inr: 0,
    today_repayments_upi_inr: 0,
  };

  const today_cash_inr = assertIntegerRupees(row.today_cash_inr, 'today_cash_inr');
  const today_upi_inr = assertIntegerRupees(row.today_upi_inr, 'today_upi_inr');
  const today_credit_given_inr = assertIntegerRupees(row.today_credit_given_inr, 'today_credit_given_inr');
  const today_repayments_cash_inr = assertIntegerRupees(
    row.today_repayments_cash_inr,
    'today_repayments_cash_inr'
  );
  const today_repayments_upi_inr = assertIntegerRupees(
    row.today_repayments_upi_inr,
    'today_repayments_upi_inr'
  );
  const today_repayments_inr = today_repayments_cash_inr + today_repayments_upi_inr;
  const today_total_sales_inr = today_cash_inr + today_upi_inr + today_credit_given_inr;
  const today_cash_in_hand_inr = today_cash_inr + today_repayments_cash_inr;
  const total_pending_credit_inr = assertIntegerRupees(
    pendingRes.rows[0]?.total_pending_credit_inr ?? 0,
    'total_pending_credit_inr'
  );

  // Build backend-computed hourly sales buckets in IST so SalesTab never recomputes totals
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
      };
      bucketMap.set(bucketKey, bucket);
      sales_hour_totals.push(bucket);
    }

    const amt = assertIntegerRupees(s.amount_inr, 'sale.amount_inr');
    bucket.bill_count += 1;
    bucket.all_inr += amt;
    if (s.payment_mode === 'cash') {
      bucket.cash_inr += amt;
    } else if (s.payment_mode === 'upi') {
      bucket.upi_inr += amt;
    }
  }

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

/**
 * Verifies all 5 financial consistency invariants across the raw ledger and computed summary.
 */
export async function checkLedgerConsistency(
  options: SummaryOptions = {}
): Promise<ConsistencyReport> {
  const pool = resolvePool(options.pool);
  const summary = await getSummary(options);
  const customers = await list_customers('', { pool });

  const allRowsRes = await pool.query<{
    id: number;
    ledger: 'general' | 'khata';
    customer_id: number | null;
    entry_type: 'sale' | 'credit' | 'repayment' | 'reversal';
    amount_inr: number;
    payment_mode: PaymentMode;
    idempotency_key: string;
    reverses_entry_id: number | null;
  }>(
    `SELECT id, ledger, customer_id, entry_type, amount_inr, payment_mode, idempotency_key, reverses_entry_id
     FROM ledger_entries`
  );

  const rawRows = allRowsRes.rows;

  // (a) Sum of customer balances == total outstanding
  const sum_customer_balances_inr = customers.reduce((sum, c) => sum + c.balance_inr, 0);
  const customerBalancesMatch = sum_customer_balances_inr === summary.total_outstanding_inr;

  // (d) Duplicate & reversal integrity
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

    const amt = Number(row.amount_inr);
    if (!Number.isSafeInteger(amt) || amt <= 0) {
      invalid_entry_count += 1;
    }
  }

  let double_reversals = 0;
  for (const count of reversedTargetCounts.values()) {
    if (count > 1) double_reversals += 1;
  }

  // (b) All-time credit - all-time repayments (non-reversed) == total outstanding
  let all_time_credit_inr = 0;
  let all_time_repayments_inr = 0;
  let reversed_entries_in_effective = 0;

  for (const row of rawRows) {
    const id = Number(row.id);
    const isReversed = reversedTargetCounts.has(id);
    if (row.entry_type === 'reversal' || isReversed) {
      continue;
    }
    const amt = Number(row.amount_inr);
    if (row.ledger === 'khata' && row.entry_type === 'credit') {
      all_time_credit_inr += amt;
    } else if (row.ledger === 'khata' && row.entry_type === 'repayment') {
      all_time_repayments_inr += amt;
    }
  }

  // Cross-check effective_entries view doesn't leak reversed entries
  const leakedRes = await pool.query<{ leaked_count: number }>(
    `SELECT COUNT(*)::int AS leaked_count
     FROM effective_entries ee
     WHERE ee.entry_type = 'reversal'
        OR EXISTS (SELECT 1 FROM ledger_entries rev WHERE rev.reverses_entry_id = ee.id)`
  );
  reversed_entries_in_effective = Number(leakedRes.rows[0]?.leaked_count ?? 0);

  const computed_outstanding_inr = all_time_credit_inr - all_time_repayments_inr;
  const outstandingMatchesAllTime = computed_outstanding_inr === summary.total_outstanding_inr;

  // (c) Total sales today == cash + UPI + credit sales today
  const cash_plus_upi_plus_credit_inr =
    summary.today_cash_inr + summary.today_upi_inr + summary.today_credit_given_inr;
  const todaySalesMatch = summary.today_total_sales_inr === cash_plus_upi_plus_credit_inr;

  // (e) No negative or non-integer amounts / balances
  const negative_balance_customers = customers.filter(
    (c) => !Number.isSafeInteger(c.balance_inr) || c.balance_inr < 0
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
      },
      outstanding_matches_credit_minus_repayments: {
        pass: outstandingMatchesAllTime,
        all_time_credit_inr,
        all_time_repayments_inr,
        computed_outstanding_inr,
        total_outstanding_inr: summary.total_outstanding_inr,
      },
      today_sales_matches_cash_upi_credit: {
        pass: todaySalesMatch,
        today_total_sales_inr: summary.today_total_sales_inr,
        cash_plus_upi_plus_credit_inr,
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
  options: { pool?: pg.Pool } = {}
): Promise<CustomerWithBalance[]> {
  const pool = resolvePool(options.pool);
  const q = search.trim().toLowerCase();

  const res = await pool.query(
    `SELECT
       c.id,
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
             WHEN ee.entry_type = 'credit' THEN ee.amount_inr
             WHEN ee.entry_type = 'repayment' THEN -ee.amount_inr
             ELSE 0
           END
         ), 0
       )::int AS balance_inr,
       (
         SELECT
           CASE
             WHEN le2.entry_type = 'repayment' THEN 'Paid ₹' || le2.amount_inr
             ELSE COALESCE((le2.items->0->>'item'), 'groceries') || ' ₹' || le2.amount_inr
           END
         FROM effective_entries le2
         WHERE le2.customer_id = c.id
         ORDER BY le2.created_at DESC, le2.id DESC
         LIMIT 1
       ) AS last_purchase
     FROM customers c
     LEFT JOIN effective_entries ee ON ee.customer_id = c.id AND ee.ledger = 'khata'
     WHERE ($1 = ''
       OR LOWER(c.name) LIKE '%' || $1 || '%'
       OR c.name_ta LIKE '%' || $1 || '%'
       OR LOWER(c.area) LIKE '%' || $1 || '%'
       OR EXISTS (SELECT 1 FROM unnest(c.aliases) a WHERE LOWER(a) LIKE '%' || $1 || '%'))
     GROUP BY c.id
     ORDER BY balance_inr DESC, c.name ASC, c.area ASC`,
    [q]
  );

  return res.rows.map((r) => ({
    id: Number(r.id),
    name: String(r.name),
    name_ta: String(r.name_ta),
    aliases: Array.isArray(r.aliases) ? (r.aliases as string[]) : [],
    phone: String(r.phone),
    area: String(r.area),
    notes: String(r.notes ?? ''),
    created_at: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    balance_inr: Number(r.balance_inr),
    last_purchase: (r.last_purchase as string | null) ?? null,
  }));
}

export async function list_entries(
  opts: { pool?: pg.Pool; ledger?: 'general' | 'khata'; customer_id?: number; limit?: number } = {}
): Promise<LedgerEntryRecord[]> {
  const pool = resolvePool(opts.pool);
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);

  const res = await pool.query(
    `SELECT
       le.*,
       c.name AS customer_name,
       c.name_ta AS customer_name_ta,
       c.area AS customer_area,
       EXISTS (
         SELECT 1 FROM ledger_entries rev WHERE rev.reverses_entry_id = le.id
       ) AS is_reversed
     FROM ledger_entries le
     LEFT JOIN customers c ON c.id = le.customer_id
     WHERE ($1::text IS NULL OR le.ledger = $1)
       AND ($2::int IS NULL OR le.customer_id = $2)
     ORDER BY le.created_at DESC, le.id DESC
     LIMIT $3`,
    [opts.ledger ?? null, opts.customer_id ?? null, limit]
  );

  return res.rows.map(mapEntryRow);
}

export async function get_customer_history(
  customer_id: number,
  options: { pool?: pg.Pool } = {}
) {
  const balance = await query_customer_balance(customer_id, options);
  const entries = await list_entries({ pool: options.pool, customer_id, limit: 100 });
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
}): Promise<{
  customer: CustomerWithBalance;
  created: boolean;
  message_ta: string;
  message_en: string;
}> {
  const pool = resolvePool(params.pool);
  const cleanName = params.name.trim();
  if (!cleanName) {
    throw new AppError('Customer name is required.');
  }

  const existing = await list_customers('', { pool });
  const duplicate = existing.find(
    (c) =>
      c.name.toLowerCase() === cleanName.toLowerCase() ||
      c.name_ta === cleanName ||
      c.aliases.some((a) => a.toLowerCase() === cleanName.toLowerCase())
  );
  if (duplicate) {
    return {
      customer: duplicate,
      created: false,
      message_ta: `${duplicate.name_ta} ஏற்கனவே கணக்கில் உள்ளார்.`,
      message_en: `${duplicate.name} already exists in customers.`,
    };
  }

  const nameTa = (params.name_ta || cleanName).trim();
  const area = (params.area || 'Local').trim();
  const phone = (params.phone || '').trim();
  const notes = (params.notes || '').trim();
  const aliases = Array.from(new Set([cleanName, cleanName.toLowerCase(), nameTa]));

  const inserted = await pool.query<{ id: number }>(
    `INSERT INTO customers (name, name_ta, aliases, phone, area, notes)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id`,
    [cleanName, nameTa, aliases, phone, area, notes]
  );

  const newId = Number(inserted.rows[0].id);
  const customer: CustomerWithBalance = {
    id: newId,
    name: cleanName,
    name_ta: nameTa,
    aliases,
    phone,
    area,
    notes,
    created_at: new Date().toISOString(),
    balance_inr: 0,
    last_purchase: null,
  };

  return {
    customer,
    created: true,
    message_ta: `புதிய வாடிக்கையாளர் ${nameTa} சேர்க்கப்பட்டார்.`,
    message_en: `Added new customer ${cleanName}.`,
  };
}
