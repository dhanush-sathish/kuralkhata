export type LedgerType = 'general' | 'khata';
export type EntryType = 'sale' | 'credit' | 'repayment' | 'reversal';
export type PaymentMode = 'cash' | 'upi' | 'credit';

export type FlowStage =
  | 'idle'
  | 'listening'
  | 'processing'
  | 'review'
  | 'saving'
  | 'pending_unknown'
  | 'saved';

export type VoiceCapabilityStatus =
  | 'ready'
  | 'key not set'
  | 'model unavailable'
  | 'timeout';

export interface VoiceModelCheck {
  model: string;
  status: VoiceCapabilityStatus;
  detail: string;
}

export interface VoiceHealthReport {
  parse: VoiceModelCheck;
  transcribe: VoiceModelCheck;
  live: VoiceModelCheck;
  checked_at: string;
  fallback_active: boolean;
}

export interface LedgerItem {
  item: string;
  qty: number;
  unit: string;
  qty_milli?: number;
  display_qty?: string;
  catalog_item_id?: number;
  unit_price_paise?: number;
  amount_paise?: number;
  amount_inr?: number;
  explicit_price?: boolean;
  price_unknown?: boolean;
  price_reason?: 'unknown_item' | 'unit_mismatch';
  unit_assumed?: boolean;
  missing_quantity?: boolean;
  needs_quantity_check?: boolean;
  quantity_confirmed?: boolean;
  sanity_warning?: string;
}

export interface ProposedNewCustomer {
  name_en: string;
  name_ta: string;
  area: string;
  phone?: string;
  is_new: true;
}

export interface ApiMeta {
  shop_id?: string;
  shop_code?: string;
  shop_name: string;
  timezone: string;
  db_provider: 'local' | 'supabase' | 'demo';
  storage_mode?: 'postgres' | 'volatile_demo' | 'postgres_unavailable';
  is_demo_storage?: boolean;
  writes_blocked?: boolean;
  db_error?: string | null;
  auth_required?: boolean;
  public_shop_mode?: boolean;
  is_production?: boolean;
  gemini_configured: boolean;
  gemini_model: string | null;
  gemini_transcribe_model?: string | null;
  gemini_live_model?: string | null;
  seed_demo_data: boolean;
  enable_demo_reset: boolean;
}

export interface DashboardSummary {
  today_total_sales_inr: number;
  today_total_sales_paise?: number;
  today_cash_inr: number;
  today_cash_paise?: number;
  today_upi_inr: number;
  today_upi_paise?: number;
  today_credit_given_inr: number;
  today_credit_given_paise?: number;
  today_repayments_inr: number;
  today_repayments_paise?: number;
  today_repayments_cash_inr?: number;
  today_repayments_upi_inr?: number;
  today_cash_in_hand_inr?: number;
  total_pending_credit_inr: number;
  total_pending_credit_paise?: number;
  total_outstanding_inr?: number;
  date_ist?: string;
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
  balance_paise?: number;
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
  amount_paise?: number;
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
  balance_paise?: number;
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
  proposed_customer?: ProposedNewCustomer | null;
  current_balance_paise?: number | null;
  current_balance_inr?: number | null;
  items: LedgerItem[];
  amount_paise?: number | null;
  amount_inr?: number | null;
  bill_total_paise?: number | null;
  bill_total_inr?: number | null;
  payment_mode?: PaymentMode | null;
  confidence: number;
  low_confidence: boolean;
  requires_confirmation: boolean;
  summary_en: string;
  summary_ta: string;
  target_entry_id?: number;
  read_only_result?: {
    balance_paise?: number;
    balance_inr?: number;
    message_ta: string;
    message_en: string;
    whatsapp_url?: string | null;
  };
}

export interface ConfirmationDraftRecord {
  id: string;
  shop_id: string;
  version: number;
  operation_id: string;
  intent: 'general_sale' | 'khata_credit' | 'khata_repayment' | 'add_customer' | 'reversal';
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
  status: 'open' | 'committed' | 'cancelled' | 'expired';
  summary_ta: string;
  summary_en: string;
  notes: string;
  expires_at: string;
  created_at: string;
}

