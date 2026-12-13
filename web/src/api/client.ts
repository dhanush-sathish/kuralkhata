import type {
  ApiMeta,
  CatalogAliasRecord,
  CatalogItemRecord,
  CommitDraftResult,
  ConfirmationDraftRecord,
  CustomerWithBalance,
  DashboardSummary,
  DraftQuoteResult,
  ExecuteResponse,
  LedgerEntryRecord,
  ParseResponse,
  PaymentMode,
  PendingClarification,
  ProposedNewCustomer,
  ResolvedAction,
  StrictVoiceParseResponse,
  TamilShopLexicon,
  VoiceHealthReport,
  WhatsAppReminderResponse,
} from '../types';

let inMemoryAuthToken: string | null = null;

export function setAuthToken(token: string | null): void {
  inMemoryAuthToken = token && token.trim() ? token.trim() : null;
}

export function getAuthToken(): string | null {
  return inMemoryAuthToken;
}

export class ApiHttpError extends Error {
  status: number;
  code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const authHeaders: Record<string, string> = {
    'X-Requested-With': 'KuralKhata',
  };
  if (inMemoryAuthToken) {
    authHeaders.Authorization = `Bearer ${inMemoryAuthToken}`;
  }

  const res = await fetch(url, {
    credentials: 'include',
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
      ...(init?.headers || {}),
    },
  });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    const rec = payload as { error?: string; code?: string };
    const msg = rec.error || `Request failed (${res.status})`;
    throw new ApiHttpError(msg, res.status, rec.code);
  }
  return payload as T;
}

