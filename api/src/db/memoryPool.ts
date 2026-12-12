import type pg from 'pg';
import type {
  ConfirmationDraftRecord,
  EntryType,
  LedgerItem,
  LedgerType,
  PaymentMode,
} from '../types.js';

export const DEFAULT_SHOP_ID = 'sri-murugan-maligai';

interface ShopRow {
  id: string;
  code: string;
  name: string;
  pin_hash: string;
  timezone: string;
  is_demo: boolean;
  created_at: Date;
}

interface CustomerRow {
  id: number;
  shop_id: string;
  name: string;
  name_ta: string;
  aliases: string[];
  phone: string;
  area: string;
  notes: string;
  created_at: Date;
}

interface LedgerEntryRow {
  id: number;
  shop_id: string;
  ledger: LedgerType;
  customer_id: number | null;
  entry_type: EntryType;
  items: LedgerItem[];
  amount_inr: number;
  amount_paise: number;
  payment_mode: PaymentMode;
  idempotency_key: string;
  reverses_entry_id: number | null;
  notes: string;
  created_at: Date;
}

interface CatalogItemRow {
  id: number;
  shop_id: string;
  name_ta: string;
  name_en: string;
  unit: string;
  default_price_inr: number | null;
  default_price_paise: number | null;
  pack_size_milli: number | null;
  updated_at: Date;
  created_at: Date;
}

interface ItemAliasRow {
  id: number;
  shop_id: string;
  item_id: number;
  alias: string;
  source: 'seed' | 'learned';
  created_at: Date;
}

interface StoredDraftRow {
  id: string;
  shop_id: string;
  version: number;
  operation_id: string;
  intent: string;
  payload: Record<string, unknown>;
  catalog_snapshot: unknown[];
  total_paise: number;
  request_fingerprint: string;
  status: string;
  expires_at: string;
  committed_at: string | null;
  created_at: string;
}

interface IdempotentOperationRow {
  id: number;
  shop_id: string;
  operation_id: string;
  request_fingerprint: string;
  status_code: number;
  response_body: unknown;
  created_at: Date;
}

interface CatalogAuditLogRow {
  id: number;
  shop_id: string;
  catalog_item_id: number | null;
  action: string;
  actor: string;
  utterance_id: string | null;
  spoken_phrase: string | null;
  previous_price_paise: number | null;
  new_price_paise: number | null;
  unit: string | null;
  created_at: Date;
}

interface MemoryState {
  schemaMigrations: Set<string>;
  appMeta: Map<string, string>;
  shops: ShopRow[];
  customers: CustomerRow[];
  ledgerEntries: LedgerEntryRow[];
  catalogItems: CatalogItemRow[];
  itemAliases: ItemAliasRow[];
  catalogAuditLogs: CatalogAuditLogRow[];
  confirmationDrafts: Map<string, StoredDraftRow>;
  idempotentOperations: IdempotentOperationRow[];
  nextCustomerId: number;
  nextEntryId: number;
  nextCatalogItemId: number;
  nextItemAliasId: number;
  nextCatalogAuditId: number;
  nextOperationRowId: number;
}

const IST_OFFSET_MS = 330 * 60 * 1000;

function getStartOfTodayIstUtc(): Date {
  const shifted = new Date(Date.now() + IST_OFFSET_MS);
  const startUtcMs =
    Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate(), 0, 0, 0, 0) -
    IST_OFFSET_MS;
  return new Date(startUtcMs);
}

function cloneState(state: MemoryState): MemoryState {
  return {
    schemaMigrations: new Set(state.schemaMigrations),
    appMeta: new Map(state.appMeta),
    shops: state.shops.map((s) => ({ ...s, created_at: new Date(s.created_at.getTime()) })),
    customers: state.customers.map((c) => ({
      ...c,
      aliases: [...c.aliases],
      created_at: new Date(c.created_at.getTime()),
    })),
    ledgerEntries: state.ledgerEntries.map((e) => ({
      ...e,
      items: e.items.map((it) => ({ ...it })),
      created_at: new Date(e.created_at.getTime()),
    })),
    catalogItems: state.catalogItems.map((ci) => ({
      ...ci,
      updated_at: new Date(ci.updated_at.getTime()),
      created_at: new Date(ci.created_at.getTime()),
    })),
    itemAliases: state.itemAliases.map((ia) => ({
      ...ia,
      created_at: new Date(ia.created_at.getTime()),
    })),
    catalogAuditLogs: state.catalogAuditLogs.map((al) => ({
      ...al,
      created_at: new Date(al.created_at.getTime()),
    })),
    confirmationDrafts: new Map(
      Array.from(state.confirmationDrafts.entries()).map(([k, v]) => [k, structuredClone(v)])
    ),
    idempotentOperations: state.idempotentOperations.map((op) => ({
      ...op,
      response_body: structuredClone(op.response_body),
      created_at: new Date(op.created_at.getTime()),
    })),
    nextCustomerId: state.nextCustomerId,
    nextEntryId: state.nextEntryId,
    nextCatalogItemId: state.nextCatalogItemId,
    nextItemAliasId: state.nextItemAliasId,
    nextCatalogAuditId: state.nextCatalogAuditId,
    nextOperationRowId: state.nextOperationRowId,
  };
}

function parseJsonParam<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return raw as T;
}

/**
 * In-memory PostgreSQL Pool adapter used ONLY when DEMO_MODE=local or in unit tests.
 * Supports multi-shop isolation, paise columns, confirmation_drafts, and idempotent_operations.
 */
