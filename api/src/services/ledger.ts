import crypto from 'node:crypto';
import type pg from 'pg';
import type {
  CustomerWithBalance,
  DashboardSummary,
  LedgerEntryRecord,
  LedgerItem,
  PaymentMode,
} from '../types.js';
import { formatInr } from '../utils/format.js';

export const MAX_AMOUNT_INR = 1_000_000;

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
let defaultTimezone = 'Asia/Kolkata';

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
  if (typeof amount !== 'number' || !Number.isFinite(amount) || !Number.isInteger(amount)) {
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
    amount_inr: Number(row.amount_inr),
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

    const inserted = await client.query(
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

    const inserted = await client.query(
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

    const targetRes = entry_id
      ? await client.query('SELECT * FROM effective_entries WHERE id = $1', [entry_id])
      : await client.query('SELECT * FROM effective_entries ORDER BY created_at DESC, id DESC LIMIT 1');

    if (targetRes.rows.length === 0) {
      throw new AppError('No active ledger entry found to undo.', 404, 'NOTHING_TO_UNDO');
    }
    const target = mapEntryRow(targetRes.rows[0]);

    // Lock target row & verify not concurrently reversed
    await client.query('SELECT id FROM ledger_entries WHERE id = $1 FOR UPDATE', [target.id]);
    const alreadyReversed = await client.query(
      'SELECT id FROM ledger_entries WHERE reverses_entry_id = $1',
      [target.id]
    );
    if (alreadyReversed.rows.length > 0) {
      throw new AppError(`Entry #${target.id} is already reversed.`, 409, 'ALREADY_REVERSED');
    }

    if (target.customer_id) {
      await client.query('SELECT id FROM customers WHERE id = $1 FOR UPDATE', [target.customer_id]);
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

export async function get_dashboard_summary(
  options: { pool?: pg.Pool; timezone?: string } = {}
): Promise<DashboardSummary> {
  const pool = resolvePool(options.pool);
  const timezone = options.timezone || defaultTimezone;

  const todayRes = await pool.query<{
    today_cash_inr: number;
    today_upi_inr: number;
    today_credit_given_inr: number;
    today_repayments_inr: number;
  }>(
    `SELECT
       COALESCE(SUM(CASE WHEN ledger = 'general' AND entry_type = 'sale' AND payment_mode = 'cash' THEN amount_inr ELSE 0 END), 0)::int AS today_cash_inr,
       COALESCE(SUM(CASE WHEN ledger = 'general' AND entry_type = 'sale' AND payment_mode = 'upi' THEN amount_inr ELSE 0 END), 0)::int AS today_upi_inr,
       COALESCE(SUM(CASE WHEN ledger = 'khata' AND entry_type = 'credit' THEN amount_inr ELSE 0 END), 0)::int AS today_credit_given_inr,
       COALESCE(SUM(CASE WHEN ledger = 'khata' AND entry_type = 'repayment' THEN amount_inr ELSE 0 END), 0)::int AS today_repayments_inr
     FROM effective_entries
     WHERE (created_at AT TIME ZONE $1)::date = (NOW() AT TIME ZONE $1)::date`,
    [timezone]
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

  const row = todayRes.rows[0] ?? {
    today_cash_inr: 0,
    today_upi_inr: 0,
    today_credit_given_inr: 0,
    today_repayments_inr: 0,
  };
  const today_total_sales_inr =
    Number(row.today_cash_inr) + Number(row.today_upi_inr) + Number(row.today_credit_given_inr);

  return {
    today_total_sales_inr,
    today_cash_inr: Number(row.today_cash_inr),
    today_upi_inr: Number(row.today_upi_inr),
    today_credit_given_inr: Number(row.today_credit_given_inr),
    today_repayments_inr: Number(row.today_repayments_inr),
    total_pending_credit_inr: Number(pendingRes.rows[0]?.total_pending_credit_inr ?? 0),
    timezone,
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
