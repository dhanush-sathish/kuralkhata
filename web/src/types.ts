export type LedgerType = 'general' | 'khata';
export type EntryType = 'sale' | 'credit' | 'repayment' | 'reversal';
export type PaymentMode = 'cash' | 'upi' | 'credit';

export interface LedgerItem {
  item: string;
  qty: number;
  unit: string;
  amount_inr?: number;
}

export interface ApiMeta {
  shop_name: string;
  timezone: string;
  db_provider: 'local' | 'supabase';
  gemini_configured: boolean;
  gemini_model: string | null;
  gemini_live_model?: string | null;
  seed_demo_data: boolean;
  enable_demo_reset: boolean;
}

export interface DashboardSummary {
  today_total_sales_inr: number;
  today_cash_inr: number;
  today_upi_inr: number;
  today_credit_given_inr: number;
  today_repayments_inr: number;
  total_pending_credit_inr: number;
  timezone: string;
}

export interface CustomerWithBalance {
  id: number;
  name: string;
  name_ta: string;
  aliases: string[];
  phone: string;
  area: string;
  notes: string;
  balance_inr: number;
  last_purchase?: string | null;
}

export interface LedgerEntryRecord {
  id: number;
  ledger: LedgerType;
  customer_id: number | null;
  customer_name?: string | null;
  customer_name_ta?: string | null;
  customer_area?: string | null;
  entry_type: EntryType;
  items: LedgerItem[];
  amount_inr: number;
  payment_mode: PaymentMode;
  idempotency_key: string;
  reverses_entry_id: number | null;
  is_reversed?: boolean;
  notes: string;
  created_at: string;
}

export type ParsedIntent =
  | 'general_sale'
  | 'khata_credit'
  | 'khata_repayment'
  | 'balance_query'
  | 'whatsapp_reminder'
  | 'add_customer'
  | 'undo';

export interface QuickReplyOption {
  label: string;
  value: string;
}

export interface CustomerCandidate {
  id: number;
  name: string;
  name_ta: string;
  area: string;
  balance_inr: number;
  last_purchase: string | null;
}

export interface ResolvedAction {
  action_index: number;
  intent: ParsedIntent;
  idempotency_key: string;
  customer_id?: number | null;
  customer_name?: string | null;
  customer_name_ta?: string | null;
  customer_area?: string | null;
  is_new_customer?: boolean;
  current_balance_inr?: number | null;
  items: LedgerItem[];
  amount_inr?: number | null;
  payment_mode?: PaymentMode | null;
  confidence: number;
  low_confidence: boolean;
  requires_confirmation: boolean;
  summary_en: string;
  summary_ta: string;
  target_entry_id?: number;
  read_only_result?: {
    balance_inr?: number;
    message_ta: string;
    message_en: string;
    whatsapp_url?: string | null;
  };
}

export interface PendingDraftPreview {
  intent?: ParsedIntent;
  customer_name?: string | null;
  customer_area_hint?: string | null;
  is_new_customer?: boolean;
  items?: LedgerItem[];
  amount_inr?: number | null;
  payment_mode?: PaymentMode | null;
}

export interface PendingClarification {
  action_index: number;
  reason: string;
  draft: PendingDraftPreview;
  remaining_drafts: unknown[];
  resolved_actions: ResolvedAction[];
  candidates?: CustomerCandidate[];
  question_en: string;
  question_ta: string;
  quick_replies: QuickReplyOption[];
}

export interface VoiceParsedItem {
  canonical_item: string;
  spoken_alias: string;
  quantity: number;
  unit: string;
}

export interface VoiceParsedCancellation {
  canonical_item: string;
  cancel_all: boolean;
  quantity_to_remove: number | null;
}

export interface AudioCapturePayload {
  base64: string;
  mimeType: string;
}

export interface StrictVoiceParseResponse {
  transcript?: string | null;
  customer_name: string | null;
  is_new_customer: boolean;
  items: VoiceParsedItem[];
  cancellations: VoiceParsedCancellation[];
  payment_type: 'cash' | 'upi' | 'credit' | null;
  intent: 'sale' | 'khata_payment' | 'balance_query' | 'add_customer';
  clarification_question: string | null;
  confidence: number;
  parser_mode: 'gemini' | 'rules';
  notice: string | null;
}

export interface ParseResponse {
  status: 'needs_repeat' | 'needs_clarification' | 'ready' | 'completed_readonly';
  parser_mode: 'gemini' | 'rules';
  notice: string | null;
  transcript?: string | null;
  message_ta: string;
  message_en: string;
  actions: ResolvedAction[];
  cancellations?: VoiceParsedCancellation[];
  pending: PendingClarification | null;
}

export interface ExecuteResponse {
  ok: boolean;
  message_ta: string;
  message_en: string;
  results: Array<{
    action_index: number;
    intent: string;
    ok: boolean;
    duplicate?: boolean;
    message_ta: string;
    message_en: string;
    balance_inr?: number | null;
    error?: string;
  }>;
}

export interface WhatsAppReminderResponse {
  customer_id: number;
  name: string;
  name_ta: string;
  area: string;
  balance_inr: number;
  has_dues: boolean;
  whatsapp_url: string | null;
  message_ta: string;
  message_en: string;
}

export interface LexiconItemEntry {
  canonical: string;
  tamil: string;
  defaultUnit: string;
  defaultPriceInr: number;
  synonyms: string[];
}

export interface TamilShopLexicon {
  version: string;
  region: string;
  numbers: Record<string, number>;
  fractions: Record<string, number>;
  units: Record<string, string>;
  items: LexiconItemEntry[];
  money_words: string[];
  intents: {
    credit: string[];
    repayment: string[];
    cash: string[];
    upi: string[];
    balance_query: string[];
    whatsapp_reminder: string[];
    undo: string[];
  };
  fillers: string[];
  customer_aliases: Record<string, string[]>;
}

export type PriceListMap = Record<string, { unitPrice: number; unit: string; tamil: string }>;

export interface LiveBillRow {
  id: string;
  item: string;
  tamilLabel: string;
  qty: number;
  unit: string;
  unitPrice: number;
  lineTotal: number;
}

export type ConversationState = 'idle' | 'listening' | 'thinking' | 'speaking';

export interface TapeWordToken {
  id: string;
  text: string;
  isFinal: boolean;
  detached?: boolean;
}
