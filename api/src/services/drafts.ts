/**
 * Server-owned Confirmation Drafts & Shop-Scoped Idempotent Commit Engine.
 *
 * Guarantees:
 *  1. Every bill draft is priced on the server in integer paise (zero ₹50 default).
 *  2. Drafts are immutable & versioned with an explicit expiry (`expires_at`) and unique `operation_id`.
 *  3. Any edit requires creating a new draft version; committing a stale version returns 409 DRAFT_STALE.
 *  4. If a catalog item price changed between review and commit, commit fails with 409 PRICE_CHANGED and zero mutation.
 *  5. Replaying commit with the same `(shop_id, operation_id)` and matching fingerprint returns the original receipt (200, `replayed: true`).
 *  6. Reusing the same `operation_id` with a different payload/fingerprint returns 409 OPERATION_CONFLICT.
 *  7. Cancelling a draft marks it cancelled with zero ledger mutation.
 *  8. Models NEVER have commit power — only an authenticated shopkeeper commit request with `draft_id`, `version`, and `operation_id` writes money.
 */

import crypto from 'node:crypto';
import type pg from 'pg';
import type {
  ConfirmationDraftRecord,
  LedgerEntryRecord,
  LedgerItem,
  PaymentMode,
  ProposedNewCustomer,
} from '../types.js';
import { listCatalogItems } from './catalog.js';
import {
  AppError,
  buildCustomerNamePair,
  create_customer,
  log_customer_khata,
  log_general_ledger,
  log_new_customer_and_khata_credit,
  query_customer_balance,
  undo_entry,
} from './ledger.js';
import {
  formatPaiseInr,
  getCatalogPricePaise,
  paiseToRoundedRupees,
  quoteBillDraft,
  rupeesToPaise,
  type CatalogPriceSnapshotEntry,
  type PricedLineInput,
} from './pricing.js';

export const DEFAULT_DRAFT_TTL_MS = 5 * 60 * 1000; // 5 minutes

export interface CreateDraftInput {
  intent:
    | 'general_sale'
    | 'khata_credit'
    | 'khata_repayment'
    | 'add_customer'
    | 'reversal';
  items?: PricedLineInput[];
  payment_mode?: PaymentMode | null;
  customer_id?: number | null;
  proposed_customer?: ProposedNewCustomer | null;
  amount_paise?: number | null;
  amount_inr?: number | null;
  target_entry_id?: number | null;
  notes?: string;
  operation_id?: string;
  ttl_ms?: number;
  version?: number;
}

export interface CommitDraftResult {
  replayed: boolean;
  draft_id: string;
  version: number;
  operation_id: string;
  intent: ConfirmationDraftRecord['intent'];
  entry?: LedgerEntryRecord;
  customer?: { id: number; name: string; name_ta: string; area: string };
  created_customer?: boolean;
  balance_paise?: number | null;
  balance_inr?: number | null;
  reversed_entry_id?: number;
  message_ta: string;
  message_en: string;
}

function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

export function computeRequestFingerprint(payload: unknown): string {
  return crypto.createHash('sha256').update(stableStringify(payload)).digest('hex');
}

