export type LedgerType = 'general' | 'khata';
export type EntryType = 'sale' | 'credit' | 'repayment' | 'reversal';
export type PaymentMode = 'cash' | 'upi' | 'credit';

export interface LedgerItem {
  item: string;
  qty: number;
  unit: string;
  amount_inr?: number;
}

export interface CustomerRecord {
  id: number;
  name: string;
  name_ta: string;
  aliases: string[];
  phone: string;
  area: string;
  notes: string;
  created_at: string;
}

export interface CustomerWithBalance extends CustomerRecord {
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

export interface DashboardSummary {
  today_total_sales_inr: number;
  today_cash_inr: number;
  today_upi_inr: number;
  today_credit_given_inr: number;
  today_repayments_inr: number;
  total_pending_credit_inr: number;
  timezone: string;
}

export type ParsedIntent =
  | 'general_sale'
  | 'khata_credit'
  | 'khata_repayment'
  | 'balance_query'
  | 'whatsapp_reminder'
  | 'undo';

export interface ParsedActionDraft {
  intent: ParsedIntent;
  customer_name?: string | null;
  customer_area_hint?: string | null;
  items: LedgerItem[];
  amount_inr?: number | null;
  payment_mode?: PaymentMode | null;
  ambiguous_khata_type?: boolean;
  confidence: number;
  raw_clause: string;
}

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
  current_balance_inr?: number | null;
  items: LedgerItem[];
  amount_inr?: number | null;
  payment_mode?: PaymentMode | null;
  confidence: number;
  low_confidence: boolean;
  requires_confirmation: boolean;
  summary_en: string;
  summary_ta: string;
  read_only_result?: {
    balance_inr?: number;
    message_ta: string;
    message_en: string;
    whatsapp_url?: string | null;
  };
}

export interface PendingClarification {
  action_index: number;
  reason:
    | 'disambiguate_customer'
    | 'missing_customer'
    | 'missing_amount'
    | 'missing_payment_mode'
    | 'missing_credit_or_repayment'
    | 'repayment_exceeds_due';
  draft: ParsedActionDraft;
  remaining_drafts: ParsedActionDraft[];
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

export type VoiceParsePaymentType = 'cash' | 'upi' | 'credit' | null;
export type VoiceParseIntent = 'sale' | 'khata_payment' | 'balance_query';

export interface StrictVoiceParseJson {
  customer_name: string | null;
  items: VoiceParsedItem[];
  cancellations: VoiceParsedCancellation[];
  payment_type: VoiceParsePaymentType;
  intent: VoiceParseIntent;
}