export function createMemoryPool(): pg.Pool {
  let state: MemoryState = {
    schemaMigrations: new Set<string>(),
    appMeta: new Map<string, string>(),
    shops: [
      {
        id: DEFAULT_SHOP_ID,
        code: DEFAULT_SHOP_ID,
        name: 'Sri Murugan Maligai',
        pin_hash: '',
        timezone: 'Asia/Kolkata',
        is_demo: true,
        created_at: new Date(),
      },
    ],
    customers: [],
    ledgerEntries: [],
    catalogItems: [],
    itemAliases: [],
    catalogAuditLogs: [],
    confirmationDrafts: new Map(),
    idempotentOperations: [],
    nextCustomerId: 1,
    nextEntryId: 1,
    nextCatalogItemId: 1,
    nextItemAliasId: 1,
    nextCatalogAuditId: 1,
    nextOperationRowId: 1,
  };

  let txSnapshot: MemoryState | null = null;
  let txDepth = 0;

  const getEffectiveEntries = (shopId?: string): LedgerEntryRow[] => {
    const reversedIds = new Set<number>();
    for (const e of state.ledgerEntries) {
      if (e.reverses_entry_id !== null) {
        reversedIds.add(e.reverses_entry_id);
      }
    }
    return state.ledgerEntries.filter(
      (e) =>
        e.entry_type !== 'reversal' &&
        !reversedIds.has(e.id) &&
        (!shopId || e.shop_id === shopId)
    );
  };

  const executeQuery = async (
    sqlInput: string | { text: string; values?: unknown[] },
    paramsInput?: unknown[]
  ): Promise<{ rows: Record<string, unknown>[]; rowCount: number }> => {
    const rawSql = typeof sqlInput === 'string' ? sqlInput : sqlInput.text;
    const params = (typeof sqlInput === 'string' ? paramsInput : sqlInput.values) ?? [];
    const sql = rawSql.replace(/\s+/g, ' ').trim();
    const upper = sql.toUpperCase();

    // Transaction & lock control
    if (upper === 'BEGIN') {
      if (txDepth === 0) {
        txSnapshot = cloneState(state);
      }
      txDepth += 1;
      return { rows: [], rowCount: 0 };
    }
    if (upper === 'COMMIT') {
      txDepth = Math.max(0, txDepth - 1);
      if (txDepth === 0) {
        txSnapshot = null;
      }
      return { rows: [], rowCount: 0 };
    }
    if (upper === 'ROLLBACK') {
      txDepth = 0;
      if (txSnapshot) {
        state = txSnapshot;
        txSnapshot = null;
      }
      return { rows: [], rowCount: 0 };
    }
    if (
      upper === 'SELECT 1' ||
      upper.startsWith('SELECT PG_ADVISORY_LOCK') ||
      upper.startsWith('SELECT PG_ADVISORY_UNLOCK')
    ) {
      return { rows: [{ ok: 1 }], rowCount: 1 };
    }

    // DDL / migrations
    if (
      upper.startsWith('CREATE TABLE') ||
      upper.startsWith('CREATE INDEX') ||
      upper.startsWith('CREATE UNIQUE INDEX') ||
      upper.startsWith('CREATE OR REPLACE VIEW') ||
      upper.startsWith('ALTER TABLE') ||
      upper.startsWith('DROP INDEX') ||
      upper.startsWith('DO $$')
    ) {
      return { rows: [], rowCount: 0 };
    }
    if (upper === 'SELECT VERSION FROM SCHEMA_MIGRATIONS') {
      const rows = Array.from(state.schemaMigrations).map((version) => ({ version }));
      return { rows, rowCount: rows.length };
    }
    if (upper.startsWith('INSERT INTO SCHEMA_MIGRATIONS')) {
      state.schemaMigrations.add(String(params[0]));
      return { rows: [], rowCount: 1 };
    }

    // shops queries
    if (upper.startsWith('INSERT INTO SHOPS')) {
      const id = String(params[0]);
      const code = String(params[1]);
      const name = String(params[2]);
      const pinHash = String(params[3] ?? '');
      const tz = String(params[4] ?? 'Asia/Kolkata');
      const isDemo = Boolean(params[5]);
      const existing = state.shops.find((s) => s.id === id);
      if (existing) {
        existing.name = name;
        if (pinHash) existing.pin_hash = pinHash;
        return { rows: [{ ...existing }], rowCount: 1 };
      }
      const row: ShopRow = {
        id,
        code,
        name,
        pin_hash: pinHash,
        timezone: tz,
        is_demo: isDemo,
        created_at: new Date(),
      };
      state.shops.push(row);
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (upper.startsWith('SELECT ID, CODE, NAME, PIN_HASH, TIMEZONE, IS_DEMO FROM SHOPS')) {
      const clean = String(params[0] ?? '').toLowerCase();
      const found = state.shops.find(
        (s) => s.code.toLowerCase() === clean || s.id.toLowerCase() === clean
      );
      return found ? { rows: [{ ...found }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    // app_meta
    if (upper.startsWith('SELECT VALUE FROM APP_META WHERE KEY = $1')) {
      const val = state.appMeta.get(String(params[0]));
      return val !== undefined
        ? { rows: [{ value: val }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }
    if (upper.startsWith('INSERT INTO APP_META')) {
      state.appMeta.set(String(params[0]), 'true');
      return { rows: [], rowCount: 1 };
    }

    // TRUNCATE / shop-scoped reset
    if (upper.startsWith('TRUNCATE TABLE LEDGER_ENTRIES, CUSTOMERS')) {
      state.customers = [];
      state.ledgerEntries = [];
      state.confirmationDrafts.clear();
      state.idempotentOperations = [];
      state.nextCustomerId = 1;
      state.nextEntryId = 1;
      return { rows: [], rowCount: 0 };
    }
    if (upper === 'DELETE FROM LEDGER_ENTRIES WHERE SHOP_ID = $1') {
      const shopId = String(params[0]);
      state.ledgerEntries = state.ledgerEntries.filter((e) => e.shop_id !== shopId);
      return { rows: [], rowCount: 0 };
    }
    if (upper === 'DELETE FROM CONFIRMATION_DRAFTS WHERE SHOP_ID = $1') {
      const shopId = String(params[0]);
      for (const [k, v] of state.confirmationDrafts.entries()) {
        if (v.shop_id === shopId) state.confirmationDrafts.delete(k);
      }
      return { rows: [], rowCount: 0 };
    }
    if (upper === 'DELETE FROM IDEMPOTENT_OPERATIONS WHERE SHOP_ID = $1') {
      const shopId = String(params[0]);
      state.idempotentOperations = state.idempotentOperations.filter((o) => o.shop_id !== shopId);
      return { rows: [], rowCount: 0 };
    }
    if (upper === 'DELETE FROM CUSTOMERS WHERE SHOP_ID = $1') {
      const shopId = String(params[0]);
      state.customers = state.customers.filter((c) => c.shop_id !== shopId);
      return { rows: [], rowCount: 0 };
    }

    // INSERT INTO customers
    if (upper.startsWith('INSERT INTO CUSTOMERS')) {
      const hasShopId = upper.includes('(SHOP_ID,');
      const offset = hasShopId ? 1 : 0;
      const shopId = hasShopId ? String(params[0]) : DEFAULT_SHOP_ID;
      const row: CustomerRow = {
        id: state.nextCustomerId++,
        shop_id: shopId,
        name: String(params[offset]),
        name_ta: String(params[offset + 1]),
        aliases: Array.isArray(params[offset + 2])
          ? (params[offset + 2] as unknown[]).map(String)
          : [],
        phone: String(params[offset + 3] ?? ''),
        area: String(params[offset + 4] ?? ''),
        notes: String(params[offset + 5] ?? ''),
        created_at: new Date(),
      };
      state.customers.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }

    // Customer lookups by ID or full list FOR UPDATE
    if (
      upper.startsWith('SELECT ID, NAME, NAME_TA, AREA, ALIASES FROM CUSTOMERS WHERE SHOP_ID = $1')
    ) {
      const shopId = String(params[0]);
      const rows = state.customers
        .filter((c) => c.shop_id === shopId)
        .sort((a, b) => a.id - b.id)
        .map((c) => ({
          id: c.id,
          name: c.name,
          name_ta: c.name_ta,
          area: c.area,
          aliases: [...c.aliases],
        }));
      return { rows, rowCount: rows.length };
    }
    if (
      upper === 'SELECT ID, NAME, NAME_TA, AREA, ALIASES FROM CUSTOMERS ORDER BY ID ASC FOR UPDATE' ||
      upper === 'SELECT ID, NAME, NAME_TA, AREA, ALIASES FROM CUSTOMERS FOR UPDATE'
    ) {
      const rows = [...state.customers]
        .sort((a, b) => a.id - b.id)
        .map((c) => ({
          id: c.id,
          name: c.name,
          name_ta: c.name_ta,
          area: c.area,
          aliases: [...c.aliases],
        }));
      return { rows, rowCount: rows.length };
    }
    if (
      upper.startsWith('SELECT ID, NAME, NAME_TA, AREA FROM CUSTOMERS WHERE ID = $1 AND SHOP_ID = $2') ||
      upper.startsWith('SELECT ID, NAME, NAME_TA, AREA, PHONE FROM CUSTOMERS WHERE ID = $1 AND SHOP_ID = $2') ||
      upper.startsWith('SELECT ID FROM CUSTOMERS WHERE ID = $1 AND SHOP_ID = $2')
    ) {
      const id = Number(params[0]);
      const shopId = String(params[1]);
      const found = state.customers.find((c) => c.id === id && c.shop_id === shopId);
      return found ? { rows: [{ ...found }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (
      upper.startsWith('SELECT ID, NAME, NAME_TA, AREA FROM CUSTOMERS WHERE ID = $1') ||
      upper.startsWith('SELECT ID, NAME, NAME_TA, AREA, PHONE FROM CUSTOMERS WHERE ID = $1') ||
      upper.startsWith('SELECT ID FROM CUSTOMERS WHERE ID = $1')
    ) {
      const id = Number(params[0]);
      const found = state.customers.find((c) => c.id === id);
      return found ? { rows: [{ ...found }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    // INSERT INTO ledger_entries
    if (upper.startsWith('INSERT INTO LEDGER_ENTRIES')) {
      let row: LedgerEntryRow;
      const hasShopAndPaise = upper.includes('SHOP_ID') && upper.includes('AMOUNT_PAISE');

      if (hasShopAndPaise && upper.includes("'SALE'")) {
        const createdAt = params[7] ? new Date(String(params[7])) : new Date();
        row = {
          id: state.nextEntryId++,
          shop_id: String(params[0]),
          ledger: 'general',
          customer_id: null,
          entry_type: 'sale',
          items: parseJsonParam<LedgerItem[]>(params[1], []),
          amount_inr: Math.trunc(Number(params[2])),
          amount_paise: Math.trunc(Number(params[3])),
          payment_mode: params[4] as PaymentMode,
          idempotency_key: String(params[5]),
          reverses_entry_id: null,
          notes: String(params[6] ?? ''),
          created_at: createdAt,
        };
      } else if (hasShopAndPaise && upper.includes("'KHATA', $2, $3")) {
        const createdAt = params[9] ? new Date(String(params[9])) : new Date();
        row = {
          id: state.nextEntryId++,
          shop_id: String(params[0]),
          ledger: 'khata',
          customer_id: Number(params[1]),
          entry_type: params[2] as EntryType,
          items: parseJsonParam<LedgerItem[]>(params[3], []),
          amount_inr: Math.trunc(Number(params[4])),
          amount_paise: Math.trunc(Number(params[5])),
          payment_mode: params[6] as PaymentMode,
          idempotency_key: String(params[7]),
          reverses_entry_id: null,
          notes: String(params[8] ?? ''),
          created_at: createdAt,
        };
      } else if (hasShopAndPaise && upper.includes("'KHATA', $2, 'CREDIT'")) {
        const createdAt = params[7] ? new Date(String(params[7])) : new Date();
        row = {
          id: state.nextEntryId++,
          shop_id: String(params[0]),
          ledger: 'khata',
          customer_id: Number(params[1]),
          entry_type: 'credit',
          items: parseJsonParam<LedgerItem[]>(params[2], []),
          amount_inr: Math.trunc(Number(params[3])),
          amount_paise: Math.trunc(Number(params[4])),
          payment_mode: 'credit',
          idempotency_key: String(params[5]),
          reverses_entry_id: null,
          notes: String(params[6] ?? ''),
          created_at: createdAt,
        };
      } else if (hasShopAndPaise && upper.includes("'REVERSAL'")) {
        row = {
          id: state.nextEntryId++,
          shop_id: String(params[0]),
          ledger: params[1] as LedgerType,
          customer_id: params[2] === null ? null : Number(params[2]),
          entry_type: 'reversal',
          items: parseJsonParam<LedgerItem[]>(params[3], []),
          amount_inr: Math.trunc(Number(params[4])),
          amount_paise: Math.trunc(Number(params[5])),
          payment_mode: params[6] as PaymentMode,
          idempotency_key: String(params[7]),
          reverses_entry_id: Number(params[8]),
          notes: String(params[9] ?? ''),
          created_at: new Date(),
        };
      } else if (hasShopAndPaise && upper.includes('MAKE_INTERVAL(DAYS =>')) {
        const days = Number(params[11] || 0);
        const hour = Number(params[12] || 0);
        const minute = Number(params[13] || 0);
        const startOfToday = getStartOfTodayIstUtc();
        const createdAt = new Date(
          startOfToday.getTime() - days * 86_400_000 + hour * 3_600_000 + minute * 60_000
        );
        row = {
          id: state.nextEntryId++,
          shop_id: String(params[0]),
          ledger: params[1] as LedgerType,
          customer_id: params[2] === null ? null : Number(params[2]),
          entry_type: params[3] as EntryType,
          items: parseJsonParam<LedgerItem[]>(params[4], []),
          amount_inr: Math.trunc(Number(params[5])),
          amount_paise: Math.trunc(Number(params[6])),
          payment_mode: params[7] as PaymentMode,
          idempotency_key: String(params[8]),
          reverses_entry_id: null,
          notes: String(params[9] ?? ''),
          created_at: createdAt,
        };
      } else if (upper.includes("VALUES ('GENERAL', NULL, 'SALE'")) {
        const createdAt = params[5] ? new Date(String(params[5])) : new Date();
        const amt = Math.trunc(Number(params[1]));
        row = {
          id: state.nextEntryId++,
          shop_id: DEFAULT_SHOP_ID,
          ledger: 'general',
          customer_id: null,
          entry_type: 'sale',
          items: parseJsonParam<LedgerItem[]>(params[0], []),
          amount_inr: amt,
          amount_paise: amt * 100,
          payment_mode: params[2] as PaymentMode,
          idempotency_key: String(params[3]),
          reverses_entry_id: null,
          notes: String(params[4] ?? ''),
          created_at: createdAt,
        };
      } else if (upper.includes("VALUES ('KHATA', $1, $2")) {
        const createdAt = params[7] ? new Date(String(params[7])) : new Date();
        const amt = Math.trunc(Number(params[3]));
        row = {
          id: state.nextEntryId++,
          shop_id: DEFAULT_SHOP_ID,
          ledger: 'khata',
          customer_id: Number(params[0]),
          entry_type: params[1] as EntryType,
          items: parseJsonParam<LedgerItem[]>(params[2], []),
          amount_inr: amt,
          amount_paise: amt * 100,
          payment_mode: params[4] as PaymentMode,
          idempotency_key: String(params[5]),
          reverses_entry_id: null,
          notes: String(params[6] ?? ''),
          created_at: createdAt,
        };
      } else if (upper.includes("VALUES ('KHATA', $1, 'CREDIT'")) {
        const createdAt = params[5] ? new Date(String(params[5])) : new Date();
        const amt = Math.trunc(Number(params[2]));
        row = {
          id: state.nextEntryId++,
          shop_id: DEFAULT_SHOP_ID,
          ledger: 'khata',
          customer_id: Number(params[0]),
          entry_type: 'credit',
          items: parseJsonParam<LedgerItem[]>(params[1], []),
          amount_inr: amt,
          amount_paise: amt * 100,
          payment_mode: 'credit',
          idempotency_key: String(params[3]),
          reverses_entry_id: null,
          notes: String(params[4] ?? ''),
          created_at: createdAt,
        };
      } else if (upper.includes("'REVERSAL'")) {
        const amt = Math.trunc(Number(params[3]));
        row = {
          id: state.nextEntryId++,
          shop_id: DEFAULT_SHOP_ID,
          ledger: params[0] as LedgerType,
          customer_id: params[1] === null ? null : Number(params[1]),
          entry_type: 'reversal',
          items: parseJsonParam<LedgerItem[]>(params[2], []),
          amount_inr: amt,
          amount_paise: amt * 100,
          payment_mode: params[4] as PaymentMode,
          idempotency_key: String(params[5]),
          reverses_entry_id: Number(params[6]),
          notes: String(params[7] ?? ''),
          created_at: new Date(),
        };
      } else if (upper.includes('MAKE_INTERVAL(DAYS =>')) {
        const days = Number(params[9] || 0);
        const hour = Number(params[10] || 0);
        const minute = Number(params[11] || 0);
        const startOfToday = getStartOfTodayIstUtc();
        const createdAt = new Date(
          startOfToday.getTime() - days * 86_400_000 + hour * 3_600_000 + minute * 60_000
        );
        const amt = Math.trunc(Number(params[4]));
        row = {
          id: state.nextEntryId++,
          shop_id: DEFAULT_SHOP_ID,
          ledger: params[0] as LedgerType,
          customer_id: params[1] === null ? null : Number(params[1]),
          entry_type: params[2] as EntryType,
          items: parseJsonParam<LedgerItem[]>(params[3], []),
          amount_inr: amt,
          amount_paise: amt * 100,
          payment_mode: params[5] as PaymentMode,
          idempotency_key: String(params[6]),
          reverses_entry_id: null,
          notes: String(params[7] ?? ''),
          created_at: createdAt,
        };
      } else {
        throw new Error(`Unsupported INSERT INTO ledger_entries query: ${sql}`);
      }

      if (!Number.isSafeInteger(row.amount_paise) || row.amount_paise <= 0) {
        throw new Error('amount_paise must be a positive integer');
      }
      if (
        state.ledgerEntries.some(
          (e) => e.shop_id === row.shop_id && e.idempotency_key === row.idempotency_key
        )
      ) {
        throw Object.assign(
          new Error(`duplicate key value violates unique constraint "idx_ledger_entries_shop_idempotency"`),
          { code: '23505' }
        );
      }
      if (
        row.reverses_entry_id !== null &&
        state.ledgerEntries.some((e) => e.reverses_entry_id === row.reverses_entry_id)
      ) {
        throw Object.assign(
          new Error(`duplicate key value violates unique constraint "ledger_entries_reverses_entry_id_key"`),
          { code: '23505' }
        );
      }

      state.ledgerEntries.push(row);
      return { rows: [{ ...row }], rowCount: 1 };
    }

    // ledger_entries lookups
    if (upper === 'SELECT * FROM LEDGER_ENTRIES WHERE SHOP_ID = $1 AND IDEMPOTENCY_KEY = $2') {
      const shopId = String(params[0]);
      const key = String(params[1]);
      const found = state.ledgerEntries.find(
        (e) => e.shop_id === shopId && e.idempotency_key === key
      );
      return found ? { rows: [{ ...found }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (upper === 'SELECT * FROM LEDGER_ENTRIES WHERE IDEMPOTENCY_KEY = $1 AND SHOP_ID = $2') {
      const key = String(params[0]);
      const shopId = String(params[1]);
      const found = state.ledgerEntries.find(
        (e) => e.shop_id === shopId && e.idempotency_key === key
      );
      return found ? { rows: [{ ...found }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (upper === 'SELECT * FROM LEDGER_ENTRIES WHERE IDEMPOTENCY_KEY = $1') {
      const key = String(params[0]);
      const found = state.ledgerEntries.find((e) => e.idempotency_key === key);
      return found ? { rows: [{ ...found }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (
      upper === 'SELECT * FROM LEDGER_ENTRIES WHERE ID = $1 AND SHOP_ID = $2 FOR UPDATE' ||
      upper === 'SELECT * FROM LEDGER_ENTRIES WHERE ID = $1 AND SHOP_ID = $2' ||
      upper === 'SELECT ID, ENTRY_TYPE, AMOUNT_PAISE, AMOUNT_INR FROM LEDGER_ENTRIES WHERE ID = $1 AND SHOP_ID = $2'
    ) {
      const id = Number(params[0]);
      const shopId = String(params[1]);
      const found = state.ledgerEntries.find((e) => e.id === id && e.shop_id === shopId);
      return found ? { rows: [{ ...found }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (upper === 'SELECT * FROM LEDGER_ENTRIES WHERE ID = $1 FOR UPDATE') {
      const id = Number(params[0]);
      const found = state.ledgerEntries.find((e) => e.id === id);
      return found ? { rows: [{ ...found }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (upper === 'SELECT ID FROM LEDGER_ENTRIES WHERE ID = $1 FOR UPDATE') {
      const id = Number(params[0]);
      const found = state.ledgerEntries.find((e) => e.id === id);
      return found ? { rows: [{ id: found.id }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (upper === 'SELECT ID FROM LEDGER_ENTRIES WHERE REVERSES_ENTRY_ID = $1 AND SHOP_ID = $2') {
      const id = Number(params[0]);
      const shopId = String(params[1]);
      const found = state.ledgerEntries.find(
        (e) => e.reverses_entry_id === id && e.shop_id === shopId
      );
      return found ? { rows: [{ id: found.id }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (upper === 'SELECT ID FROM LEDGER_ENTRIES WHERE REVERSES_ENTRY_ID = $1') {
      const id = Number(params[0]);
      const found = state.ledgerEntries.find((e) => e.reverses_entry_id === id);
      return found ? { rows: [{ id: found.id }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    // Consistency audit raw ledger rows
    if (
      upper.includes('FROM LEDGER_ENTRIES') &&
      upper.includes('IDEMPOTENCY_KEY') &&
      upper.includes('REVERSES_ENTRY_ID')
    ) {
      const shopFilter = upper.includes('WHERE SHOP_ID = $1') ? String(params[0]) : undefined;
      const rows = state.ledgerEntries
        .filter((e) => !shopFilter || e.shop_id === shopFilter)
        .map((e) => ({
          id: e.id,
          shop_id: e.shop_id,
          ledger: e.ledger,
          customer_id: e.customer_id,
          entry_type: e.entry_type,
          amount_inr: e.amount_inr,
          amount_paise: e.amount_paise,
          payment_mode: e.payment_mode,
          idempotency_key: e.idempotency_key,
          reverses_entry_id: e.reverses_entry_id,
        }));
      return { rows, rowCount: rows.length };
    }

    // Consistency audit leaked reversed entries check
    if (upper.includes('AS LEAKED_COUNT FROM EFFECTIVE_ENTRIES EE')) {
      const shopFilter = upper.includes('EE.SHOP_ID = $1') ? String(params[0]) : undefined;
      const reversedIds = new Set<number>();
      for (const e of state.ledgerEntries) {
        if (e.reverses_entry_id !== null) reversedIds.add(e.reverses_entry_id);
      }
      const leaked_count = getEffectiveEntries(shopFilter).filter(
        (ee) => ee.entry_type === 'reversal' || reversedIds.has(ee.id)
      ).length;
      return { rows: [{ leaked_count }], rowCount: 1 };
    }

    // Count helpers for tests
    if (upper === 'SELECT COUNT(*) FROM LEDGER_ENTRIES WHERE IDEMPOTENCY_KEY = $1') {
      const key = String(params[0]);
      const count = state.ledgerEntries.filter((e) => e.idempotency_key === key).length;
      return { rows: [{ count: String(count) }], rowCount: 1 };
    }
    if (upper === 'SELECT COUNT(*) FROM LEDGER_ENTRIES WHERE ID = $1 OR REVERSES_ENTRY_ID = $1') {
      const id = Number(params[0]);
      const count = state.ledgerEntries.filter((e) => e.id === id || e.reverses_entry_id === id).length;
      return { rows: [{ count: String(count) }], rowCount: 1 };
    }

    // effective_entries single/latest lookups
    if (upper === 'SELECT * FROM EFFECTIVE_ENTRIES WHERE ID = $1') {
      const id = Number(params[0]);
      const found = getEffectiveEntries().find((e) => e.id === id);
      return found ? { rows: [{ ...found }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (upper.startsWith('SELECT * FROM EFFECTIVE_ENTRIES WHERE SHOP_ID = $1 ORDER BY CREATED_AT DESC')) {
      const shopId = String(params[0]);
      const sorted = getEffectiveEntries(shopId).sort(
        (a, b) => b.created_at.getTime() - a.created_at.getTime() || b.id - a.id
      );
      return sorted[0] ? { rows: [{ ...sorted[0] }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (upper === 'SELECT * FROM EFFECTIVE_ENTRIES ORDER BY CREATED_AT DESC, ID DESC LIMIT 1') {
      const sorted = getEffectiveEntries().sort(
        (a, b) => b.created_at.getTime() - a.created_at.getTime() || b.id - a.id
      );
      return sorted[0] ? { rows: [{ ...sorted[0] }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    // Sales hour totals query in getSummary
    if (
      upper.includes("FROM EFFECTIVE_ENTRIES WHERE") &&
      upper.includes("LEDGER = 'GENERAL'") &&
      upper.includes("ENTRY_TYPE = 'SALE'") &&
      !upper.includes('SUM(')
    ) {
      const shopId = upper.includes('SHOP_ID = $1') ? String(params[0]) : undefined;
      const rows = getEffectiveEntries(shopId)
        .filter((e) => e.ledger === 'general' && e.entry_type === 'sale')
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime() || b.id - a.id)
        .slice(0, 200)
        .map((e) => ({
          id: e.id,
          amount_inr: e.amount_inr,
          amount_paise: e.amount_paise,
          payment_mode: e.payment_mode,
          created_at: e.created_at,
        }));
      return { rows, rowCount: rows.length };
    }

    // computeCustomerBalance
    if (upper.includes('AS BALANCE_PAISE') && upper.includes('FROM EFFECTIVE_ENTRIES WHERE CUSTOMER_ID = $1')) {
      const customerId = Number(params[0]);
      const shopId = upper.includes('SHOP_ID = $2') ? String(params[1]) : undefined;
      const balance_paise = getEffectiveEntries(shopId)
        .filter((e) => e.customer_id === customerId && e.ledger === 'khata')
        .reduce(
          (sum, e) =>
            sum +
            (e.entry_type === 'credit'
              ? e.amount_paise
              : e.entry_type === 'repayment'
                ? -e.amount_paise
                : 0),
          0
        );
      return { rows: [{ balance_paise, balance_inr: Math.round(balance_paise / 100) }], rowCount: 1 };
    }
    if (upper.includes('AS BALANCE_INR FROM EFFECTIVE_ENTRIES WHERE CUSTOMER_ID = $1')) {
      const customerId = Number(params[0]);
      const balance_inr = getEffectiveEntries()
        .filter((e) => e.customer_id === customerId && e.ledger === 'khata')
        .reduce(
          (sum, e) =>
            sum +
            (e.entry_type === 'credit' ? e.amount_inr : e.entry_type === 'repayment' ? -e.amount_inr : 0),
          0
        );
      return { rows: [{ balance_inr }], rowCount: 1 };
    }

    // Dashboard today summary (paise & rupees)
    if (upper.includes('AS TODAY_CASH_PAISE') || upper.includes('AS TODAY_CASH_INR')) {
      const shopInP1 = upper.includes('SHOP_ID = $1');
      const shopInP3 = upper.includes('SHOP_ID = $3');
      const shopId = shopInP1
        ? String(params[0])
        : shopInP3
          ? String(params[2])
          : undefined;
      const startMs = new Date(String(params[shopInP1 ? 1 : 0])).getTime();
      const endMs = new Date(String(params[shopInP1 ? 2 : 1])).getTime();
      const todayEntries = getEffectiveEntries(shopId).filter((e) => {
        const ts = e.created_at.getTime();
        return ts >= startMs && ts < endMs;
      });
      let today_cash_paise = 0;
      let today_upi_paise = 0;
      let today_credit_given_paise = 0;
      let today_repayments_cash_paise = 0;
      let today_repayments_upi_paise = 0;

      for (const e of todayEntries) {
        if (e.ledger === 'general' && e.entry_type === 'sale' && e.payment_mode === 'cash') {
          today_cash_paise += e.amount_paise;
        } else if (e.ledger === 'general' && e.entry_type === 'sale' && e.payment_mode === 'upi') {
          today_upi_paise += e.amount_paise;
        } else if (e.ledger === 'khata' && e.entry_type === 'credit') {
          today_credit_given_paise += e.amount_paise;
        } else if (e.ledger === 'khata' && e.entry_type === 'repayment') {
          if (e.payment_mode === 'upi') {
            today_repayments_upi_paise += e.amount_paise;
          } else {
            today_repayments_cash_paise += e.amount_paise;
          }
        }
      }

      return {
        rows: [
          {
            today_cash_paise,
            today_upi_paise,
            today_credit_given_paise,
            today_repayments_cash_paise,
            today_repayments_upi_paise,
            today_cash_inr: Math.round(today_cash_paise / 100),
            today_upi_inr: Math.round(today_upi_paise / 100),
            today_credit_given_inr: Math.round(today_credit_given_paise / 100),
            today_repayments_cash_inr: Math.round(today_repayments_cash_paise / 100),
            today_repayments_upi_inr: Math.round(today_repayments_upi_paise / 100),
          },
        ],
        rowCount: 1,
      };
    }

    // Dashboard total pending credit
    if (upper.includes('AS TOTAL_PENDING_CREDIT_PAISE') || upper.includes('AS TOTAL_PENDING_CREDIT_INR')) {
      const shopId = upper.includes('SHOP_ID = $1') ? String(params[0]) : undefined;
      const total_pending_credit_paise = getEffectiveEntries(shopId)
        .filter((e) => e.ledger === 'khata')
        .reduce(
          (sum, e) =>
            sum +
            (e.entry_type === 'credit'
              ? e.amount_paise
              : e.entry_type === 'repayment'
                ? -e.amount_paise
                : 0),
          0
        );
      return {
        rows: [
          {
            total_pending_credit_paise,
            total_pending_credit_inr: Math.round(total_pending_credit_paise / 100),
          },
        ],
        rowCount: 1,
      };
    }

    // list_customers
    if (upper.includes('FROM CUSTOMERS C LEFT JOIN EFFECTIVE_ENTRIES EE')) {
      const shopInP1 = upper.includes('C.SHOP_ID = $1');
      const shopInP2 = upper.includes('C.SHOP_ID = $2');
      const shopId = shopInP1
        ? String(params[0])
        : shopInP2
          ? String(params[1])
          : undefined;
      const q = String(params[shopInP1 ? 1 : 0] ?? '').toLowerCase();
      const effective = getEffectiveEntries(shopId);

      const filtered = state.customers.filter((c) => {
        if (shopId && c.shop_id !== shopId) return false;
        if (!q) return true;
        return (
          c.name.toLowerCase().includes(q) ||
          c.name_ta.includes(q) ||
          c.area.toLowerCase().includes(q) ||
          c.aliases.some((a) => a.toLowerCase().includes(q))
        );
      });

      const rows = filtered
        .map((c) => {
          const custEntries = effective.filter((e) => e.customer_id === c.id);
          const balance_paise = custEntries
            .filter((e) => e.ledger === 'khata')
            .reduce(
              (sum, e) =>
                sum +
                (e.entry_type === 'credit'
                  ? e.amount_paise
                  : e.entry_type === 'repayment'
                    ? -e.amount_paise
                    : 0),
              0
            );
          const balance_inr = Math.round(balance_paise / 100);
          const latest = [...custEntries].sort(
            (a, b) => b.created_at.getTime() - a.created_at.getTime() || b.id - a.id
          )[0];
          const lastAmt = latest ? (latest.amount_paise / 100).toFixed(latest.amount_paise % 100 === 0 ? 0 : 2) : '';
          const last_purchase = latest
            ? latest.entry_type === 'repayment'
              ? `Paid ₹${lastAmt}`
              : `${latest.items[0]?.item || 'groceries'} ₹${lastAmt}`
            : null;

          return {
            ...c,
            balance_paise,
            balance_inr,
            last_purchase,
          };
        })
        .sort(
          (a, b) =>
            b.balance_paise - a.balance_paise ||
            a.name.localeCompare(b.name) ||
            a.area.localeCompare(b.area)
        );

      return { rows, rowCount: rows.length };
    }

    // list_entries
    if (upper.includes('FROM LEDGER_ENTRIES LE LEFT JOIN CUSTOMERS C')) {
      const hasShop = upper.includes('LE.SHOP_ID = $1');
      const offset = hasShop ? 1 : 0;
      const shopId = hasShop ? String(params[0]) : undefined;
      const ledgerFilter = (params[offset] as LedgerType | null) ?? null;
      const customerIdFilter =
        params[offset + 1] === null || params[offset + 1] === undefined
          ? null
          : Number(params[offset + 1]);
      const limit = Number(params[offset + 2] ?? 50);

      const reversedIds = new Set<number>();
      for (const e of state.ledgerEntries) {
        if (e.reverses_entry_id !== null) reversedIds.add(e.reverses_entry_id);
      }

      const customerMap = new Map(state.customers.map((c) => [c.id, c]));

      const rows = state.ledgerEntries
        .filter((le) => {
          if (shopId && le.shop_id !== shopId) return false;
          if (ledgerFilter && le.ledger !== ledgerFilter) return false;
          if (customerIdFilter !== null && le.customer_id !== customerIdFilter) return false;
          return true;
        })
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime() || b.id - a.id)
        .slice(0, limit)
        .map((le) => {
          const cust = le.customer_id !== null ? customerMap.get(le.customer_id) : undefined;
          return {
            ...le,
            customer_name: cust?.name ?? null,
            customer_name_ta: cust?.name_ta ?? null,
            customer_area: cust?.area ?? null,
            is_reversed: reversedIds.has(le.id),
          };
        });

      return { rows, rowCount: rows.length };
    }

    // catalog_items queries
    if (upper.startsWith('INSERT INTO CATALOG_ITEMS')) {
      const hasShop = upper.includes('(SHOP_ID,');
      const offset = hasShop ? 1 : 0;
      const shopId = hasShop ? String(params[0]) : DEFAULT_SHOP_ID;
      const nameTa = String(params[offset]);
      const nameEn = String(params[offset + 1]);
      const unit = String(params[offset + 2]);
      const rawPriceInr = params[offset + 3];
      const rawPricePaise = upper.includes('DEFAULT_PRICE_PAISE') ? params[offset + 4] : undefined;
      const rawPackMilli = upper.includes('PACK_SIZE_MILLI') ? params[offset + 5] : undefined;

      const defaultPricePaise =
        rawPricePaise !== undefined && rawPricePaise !== null
          ? Math.trunc(Number(rawPricePaise))
          : rawPriceInr !== null && rawPriceInr !== undefined
            ? Math.trunc(Number(rawPriceInr)) * 100
            : null;
      const defaultPriceInr =
        rawPriceInr !== null && rawPriceInr !== undefined
          ? Math.trunc(Number(rawPriceInr))
          : defaultPricePaise !== null
            ? Math.max(1, Math.round(defaultPricePaise / 100))
            : null;
      const packSizeMilli =
        rawPackMilli !== undefined && rawPackMilli !== null ? Math.trunc(Number(rawPackMilli)) : null;

      const existing = state.catalogItems.find(
        (ci) => ci.shop_id === shopId && ci.name_en.toLowerCase() === nameEn.toLowerCase()
      );
      if (existing) {
        if (upper.includes('ON CONFLICT')) {
          return { rows: [], rowCount: 0 };
        }
        throw Object.assign(
          new Error('duplicate key value violates unique constraint "idx_catalog_items_shop_name_en_lower"'),
          { code: '23505' }
        );
      }
      const now = new Date();
      const row: CatalogItemRow = {
        id: state.nextCatalogItemId++,
        shop_id: shopId,
        name_ta: nameTa,
        name_en: nameEn,
        unit,
        default_price_inr: defaultPriceInr,
        default_price_paise: defaultPricePaise,
        pack_size_milli: packSizeMilli,
        updated_at: now,
        created_at: now,
      };
      state.catalogItems.push(row);
      return { rows: [{ ...row }], rowCount: 1 };
    }

    if (upper.startsWith('SELECT ID FROM CATALOG_ITEMS WHERE SHOP_ID = $1 AND LOWER(NAME_EN) = LOWER($2)')) {
      const shopId = String(params[0]);
      const nameEn = String(params[1]).toLowerCase();
      const found = state.catalogItems.find(
        (ci) => ci.shop_id === shopId && ci.name_en.toLowerCase() === nameEn
      );
      return found ? { rows: [{ id: found.id }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (upper.startsWith('SELECT ID FROM CATALOG_ITEMS WHERE LOWER(NAME_EN) = LOWER($1)')) {
      const nameEn = String(params[0]).toLowerCase();
      const found = state.catalogItems.find((ci) => ci.name_en.toLowerCase() === nameEn);
      return found ? { rows: [{ id: found.id }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (upper.includes('FROM CATALOG_ITEMS WHERE ID = $1 AND SHOP_ID = $2')) {
      const id = Number(params[0]);
      const shopId = String(params[1]);
      const found = state.catalogItems.find((ci) => ci.id === id && ci.shop_id === shopId);
      return found ? { rows: [{ ...found }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (upper.includes('FROM CATALOG_ITEMS WHERE ID = $1')) {
      const id = Number(params[0]);
      const found = state.catalogItems.find((ci) => ci.id === id);
      return found ? { rows: [{ ...found }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (upper.includes('FROM CATALOG_ITEMS WHERE SHOP_ID = $1 ORDER BY ID ASC')) {
      const shopId = String(params[0]);
      const rows = state.catalogItems
        .filter((ci) => ci.shop_id === shopId)
        .sort((a, b) => a.id - b.id)
        .map((ci) => ({ ...ci }));
      return { rows, rowCount: rows.length };
    }
    if (upper.includes('FROM CATALOG_ITEMS ORDER BY ID ASC')) {
      const rows = [...state.catalogItems]
        .sort((a, b) => a.id - b.id)
        .map((ci) => ({ ...ci }));
      return { rows, rowCount: rows.length };
    }

    if (upper.startsWith('UPDATE CATALOG_ITEMS SET')) {
      const id = Number(params[0]);
      const shopParamMatch = upper.match(/AND SHOP_ID = \$(\d+)/);
      const shopParamIdx = shopParamMatch ? Number(shopParamMatch[1]) - 1 : -1;
      const found = state.catalogItems.find((ci) => {
        if (ci.id !== id) return false;
        if (shopParamIdx >= 0) {
          return ci.shop_id === String(params[shopParamIdx]);
        }
        return true;
      });
      if (!found) return { rows: [], rowCount: 0 };

      if (upper.includes('NAME_TA = $2') && upper.includes('DEFAULT_PRICE_PAISE = $6')) {
        // updateCatalogItem: [id, nameTa, nameEn, unit, priceInr, pricePaise, packSizeMilli, shopId]
        found.name_ta = String(params[1]);
        found.name_en = String(params[2]);
        found.unit = String(params[3]);
        found.default_price_inr = params[4] === null ? null : Math.trunc(Number(params[4]));
        found.default_price_paise = params[5] === null ? null : Math.trunc(Number(params[5]));
        found.pack_size_milli = params[6] === null ? null : Math.trunc(Number(params[6]));
        found.updated_at = new Date();
        return { rows: [{ ...found }], rowCount: 1 };
      }

      if (upper.includes('NAME_TA = COALESCE')) {
        // Full shop catalog update: ($1=id, $2=shop_id, $3=name_ta, $4=name_en, $5=unit, $6=price_paise, $7=price_inr, $8=pack_size_milli)
        if (params[2] !== null && params[2] !== undefined) found.name_ta = String(params[2]);
        if (params[3] !== null && params[3] !== undefined) found.name_en = String(params[3]);
        if (params[4] !== null && params[4] !== undefined) found.unit = String(params[4]);
        if (params[5] !== undefined) {
          found.default_price_paise = params[5] === null ? null : Math.trunc(Number(params[5]));
        }
        if (params[6] !== undefined) {
          found.default_price_inr = params[6] === null ? null : Math.trunc(Number(params[6]));
        }
        if (params[7] !== undefined) {
          found.pack_size_milli = params[7] === null ? null : Math.trunc(Number(params[7]));
        }
        found.updated_at = new Date();
        return { rows: [{ ...found }], rowCount: 1 };
      }

      if (upper.includes('DEFAULT_PRICE_INR = $2, DEFAULT_PRICE_PAISE = $3')) {
        const priceInr = Math.trunc(Number(params[1]));
        const pricePaise = Math.trunc(Number(params[2]));
        const onlyIfUnset = upper.includes('IS NULL OR DEFAULT_PRICE_INR <= 0');
        if (!onlyIfUnset || found.default_price_inr === null || found.default_price_inr <= 0) {
          found.default_price_inr = priceInr;
          found.default_price_paise = pricePaise;
          found.updated_at = new Date();
          return { rows: [{ ...found }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }

      if (upper.includes('DEFAULT_PRICE_PAISE = $3')) {
        const pricePaise = Math.trunc(Number(params[2]));
        const priceInr = Math.trunc(Number(params[3]));
        const onlyIfUnset = upper.includes('IS NULL OR DEFAULT_PRICE_PAISE <= 0');
        if (!onlyIfUnset || found.default_price_paise === null || found.default_price_paise <= 0) {
          found.default_price_paise = pricePaise;
          found.default_price_inr = priceInr;
          found.updated_at = new Date();
          return { rows: [{ ...found }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }

      const price = Math.trunc(Number(params[1]));
      if (found.default_price_inr === null || found.default_price_inr <= 0) {
        found.default_price_inr = price;
        found.default_price_paise = price * 100;
        found.updated_at = new Date();
        return { rows: [{ ...found }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    if (upper.startsWith('DELETE FROM CATALOG_ITEMS WHERE ID = $1 AND SHOP_ID = $2')) {
      const id = Number(params[0]);
      const shopId = String(params[1]);
      const before = state.catalogItems.length;
      state.catalogItems = state.catalogItems.filter((ci) => !(ci.id === id && ci.shop_id === shopId));
      state.itemAliases = state.itemAliases.filter((ia) => ia.item_id !== id);
      return { rows: [], rowCount: before - state.catalogItems.length };
    }

    // item_aliases queries
    if (upper.startsWith('INSERT INTO ITEM_ALIASES')) {
      const hasShop = upper.includes('(SHOP_ID,');
      const offset = hasShop ? 1 : 0;
      const shopId = hasShop ? String(params[0]) : DEFAULT_SHOP_ID;
      const itemId = Number(params[offset]);
      const alias = String(params[offset + 1]);
      const source = (params[offset + 2] === 'learned' ? 'learned' : 'seed') as 'seed' | 'learned';
      const existing = state.itemAliases.find(
        (ia) => ia.item_id === itemId && ia.alias.toLowerCase() === alias.toLowerCase()
      );
      if (existing) {
        if (upper.includes('ON CONFLICT')) {
          return { rows: [], rowCount: 0 };
        }
        throw Object.assign(
          new Error('duplicate key value violates unique constraint "idx_item_aliases_item_alias_lower"'),
          { code: '23505' }
        );
      }
      const row: ItemAliasRow = {
        id: state.nextItemAliasId++,
        shop_id: shopId,
        item_id: itemId,
        alias,
        source,
        created_at: new Date(),
      };
      state.itemAliases.push(row);
      return { rows: [{ ...row }], rowCount: 1 };
    }

    if (upper.includes('FROM ITEM_ALIASES WHERE ITEM_ID = $1 AND LOWER(ALIAS) = LOWER($2)')) {
      const itemId = Number(params[0]);
      const alias = String(params[1]).toLowerCase();
      const found = state.itemAliases.find(
        (ia) => ia.item_id === itemId && ia.alias.toLowerCase() === alias
      );
      return found ? { rows: [{ ...found }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (upper.includes('FROM ITEM_ALIASES WHERE SHOP_ID = $1 ORDER BY ID ASC')) {
      const shopId = String(params[0]);
      const rows = state.itemAliases
        .filter((ia) => ia.shop_id === shopId)
        .sort((a, b) => a.id - b.id)
        .map((ia) => ({ ...ia }));
      return { rows, rowCount: rows.length };
    }
    if (upper.includes('FROM ITEM_ALIASES ORDER BY ID ASC')) {
      const rows = [...state.itemAliases]
        .sort((a, b) => a.id - b.id)
        .map((ia) => ({ ...ia }));
      return { rows, rowCount: rows.length };
    }

    // catalog_audit_log queries
    if (upper.startsWith('INSERT INTO CATALOG_AUDIT_LOG')) {
      const row: CatalogAuditLogRow = {
        id: state.nextCatalogAuditId++,
        shop_id: String(params[0]),
        catalog_item_id: params[1] === null || params[1] === undefined ? null : Number(params[1]),
        action: String(params[2]),
        actor: String(params[3] ?? 'shopkeeper'),
        utterance_id: params[4] === null || params[4] === undefined ? null : String(params[4]),
        spoken_phrase: params[5] === null || params[5] === undefined ? null : String(params[5]),
        previous_price_paise:
          params[6] === null || params[6] === undefined ? null : Math.trunc(Number(params[6])),
        new_price_paise:
          params[7] === null || params[7] === undefined ? null : Math.trunc(Number(params[7])),
        unit: params[8] === null || params[8] === undefined ? null : String(params[8]),
        created_at: new Date(),
      };
      state.catalogAuditLogs.push(row);
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (upper.includes('FROM CATALOG_AUDIT_LOG WHERE SHOP_ID = $1')) {
      const shopId = String(params[0]);
      const limit = Number(params[1] ?? 50);
      const rows = state.catalogAuditLogs
        .filter((r) => r.shop_id === shopId)
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime() || b.id - a.id)
        .slice(0, limit)
        .map((r) => ({ ...r }));
      return { rows, rowCount: rows.length };
    }

    // confirmation_drafts queries
    if (upper.startsWith('INSERT INTO CONFIRMATION_DRAFTS')) {
      const draft: StoredDraftRow = {
        id: String(params[0]),
        shop_id: String(params[1]),
        version: Number(params[2]),
        operation_id: String(params[3]),
        intent: String(params[4]),
        payload: parseJsonParam(params[5], {}),
        catalog_snapshot: parseJsonParam(params[6], []),
        total_paise: Math.trunc(Number(params[7])),
        request_fingerprint: String(params[8]),
        status: 'open',
        expires_at: params[9] instanceof Date ? params[9].toISOString() : String(params[9]),
        committed_at: null,
        created_at: new Date().toISOString(),
      };
      for (const existing of state.confirmationDrafts.values()) {
        if (existing.shop_id === draft.shop_id && existing.operation_id === draft.operation_id) {
          throw Object.assign(
            new Error(
              'duplicate key value violates unique constraint "confirmation_drafts_shop_id_operation_id_key"'
            ),
            { code: '23505' }
          );
        }
      }
      state.confirmationDrafts.set(draft.id, structuredClone(draft));
      return { rows: [structuredClone(draft) as unknown as Record<string, unknown>], rowCount: 1 };
    }

    if (upper.startsWith('SELECT * FROM CONFIRMATION_DRAFTS WHERE ID = $1 AND SHOP_ID = $2')) {
      const id = String(params[0]);
      const shopId = String(params[1]);
      const found = state.confirmationDrafts.get(id);
      if (!found || found.shop_id !== shopId) return { rows: [], rowCount: 0 };
      return { rows: [structuredClone(found) as unknown as Record<string, unknown>], rowCount: 1 };
    }

    if (upper.startsWith('SELECT * FROM CONFIRMATION_DRAFTS WHERE SHOP_ID = $1 AND OPERATION_ID = $2')) {
      const shopId = String(params[0]);
      const opId = String(params[1]);
      for (const d of state.confirmationDrafts.values()) {
        if (d.shop_id === shopId && d.operation_id === opId) {
          return { rows: [structuredClone(d) as unknown as Record<string, unknown>], rowCount: 1 };
        }
      }
      return { rows: [], rowCount: 0 };
    }

    if (upper.startsWith("UPDATE CONFIRMATION_DRAFTS SET STATUS = 'COMMITTED'")) {
      const id = String(params[0]);
      const shopId = String(params[1]);
      const found = state.confirmationDrafts.get(id);
      if (!found || found.shop_id !== shopId) return { rows: [], rowCount: 0 };
      found.status = 'committed';
      found.committed_at = new Date().toISOString();
      return { rows: [structuredClone(found) as unknown as Record<string, unknown>], rowCount: 1 };
    }

    if (upper.startsWith("UPDATE CONFIRMATION_DRAFTS SET STATUS = 'EXPIRED'")) {
      const id = String(params[0]);
      const shopId = String(params[1]);
      const found = state.confirmationDrafts.get(id);
      if (!found || found.shop_id !== shopId || found.status !== 'open') {
        return { rows: [], rowCount: 0 };
      }
      found.status = 'expired';
      return { rows: [structuredClone(found) as unknown as Record<string, unknown>], rowCount: 1 };
    }

    if (upper.startsWith("UPDATE CONFIRMATION_DRAFTS SET STATUS = 'CANCELLED'")) {
      const id = String(params[0]);
      const shopId = String(params[1]);
      const found = state.confirmationDrafts.get(id);
      if (!found || found.shop_id !== shopId || found.status !== 'open') {
        return { rows: [], rowCount: 0 };
      }
      found.status = 'cancelled';
      return { rows: [{ id: found.id }], rowCount: 1 };
    }

    if (upper.startsWith('UPDATE CONFIRMATION_DRAFTS SET STATUS = $1 WHERE ID = $2 AND SHOP_ID = $3')) {
      const status = String(params[0]);
      const id = String(params[1]);
      const shopId = String(params[2]);
      const found = state.confirmationDrafts.get(id);
      if (!found || found.shop_id !== shopId) return { rows: [], rowCount: 0 };
      found.status = status;
      return { rows: [structuredClone(found) as unknown as Record<string, unknown>], rowCount: 1 };
    }

    // idempotent_operations queries
    if (
      upper.includes('FROM IDEMPOTENT_OPERATIONS WHERE SHOP_ID = $1 AND OPERATION_ID = $2')
    ) {
      const shopId = String(params[0]);
      const opId = String(params[1]);
      const found = state.idempotentOperations.find(
        (o) => o.shop_id === shopId && o.operation_id === opId
      );
      return found
        ? { rows: [structuredClone(found) as unknown as Record<string, unknown>], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }

    if (upper.startsWith('INSERT INTO IDEMPOTENT_OPERATIONS')) {
      const shopId = String(params[0]);
      const opId = String(params[1]);
      const fingerprint = String(params[2]);
      const hasExplicitStatusParam = params.length >= 5;
      const statusCode = hasExplicitStatusParam ? Number(params[3]) : 200;
      const responseBody = parseJsonParam(hasExplicitStatusParam ? params[4] : params[3], {});
      const exists = state.idempotentOperations.find(
        (o) => o.shop_id === shopId && o.operation_id === opId
      );
      if (exists) {
        if (upper.includes('ON CONFLICT')) {
          return { rows: [], rowCount: 0 };
        }
        throw Object.assign(
          new Error(
            'duplicate key value violates unique constraint "idempotent_operations_shop_id_operation_id_key"'
          ),
          { code: '23505' }
        );
      }
      const row: IdempotentOperationRow = {
        id: state.nextOperationRowId++,
        shop_id: shopId,
        operation_id: opId,
        request_fingerprint: fingerprint,
        status_code: statusCode,
        response_body: structuredClone(responseBody),
        created_at: new Date(),
      };
      state.idempotentOperations.push(row);
      return { rows: [structuredClone(row) as unknown as Record<string, unknown>], rowCount: 1 };
    }

    console.warn(`[memory-db] Unhandled SQL query: ${sql}`);
    return { rows: [], rowCount: 0 };
  };

  const mockClient = {
    query: executeQuery,
    release: () => {},
  };

  const mockPool = {
    query: executeQuery,
    connect: async () => mockClient,
    end: async () => {},
  };

  return mockPool as unknown as pg.Pool;
}