export const api = {
  getMeta: () => requestJson<ApiMeta>('/api/meta'),
  getVoiceHealth: (refresh = false) =>
    requestJson<VoiceHealthReport>(`/api/health/voice${refresh ? '?refresh=1' : ''}`),
  loginShop: async (shopCode: string, pin: string) => {
    const res = await requestJson<{
      ok: boolean;
      auth_required: boolean;
      shop_id: string;
      shop_code?: string;
      shop_name: string;
      token: string | null;
      expires_at: number | null;
    }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(
        shopCode.trim() ? { shop_code: shopCode.trim(), pin } : { pin, passcode: pin }
      ),
    });
    if (res.token) {
      setAuthToken(res.token);
    }
    return res;
  },
  loginPasscode: async (passcode: string) => {
    return api.loginShop('', passcode);
  },
  logoutShop: async () => {
    setAuthToken(null);
    return requestJson<{ ok: boolean }>('/api/auth/logout', { method: 'POST' });
  },
  getSession: () =>
    requestJson<{
      authenticated: boolean;
      auth_required: boolean;
      shop_id: string;
      shop_code?: string;
      shop_name: string;
    }>('/api/auth/session'),
  getLexicon: () => requestJson<TamilShopLexicon>('/api/skill/lexicon'),
  getDashboard: () => requestJson<DashboardSummary>('/api/dashboard'),
  getCustomers: (q = '') =>
    requestJson<{ customers: CustomerWithBalance[] }>(
      `/api/customers${q ? `?q=${encodeURIComponent(q)}` : ''}`
    ),
  getCustomerHistory: (id: number) =>
    requestJson<{
      customer: { balance_inr: number; balance_paise?: number; name: string; name_ta: string; area: string };
      entries: LedgerEntryRecord[];
    }>(`/api/customers/${id}/history`),
  getReminder: (id: number) =>
    requestJson<WhatsAppReminderResponse>(`/api/customers/${id}/reminder`),
  getEntries: (ledger?: 'general' | 'khata', limit = 50) =>
    requestJson<{ entries: LedgerEntryRecord[] }>(
      `/api/entries?limit=${limit}${ledger ? `&ledger=${ledger}` : ''}`
    ),
  getSkillPrompt: () => requestJson<{ content: string }>('/api/skill/prompt'),
  updateSkillPrompt: (content: string) =>
    requestJson<{ ok: boolean; saved: boolean; content: string }>('/api/skill/prompt', {
      method: 'PUT',
      body: JSON.stringify({ content }),
    }),
  transcribeAudio: (audioBase64: string, audioMimeType: string) =>
    requestJson<{ ok: boolean; transcript: string | null; model: string }>('/api/transcribe', {
      method: 'POST',
      body: JSON.stringify({
        audio_base64: audioBase64,
        audio_mime_type: audioMimeType,
      }),
    }),
  voiceParse: (
    text: string,
    opts?: {
      audioBase64?: string;
      audioMimeType?: string;
    }
  ) =>
    requestJson<StrictVoiceParseResponse>('/api/voice-parse', {
      method: 'POST',
      body: JSON.stringify({
        text,
        ...(opts?.audioBase64 && opts?.audioMimeType
          ? { audio_base64: opts.audioBase64, audio_mime_type: opts.audioMimeType }
          : {}),
      }),
    }),
  parseCommand: (
    text: string,
    sttConfidence?: number,
    pending?: PendingClarification | null,
    opts?: {
      audioBase64?: string;
      audioMimeType?: string;
      signal?: AbortSignal;
      openBillLines?: Array<{
        line_id: string;
        item: string;
        tamil_label?: string;
        qty: number;
        unit: string;
        catalog_item_id?: number | null;
        price_unknown?: boolean;
      }>;
    }
  ) =>
    requestJson<ParseResponse>('/api/parse', {
      method: 'POST',
      signal: opts?.signal,
      body: JSON.stringify({
        text,
        ...(typeof sttConfidence === 'number' ? { stt_confidence: sttConfidence } : {}),
        ...(pending || (opts?.openBillLines && opts.openBillLines.length > 0)
          ? {
              context: {
                ...(pending ? { pending } : {}),
                ...(opts?.openBillLines && opts.openBillLines.length > 0
                  ? { open_bill_lines: opts.openBillLines }
                  : {}),
              },
            }
          : {}),
        ...(opts?.audioBase64 && opts?.audioMimeType
          ? { audio_base64: opts.audioBase64, audio_mime_type: opts.audioMimeType }
          : {}),
      }),
    }),
  // Server-priced drafts & idempotent commit endpoints
  quoteDraft: (
    items: Array<{
      item: string;
      qty: number;
      unit: string;
      catalog_item_id?: number;
      explicit_price_paise?: number | null;
      explicit_price_inr?: number | null;
      explicit_price?: boolean;
      unit_assumed?: boolean;
      quantity_confirmed?: boolean;
    }>
  ) =>
    requestJson<DraftQuoteResult>('/api/drafts/quote', {
      method: 'POST',
      body: JSON.stringify({ items }),
    }),
  createDraft: (payload: {
    intent: 'general_sale' | 'khata_credit' | 'khata_repayment' | 'add_customer' | 'reversal';
    items?: Array<{
      item: string;
      qty: number;
      unit: string;
      catalog_item_id?: number;
      explicit_price_paise?: number | null;
      explicit_price_inr?: number | null;
      explicit_price?: boolean;
      unit_assumed?: boolean;
      quantity_confirmed?: boolean;
    }>;
    payment_mode?: PaymentMode | null;
    customer_id?: number | null;
    proposed_customer?: ProposedNewCustomer | null;
    amount_paise?: number | null;
    amount_inr?: number | null;
    target_entry_id?: number | null;
    notes?: string;
    operation_id?: string;
    version?: number;
  }) =>
    requestJson<{ ok: boolean; draft: ConfirmationDraftRecord }>('/api/drafts', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  commitDraft: (draftId: string, version: number, operationId: string) =>
    requestJson<CommitDraftResult>(`/api/drafts/${encodeURIComponent(draftId)}/commit`, {
      method: 'POST',
      body: JSON.stringify({ version, operation_id: operationId }),
    }),
  cancelDraft: (draftId: string) =>
    requestJson<{ ok: boolean; cancelled: boolean; draft_id: string }>(
      `/api/drafts/${encodeURIComponent(draftId)}/cancel`,
      { method: 'POST' }
    ),
  getOperationStatus: (operationId: string) =>
    requestJson<{ found: boolean; result?: CommitDraftResult }>(
      `/api/operations/${encodeURIComponent(operationId)}`
    ),
  executeActions: (actions: ResolvedAction[]) =>
    requestJson<ExecuteResponse>('/api/execute', {
      method: 'POST',
      body: JSON.stringify({ actions }),
    }),
  // Server-owned per-shop catalog CRUD
  getCatalog: () => requestJson<{ items: CatalogItemRecord[] }>('/api/catalog'),
  saveCatalogAlias: (
    payload:
      | { item_id: number; alias: string; source?: 'seed' | 'learned' }
      | {
          new_item: {
            name_en: string;
            name_ta?: string;
            unit?: string;
            default_price_inr?: number | null;
            default_price_paise?: number | null;
            pack_size_milli?: number | null;
            alias?: string;
          };
        }
  ) =>
    requestJson<{
      ok: boolean;
      created: boolean;
      item: CatalogItemRecord;
      alias?: CatalogAliasRecord;
    }>('/api/catalog/alias', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateCatalogItem: (
    id: number,
    patch: {
      name_ta?: string;
      name_en?: string;
      unit?: string;
      default_price_paise?: number | null;
      default_price_inr?: number | null;
      pack_size_milli?: number | null;
    }
  ) =>
    requestJson<{ ok: boolean; item: CatalogItemRecord }>(`/api/catalog/${id}`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  deleteCatalogItem: (id: number) =>
    requestJson<{ ok: boolean; deleted: boolean; id: number }>(`/api/catalog/${id}`, {
      method: 'DELETE',
    }),
  importCatalogPrices: (
    entries: Array<{
      name_en: string;
      name_ta?: string;
      unit?: string;
      price_paise?: number | null;
      price_inr?: number | null;
    }>
  ) =>
    requestJson<{ ok: boolean; imported: number; updated: number; items: CatalogItemRecord[] }>(
      '/api/catalog/import',
      {
        method: 'POST',
        body: JSON.stringify({ entries }),
      }
    ),
  resetDemo: () =>
    requestJson<{ ok: boolean; message_ta: string; message_en: string }>('/api/demo/reset', {
      method: 'POST',
    }),
};
