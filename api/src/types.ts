export type LedgerType = 'general' | 'khata';
export type EntryType = 'sale' | 'credit' | 'repayment' | 'reversal';
export type PaymentMode = 'cash' | 'upi' | 'credit';

export interface LedgerItem {
  item: string;
  tamil_label?: string;
  qty: number;
  /** Fixed-precision quantity in milli-units (e.g. 1.75 kg = 1750 g or 1750 milli-kg) */
  qty_milli?: number;
  unit: string;
  /** Human-readable canonical + base display, e.g. "1 3/4 kg = 1750 g" */
  display_qty?: string;
  /** Backwards-compatible integer rupees (rounded) */
  amount_inr?: number;
  /** Authoritative integer paise line total */
  amount_paise?: number;
  /** Authoritative catalog unit price in integer paise */
  unit_price_paise?: number;
  catalog_item_id?: number | null;
  explicit_price?: boolean;
  price_unknown?: boolean;
  price_reason?: 'unknown_item' | 'unit_mismatch';
  unit_assumed?: boolean;
  missing_quantity?: boolean;
  needs_quantity_check?: boolean;
  quantity_confirmed?: boolean;
  sanity_warning?: string | null;
}

export interface CustomerRecord {
  id: number;
  shop_id?: string;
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
  balance_paise: number;
  last_purchase?: string | null;
}

export interface LedgerEntryRecord {
  id: number;
  shop_id?: string;
  ledger: LedgerType;
  customer_id: number | null;
  customer_name?: string | null;
  customer_name_ta?: string | null;
  customer_area?: string | null;
  entry_type: EntryType;
  items: LedgerItem[];
  amount_inr: number;
  amount_paise: number;
  payment_mode: PaymentMode;
  idempotency_key: string;
  reverses_entry_id: number | null;
  is_reversed?: boolean;
  notes: string;
  created_at: string;
}

export interface SalesHourBucket {
  bucket_key: string;
  date_ist: string;
  hour_ist: number;
  is_today: boolean;
  label_ta: string;
  label_en: string;
  bill_count: number;
  all_inr: number;
  cash_inr: number;
  upi_inr: number;
  all_paise: number;
  cash_paise: number;
  upi_paise: number;
}

export interface DashboardSummary {
  today_total_sales_inr: number;
  today_cash_inr: number;
  today_upi_inr: number;
  today_credit_given_inr: number;
  today_repayments_inr: number;
  today_repayments_cash_inr: number;
  today_repayments_upi_inr: number;
  today_cash_in_hand_inr: number;
  total_pending_credit_inr: number;
  total_outstanding_inr: number;
  // Exact integer paise metrics
  today_total_sales_paise: number;
  today_cash_paise: number;
  today_upi_paise: number;
  today_credit_given_paise: number;
  today_repayments_paise: number;
  today_repayments_cash_paise: number;
  today_repayments_upi_paise: number;
  today_cash_in_hand_paise: number;
  total_pending_credit_paise: number;
  total_outstanding_paise: number;
  date_ist: string;
  timezone: string;
  sales_hour_totals: SalesHourBucket[];
}

export interface ConsistencyReport {
  ok: boolean;
  date_ist: string;
  timezone: string;
  summary: DashboardSummary;
  invariants: {
    customer_balances_match_outstanding: {
      pass: boolean;
      sum_customer_balances_inr: number;
      total_outstanding_inr: number;
      sum_customer_balances_paise: number;
      total_outstanding_paise: number;
    };
    outstanding_matches_credit_minus_repayments: {
      pass: boolean;
      all_time_credit_inr: number;
      all_time_repayments_inr: number;
      computed_outstanding_inr: number;
      total_outstanding_inr: number;
      all_time_credit_paise: number;
      all_time_repayments_paise: number;
      computed_outstanding_paise: number;
      total_outstanding_paise: number;
    };
    today_sales_matches_cash_upi_credit: {
      pass: boolean;
      today_total_sales_inr: number;
      cash_plus_upi_plus_credit_inr: number;
      today_total_sales_paise: number;
      cash_plus_upi_plus_credit_paise: number;
    };
    no_duplicate_transactions: {
      pass: boolean;
      duplicate_ids: number;
      duplicate_idempotency_keys: number;
      double_reversals: number;
      reversed_entries_in_effective: number;
    };
    valid_integer_non_negative_amounts: {
      pass: boolean;
      invalid_entry_count: number;
      negative_balance_customers: number;
    };
  };
}

export interface ProposedNewCustomer {
  name_en: string;
  name_ta: string;
  area: string;
  phone?: string;
  is_new?: true;
}

export type ConfirmationDraftIntent =
  | 'general_sale'
  | 'khata_credit'
  | 'khata_repayment'
  | 'add_customer'
  | 'reversal';

export interface ConfirmationDraftRecord {
  id: string;
  shop_id: string;
  version: number;
  operation_id: string;
  intent: ConfirmationDraftIntent;
  items: LedgerItem[];
  payment_mode: PaymentMode | null;
  customer_id: number | null;
  customer_name: string | null;
  customer_name_ta: string | null;
  customer_area: string | null;
  proposed_customer: ProposedNewCustomer | null;
  target_entry_id: number | null;
  total_paise: number;
  total_inr: number;
  status: 'open' | 'committed' | 'expired' | 'cancelled' | 'superseded';
  summary_ta: string;
  summary_en: string;
  notes: string;
  expires_at: string;
  created_at: string;
}

export type VoiceCapabilityStatus = 'ready' | 'key not set' | 'model unavailable' | 'timeout';

