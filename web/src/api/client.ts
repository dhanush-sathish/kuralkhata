import type {
  ApiMeta,
  CustomerWithBalance,
  DashboardSummary,
  ExecuteResponse,
  LedgerEntryRecord,
  ParseResponse,
  PendingClarification,
  ResolvedAction,
  StrictVoiceParseResponse,
  TamilShopLexicon,
  WhatsAppReminderResponse,
} from '../types';

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (payload as { error?: string }).error || `Request failed (${res.status})`;
    throw new Error(msg);
  }
  return payload as T;
}

export const api = {
  getMeta: () => requestJson<ApiMeta>('/api/meta'),
  getLexicon: () => requestJson<TamilShopLexicon>('/api/skill/lexicon'),
  getDashboard: () => requestJson<DashboardSummary>('/api/dashboard'),
  getCustomers: (q = '') =>
    requestJson<{ customers: CustomerWithBalance[] }>(
      `/api/customers${q ? `?q=${encodeURIComponent(q)}` : ''}`
    ),
  getCustomerHistory: (id: number) =>
    requestJson<{ customer: { balance_inr: number; name: string; name_ta: string; area: string }; entries: LedgerEntryRecord[] }>(
      `/api/customers/${id}/history`
    ),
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
  voiceParse: (text: string) =>
    requestJson<StrictVoiceParseResponse>('/api/voice-parse', {
      method: 'POST',
      body: JSON.stringify({ text }),
    }),
  parseCommand: (text: string, sttConfidence?: number, pending?: PendingClarification | null) =>
    requestJson<ParseResponse>('/api/parse', {
      method: 'POST',
      body: JSON.stringify({
        text,
        ...(typeof sttConfidence === 'number' ? { stt_confidence: sttConfidence } : {}),
        ...(pending ? { context: { pending } } : {}),
      }),
    }),
  executeActions: (actions: ResolvedAction[]) =>
    requestJson<ExecuteResponse>('/api/execute', {
      method: 'POST',
      body: JSON.stringify({ actions }),
    }),
  resetDemo: () =>
    requestJson<{ ok: boolean; message_ta: string; message_en: string }>('/api/demo/reset', {
      method: 'POST',
    }),
};
