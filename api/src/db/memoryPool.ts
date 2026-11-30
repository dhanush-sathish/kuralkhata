import type pg from 'pg';
import type { EntryType, LedgerItem, LedgerType, PaymentMode } from '../types.js';

interface CustomerRow {
  id: number;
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
  ledger: LedgerType;
  customer_id: number | null;
  entry_type: EntryType;
  items: LedgerItem[];
  amount_inr: number;
  payment_mode: PaymentMode;
  idempotency_key: string;
  reverses_entry_id: number | null;
  notes: string;
  created_at: Date;
}

interface MemoryState {
  schemaMigrations: Set<string>;
  appMeta: Map<string, string>;
  customers: CustomerRow[];
  ledgerEntries: LedgerEntryRow[];
  nextCustomerId: number;
  nextEntryId: number;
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
    nextCustomerId: state.nextCustomerId,
    nextEntryId: state.nextEntryId,
  };
}

function parseItemsParam(raw: unknown): LedgerItem[] {
  if (Array.isArray(raw)) return raw as LedgerItem[];
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as LedgerItem[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * In-memory PostgreSQL Pool adapter used when no external PostgreSQL server is available.
 * Supports all queries required by migrations, seeding, ledger operations, summary, and consistency checks.
 */
export function createMemoryPool(): pg.Pool {
  let state: MemoryState = {
    schemaMigrations: new Set<string>(),
    appMeta: new Map<string, string>(),
    customers: [],
    ledgerEntries: [],
    nextCustomerId: 1,
    nextEntryId: 1,
  };

  let txSnapshot: MemoryState | null = null;

  const getEffectiveEntries = (): LedgerEntryRow[] => {
    const reversedIds = new Set<number>();
    for (const e of state.ledgerEntries) {
      if (e.reverses_entry_id !== null) {
        reversedIds.add(e.reverses_entry_id);
      }
    }
    return state.ledgerEntries.filter(
      (e) => e.entry_type !== 'reversal' && !reversedIds.has(e.id)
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
      txSnapshot = cloneState(state);
      return { rows: [], rowCount: 0 };
    }
    if (upper === 'COMMIT') {
      txSnapshot = null;
      return { rows: [], rowCount: 0 };
    }
    if (upper === 'ROLLBACK') {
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
    if (upper.startsWith('CREATE TABLE') || upper.startsWith('CREATE INDEX') || upper.startsWith('CREATE OR REPLACE VIEW')) {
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

    // TRUNCATE for demo reset
    if (upper.startsWith('TRUNCATE TABLE LEDGER_ENTRIES, CUSTOMERS')) {
      state.customers = [];
      state.ledgerEntries = [];
      state.nextCustomerId = 1;
      state.nextEntryId = 1;
      return { rows: [], rowCount: 0 };
    }

    // INSERT INTO customers
    if (upper.startsWith('INSERT INTO CUSTOMERS')) {
      const row: CustomerRow = {
        id: state.nextCustomerId++,
        name: String(params[0]),
        name_ta: String(params[1]),
        aliases: Array.isArray(params[2]) ? params[2].map(String) : [],
        phone: String(params[3]),
        area: String(params[4] ?? ''),
        notes: String(params[5] ?? ''),
        created_at: new Date(),
      };
      state.customers.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }

    // Customer lookup by ID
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

      if (upper.includes("VALUES ('GENERAL', NULL, 'SALE'")) {
        const createdAt = params[5] ? new Date(String(params[5])) : new Date();
        row = {
          id: state.nextEntryId++,
          ledger: 'general',
          customer_id: null,
          entry_type: 'sale',
          items: parseItemsParam(params[0]),
          amount_inr: Math.trunc(Number(params[1])),
          payment_mode: params[2] as PaymentMode,
          idempotency_key: String(params[3]),
          reverses_entry_id: null,
          notes: String(params[4] ?? ''),
          created_at: createdAt,
        };
      } else if (upper.includes("VALUES ('KHATA', $1, $2")) {
        const createdAt = params[7] ? new Date(String(params[7])) : new Date();
        row = {
          id: state.nextEntryId++,
          ledger: 'khata',
          customer_id: Number(params[0]),
          entry_type: params[1] as EntryType,
          items: parseItemsParam(params[2]),
          amount_inr: Math.trunc(Number(params[3])),
          payment_mode: params[4] as PaymentMode,
          idempotency_key: String(params[5]),
          reverses_entry_id: null,
          notes: String(params[6] ?? ''),
          created_at: createdAt,
        };
      } else if (upper.includes("'REVERSAL'")) {
        row = {
          id: state.nextEntryId++,
          ledger: params[0] as LedgerType,
          customer_id: params[1] === null ? null : Number(params[1]),
          entry_type: 'reversal',
          items: parseItemsParam(params[2]),
          amount_inr: Math.trunc(Number(params[3])),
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
        row = {
          id: state.nextEntryId++,
          ledger: params[0] as LedgerType,
          customer_id: params[1] === null ? null : Number(params[1]),
          entry_type: params[2] as EntryType,
          items: parseItemsParam(params[3]),
          amount_inr: Math.trunc(Number(params[4])),
          payment_mode: params[5] as PaymentMode,
          idempotency_key: String(params[6]),
          reverses_entry_id: null,
          notes: String(params[7] ?? ''),
          created_at: createdAt,
        };
      } else {
        throw new Error(`Unsupported INSERT INTO ledger_entries query: ${sql}`);
      }

      if (!Number.isSafeInteger(row.amount_inr) || row.amount_inr <= 0) {
        throw new Error('amount_inr must be a positive integer');
      }
      if (state.ledgerEntries.some((e) => e.idempotency_key === row.idempotency_key)) {
        throw new Error(`duplicate key value violates unique constraint "ledger_entries_idempotency_key_key"`);
      }
      if (
        row.reverses_entry_id !== null &&
        state.ledgerEntries.some((e) => e.reverses_entry_id === row.reverses_entry_id)
      ) {
        throw new Error(`duplicate key value violates unique constraint "ledger_entries_reverses_entry_id_key"`);
      }

      state.ledgerEntries.push(row);
      return { rows: [{ ...row }], rowCount: 1 };
    }

    // ledger_entries lookups
    if (upper === 'SELECT * FROM LEDGER_ENTRIES WHERE IDEMPOTENCY_KEY = $1') {
      const key = String(params[0]);
      const found = state.ledgerEntries.find((e) => e.idempotency_key === key);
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
    if (upper === 'SELECT ID FROM LEDGER_ENTRIES WHERE REVERSES_ENTRY_ID = $1') {
      const id = Number(params[0]);
      const found = state.ledgerEntries.find((e) => e.reverses_entry_id === id);
      return found ? { rows: [{ id: found.id }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    // Consistency audit raw ledger rows
    if (
      upper.startsWith(
        'SELECT ID, LEDGER, CUSTOMER_ID, ENTRY_TYPE, AMOUNT_INR, PAYMENT_MODE, IDEMPOTENCY_KEY, REVERSES_ENTRY_ID FROM LEDGER_ENTRIES'
      )
    ) {
      const rows = state.ledgerEntries.map((e) => ({
        id: e.id,
        ledger: e.ledger,
        customer_id: e.customer_id,
        entry_type: e.entry_type,
        amount_inr: e.amount_inr,
        payment_mode: e.payment_mode,
        idempotency_key: e.idempotency_key,
        reverses_entry_id: e.reverses_entry_id,
      }));
      return { rows, rowCount: rows.length };
    }

    // Consistency audit leaked reversed entries check
    if (upper.includes('AS LEAKED_COUNT FROM EFFECTIVE_ENTRIES EE')) {
      const reversedIds = new Set<number>();
      for (const e of state.ledgerEntries) {
        if (e.reverses_entry_id !== null) reversedIds.add(e.reverses_entry_id);
      }
      const leaked_count = getEffectiveEntries().filter(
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

    // effective_entries single/latest lookups (undo)
    if (upper === 'SELECT * FROM EFFECTIVE_ENTRIES WHERE ID = $1') {
      const id = Number(params[0]);
      const found = getEffectiveEntries().find((e) => e.id === id);
      return found ? { rows: [{ ...found }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (upper === 'SELECT * FROM EFFECTIVE_ENTRIES ORDER BY CREATED_AT DESC, ID DESC LIMIT 1') {
      const sorted = getEffectiveEntries().sort(
        (a, b) => b.created_at.getTime() - a.created_at.getTime() || b.id - a.id
      );
      return sorted[0] ? { rows: [{ ...sorted[0] }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    // Sales hour totals query in getSummary
    if (
      upper.startsWith(
        "SELECT ID, AMOUNT_INR, PAYMENT_MODE, CREATED_AT FROM EFFECTIVE_ENTRIES WHERE LEDGER = 'GENERAL' AND ENTRY_TYPE = 'SALE'"
      )
    ) {
      const rows = getEffectiveEntries()
        .filter((e) => e.ledger === 'general' && e.entry_type === 'sale')
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime() || b.id - a.id)
        .slice(0, 200)
        .map((e) => ({
          id: e.id,
          amount_inr: e.amount_inr,
          payment_mode: e.payment_mode,
          created_at: e.created_at,
        }));
      return { rows, rowCount: rows.length };
    }

    // computeCustomerBalance
    if (upper.includes('AS BALANCE_INR FROM EFFECTIVE_ENTRIES WHERE CUSTOMER_ID = $1')) {
      const customerId = Number(params[0]);
      const balance_inr = getEffectiveEntries()
        .filter((e) => e.customer_id === customerId && e.ledger === 'khata')
        .reduce(
          (sum, e) =>
            sum + (e.entry_type === 'credit' ? e.amount_inr : e.entry_type === 'repayment' ? -e.amount_inr : 0),
          0
        );
      return { rows: [{ balance_inr }], rowCount: 1 };
    }

    // Dashboard today summary (exact UTC bounds for IST calendar day)
    if (upper.includes('AS TODAY_CASH_INR')) {
      const startMs = new Date(String(params[0])).getTime();
      const endMs = new Date(String(params[1])).getTime();
      const todayEntries = getEffectiveEntries().filter((e) => {
        const ts = e.created_at.getTime();
        return ts >= startMs && ts < endMs;
      });
      let today_cash_inr = 0;
      let today_upi_inr = 0;
      let today_credit_given_inr = 0;
      let today_repayments_cash_inr = 0;
      let today_repayments_upi_inr = 0;

      for (const e of todayEntries) {
        if (e.ledger === 'general' && e.entry_type === 'sale' && e.payment_mode === 'cash') {
          today_cash_inr += e.amount_inr;
        } else if (e.ledger === 'general' && e.entry_type === 'sale' && e.payment_mode === 'upi') {
          today_upi_inr += e.amount_inr;
        } else if (e.ledger === 'khata' && e.entry_type === 'credit') {
          today_credit_given_inr += e.amount_inr;
        } else if (e.ledger === 'khata' && e.entry_type === 'repayment') {
          if (e.payment_mode === 'upi') {
            today_repayments_upi_inr += e.amount_inr;
          } else {
            today_repayments_cash_inr += e.amount_inr;
          }
        }
      }

      return {
        rows: [
          {
            today_cash_inr,
            today_upi_inr,
            today_credit_given_inr,
            today_repayments_cash_inr,
            today_repayments_upi_inr,
          },
        ],
        rowCount: 1,
      };
    }

    // Dashboard total pending credit
    if (upper.includes('AS TOTAL_PENDING_CREDIT_INR')) {
      const total_pending_credit_inr = getEffectiveEntries()
        .filter((e) => e.ledger === 'khata')
        .reduce(
          (sum, e) =>
            sum + (e.entry_type === 'credit' ? e.amount_inr : e.entry_type === 'repayment' ? -e.amount_inr : 0),
          0
        );
      return { rows: [{ total_pending_credit_inr }], rowCount: 1 };
    }

    // list_customers
    if (upper.includes('FROM CUSTOMERS C LEFT JOIN EFFECTIVE_ENTRIES EE')) {
      const q = String(params[0] ?? '').toLowerCase();
      const effective = getEffectiveEntries();

      const filtered = state.customers.filter((c) => {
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
          const balance_inr = custEntries
            .filter((e) => e.ledger === 'khata')
            .reduce(
              (sum, e) =>
                sum +
                (e.entry_type === 'credit' ? e.amount_inr : e.entry_type === 'repayment' ? -e.amount_inr : 0),
              0
            );
          const latest = [...custEntries].sort(
            (a, b) => b.created_at.getTime() - a.created_at.getTime() || b.id - a.id
          )[0];
          const last_purchase = latest
            ? latest.entry_type === 'repayment'
              ? `Paid ₹${latest.amount_inr}`
              : `${latest.items[0]?.item || 'groceries'} ₹${latest.amount_inr}`
            : null;

          return {
            ...c,
            balance_inr,
            last_purchase,
          };
        })
        .sort(
          (a, b) =>
            b.balance_inr - a.balance_inr ||
            a.name.localeCompare(b.name) ||
            a.area.localeCompare(b.area)
        );

      return { rows, rowCount: rows.length };
    }

    // list_entries
    if (upper.includes('FROM LEDGER_ENTRIES LE LEFT JOIN CUSTOMERS C')) {
      const ledgerFilter = (params[0] as LedgerType | null) ?? null;
      const customerIdFilter = params[1] === null || params[1] === undefined ? null : Number(params[1]);
      const limit = Number(params[2] ?? 50);

      const reversedIds = new Set<number>();
      for (const e of state.ledgerEntries) {
        if (e.reverses_entry_id !== null) reversedIds.add(e.reverses_entry_id);
      }

      const customerMap = new Map(state.customers.map((c) => [c.id, c]));

      const rows = state.ledgerEntries
        .filter((le) => {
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