export interface VoiceModelHealthEntry {
  model: string;
  status: VoiceCapabilityStatus;
  detail?: string;
  supports_audio?: boolean;
  supports_tools?: boolean;
}

export interface VoiceHealthReport {
  checked_at: string;
  key_set?: boolean;
  fallback_active?: boolean;
  parse: VoiceModelHealthEntry;
  transcribe: VoiceModelHealthEntry;
  live: VoiceModelHealthEntry;
}

export type ParsedIntent =
  | 'general_sale'
  | 'khata_credit'
  | 'khata_repayment'
  | 'balance_query'
  | 'whatsapp_reminder'
  | 'add_customer'
  | 'undo';

export interface ParsedActionDraft {
  intent: ParsedIntent;
  customer_name?: string | null;
  customer_name_ta?: string | null;
  customer_area_hint?: string | null;
  is_new_customer?: boolean;
  items: LedgerItem[];
  amount_inr?: number | null;
  amount_paise?: number | null;
  bill_total_inr?: number | null;
  bill_total_paise?: number | null;
  conflicting_amount?: boolean;
  conflict_details?: string | null;
  payment_mode?: PaymentMode | null;
  ambiguous_khata_type?: boolean;
  clarification_question?: string | null;
  confidence: number;
  raw_clause: string;
  spoken_aliases?: string[];
  detected_language?: 'ta' | 'tanglish' | 'en' | 'hi' | 'mixed';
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
  balance_paise?: number;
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
  proposed_customer?: ProposedNewCustomer | null;
  current_balance_inr?: number | null;
  current_balance_paise?: number | null;
  items: LedgerItem[];
  amount_inr?: number | null;
  amount_paise?: number | null;
  bill_total_inr?: number | null;
  bill_total_paise?: number | null;
  payment_mode?: PaymentMode | null;
  confidence: number;
  low_confidence: boolean;
  requires_confirmation: boolean;
  summary_en: string;
  summary_ta: string;
  target_entry_id?: number;
  read_only_result?: {
    balance_inr?: number;
    balance_paise?: number;
    message_ta: string;
    message_en: string;
    whatsapp_url?: string | null;
  };
}

export interface PendingUnresolvedCatalogItem {
  spoken_phrase: string;
  qty: number;
  unit: string;
  amount_inr?: number;
  amount_paise?: number;
  explicit_price?: boolean;
  unit_assumed?: boolean;
  missing_quantity?: boolean;
  needs_quantity_check?: boolean;
}

export interface CatalogSuggestionInfo {
  catalog_item_id: number;
  name_en: string;
  name_ta: string;
  unit: string;
  default_price_inr: number | null;
  default_price_paise?: number | null;
  matched_alias: string;
  score: number;
}

export interface PendingClarification {
  action_index: number;
  reason:
    | 'disambiguate_customer'
    | 'missing_customer'
    | 'confirm_new_customer'
    | 'confirm_catalog_suggestion'
    | 'confirm_new_catalog_item'
    | 'disambiguate_line_replacement'
    | 'missing_amount'
    | 'missing_price'
    | 'conflicting_amount'
    | 'missing_payment_mode'
    | 'missing_credit_or_repayment'
    | 'repayment_exceeds_due'
    | 'missing_quantity'
    | 'check_quantity'
    | 'gemini_clarification';
  draft: ParsedActionDraft;
  remaining_drafts: ParsedActionDraft[];
  resolved_actions: ResolvedAction[];
  candidates?: CustomerCandidate[];
  target_item?: string | null;
  target_line_id?: string | null;
  replacement_target_query?: string | null;
  replacement_explicit_qty?: number | null;
  replacement_explicit_unit?: string | null;
  line_candidates?: Array<{
    id: string;
    item: string;
    tamil_label?: string;
    qty: number;
    unit: string;
  }>;
  unresolved_item?: PendingUnresolvedCatalogItem;
  remaining_unresolved_items?: PendingUnresolvedCatalogItem[];
  catalog_suggestion?: CatalogSuggestionInfo | null;
  catalog_candidates?: Array<{
    id: number;
    name_en: string;
    name_ta: string;
    unit: string;
    default_price_inr: number | null;
    default_price_paise?: number | null;
    score: number;
  }>;
  question_en: string;
  question_ta: string;
  quick_replies: QuickReplyOption[];
}

export interface VoiceParsedItem {
  canonical_item: string;
  spoken_alias: string;
  quantity: number;
  unit: string;
  explicit_price_inr?: number | null;
  unit_assumed?: boolean;
  needs_quantity_check?: boolean;
  display_qty?: string;
}

export interface VoiceParsedCancellation {
  canonical_item: string;
  cancel_all: boolean;
  quantity_to_remove: number | null;
  unit?: string | null;
}

export type VoiceParsePaymentType = 'cash' | 'upi' | 'credit' | null;
export type VoiceParseIntent = 'sale' | 'khata_payment' | 'balance_query' | 'add_customer';

export interface StrictVoiceParseJson {
  transcript?: string | null;
  customer_name: string | null;
  is_new_customer: boolean;
  items: VoiceParsedItem[];
  cancellations: VoiceParsedCancellation[];
  payment_type: VoiceParsePaymentType;
  intent: VoiceParseIntent;
  bill_total_inr?: number | null;
  clarification_question: string | null;
  confidence: number;
}

export interface ShopPriceListContextItem {
  canonical: string;
  tamil: string;
  unit: string;
  price_inr: number;
  price_paise?: number;
  pack_size_milli?: number | null;
  aliases?: string[];
}

export interface ShopParseContext {
  priceListItems: ShopPriceListContextItem[];
  customerNames: Array<{ name: string; name_ta: string; area: string }>;
}