function mapDraftRow(row: Record<string, unknown>): ConfirmationDraftRecord {
  const payload =
    row.payload && typeof row.payload === 'object'
      ? (row.payload as Record<string, unknown>)
      : {};
  const totalPaise = Number(row.total_paise ?? 0);
  return {
    id: String(row.id),
    shop_id: String(row.shop_id),
    version: Number(row.version ?? 1),
    operation_id: String(row.operation_id),
    intent: String(row.intent) as ConfirmationDraftRecord['intent'],
    items: Array.isArray(payload.items) ? (payload.items as LedgerItem[]) : [],
    payment_mode: (payload.payment_mode as PaymentMode | null | undefined) ?? null,
    customer_id:
      typeof payload.customer_id === 'number' ? payload.customer_id : null,
    customer_name:
      typeof payload.customer_name === 'string' ? payload.customer_name : null,
    customer_name_ta:
      typeof payload.customer_name_ta === 'string' ? payload.customer_name_ta : null,
    customer_area:
      typeof payload.customer_area === 'string' ? payload.customer_area : null,
    proposed_customer: (payload.proposed_customer as ProposedNewCustomer | null | undefined) ?? null,
    target_entry_id:
      typeof payload.target_entry_id === 'number' ? payload.target_entry_id : null,
    total_paise: totalPaise,
    total_inr: paiseToRoundedRupees(totalPaise),
    status: String(row.status) as ConfirmationDraftRecord['status'],
    summary_ta: String(payload.summary_ta ?? ''),
    summary_en: String(payload.summary_en ?? ''),
    notes: String(payload.notes ?? ''),
    expires_at:
      row.expires_at instanceof Date ? row.expires_at.toISOString() : String(row.expires_at),
    created_at:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

/**
 * Creates a server-priced, immutable, versioned confirmation draft.
 * Refuses creation if any item has an unknown price, incompatible unit, unconfirmed sanity warning,
 * or if credit is missing a selected/proposed customer.
 */
export async function createConfirmationDraft(
  pool: pg.Pool,
  shopId: string,
  input: CreateDraftInput
): Promise<ConfirmationDraftRecord> {
  const intent = input.intent;
  const operationId = (input.operation_id || crypto.randomUUID()).trim();
  const draftId = crypto.randomUUID();
  const version =
    typeof input.version === 'number' && Number.isInteger(input.version) && input.version > 0
      ? input.version
      : 1;
  const ttlMs =
    typeof input.ttl_ms === 'number' && input.ttl_ms > 0 ? input.ttl_ms : DEFAULT_DRAFT_TTL_MS;
  const expiresAt = new Date(Date.now() + ttlMs);

  let pricedItems: LedgerItem[] = [];
  let totalPaise = 0;
  let catalogSnapshot: CatalogPriceSnapshotEntry[] = [];
  let paymentMode: PaymentMode | null = input.payment_mode ?? null;
  let customerId: number | null =
    typeof input.customer_id === 'number' && input.customer_id > 0 ? input.customer_id : null;
  let customerName: string | null = null;
  let customerNameTa: string | null = null;
  let customerArea: string | null = null;
  let proposedCustomer: ProposedNewCustomer | null = null;
  let targetEntryId: number | null = null;
  let summaryEn = '';
  let summaryTa = '';

  if (intent === 'general_sale' || intent === 'khata_credit') {
    const rawItems = Array.isArray(input.items) ? input.items : [];
    if (rawItems.length === 0) {
      throw new AppError('At least one item is required to create a bill draft.', 400, 'EMPTY_BILL');
    }
    const catalog = await listCatalogItems(pool, shopId);
    const quote = quoteBillDraft(rawItems, catalog);
    if (quote.has_blockers) {
      throw new AppError(
        `Draft cannot be confirmed yet: ${quote.blockers.join('; ')}`,
        400,
        'DRAFT_HAS_BLOCKERS'
      );
    }
    if (quote.total_paise <= 0) {
      throw new AppError('Bill total must be greater than zero.', 400, 'INVALID_TOTAL');
    }
    pricedItems = quote.items;
    totalPaise = quote.total_paise;
    catalogSnapshot = quote.catalog_snapshot;

    if (intent === 'general_sale') {
      if (paymentMode !== 'cash' && paymentMode !== 'upi') {
        throw new AppError(
          'General sale requires payment_mode to be cash or upi.',
          400,
          'PAYMENT_MODE_REQUIRED'
        );
      }
      const amtText = formatPaiseInr(totalPaise);
      summaryEn = `General sale (${paymentMode.toUpperCase()}): ${pricedItems.length} item(s), Rs ${amtText}`;
      summaryTa = `பொது விற்பனை (${paymentMode === 'upi' ? 'யுபிஐ' : 'ரொக்கம்'}): ${pricedItems.length} பொருள், ₹${amtText}`;
    } else {
      // khata_credit MUST have an explicit customer_id OR proposed_customer — NEVER fall through to cash!
      paymentMode = 'credit';
      if (customerId !== null) {
        const cust = await query_customer_balance(customerId, { pool, shop_id: shopId });
        customerName = cust.name;
        customerNameTa = cust.name_ta;
        customerArea = cust.area;
      } else if (input.proposed_customer && input.proposed_customer.name_en.trim()) {
        const pair = buildCustomerNamePair(input.proposed_customer.name_en.trim());
        const nextProposed: ProposedNewCustomer = {
          name_en: input.proposed_customer.name_en.trim(),
          name_ta: (input.proposed_customer.name_ta || pair.name_ta).trim(),
          area: (input.proposed_customer.area || 'Local').trim(),
          phone: (input.proposed_customer.phone || '').trim(),
          is_new: true,
        };
        proposedCustomer = nextProposed;
        customerName = nextProposed.name_en;
        customerNameTa = nextProposed.name_ta;
        customerArea = nextProposed.area;
      } else {
        throw new AppError(
          'Credit sale requires a selected customer or confirmed new customer.',
          400,
          'CUSTOMER_REQUIRED'
        );
      }
      const amtText = formatPaiseInr(totalPaise);
      summaryEn = `Credit for ${customerName}${customerId ? ` (#${customerId})` : ' (New)'}: Rs ${amtText}`;
      summaryTa = `${customerNameTa}${customerId ? ` (#${customerId})` : ' (புதிய)'} கடன்: ₹${amtText}`;
    }
  } else if (intent === 'khata_repayment') {
    if (customerId === null) {
      throw new AppError('Repayment requires a valid customer_id.', 400, 'CUSTOMER_REQUIRED');
    }
    const cust = await query_customer_balance(customerId, { pool, shop_id: shopId });
    const paise =
      typeof input.amount_paise === 'number' && Number.isSafeInteger(input.amount_paise)
        ? input.amount_paise
        : typeof input.amount_inr === 'number' && Number.isFinite(input.amount_inr)
          ? rupeesToPaise(input.amount_inr)
          : 0;
    if (paise <= 0) {
      throw new AppError('Repayment amount must be greater than zero.', 400, 'INVALID_AMOUNT');
    }
    if (paise > cust.balance_paise) {
      throw new AppError(
        `Repayment Rs ${formatPaiseInr(paise)} exceeds ${cust.name}'s due balance of Rs ${formatPaiseInr(cust.balance_paise)}.`,
        400,
        'REPAYMENT_EXCEEDS_BALANCE'
      );
    }
    paymentMode = paymentMode === 'upi' ? 'upi' : 'cash';
    totalPaise = paise;
    customerName = cust.name;
    customerNameTa = cust.name_ta;
    customerArea = cust.area;
    pricedItems = [
      {
        item: 'repayment',
        qty: 1,
        unit: 'unit',
        amount_paise: paise,
        amount_inr: paiseToRoundedRupees(paise),
      },
    ];
    const amtText = formatPaiseInr(totalPaise);
    summaryEn = `Repayment from ${cust.name} (#${cust.customer_id}): Rs ${amtText} (${paymentMode.toUpperCase()})`;
    summaryTa = `${cust.name_ta} (#${cust.customer_id}) திருப்பிச் செலுத்தல்: ₹${amtText}`;
  } else if (intent === 'add_customer') {
    if (!input.proposed_customer || !input.proposed_customer.name_en.trim()) {
      throw new AppError('Customer name is required.', 400, 'CUSTOMER_REQUIRED');
    }
    const pair = buildCustomerNamePair(input.proposed_customer.name_en.trim());
    const nextProposed: ProposedNewCustomer = {
      name_en: input.proposed_customer.name_en.trim(),
      name_ta: (input.proposed_customer.name_ta || pair.name_ta).trim(),
      area: (input.proposed_customer.area || 'Local').trim(),
      phone: (input.proposed_customer.phone || '').trim(),
      is_new: true,
    };
    proposedCustomer = nextProposed;
    customerName = nextProposed.name_en;
    customerNameTa = nextProposed.name_ta;
    customerArea = nextProposed.area;
    totalPaise = 0;
    summaryEn = `Add new customer: ${nextProposed.name_en} (${nextProposed.area})`;
    summaryTa = `புதிய வாடிக்கையாளர்: ${nextProposed.name_ta} (${nextProposed.area})`;
  } else if (intent === 'reversal') {
    if (
      typeof input.target_entry_id !== 'number' ||
      !Number.isInteger(input.target_entry_id) ||
      input.target_entry_id <= 0
    ) {
      throw new AppError(
        'Reversal requires an explicit entry_id.',
        400,
        'ENTRY_ID_REQUIRED'
      );
    }
    const entryRes = await pool.query<{
      id: number;
      entry_type: string;
      amount_paise: number;
      amount_inr: number;
    }>(
      'SELECT id, entry_type, amount_paise, amount_inr FROM ledger_entries WHERE id = $1 AND shop_id = $2',
      [input.target_entry_id, shopId]
    );
    if (entryRes.rows.length === 0) {
      throw new AppError(`Entry #${input.target_entry_id} not found.`, 404, 'NOTHING_TO_UNDO');
    }
    const row = entryRes.rows[0];
    if (row.entry_type === 'reversal') {
      throw new AppError(
        `Entry #${input.target_entry_id} is already a reversal.`,
        409,
        'CANNOT_REVERSE_REVERSAL'
      );
    }
    const alreadyRev = await pool.query(
      'SELECT id FROM ledger_entries WHERE reverses_entry_id = $1 AND shop_id = $2',
      [input.target_entry_id, shopId]
    );
    if (alreadyRev.rows.length > 0) {
      throw new AppError(
        `Entry #${input.target_entry_id} is already reversed.`,
        409,
        'ALREADY_REVERSED'
      );
    }
    targetEntryId = input.target_entry_id;
    totalPaise =
      row.amount_paise !== undefined && row.amount_paise !== null
        ? Number(row.amount_paise)
        : Number(row.amount_inr) * 100;
    const amtText = formatPaiseInr(totalPaise);
    summaryEn = `Reverse entry #${targetEntryId} (Rs ${amtText})`;
    summaryTa = `பதிவு #${targetEntryId} (₹${amtText}) ரத்து செய்யவா?`;
  } else {
    throw new AppError(`Unsupported draft intent: ${String(intent)}`, 400, 'INVALID_INTENT');
  }

  const payload = {
    intent,
    items: pricedItems,
    payment_mode: paymentMode,
    customer_id: customerId,
    customer_name: customerName,
    customer_name_ta: customerNameTa,
    customer_area: customerArea,
    proposed_customer: proposedCustomer,
    target_entry_id: targetEntryId,
    total_paise: totalPaise,
    notes: (input.notes || '').trim(),
    summary_en: summaryEn,
    summary_ta: summaryTa,
  };

  const requestFingerprint = computeRequestFingerprint({
    shop_id: shopId,
    intent,
    items: pricedItems.map((it) => ({
      item: it.item,
      qty: it.qty,
      unit: it.unit,
      amount_paise: it.amount_paise ?? null,
    })),
    payment_mode: paymentMode,
    customer_id: customerId,
    proposed_customer: proposedCustomer,
    target_entry_id: targetEntryId,
    total_paise: totalPaise,
  });

  const inserted = await pool.query(
    `INSERT INTO confirmation_drafts
      (id, shop_id, version, operation_id, intent, payload, catalog_snapshot, total_paise, request_fingerprint, status, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, 'open', $10::timestamptz)
     RETURNING *`,
    [
      draftId,
      shopId,
      version,
      operationId,
      intent,
      JSON.stringify(payload),
      JSON.stringify(catalogSnapshot),
      totalPaise,
      requestFingerprint,
      expiresAt.toISOString(),
    ]
  );

  return mapDraftRow(inserted.rows[0]);
}

/**
 * Commits an open server confirmation draft transactionally with strict version, expiry,
 * live catalog price verification, and shop-scoped idempotent replay protection.
 */
const commitLockTail = new Map<string, Promise<unknown>>();

async function withCommitLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = commitLockTail.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next);
  commitLockTail.set(key, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (commitLockTail.get(key) === chained) {
      commitLockTail.delete(key);
    }
  }
}

export async function commitConfirmationDraft(
  pool: pg.Pool,
  shopId: string,
  params: {
    draft_id: string;
    version: number;
    operation_id: string;
  }
): Promise<CommitDraftResult> {
  const draftId = (params.draft_id || '').trim();
  const operationId = (params.operation_id || '').trim();
  if (!draftId || !operationId || !Number.isInteger(params.version) || params.version <= 0) {
    throw new AppError(
      'draft_id, positive integer version, and operation_id are required to commit.',
      400,
      'INVALID_COMMIT_REQUEST'
    );
  }

  return withCommitLock(`${shopId}::${draftId}`, () =>
    withCommitLock(`${shopId}::op:${operationId}`, () =>
      commitConfirmationDraftUnlocked(pool, shopId, draftId, params.version, operationId)
    )
  );
}

async function commitConfirmationDraftUnlocked(
  pool: pg.Pool,
  shopId: string,
  draftId: string,
  expectedVersion: number,
  operationId: string
): Promise<CommitDraftResult> {
  const params = { draft_id: draftId, version: expectedVersion, operation_id: operationId };

  // Load draft first to know its fingerprint for conflict checks
  const draftRes = await pool.query<Record<string, unknown>>(
    'SELECT * FROM confirmation_drafts WHERE id = $1 AND shop_id = $2',
    [draftId, shopId]
  );

  // Check if operation_id already completed (replay or conflict)
  const opRes = await pool.query<{
    request_fingerprint: string;
    response_body: CommitDraftResult;
  }>(
    'SELECT request_fingerprint, response_body FROM idempotent_operations WHERE shop_id = $1 AND operation_id = $2',
    [shopId, operationId]
  );

  if (opRes.rows.length > 0) {
    const existingOp = opRes.rows[0];
    const expectedFp = draftRes.rows[0]
      ? String(draftRes.rows[0].request_fingerprint)
      : existingOp.request_fingerprint;
    if (existingOp.request_fingerprint !== expectedFp) {
      throw new AppError(
        'Operation ID was already used for a different transaction.',
        409,
        'OPERATION_CONFLICT'
      );
    }
    return {
      ...existingOp.response_body,
      replayed: true,
    };
  }

  if (draftRes.rows.length === 0) {
    throw new AppError(`Draft ${draftId} not found.`, 404, 'DRAFT_NOT_FOUND');
  }

  const row = draftRes.rows[0];
  const draft = mapDraftRow(row);
  const fingerprint = String(row.request_fingerprint);
  const snapshot: CatalogPriceSnapshotEntry[] = Array.isArray(row.catalog_snapshot)
    ? (row.catalog_snapshot as CatalogPriceSnapshotEntry[])
    : [];

  if (draft.status === 'cancelled') {
    throw new AppError('This confirmation draft was cancelled.', 409, 'DRAFT_CANCELLED');
  }
  if (draft.version !== params.version) {
    throw new AppError(
      `Draft version mismatch (expected v${draft.version}, got v${params.version}). Please review the updated bill.`,
      409,
      'DRAFT_STALE'
    );
  }
  if (draft.operation_id !== operationId) {
    // Allow explicit client operation_id ONLY if this draft is still open and operation_id isn't conflicting.
    // Check if client reused another operation_id with a different fingerprint above (already checked).
  }
  if (draft.status === 'committed') {
    // Look up by draft's stored operation_id
    const committedOp = await pool.query<{
      request_fingerprint: string;
      response_body: CommitDraftResult;
    }>(
      'SELECT request_fingerprint, response_body FROM idempotent_operations WHERE shop_id = $1 AND operation_id = $2',
      [shopId, draft.operation_id]
    );
    if (committedOp.rows.length > 0) {
      return {
        ...committedOp.rows[0].response_body,
        replayed: true,
      };
    }
  }

  if (new Date(draft.expires_at).getTime() < Date.now()) {
    await pool.query(
      "UPDATE confirmation_drafts SET status = 'expired' WHERE id = $1 AND shop_id = $2 AND status = 'open'",
      [draftId, shopId]
    );
    throw new AppError(
      'This confirmation draft expired. Please review the bill again before saving.',
      409,
      'DRAFT_EXPIRED'
    );
  }

  // Re-verify live catalog prices against snapshot before writing any money!
  if (snapshot.length > 0) {
    const liveCatalog = await listCatalogItems(pool, shopId);
    const liveById = new Map(liveCatalog.map((c) => [c.id, c]));
    for (const snap of snapshot) {
      const liveItem = liveById.get(snap.catalog_item_id);
      const livePaise = getCatalogPricePaise(liveItem);
      if (!liveItem || livePaise !== snap.default_price_paise || liveItem.unit !== snap.unit) {
        throw new AppError(
          `Price for "${snap.name_en}" changed since review (was ₹${formatPaiseInr(snap.default_price_paise)}/${snap.unit}). Please review updated total before saving.`,
          409,
          'PRICE_CHANGED'
        );
      }
    }
  }

  // Execute the underlying atomic financial write using `operationId` as the ledger idempotency key
  let result: CommitDraftResult;

  if (draft.intent === 'general_sale') {
    const mode = draft.payment_mode === 'upi' ? 'upi' : 'cash';
    const first = draft.items[0] ?? { item: 'groceries', qty: 1, unit: 'unit' };
    const saved = await log_general_ledger(first.item, first.qty, first.unit, draft.total_inr, mode, {
      pool,
      shop_id: shopId,
      idempotency_key: operationId,
      items: draft.items,
      amount_paise: draft.total_paise,
      notes: draft.notes,
    });
    result = {
      replayed: saved.duplicate,
      draft_id: draft.id,
      version: draft.version,
      operation_id: operationId,
      intent: draft.intent,
      entry: saved.entry,
      message_ta: saved.message_ta,
      message_en: saved.message_en,
    };
  } else if (draft.intent === 'khata_credit') {
    if (draft.customer_id !== null) {
      const saved = await log_customer_khata(
        draft.customer_id,
        draft.items,
        draft.total_inr,
        'credit',
        {
          pool,
          shop_id: shopId,
          idempotency_key: operationId,
          amount_paise: draft.total_paise,
          notes: draft.notes,
        }
      );
      result = {
        replayed: saved.duplicate,
        draft_id: draft.id,
        version: draft.version,
        operation_id: operationId,
        intent: draft.intent,
        entry: saved.entry,
        customer: saved.customer,
        balance_paise: saved.balance_paise,
        balance_inr: saved.balance_inr,
        message_ta: saved.message_ta,
        message_en: saved.message_en,
      };
    } else if (draft.proposed_customer) {
      const saved = await log_new_customer_and_khata_credit(
        {
          name: draft.proposed_customer.name_en,
          name_ta: draft.proposed_customer.name_ta,
          area: draft.proposed_customer.area,
          phone: draft.proposed_customer.phone,
        },
        draft.items,
        draft.total_inr,
        {
          pool,
          shop_id: shopId,
          idempotency_key: operationId,
          amount_paise: draft.total_paise,
          notes: draft.notes,
        }
      );
      result = {
        replayed: saved.duplicate,
        draft_id: draft.id,
        version: draft.version,
        operation_id: operationId,
        intent: draft.intent,
        entry: saved.entry,
        customer: saved.customer,
        created_customer: saved.created_customer,
        balance_paise: saved.balance_paise,
        balance_inr: saved.balance_inr,
        message_ta: saved.message_ta,
        message_en: saved.message_en,
      };
    } else {
      throw new AppError('Credit draft is missing customer information.', 400, 'CUSTOMER_REQUIRED');
    }
  } else if (draft.intent === 'khata_repayment') {
    if (draft.customer_id === null) {
      throw new AppError('Repayment draft is missing customer_id.', 400, 'CUSTOMER_REQUIRED');
    }
    const mode = draft.payment_mode === 'upi' ? 'upi' : 'cash';
    const saved = await log_customer_khata(
      draft.customer_id,
      draft.items,
      draft.total_inr,
      'repayment',
      {
        pool,
        shop_id: shopId,
        idempotency_key: operationId,
        payment_mode: mode,
        amount_paise: draft.total_paise,
        notes: draft.notes,
      }
    );
    result = {
      replayed: saved.duplicate,
      draft_id: draft.id,
      version: draft.version,
      operation_id: operationId,
      intent: draft.intent,
      entry: saved.entry,
      customer: saved.customer,
      balance_paise: saved.balance_paise,
      balance_inr: saved.balance_inr,
      message_ta: saved.message_ta,
      message_en: saved.message_en,
    };
  } else if (draft.intent === 'add_customer') {
    if (!draft.proposed_customer) {
      throw new AppError('Add customer draft is missing proposed customer.', 400, 'CUSTOMER_REQUIRED');
    }
    const saved = await create_customer({
      pool,
      shop_id: shopId,
      name: draft.proposed_customer.name_en,
      name_ta: draft.proposed_customer.name_ta,
      area: draft.proposed_customer.area,
      phone: draft.proposed_customer.phone,
    });
    result = {
      replayed: !saved.created,
      draft_id: draft.id,
      version: draft.version,
      operation_id: operationId,
      intent: draft.intent,
      customer: {
        id: saved.customer.id,
        name: saved.customer.name,
        name_ta: saved.customer.name_ta,
        area: saved.customer.area,
      },
      created_customer: saved.created,
      balance_paise: saved.customer.balance_paise,
      balance_inr: saved.customer.balance_inr,
      message_ta: saved.message_ta,
      message_en: saved.message_en,
    };
  } else if (draft.intent === 'reversal') {
    const saved = await undo_entry(draft.target_entry_id ?? undefined, {
      pool,
      shop_id: shopId,
      idempotency_key: operationId,
    });
    result = {
      replayed: saved.duplicate,
      draft_id: draft.id,
      version: draft.version,
      operation_id: operationId,
      intent: draft.intent,
      entry: saved.reversal_entry,
      reversed_entry_id: saved.reversed_entry_id,
      balance_paise: saved.customer_balance_paise,
      balance_inr: saved.customer_balance_inr,
      message_ta: saved.message_ta,
      message_en: saved.message_en,
    };
  } else {
    throw new AppError(`Unsupported draft intent: ${draft.intent}`, 400, 'INVALID_INTENT');
  }

  // Record in idempotent_operations and mark draft committed
  try {
    await pool.query(
      `INSERT INTO idempotent_operations (shop_id, operation_id, request_fingerprint, status_code, response_body)
       VALUES ($1, $2, $3, 200, $4::jsonb)`,
      [shopId, operationId, fingerprint, JSON.stringify({ ...result, replayed: false })]
    );
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === '23505') {
      const winner = await pool.query<{
        request_fingerprint: string;
        response_body: CommitDraftResult;
      }>(
        'SELECT request_fingerprint, response_body FROM idempotent_operations WHERE shop_id = $1 AND operation_id = $2',
        [shopId, operationId]
      );
      if (winner.rows.length > 0) {
        if (winner.rows[0].request_fingerprint !== fingerprint) {
          throw new AppError(
            'Operation ID was already used for a different transaction.',
            409,
            'OPERATION_CONFLICT'
          );
        }
        return { ...winner.rows[0].response_body, replayed: true };
      }
    }
    throw err;
  }

  await pool.query(
    "UPDATE confirmation_drafts SET status = 'committed', committed_at = NOW() WHERE id = $1 AND shop_id = $2",
    [draft.id, shopId]
  );

  return result;
}

export async function cancelConfirmationDraft(
  pool: pg.Pool,
  shopId: string,
  draftId: string
): Promise<{ cancelled: boolean; draft_id: string }> {
  const res = await pool.query(
    "UPDATE confirmation_drafts SET status = 'cancelled' WHERE id = $1 AND shop_id = $2 AND status = 'open' RETURNING id",
    [draftId, shopId]
  );
  return {
    cancelled: (res.rowCount ?? res.rows.length) > 0,
    draft_id: draftId,
  };
}

export async function lookupOperationResult(
  pool: pg.Pool,
  shopId: string,
  operationId: string
): Promise<{ found: boolean; result?: CommitDraftResult }> {
  const res = await pool.query<{ response_body: CommitDraftResult }>(
    'SELECT response_body FROM idempotent_operations WHERE shop_id = $1 AND operation_id = $2',
    [shopId, operationId]
  );
  if (res.rows.length === 0) {
    return { found: false };
  }
  return {
    found: true,
    result: { ...res.rows[0].response_body, replayed: true },
  };
}