export interface CommitDraftResult {
  ok?: boolean;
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

export interface DraftQuoteResult {
  items: LedgerItem[];
  total_paise: number;
  total_inr: number;
  has_blockers: boolean;
  blockers: string[];
}

export interface PendingOperationRecord {
  draft_id: string;
  version: number;
  operation_id: string;
  summary_ta: string;
  summary_en: string;
  total_paise: number;
  created_at: string;
}

export interface PendingDraftPreview {
  intent?: ParsedIntent;
  customer_name?: string | null;
  customer_area_hint?: string | null;
  is_new_customer?: boolean;
  proposed_customer?: ProposedNewCustomer | null;
  items?: LedgerItem[];
  amount_paise?: number | null;
  amount_inr?: number | null;
  bill_total_paise?: number | null;
  bill_total_inr?: number | null;
  conflicting_amount?: boolean;
  conflict_details?: string | null;
  payment_mode?: PaymentMode | null;
}

export interface CatalogAliasRecord {
  id: number;
  item_id: number;
  alias: string;
  source: 'seed' | 'learned';
  created_at: string;
}

export interface CatalogItemRecord {
  id: number;
  shop_id?: string;
  name_ta: string;
  name_en: string;
  unit: string;
  default_price_inr: number | null;
  default_price_paise?: number | null;
  pack_size_milli?: number | null;
  created_at?: string;
  updated_at?: string;
  aliases: CatalogAliasRecord[];
}

export interface CatalogSuggestionInfo {
  catalog_item_id: number;
  name_en: string;
  name_ta: string;
  unit: string;
  default_price_inr: number | null;
  default_price_paise?: number | null;
  matched_alias?: string;
  score: number;
}

export interface PendingUnresolvedCatalogItem {
  spoken_phrase: string;
  qty: number;
  unit: string;
  amount_inr?: number;
  explicit_price?: boolean;
}

export interface PendingClarification {
  action_index: number;
  reason: string;
  draft: PendingDraftPreview;
  remaining_drafts: unknown[];
  resolved_actions: ResolvedAction[];
  candidates?: CustomerCandidate[];
  target_item?: string | null;
  target_line_id?: string | null;
  replacement_target_query?: string | null;
  replacement_explicit_qty?: number | null;
  replacement_explicit_unit?: string | null;
  line_candidates?: Array<{
    line_id: string;
    item: string;
    tamil_label: string;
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
  qty_milli?: number;
  display_qty?: string;
  catalog_item_id?: number;
  unit_price_paise?: number;
  amount_paise?: number;
  explicit_price_inr?: number | null;
  price_unknown?: boolean;
  price_reason?: 'unknown_item' | 'unit_mismatch';
  unit_assumed?: boolean;
  needs_quantity_check?: boolean;
  sanity_warning?: string;
}

export interface VoiceParsedCancellation {
  canonical_item: string;
  cancel_all: boolean;
  quantity_to_remove: number | null;
  unit?: string | null;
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
  bill_total_inr?: number | null;
  clarification_question: string | null;
  confidence: number;
  parser_mode: 'gemini' | 'rules';
  notice: string | null;
}

export interface ParseReplacementPayload {
  target_line_id: string;
  item: {
    line_id?: string | null;
    canonical_item: string;
    name_ta?: string;
    spoken_alias?: string | null;
    quantity: number;
    unit: string;
    qty_milli?: number;
    display_qty?: string;
    catalog_item_id?: number | null;
    price_unknown?: boolean;
    price_reason?: 'unknown_item' | 'unit_mismatch';
    unit_price_paise?: number;
    amount_paise?: number;
    estimated_unit_price_inr?: number;
    estimated_line_total_inr?: number;
  };
}

export interface ParseResponse {
  status:
    | 'needs_repeat'
    | 'needs_clarification'
    | 'ready'
    | 'completed_readonly'
    | 'replace_item'
    | 'cancelled';
  parser_mode: 'gemini' | 'rules';
  notice: string | null;
  transcript?: string | null;
  message_ta: string;
  message_en: string;
  actions: ResolvedAction[];
  cancellations?: VoiceParsedCancellation[];
  replacement?: ParseReplacementPayload | null;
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
    balance_paise?: number | null;
    balance_inr?: number | null;
    entry?: ({ id?: number; amount_inr?: number; amount_paise?: number } & Record<string, unknown>) | null;
    customer?: CustomerWithBalance | Record<string, unknown>;
    error?: string;
  }>;
}

export interface WhatsAppReminderResponse {
  customer_id: number;
  name: string;
  name_ta: string;
  area: string;
  balance_paise?: number;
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

export type PriceListMap = Record<
  string,
  { unitPrice: number; unitPricePaise?: number; unit: string; tamil: string; catalogItemId?: number }
>;

export interface LiveBillRow {
  id: string;
  item: string;
  tamilLabel: string;
  spokenAlias?: string | null;
  qty: number;
  unit: string;
  qtyMilli?: number;
  displayQty?: string;
  catalogItemId?: number | null;
  unitPrice: number;
  unitPricePaise?: number;
  lineTotal: number;
  lineTotalPaise?: number;
  explicitPrice?: boolean;
  priceUnknown?: boolean;
  priceReason?: 'unknown_item' | 'unit_mismatch';
  unitAssumed?: boolean;
  needsQuantityCheck?: boolean;
  quantityConfirmed?: boolean;
  sanityWarning?: string;
  pendingKey?: string | null;
  pendingClarification?: boolean;
  quotePending?: boolean;
  quoteError?: string | null;
}

export type ConversationState = 'idle' | 'listening' | 'thinking' | 'speaking';

export interface TapeWordToken {
  id: string;
  text: string;
  isFinal: boolean;
  detached?: boolean;
}
