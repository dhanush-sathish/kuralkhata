import {
  AlertCircle,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Home,
  Lock,
  MessageCircle,
  Mic,
  MicOff,
  Play,
  Receipt,
  RefreshCw,
  RotateCcw,
  Send,
  Settings,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { ApiHttpError, api, getAuthToken, setAuthToken } from './api/client';
import { ClarificationCard } from './components/ClarificationCard';
import { ConfirmSheet, formatPaiseDisplay } from './components/ConfirmSheet';
import { KhataTab } from './components/KhataTab';
import { LiveBillLedger } from './components/LiveBillLedger';
import { SalesTab } from './components/SalesTab';
import { SettingsPanel } from './components/SettingsPanel';
import {
  calculateRowPrice,
  DEFAULT_LEXICON,
  getTamilItemLabel,
  loadStoredLexicon,
  loadStoredPriceList,
  normalizeTranscriptWithLexicon,
  resolvePriceEntry,
  saveStoredLexicon,
  saveStoredPriceList,
  SETTINGS_STORAGE_KEY,
} from './data/defaultLexicon';
import {
  type LiveTalkActionPayload,
  type LiveUiStatePayload,
  useLiveTalk,
} from './hooks/useLiveTalk';
import { type SpeechLang, useLiveVoiceConversation } from './hooks/useSpeech';
import type {
  ApiMeta,
  AudioCapturePayload,
  CatalogItemRecord,
  CommitDraftResult,
  ConfirmationDraftRecord,
  CustomerWithBalance,
  DashboardSummary,
  ExecuteResponse,
  FlowStage,
  LedgerEntryRecord,
  LedgerItem,
  LiveBillRow,
  PaymentMode,
  PendingClarification,
  PendingOperationRecord,
  PriceListMap,
  ProposedNewCustomer,
  ResolvedAction,
  TamilShopLexicon,
  VoiceHealthReport,
  VoiceParsedCancellation,
} from './types';
import {
  createLiveVoiceCoordinator,
  getTamilFlowStatus,
  hasLatinLetters,
  LIVE_TAMIL_MESSAGES,
  type LiveInputTranscriptEvent,
  type SplitPaymentReviewDetails,
} from './utils/liveVoiceController';
import {
  applyAddItemsToBill,
  applyCorrelatedServerQuote,
  applyProductLearnedToBill,
  applyProposeNewProductToBill,
  applyReplaceBillItemToBill,
  clearBillDraftState,
  createInitialBillDraftState,
  markRowsQuoteFailed,
  removeBillDraftRow,
  setBillDraftRows,
  type BillDraftState,
  type QuoteRowSnapshot,
} from './utils/billDraftState';
import {
  createVoiceEngineGuard,
  getBillingMicLabel,
  type BillingMicEngine,
  type BillingMicVisualState,
} from './utils/voiceEngineGuard';

declare global {
  interface Window {
    kuralkhataSay?: (text: string) => Promise<void>;
    kuralkhataTestLiveAction?: (payload: LiveTalkActionPayload) => void;
    kuralkhataTestLiveTranscript?: (
      text: string,
      opts?: {
        isFinal?: boolean;
        endpointReliable?: boolean;
        utteranceId?: string;
        sessionId?: number;
      }
    ) => void;
    kuralkhataTestLiveUnavailable?: (message?: string) => void;
  }
}

type TabKey = 'home' | 'sales' | 'khata' | 'settings';

const DEMO_FIXTURE_SENTENCE =
  'அண்ணா, எனக்கு பத்து kilo சர்க்கரை, அஞ்சு kilo பருப்பு, ரெண்டு kilo தக்காளி';

const DEMO_FOUR_ITEM_SENTENCE =
  'அஞ்சு கிலோ பருப்பு, ஆ... பத்து கிலோ அரிசி, மூணு கிலோ வெங்காயம், ஒன்றரை கிலோ தக்காளி';

function draftStorageKey(shopId: string): string {
  return `kuralkhata.draft.v2:${shopId || 'default'}`;
}

function pendingOpStorageKey(shopId: string): string {
  return `kuralkhata.pendingOp.v2:${shopId || 'default'}`;
}

function generateKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `kk-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function loadUserSettings(): { lang: SpeechLang; voiceEnabled: boolean } {
  try {
    const raw = window.localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { lang?: SpeechLang; voiceEnabled?: boolean };
      return {
        // Helper speech is always Tamil-only (ta-IN)
        lang: 'ta-IN',
        voiceEnabled: parsed.voiceEnabled !== false,
      };
    }
  } catch {
    // ignore
  }
  return { lang: 'ta-IN', voiceEnabled: true };
}

function saveUserSettings(settings: { lang: SpeechLang; voiceEnabled: boolean }): void {
  try {
    window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // ignore
  }
}

function isVoiceYes(text: string): boolean {
  const norm = text.trim().toLowerCase();
  return /^(சரி|ஆமா|ஆமாம்|சேர்த்துக்கோ|சேமி|ஓகே|aama|aamaa|seri|serthuko|yes|ok|okay|confirm|save)$/i.test(
    norm
  );
}

function isVoiceNo(text: string): boolean {
  const norm = text.trim().toLowerCase();
  return /^(வேண்டாம்|இல்ல|இல்லை|ரத்து|vendam|illa|illai|no|cancel|discard)$/i.test(norm);
}

function convertToBaseQty(qty: number, unit: string): { baseQty: number; family: string } | null {
  const u = unit.trim().toLowerCase();
  if (u === 'kg' || u === 'kilo' || u === 'kilogram') return { baseQty: qty * 1000, family: 'mass' };
  if (u === 'g' || u === 'gm' || u === 'gram' || u === 'grams') return { baseQty: qty, family: 'mass' };
  if (u === 'litre' || u === 'liter' || u === 'l') return { baseQty: qty * 1000, family: 'volume' };
  if (u === 'ml' || u === 'millilitre') return { baseQty: qty, family: 'volume' };
  return { baseQty: qty, family: u || 'unit' };
}

function fromBaseQty(baseQty: number, unit: string): number {
  const u = unit.trim().toLowerCase();
  if (u === 'kg' || u === 'kilo' || u === 'kilogram' || u === 'litre' || u === 'liter' || u === 'l') {
    return Math.round((baseQty / 1000) * 1000) / 1000;
  }
  return Math.round(baseQty * 1000) / 1000;
}

function applyCancellationsToBillRows(
  rows: LiveBillRow[],
  cancellations: VoiceParsedCancellation[],
  priceList: PriceListMap,
  lexicon: TamilShopLexicon
): LiveBillRow[] {
  if (!cancellations || cancellations.length === 0 || rows.length === 0) return rows;
  const next = rows.map((r) => ({ ...r }));

  for (const cancel of cancellations) {
    const targetCanonical = resolvePriceEntry(cancel.canonical_item, priceList, lexicon).canonical.toLowerCase();
    if (cancel.cancel_all || !cancel.quantity_to_remove) {
      for (let i = next.length - 1; i >= 0; i--) {
        const rowCanonical = resolvePriceEntry(next[i].item, priceList, lexicon).canonical.toLowerCase();
        if (rowCanonical === targetCanonical || next[i].item.toLowerCase() === cancel.canonical_item.toLowerCase()) {
          next.splice(i, 1);
        }
      }
      continue;
    }

    const cancelUnit = cancel.unit || '';
    let remainingBase: number | null = null;
    let cancelFamily: string | null = null;
    if (cancelUnit) {
      const conv = convertToBaseQty(cancel.quantity_to_remove, cancelUnit);
      if (conv) {
        remainingBase = conv.baseQty;
        cancelFamily = conv.family;
      }
    }
    let remainingRaw = cancel.quantity_to_remove;

    for (let i = next.length - 1; i >= 0; i--) {
      if (remainingBase !== null && remainingBase <= 1e-6) break;
      if (remainingBase === null && remainingRaw <= 1e-6) break;

      const rowCanonical = resolvePriceEntry(next[i].item, priceList, lexicon).canonical.toLowerCase();
      if (rowCanonical !== targetCanonical && next[i].item.toLowerCase() !== cancel.canonical_item.toLowerCase()) {
        continue;
      }

      const rowConv = convertToBaseQty(next[i].qty, next[i].unit);
      if (remainingBase !== null && cancelFamily && rowConv && rowConv.family === cancelFamily) {
        if (rowConv.baseQty <= remainingBase + 1e-6) {
          remainingBase -= rowConv.baseQty;
          next.splice(i, 1);
        } else {
          const updatedQty = fromBaseQty(rowConv.baseQty - remainingBase, next[i].unit);
          const priced = calculateRowPrice(next[i].item, updatedQty, next[i].unit, priceList, lexicon);
          next[i] = {
            ...next[i],
            qty: updatedQty,
            displayQty: undefined,
            unitPrice: priced.unitPrice,
            unitPricePaise: Math.round(priced.unitPrice * 100),
            lineTotal: priced.lineTotal,
            lineTotalPaise: Math.round(priced.lineTotal * 100),
            priceUnknown: priced.priceUnknown,
            priceReason: priced.priceReason,
            explicitPrice: false,
          };
          remainingBase = 0;
        }
      } else if (next[i].qty <= remainingRaw + 1e-6) {
        remainingRaw -= next[i].qty;
        next.splice(i, 1);
      } else {
        const updatedQty = Math.round((next[i].qty - remainingRaw) * 1000) / 1000;
        const priced = calculateRowPrice(next[i].item, updatedQty, next[i].unit, priceList, lexicon);
        next[i] = {
          ...next[i],
          qty: updatedQty,
          displayQty: undefined,
          unitPrice: priced.unitPrice,
          unitPricePaise: Math.round(priced.unitPrice * 100),
          lineTotal: priced.lineTotal,
          lineTotalPaise: Math.round(priced.lineTotal * 100),
          priceUnknown: priced.priceUnknown,
          priceReason: priced.priceReason,
          explicitPrice: false,
        };
        remainingRaw = 0;
      }
    }
  }
  return next;
}

function ledgerItemsToQuotePayload(rows: LiveBillRow[]) {
  return rows.map((r) => ({
    item: r.item,
    qty: r.qty,
    unit: r.unit,
    ...(typeof r.catalogItemId === 'number' ? { catalog_item_id: r.catalogItemId } : {}),
    ...(r.explicitPrice && typeof r.lineTotalPaise === 'number' && r.lineTotalPaise > 0
      ? { explicit_price: true, explicit_price_paise: r.lineTotalPaise }
      : r.explicitPrice && r.lineTotal > 0
        ? { explicit_price: true, explicit_price_inr: r.lineTotal }
        : {}),
    ...(r.unitAssumed ? { unit_assumed: true } : {}),
    ...(r.quantityConfirmed ? { quantity_confirmed: true } : {}),
  }));
}

function flowStageBadge(stage: FlowStage): { label: string; tone: string } {
  switch (stage) {
    case 'listening':
      return {
        label: getTamilFlowStatus('listening'),
        tone: 'bg-[#FEF3C7] text-[#92400E] border-[#D99B00]',
      };
    case 'processing':
      return {
        label: getTamilFlowStatus('understanding'),
        tone: 'bg-[#E0F2FE] text-[#075985] border-[#38BDF8]',
      };
    case 'review':
      return {
        label: getTamilFlowStatus('review'),
        tone: 'bg-[#FEF9E7] text-[#92400E] border-[#D99B00]',
      };
    case 'saving':
      return {
        label: getTamilFlowStatus('saving'),
        tone: 'bg-[#DBEAFE] text-[#1E40AF] border-[#60A5FA]',
      };
    case 'pending_unknown':
      return {
        label: getTamilFlowStatus('pending_unknown'),
        tone: 'bg-[#FEE2E2] text-[#991B1B] border-[#FCA5A5]',
      };
    case 'saved':
      return {
        label: getTamilFlowStatus('saved'),
        tone: 'bg-[#DCFCE7] text-[#166534] border-[#86EFAC]',
      };
    default:
      return {
        label: getTamilFlowStatus('idle'),
        tone: 'bg-[#FAF5E6] text-[#574C3F] border-[#C7B797]',
      };
  }
}

export function App() {
  const initialSettings = loadUserSettings();
  const [activeTab, setActiveTab] = useState<TabKey>('home');
  const [lang, setLang] = useState<SpeechLang>(initialSettings.lang);
  const [voiceEnabled, setVoiceEnabled] = useState<boolean>(initialSettings.voiceEnabled);

  const [lexicon, setLexicon] = useState<TamilShopLexicon>(() => loadStoredLexicon());
  const [priceList, setPriceList] = useState<PriceListMap>(() =>
    loadStoredPriceList(loadStoredLexicon())
  );
  const [catalogItems, setCatalogItems] = useState<CatalogItemRecord[]>([]);

  const [meta, setMeta] = useState<ApiMeta | null>(null);
  const [voiceHealth, setVoiceHealth] = useState<VoiceHealthReport | null>(null);
  const [dashboard, setDashboard] = useState<DashboardSummary | null>(null);
  const [customers, setCustomers] = useState<CustomerWithBalance[]>([]);
  const [entries, setEntries] = useState<LedgerEntryRecord[]>([]);
  const [salesFilter, setSalesFilter] = useState<'all' | 'cash' | 'upi'>('all');
  const [, setLastParserMode] = useState<'gemini' | 'rules' | null>(null);
  const [basicModeNotice, setBasicModeNotice] = useState<string | null>(null);

  const [loadingData, setLoadingData] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [authLocked, setAuthLocked] = useState(false);
  const [shopCodeInput, setShopCodeInput] = useState('');
  const [passcodeInput, setPasscodeInput] = useState('');
  const [passcodeError, setPasscodeError] = useState<string | null>(null);
  const [unlockingAuth, setUnlockingAuth] = useState(false);
  const [inputText, setInputText] = useState('');
  const [parsing, setParsing] = useState(false);
  const [utteranceStatus, setUtteranceStatus] = useState<{
    phase: 'parsing' | 'added' | 'clarify' | 'error';
    heard: string;
    detail: string;
    parserMode?: 'gemini' | 'rules';
    retryPayload?: { text: string; confidence?: number; audio?: AudioCapturePayload };
  } | null>(null);

  // Primary Live Voice mode (one-tap on/off) + single-mic guard + typing backup
  const [liveTalkEnabled, setLiveTalkEnabled] = useState(false);
  const [liveTalkNotice, setLiveTalkNotice] = useState<string | null>(null);
  const [manualEntryOpen, setManualEntryOpen] = useState(false);
  const [liveHelperText, setLiveHelperText] = useState<string>('');
  const [awaitingPaymentMethod, setAwaitingPaymentMethod] = useState(false);
  const [offerCreditOnPayment, setOfferCreditOnPayment] = useState(false);
  const voiceEngineGuardRef = useRef(createVoiceEngineGuard());
  const activeMicGenerationRef = useRef<number>(0);
  const [micEngine, setMicEngine] = useState<BillingMicEngine>('none');
  const [micVisualState, setMicVisualState] = useState<BillingMicVisualState>('ready');
  const [micFallbackReady, setMicFallbackReady] = useState(false);

  const syncMicGuardState = useCallback(() => {
    const snap = voiceEngineGuardRef.current.getState();
    setMicEngine(snap.activeEngine);
    setMicVisualState(snap.visualState);
    setMicFallbackReady(snap.fallbackActive);
  }, []);

  // Assistant short spoken/displayed reply (<15 words)
  const [assistantReply, setAssistantReply] = useState<{
    ta: string;
    en: string;
    whatsappUrl?: string | null;
  } | null>(null);
  const replyTimerRef = useRef<number | null>(null);
  const liveHelperTurnDoneRef = useRef<boolean>(false);
  const approvalUnclearCountRef = useRef<number>(0);
  const approvedDraftKeyRef = useRef<string | null>(null);
  const awaitingPaymentMethodRef = useRef<boolean>(false);
  const offerCreditOnPaymentRef = useRef<boolean>(false);
  awaitingPaymentMethodRef.current = awaitingPaymentMethod;
  offerCreditOnPaymentRef.current = offerCreditOnPayment;

  // Live Bill draft built incrementally as the user speaks (ref-backed synchronous state)
  const billDraftStateRef = useRef<BillDraftState>(createInitialBillDraftState());
  const [liveBillRows, setLiveBillRows] = useState<LiveBillRow[]>([]);
  const [liveBillPaymentMode, setLiveBillPaymentMode] = useState<PaymentMode>('cash');
  const [liveBillCustomerId, setLiveBillCustomerId] = useState<number | null>(null);
  const [proposedCustomer, setProposedCustomer] = useState<ProposedNewCustomer | null>(null);
  const [liveBillTotalOverride, setLiveBillTotalOverride] = useState<number | null>(null);
  const [savingBill, setSavingBill] = useState(false);

  // Clarification & Server-Backed Confirmation Draft states
  const [pendingClarification, setPendingClarification] = useState<PendingClarification | null>(
    null
  );
  const [activeDraft, setActiveDraft] = useState<ConfirmationDraftRecord | null>(null);
  const [confirmActions, setConfirmActions] = useState<ResolvedAction[]>([]);
  const [confirmActionResults, setConfirmActionResults] = useState<
    ExecuteResponse['results'] | null
  >(null);
  const [submittingConfirm, setSubmittingConfirm] = useState(false);
  const [commitStatus, setCommitStatus] = useState<'review' | 'saving' | 'pending_unknown' | 'saved'>(
    'review'
  );
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [recoveredPendingOp, setRecoveredPendingOp] = useState<PendingOperationRecord | null>(null);

  // Refs
  const preClarificationRowsRef = useRef<LiveBillRow[]>([]);
  const submitLockRef = useRef<boolean>(false);
  const parseAbortRef = useRef<AbortController | null>(null);
  const restoredShopIdRef = useRef<string | null>(null);

  const customersRef = useRef(customers);
  const lexiconRef = useRef(lexicon);
  const priceListRef = useRef(priceList);
  const catalogItemsRef = useRef(catalogItems);
  const liveBillRowsRef = useRef(liveBillRows);
  const liveBillPaymentModeRef = useRef(liveBillPaymentMode);
  const liveBillCustomerIdRef = useRef(liveBillCustomerId);
  const proposedCustomerRef = useRef(proposedCustomer);
  const liveBillTotalOverrideRef = useRef(liveBillTotalOverride);
  const activeDraftRef = useRef(activeDraft);
  const confirmActionsRef = useRef(confirmActions);
  const metaRef = useRef(meta);

  customersRef.current = customers;
  lexiconRef.current = lexicon;
  priceListRef.current = priceList;
  catalogItemsRef.current = catalogItems;
  liveBillRowsRef.current = billDraftStateRef.current.rows;
  liveBillPaymentModeRef.current = liveBillPaymentMode;
  liveBillCustomerIdRef.current = liveBillCustomerId;
  proposedCustomerRef.current = proposedCustomer;
  liveBillTotalOverrideRef.current = liveBillTotalOverride;
  activeDraftRef.current = activeDraft;
  confirmActionsRef.current = confirmActions;
  metaRef.current = meta;

  const commitBillDraftState = useCallback(
    (updater: (prev: BillDraftState) => BillDraftState): BillDraftState => {
      const next = updater(billDraftStateRef.current);
      billDraftStateRef.current = next;
      liveBillRowsRef.current = next.rows;
      setLiveBillRows(next.rows);
      return next;
    },
    []
  );

  // Saved green toast strictly bound to committed entryId (ONLY shown after server commit)
  const [savedToast, setSavedToast] = useState<{
    detail: string;
    canUndo: boolean;
    entryId: number | null;
  } | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const [resettingDemo, setResettingDemo] = useState(false);

  const currentShopId = meta?.shop_id || 'sri-murugan-maligai';

  const isDemoMode =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('demo') === '1';

  const clearPendingOpStorage = useCallback((shopId: string) => {
    try {
      window.localStorage.removeItem(pendingOpStorageKey(shopId));
    } catch {
      // ignore
    }
  }, []);

  const clearDraftStorage = useCallback((shopId: string) => {
    try {
      window.localStorage.removeItem(draftStorageKey(shopId));
    } catch {
      // ignore
    }
  }, []);

  const liveVoiceCoordinatorRef = useRef(createLiveVoiceCoordinator());
  const liveTalkControlRef = useRef<{
    invalidatePendingUtterance: () => void;
    getActiveSessionId: () => number | null;
    getCurrentUtteranceId: () => string | null;
  } | null>(null);
  const testTranscriptSeqRef = useRef(0);
  const [splitPaymentReview, setSplitPaymentReview] = useState<SplitPaymentReviewDetails | null>(
    null
  );

  const invalidateDraftConfirmation = useCallback(() => {
    const existing = activeDraftRef.current;
    if (existing && existing.status === 'open') {
      void api.cancelDraft(existing.id).catch(() => {});
    }
    approvedDraftKeyRef.current = null;
    approvalUnclearCountRef.current = 0;
    liveVoiceCoordinatorRef.current.invalidatePendingSpeech();
    liveTalkControlRef.current?.invalidatePendingUtterance();
    setSplitPaymentReview(null);
    setActiveDraft(null);
    setConfirmActions([]);
    setConfirmError(null);
    setConfirmActionResults(null);
    setCommitStatus('review');
  }, []);

  const resetLiveBillDraft = useCallback(() => {
    preClarificationRowsRef.current = [];
    commitBillDraftState(() => clearBillDraftState());
    setLiveBillPaymentMode('cash');
    setLiveBillCustomerId(null);
    setProposedCustomer(null);
    setLiveBillTotalOverride(null);
    setSplitPaymentReview(null);
    clearDraftStorage(metaRef.current?.shop_id || 'sri-murugan-maligai');
    invalidateDraftConfirmation();
  }, [clearDraftStorage, commitBillDraftState, invalidateDraftConfirmation]);

  const showAssistantReply = useCallback(
    (
      reply: { ta: string; en: string; whatsappUrl?: string | null } | null,
      autoDismissMs?: number
    ) => {
      if (replyTimerRef.current !== null) {
        window.clearTimeout(replyTimerRef.current);
        replyTimerRef.current = null;
      }
      setAssistantReply(reply);
      if (reply && autoDismissMs && autoDismissMs > 0) {
        replyTimerRef.current = window.setTimeout(() => {
          setAssistantReply(null);
          replyTimerRef.current = null;
        }, autoDismissMs);
      }
    },
    []
  );

  const showSavedToast = useCallback(
    (detail: string, canUndo = true, entryId: number | null = null) => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      setSavedToast({ detail, canUndo: canUndo && entryId !== null, entryId });
      toastTimerRef.current = window.setTimeout(() => {
        setSavedToast(null);
      }, 6000);
    },
    []
  );

  const mergeCatalogIntoState = useCallback((items: CatalogItemRecord[]) => {
    if (!Array.isArray(items)) return;
    setCatalogItems(items);
    if (items.length === 0) return;

    // Authoritative server catalog drives the in-memory price lookup (no stale ₹50 fallback)
    const nextPriceMap: PriceListMap = {};
    for (const cat of items) {
      const key = cat.name_en.toLowerCase();
      const paise =
        typeof cat.default_price_paise === 'number' && cat.default_price_paise > 0
          ? cat.default_price_paise
          : typeof cat.default_price_inr === 'number' && cat.default_price_inr > 0
            ? Math.round(cat.default_price_inr * 100)
            : 0;
      nextPriceMap[key] = {
        unitPrice: paise > 0 ? paise / 100 : 0,
        unitPricePaise: paise,
        unit: cat.unit || 'unit',
        tamil: cat.name_ta || cat.name_en,
        catalogItemId: cat.id,
      };
    }
    setPriceList(nextPriceMap);

    setLexicon((prev) => {
      const nextItems = prev.items.map((it) => ({ ...it, synonyms: [...it.synonyms] }));
      const byCanon = new Map(nextItems.map((it) => [it.canonical.toLowerCase(), it]));
      let changed = false;

      for (const cat of items) {
        const key = cat.name_en.toLowerCase();
        const aliasStrings = cat.aliases.map((a) => a.alias.trim()).filter(Boolean);
        const existing = byCanon.get(key);
        if (existing) {
          const seen = new Set(existing.synonyms.map((s) => s.toLowerCase()));
          for (const al of aliasStrings) {
            if (!seen.has(al.toLowerCase())) {
              existing.synonyms.push(al);
              seen.add(al.toLowerCase());
              changed = true;
            }
          }
          if (typeof cat.default_price_inr === 'number' && cat.default_price_inr > 0) {
            existing.defaultPriceInr = cat.default_price_inr;
            changed = true;
          }
        } else {
          const added = {
            canonical: cat.name_en,
            tamil: cat.name_ta || cat.name_en,
            defaultUnit: cat.unit || 'unit',
            defaultPriceInr: cat.default_price_inr ?? 0,
            synonyms: Array.from(new Set(aliasStrings)),
          };
          nextItems.push(added);
          byCanon.set(key, added);
          changed = true;
        }
      }
      return changed ? { ...prev, items: nextItems } : prev;
    });
  }, []);

  const refreshVoiceHealth = useCallback(async (forceRefresh = false) => {
    try {
      const report = await api.getVoiceHealth(forceRefresh);
      setVoiceHealth(report);
    } catch {
      // Keep last known voice health
    }
  }, []);

  // Re-quote live bill rows against the authoritative server pricing engine,
  // correlated by billId + row.id so delayed quotes never drop, clobber, or resurrect rows.
  const requoteBillRows = useCallback(
    async (rows: LiveBillRow[]) => {
      if (rows.length === 0) return;
      const requestedBillId = billDraftStateRef.current.billId;
      const snapshots: QuoteRowSnapshot[] = rows.map((r) => ({
        id: r.id,
        item: r.item,
        qty: r.qty,
        unit: r.unit,
        explicitPrice: r.explicitPrice,
      }));
      try {
        const quote = await api.quoteDraft(ledgerItemsToQuotePayload(rows));
        commitBillDraftState((state) =>
          applyCorrelatedServerQuote(state, requestedBillId, snapshots, quote.items)
        );
      } catch {
        commitBillDraftState((state) =>
          markRowsQuoteFailed(
            state,
            requestedBillId,
            snapshots.map((s) => s.id),
            'விலை கணக்கிட முடியவில்லை · Quote retry'
          )
        );
      }
    },
    [commitBillDraftState]
  );

  const loadAll = useCallback(async () => {
    try {
      setLoadError(null);
      const metaData = await api.getMeta();
      setMeta(metaData);

      if (metaData.auth_required && !getAuthToken()) {
        try {
          const sess = await api.getSession();
          if (!sess.authenticated) {
            setAuthLocked(true);
            return;
          }
        } catch (err) {
          if (err instanceof ApiHttpError && err.status === 401) {
            setAuthLocked(true);
            return;
          }
          throw err;
        }
      }

      const [dashData, custData, entryData, catalogData, healthData] = await Promise.all([
        api.getDashboard(),
        api.getCustomers(),
        api.getEntries(undefined, 200),
        api.getCatalog().catch(() => null),
        api.getVoiceHealth(false).catch(() => null),
      ]);
      setAuthLocked(false);
      setDashboard(dashData);
      setCustomers(custData.customers);
      setEntries(entryData.entries);
      if (catalogData?.items) {
        mergeCatalogIntoState(catalogData.items);
      }
      if (healthData) {
        setVoiceHealth(healthData);
      }
    } catch (err) {
      if (err instanceof ApiHttpError && err.status === 401) {
        setAuthToken(null);
        setAuthLocked(true);
        setLoadError(null);
      } else {
        setDashboard(null);
        setLoadError(err instanceof Error ? err.message : 'Unable to connect to shop ledger');
      }
    } finally {
      setLoadingData(false);
    }
  }, [mergeCatalogIntoState]);

  // Restore shop-scoped unsent draft & reconcile any pending operation_id across page reloads
  useEffect(() => {
    if (authLocked || !meta?.shop_id) return;
    if (restoredShopIdRef.current === meta.shop_id) return;
    restoredShopIdRef.current = meta.shop_id;
    const shopId = meta.shop_id;

    // 1. Check for a pending operation whose response was dropped before reload
    try {
      const rawPending = window.localStorage.getItem(pendingOpStorageKey(shopId));
      if (rawPending) {
        const pending = JSON.parse(rawPending) as PendingOperationRecord;
        if (pending && pending.operation_id) {
          void api
            .getOperationStatus(pending.operation_id)
            .then((status) => {
              if (status.found && status.result) {
                clearPendingOpStorage(shopId);
                clearDraftStorage(shopId);
                setRecoveredPendingOp(null);
                showSavedToast(
                  status.result.message_ta || pending.summary_ta || 'Saved',
                  typeof status.result.entry?.id === 'number',
                  status.result.entry?.id ?? null
                );
                void loadAll();
              } else {
                setRecoveredPendingOp(pending);
              }
            })
            .catch(() => {
              setRecoveredPendingOp(pending);
            });
        }
      }
    } catch {
      // ignore corrupted storage
    }

    // 2. Restore unsent live bill draft if cart is currently empty
    try {
      const rawDraft = window.localStorage.getItem(draftStorageKey(shopId));
      if (rawDraft && liveBillRowsRef.current.length === 0) {
        const saved = JSON.parse(rawDraft) as {
          rows?: LiveBillRow[];
          paymentMode?: PaymentMode;
          customerId?: number | null;
          proposedCustomer?: ProposedNewCustomer | null;
        };
        if (Array.isArray(saved.rows) && saved.rows.length > 0) {
          commitBillDraftState((s) => setBillDraftRows(s, saved.rows!));
          if (saved.paymentMode === 'cash' || saved.paymentMode === 'upi' || saved.paymentMode === 'credit') {
            setLiveBillPaymentMode(saved.paymentMode);
          }
          setLiveBillCustomerId(typeof saved.customerId === 'number' ? saved.customerId : null);
          setProposedCustomer(saved.proposedCustomer ?? null);
          void requoteBillRows(saved.rows);
        }
      }
    } catch {
      // ignore
    }
  }, [authLocked, clearDraftStorage, clearPendingOpStorage, commitBillDraftState, loadAll, meta?.shop_id, requoteBillRows, showSavedToast]);

  // Persist unsent live bill draft per shop
  useEffect(() => {
    if (authLocked || !meta?.shop_id) return;
    const key = draftStorageKey(meta.shop_id);
    try {
      if (liveBillRows.length === 0 && !proposedCustomer) {
        window.localStorage.removeItem(key);
      } else {
        window.localStorage.setItem(
          key,
          JSON.stringify({
            rows: liveBillRows,
            paymentMode: liveBillPaymentMode,
            customerId: liveBillCustomerId,
            proposedCustomer,
          })
        );
      }
    } catch {
      // ignore quota errors
    }
  }, [authLocked, liveBillCustomerId, liveBillPaymentMode, liveBillRows, meta?.shop_id, proposedCustomer]);

  const handlePasscodeUnlock = async (e: FormEvent) => {
    e.preventDefault();
    if (!passcodeInput.trim()) return;
    setUnlockingAuth(true);
    setPasscodeError(null);
    try {
      await api.loginShop(shopCodeInput.trim(), passcodeInput.trim());
      setPasscodeInput('');
      setAuthLocked(false);
      restoredShopIdRef.current = null;
      await loadAll();
    } catch (err) {
      setPasscodeError(err instanceof Error ? err.message : 'Invalid shop code or PIN');
    } finally {
      setUnlockingAuth(false);
    }
  };

  const handleSignOut = async () => {
    const shopId = metaRef.current?.shop_id || 'sri-murugan-maligai';
    clearDraftStorage(shopId);
    clearPendingOpStorage(shopId);
    resetLiveBillDraft();
    setRecoveredPendingOp(null);
    setPendingClarification(null);
    restoredShopIdRef.current = null;
    try {
      await api.logoutShop();
    } catch {
      // ignore
    }
    setActiveTab('home');
    await loadAll();
  };

  useEffect(() => {
    void loadAll();
    if (!window.localStorage.getItem('kuralkhata.lexicon.v1')) {
      api
        .getLexicon()
        .then((serverLex) => {
          setLexicon(serverLex);
        })
        .catch(() => {
          // Safe fallback to bundled DEFAULT_LEXICON
        });
    }
    return () => {
      if (replyTimerRef.current !== null) window.clearTimeout(replyTimerRef.current);
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    };
  }, [loadAll]);

  const handleLangChange = (_nextLang: SpeechLang) => {
    // Helper speech is locked to Tamil-only (ta-IN)
    setLang('ta-IN');
    saveUserSettings({ lang: 'ta-IN', voiceEnabled });
  };

  const handleVoiceEnabledChange = (enabled: boolean) => {
    setVoiceEnabled(enabled);
    saveUserSettings({ lang, voiceEnabled: enabled });
  };

  const handlePriceListChange = (next: PriceListMap) => {
    setPriceList(next);
    saveStoredPriceList(next);
  };

  const handleLexiconChange = (next: TamilShopLexicon) => {
    setLexicon(next);
    saveStoredLexicon(next);
  };

  // Convert parsed/server-priced LedgerItem[] into LiveBillRow[] (preserving exact paise & flags)
  const buildBillRowsFromItems = useCallback(
    (items: LedgerItem[]): LiveBillRow[] => {
      const validItems = items.filter((it) => it.item && it.item !== 'groceries' && !it.missing_quantity);
      if (validItems.length === 0) return [];

      return validItems.map((it) => {
        const canonical = resolvePriceEntry(it.item, priceListRef.current, lexiconRef.current).canonical;
        const tamilLabel = getTamilItemLabel(it.item, lexiconRef.current, priceListRef.current);

        if (it.explicit_price && (typeof it.amount_paise === 'number' || typeof it.amount_inr === 'number')) {
          const lineTotalPaise =
            typeof it.amount_paise === 'number' && it.amount_paise > 0
              ? it.amount_paise
              : Math.round((it.amount_inr ?? 0) * 100);
          const unitPricePaise = Math.round(lineTotalPaise / Math.max(0.001, it.qty));
          return {
            id: generateKey(),
            item: canonical,
            tamilLabel,
            qty: it.qty,
            unit: it.unit,
            displayQty: it.display_qty,
            catalogItemId: it.catalog_item_id,
            unitPricePaise,
            unitPrice: unitPricePaise / 100,
            lineTotalPaise,
            lineTotal: lineTotalPaise / 100,
            explicitPrice: true,
            priceUnknown: lineTotalPaise <= 0,
            unitAssumed: Boolean(it.unit_assumed),
            needsQuantityCheck: Boolean(it.needs_quantity_check),
            quantityConfirmed: Boolean(it.quantity_confirmed),
            sanityWarning: it.sanity_warning,
          };
        }

        if (it.price_unknown) {
          return {
            id: generateKey(),
            item: canonical,
            tamilLabel,
            qty: it.qty,
            unit: it.unit,
            displayQty: it.display_qty,
            catalogItemId: it.catalog_item_id,
            unitPrice: 0,
            unitPricePaise: 0,
            lineTotal: 0,
            lineTotalPaise: 0,
            priceUnknown: true,
            priceReason: it.price_reason || 'unknown_item',
            unitAssumed: Boolean(it.unit_assumed),
            needsQuantityCheck: Boolean(it.needs_quantity_check),
            quantityConfirmed: Boolean(it.quantity_confirmed),
            sanityWarning: it.sanity_warning,
          };
        }

        if (typeof it.amount_paise === 'number' && it.amount_paise > 0) {
          const unitPricePaise =
            typeof it.unit_price_paise === 'number' && it.unit_price_paise > 0
              ? it.unit_price_paise
              : Math.round(it.amount_paise / Math.max(0.001, it.qty));
          return {
            id: generateKey(),
            item: canonical,
            tamilLabel,
            qty: it.qty,
            unit: it.unit,
            displayQty: it.display_qty,
            catalogItemId: it.catalog_item_id,
            unitPricePaise,
            unitPrice: unitPricePaise / 100,
            lineTotalPaise: it.amount_paise,
            lineTotal: it.amount_paise / 100,
            priceUnknown: false,
            unitAssumed: Boolean(it.unit_assumed),
            needsQuantityCheck: Boolean(it.needs_quantity_check),
            quantityConfirmed: Boolean(it.quantity_confirmed),
            sanityWarning: it.sanity_warning,
          };
        }

        const priced = calculateRowPrice(it.item, it.qty, it.unit, priceListRef.current, lexiconRef.current);
        return {
          id: generateKey(),
          item: canonical,
          tamilLabel,
          qty: it.qty,
          unit: it.unit,
          displayQty: it.display_qty,
          catalogItemId: it.catalog_item_id,
          unitPrice: priced.unitPrice,
          unitPricePaise: Math.round(priced.unitPrice * 100),
          lineTotal: priced.lineTotal,
          lineTotalPaise: Math.round(priced.lineTotal * 100),
          priceUnknown: priced.priceUnknown,
          priceReason: priced.priceReason,
          unitAssumed: Boolean(it.unit_assumed),
          needsQuantityCheck: Boolean(it.needs_quantity_check),
          quantityConfirmed: Boolean(it.quantity_confirmed),
          sanityWarning: it.sanity_warning,
        };
      });
    },
    []
  );

  // Voice hook ref wrapper so callbacks always see latest state
  const submitCommandRef = useRef<
    (rawText: string, sttConfidence?: number, audio?: AudioCapturePayload) => Promise<void>
  >(async () => {});

  const voice = useLiveVoiceConversation({
    lang,
    voiceEnabled,
    onFinalUtterance: (transcript, confidence, audio) => {
      const cleaned = transcript.trim();
      if (cleaned && !voiceEngineGuardRef.current.shouldProcessTranscript('browser', cleaned)) {
        return;
      }
      void submitCommandRef.current(transcript, confidence, audio);
    },
  });

  const voiceConversationActiveRef = useRef(false);
  voiceConversationActiveRef.current = voice.conversationActive;
  const voiceMicSupportedRef = useRef(voice.micSupported);
  voiceMicSupportedRef.current = voice.micSupported;

  const liveTalkActiveRef = useRef(false);
  const handleLiveActionRef = useRef<(payload: LiveTalkActionPayload) => void>(() => {});
  const handleLiveInputTranscriptRef = useRef<(event: LiveInputTranscriptEvent) => void>(() => {});
  const handleConfirmCommitRef = useRef<() => Promise<void>>(async () => {});
  const handleCancelConfirmRef = useRef<() => void>(() => {});
  const openConfirmForLiveBillRef = useRef<
    (
      rowsToSave?: LiveBillRow[],
      mode?: PaymentMode,
      customerId?: number | null,
      newCust?: ProposedNewCustomer | null,
      totalOverride?: number | null
    ) => Promise<boolean>
  >(async () => false);

  const handleLiveUnavailable = useCallback(
    (message?: string) => {
      liveVoiceCoordinatorRef.current.invalidatePendingSpeech();
      voiceEngineGuardRef.current.markFailure(
        null,
        message || LIVE_TAMIL_MESSAGES.liveUnavailableFallback,
        { enableFallback: voiceMicSupportedRef.current }
      );
      syncMicGuardState();
      setLiveTalkEnabled(false);
      setLiveTalkNotice(
        message && !hasLatinLetters(message) ? message : LIVE_TAMIL_MESSAGES.liveUnavailableFallback
      );
      // Preserve draft bill and offer typing fallback without spawning a second mic
      setManualEntryOpen(true);
    },
    [syncMicGuardState]
  );

  const isDevMode = Boolean((import.meta as { env?: { DEV?: boolean } }).env?.DEV);

  const handleLiveModelTranscript = useCallback((chunk: string) => {
    const cleaned = chunk.trim();
    if (!cleaned) return;
    if (isDevMode && hasLatinLetters(cleaned)) {
      console.warn('[KuralKhata] Tamil-only helper output violation detected in Live transcript.');
    }
    setLiveHelperText((prev) => {
      if (liveHelperTurnDoneRef.current || !prev) {
        liveHelperTurnDoneRef.current = false;
        return cleaned;
      }
      return `${prev} ${cleaned}`.trim();
    });
  }, [isDevMode]);

  const liveTalk = useLiveTalk({
    lang: 'ta-IN',
    voiceEnabled,
    onAction: (payload) => handleLiveActionRef.current(payload),
    onUnavailable: handleLiveUnavailable,
    onModelTranscript: handleLiveModelTranscript,
    onInputTranscript: (event) => handleLiveInputTranscriptRef.current(event),
    onTurnComplete: ({ tamil_only_violation }) => {
      liveHelperTurnDoneRef.current = true;
      if (isDevMode && tamil_only_violation) {
        console.warn('[KuralKhata] Server flagged Tamil-only violation on completed Live turn.');
      }
    },
  });

  liveTalkActiveRef.current = liveTalk.conversationActive;
  liveTalkControlRef.current = {
    invalidatePendingUtterance: liveTalk.invalidatePendingUtterance,
    getActiveSessionId: liveTalk.getActiveSessionId,
    getCurrentUtteranceId: liveTalk.getCurrentUtteranceId,
  };

  // Sync guard visual state when Live transitions from connecting -> listening
  useEffect(() => {
    if (
      liveTalkEnabled &&
      liveTalk.conversationActive &&
      (liveTalk.state === 'listening' || liveTalk.state === 'speaking')
    ) {
      if (voiceEngineGuardRef.current.markListening(activeMicGenerationRef.current, 'live')) {
        syncMicGuardState();
      }
    }
  }, [liveTalk.conversationActive, liveTalk.state, liveTalkEnabled, syncMicGuardState]);

  // Surface browser fallback mic failure cleanly without dropping draft bill
  useEffect(() => {
    if (micEngine === 'browser' && voice.speechError) {
      voiceEngineGuardRef.current.markFailure(activeMicGenerationRef.current, voice.speechError, {
        enableFallback: false,
      });
      syncMicGuardState();
      setLiveTalkNotice(voice.speechError);
    }
  }, [micEngine, syncMicGuardState, voice.speechError]);

  const buildCurrentLiveUiState = useCallback((): LiveUiStatePayload => {
    const rows = liveBillRowsRef.current;
    const unpricedCount = rows.filter(
      (r) => Boolean(r.priceUnknown) || ((r.lineTotalPaise ?? Math.round(r.lineTotal * 100)) <= 0)
    ).length;
    const runningPaise = rows.reduce(
      (sum, r) => sum + (r.priceUnknown ? 0 : (r.lineTotalPaise ?? Math.round(r.lineTotal * 100))),
      0
    );
    const totalPaise =
      typeof liveBillTotalOverrideRef.current === 'number' && liveBillTotalOverrideRef.current > 0
        ? Math.round(liveBillTotalOverrideRef.current * 100)
        : runningPaise;
    const selectedCust = liveBillCustomerIdRef.current
      ? customersRef.current.find((c) => c.id === liveBillCustomerIdRef.current)
      : null;
    const customerNameTa =
      selectedCust?.name_ta || proposedCustomerRef.current?.name_ta || null;
    return {
      confirmationOpen: Boolean(activeDraftRef.current) || confirmActionsRef.current.length > 0,
      hasCustomerOrKhata:
        Boolean(liveBillCustomerIdRef.current) ||
        Boolean(proposedCustomerRef.current) ||
        liveBillPaymentModeRef.current === 'credit',
      customerNameTa,
      openItemsCount: rows.length,
      unpricedCount,
      totalPaise,
      paymentMode: liveBillPaymentModeRef.current,
      openBillItems: rows.map((r) => ({
        line_id: r.id,
        canonical_item: r.item,
        name_ta: r.tamilLabel,
        quantity: r.qty,
        unit: r.unit,
        catalog_item_id: r.catalogItemId ?? null,
        price_unknown: Boolean(r.priceUnknown),
      })),
    };
  }, []);

  useEffect(() => {
    if (liveTalk.conversationActive) {
      liveTalk.sendUiState(buildCurrentLiveUiState());
    }
  }, [
    activeDraft,
    buildCurrentLiveUiState,
    confirmActions.length,
    liveBillCustomerId,
    liveBillPaymentMode,
    liveBillRows,
    liveBillTotalOverride,
    liveTalk,
    proposedCustomer,
  ]);

  const deliverShortReply = useCallback(
    async (ta: string, en: string, whatsappUrl?: string | null, autoDismissMs?: number) => {
      showAssistantReply({ ta, en, whatsappUrl: whatsappUrl ?? null }, autoDismissMs);
      if (!liveTalkActiveRef.current) {
        await voice.speakAndResume(ta, en);
      }
    },
    [showAssistantReply, voice]
  );

  // Create an immutable, versioned server confirmation draft for any bill
  const openConfirmForLiveBill = useCallback(
    async (
      rowsToSave: LiveBillRow[] = liveBillRowsRef.current,
      mode: PaymentMode = liveBillPaymentModeRef.current,
      customerId: number | null = liveBillCustomerIdRef.current,
      newCust: ProposedNewCustomer | null = proposedCustomerRef.current,
      totalOverride: number | null = liveBillTotalOverrideRef.current
    ): Promise<boolean> => {
      if (rowsToSave.length === 0) return false;
      if (metaRef.current?.writes_blocked) {
        await deliverShortReply(
          'தரவுத்தளம் இல்லை. சேமிக்க முடியாது.',
          'Database unavailable — writes are disabled.'
        );
        return false;
      }
      if (pendingClarification) {
        await deliverShortReply(
          'முதலில் கேள்விக்கு பதிலளிக்கவும்.',
          'Please resolve the open question first.'
        );
        return false;
      }
      if (rowsToSave.some((r) => r.priceUnknown || ((r.lineTotalPaise ?? Math.round(r.lineTotal * 100)) <= 0))) {
        await deliverShortReply(
          'விலை தெரியாத பொருளுக்கு விலை உள்ளிடவும்.',
          'Enter price for highlighted items before saving.'
        );
        return false;
      }
      if (rowsToSave.some((r) => r.needsQuantityCheck && !r.quantityConfirmed)) {
        await deliverShortReply(
          'பெரிய அளவை முதலில் உறுதிப்படுத்தவும்.',
          'Please confirm the unusual quantity first.'
        );
        return false;
      }
      if (mode === 'credit' && !customerId && !newCust?.name_en?.trim()) {
        await deliverShortReply('எந்த வாடிக்கையாளர் கணக்கு?', 'Which customer for credit?');
        return false;
      }

      setSavingBill(true);
      setConfirmError(null);
      setConfirmActionResults(null);
      try {
        const res = await api.createDraft({
          intent: mode === 'credit' ? 'khata_credit' : 'general_sale',
          items: ledgerItemsToQuotePayload(rowsToSave),
          payment_mode: mode,
          customer_id: mode === 'credit' ? customerId : null,
          proposed_customer: mode === 'credit' && !customerId ? newCust : null,
          ...(typeof totalOverride === 'number' && totalOverride > 0
            ? { amount_paise: Math.round(totalOverride * 100) }
            : {}),
        });
        setActiveDraft(res.draft);
        setConfirmActions([]);
        setCommitStatus('review');
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to prepare confirmation draft';
        await deliverShortReply('சரிபார்க்க முடியவில்லை.', msg);
        return false;
      } finally {
        setSavingBill(false);
      }
    },
    [deliverShortReply, pendingClarification]
  );

  openConfirmForLiveBillRef.current = openConfirmForLiveBill;

  // Helper to open a server confirmation draft for non-bill intents (repayment, add_customer, reversal)
  const openServerDraftForAction = useCallback(
    async (action: ResolvedAction): Promise<boolean> => {
      if (metaRef.current?.writes_blocked) {
        await deliverShortReply(
          'தரவுத்தளம் இல்லை. சேமிக்க முடியாது.',
          'Database unavailable — writes are disabled.'
        );
        return false;
      }

      const mappedIntent: ConfirmationDraftRecord['intent'] | null =
        action.intent === 'undo'
          ? 'reversal'
          : action.intent === 'general_sale' ||
              action.intent === 'khata_credit' ||
              action.intent === 'khata_repayment' ||
              action.intent === 'add_customer'
            ? action.intent
            : null;

      if (!mappedIntent) return false;

      setSavingBill(true);
      setConfirmError(null);
      setConfirmActionResults(null);
      try {
        const proposed: ProposedNewCustomer | null = action.proposed_customer
          ? action.proposed_customer
          : action.is_new_customer && action.customer_name
            ? {
                name_en: action.customer_name,
                name_ta: action.customer_name_ta || action.customer_name,
                area: action.customer_area || 'Local',
                is_new: true,
              }
            : null;

        const amountPaise =
          typeof action.bill_total_paise === 'number' && action.bill_total_paise > 0
            ? action.bill_total_paise
            : typeof action.amount_paise === 'number' && action.amount_paise > 0
              ? action.amount_paise
              : typeof action.bill_total_inr === 'number' && action.bill_total_inr > 0
                ? Math.round(action.bill_total_inr * 100)
                : typeof action.amount_inr === 'number' && action.amount_inr > 0
                  ? Math.round(action.amount_inr * 100)
                  : undefined;

        const isLumpSumGroceries =
          action.items.length === 1 &&
          action.items[0].item.trim().toLowerCase() === 'groceries' &&
          !action.items[0].catalog_item_id &&
          typeof amountPaise === 'number' &&
          amountPaise > 0;

        const res = await api.createDraft({
          intent: mappedIntent,
          items: action.items.map((it) => {
            const lumpSum = isLumpSumGroceries && !it.explicit_price;
            return {
              item: it.item,
              qty: it.qty,
              unit: it.unit,
              catalog_item_id: it.catalog_item_id,
              explicit_price: lumpSum ? true : it.explicit_price,
              explicit_price_paise: lumpSum
                ? amountPaise
                : it.explicit_price
                  ? it.amount_paise
                  : undefined,
              explicit_price_inr: lumpSum
                ? undefined
                : it.explicit_price
                  ? it.amount_inr
                  : undefined,
              unit_assumed: it.unit_assumed,
              quantity_confirmed: it.quantity_confirmed,
            };
          }),
          payment_mode: action.payment_mode ?? null,
          customer_id: action.customer_id ?? null,
          proposed_customer: proposed,
          amount_paise: amountPaise,
          target_entry_id: action.target_entry_id ?? null,
        });
        setActiveDraft(res.draft);
        setConfirmActions([]);
        setCommitStatus('review');
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to prepare confirmation';
        await deliverShortReply('சரிபார்க்க முடியவில்லை.', msg);
        return false;
      } finally {
        setSavingBill(false);
      }
    },
    [deliverShortReply]
  );

  // Handle post-commit success (ONLY called after authoritative server commit confirmation)
  const finalizeCommittedDraft = useCallback(
    async (result: CommitDraftResult, draft: ConfirmationDraftRecord) => {
      const shopId = metaRef.current?.shop_id || 'sri-murugan-maligai';
      clearPendingOpStorage(shopId);
      setRecoveredPendingOp(null);
      setActiveDraft(null);
      setConfirmActions([]);
      setConfirmActionResults(null);
      setConfirmError(null);
      setPendingClarification(null);
      setAwaitingPaymentMethod(false);
      approvedDraftKeyRef.current = null;
      approvalUnclearCountRef.current = 0;
      setCommitStatus('saved');
      setLiveHelperText(LIVE_TAMIL_MESSAGES.saved);

      const wasReversal = draft.intent === 'reversal';
      const wasAddCustomer = draft.intent === 'add_customer';

      if (!wasReversal && !wasAddCustomer) {
        clearDraftStorage(shopId);
        preClarificationRowsRef.current = [];
        commitBillDraftState(() => clearBillDraftState());
        setLiveBillPaymentMode('cash');
        setLiveBillCustomerId(null);
        setProposedCustomer(null);
        setLiveBillTotalOverride(null);
        voice.setTapeWords([]);
        liveTalk.setTapeWords([]);
      }

      const savedEntryId = typeof result.entry?.id === 'number' ? result.entry.id : null;
      const detail =
        result.message_ta ||
        draft.summary_ta ||
        `₹${formatPaiseDisplay(draft.total_paise)}`;

      showSavedToast(detail, !wasReversal && !wasAddCustomer && savedEntryId !== null, savedEntryId);
      await loadAll();
      void deliverShortReply(LIVE_TAMIL_MESSAGES.saved, '');
    },
    [clearDraftStorage, clearPendingOpStorage, commitBillDraftState, deliverShortReply, liveTalk, loadAll, showSavedToast, voice]
  );

  const handleConfirmCommit = useCallback(async () => {
    if (submitLockRef.current) return;
    if (metaRef.current?.writes_blocked) {
      setConfirmError('Database unavailable — writes are blocked.');
      return;
    }

    const draft = activeDraftRef.current;
    if (draft) {
      submitLockRef.current = true;
      setSubmittingConfirm(true);
      setSavingBill(true);
      setCommitStatus('saving');
      setConfirmError(null);

      const shopId = metaRef.current?.shop_id || 'sri-murugan-maligai';
      const pendingRec: PendingOperationRecord = {
        draft_id: draft.id,
        version: draft.version,
        operation_id: draft.operation_id,
        summary_ta: draft.summary_ta,
        summary_en: draft.summary_en,
        total_paise: draft.total_paise,
        created_at: new Date().toISOString(),
      };
      try {
        window.localStorage.setItem(pendingOpStorageKey(shopId), JSON.stringify(pendingRec));
      } catch {
        // ignore storage failure
      }

      try {
        // If retrying after Pending/Unknown, first inspect operation_id status safely
        if (commitStatus === 'pending_unknown') {
          const check = await api.getOperationStatus(draft.operation_id).catch(() => null);
          if (check?.found && check.result) {
            await finalizeCommittedDraft(check.result, draft);
            return;
          }
        }

        const committed = await api.commitDraft(draft.id, draft.version, draft.operation_id);
        await finalizeCommittedDraft(committed, draft);
      } catch (err) {
        if (err instanceof ApiHttpError && err.status < 500) {
          clearPendingOpStorage(shopId);
          setCommitStatus('review');
          if (err.code === 'PRICE_CHANGED') {
            setConfirmError(
              'Catalog price changed while reviewing. Closing draft to refresh latest prices.'
            );
            void api
              .getCatalog()
              .then((c) => mergeCatalogIntoState(c.items))
              .catch(() => {});
            void requoteBillRows(liveBillRowsRef.current);
          } else {
            setConfirmError(err.message);
          }
        } else {
          // Unknown outcome (network drop / timeout / 5xx): NEVER say Saved!
          approvedDraftKeyRef.current = null;
          setCommitStatus('pending_unknown');
          setLiveHelperText(LIVE_TAMIL_MESSAGES.pendingUnknown);
          setConfirmError(
            'இணைப்பு துண்டிக்கப்பட்டது — சேமிப்பு நிலை தெளிவாக இல்லை. மீண்டும் சரிபார்க்கவும்.'
          );
        }
      } finally {
        submitLockRef.current = false;
        setSubmittingConfirm(false);
        setSavingBill(false);
      }
      return;
    }

    // Legacy multi-action fallback (if ever returned)
    const actionsToSave = confirmActionsRef.current;
    if (actionsToSave.length === 0) return;

    submitLockRef.current = true;
    setSubmittingConfirm(true);
    setSavingBill(true);
    setCommitStatus('saving');
    setConfirmError(null);
    try {
      const res = await api.executeActions(actionsToSave);
      if (!res.ok) {
        setConfirmActionResults(res.results);
        setCommitStatus('review');
        setConfirmError(
          res.results
            .filter((r) => !r.ok && r.error)
            .map((r) => r.error)
            .join('; ') ||
            res.message_en ||
            'Save failed'
        );
        return;
      }
      const savedEntryId =
        res.results.find((r) => r.ok && typeof r.entry?.id === 'number')?.entry?.id ?? null;
      setConfirmActions([]);
      setConfirmActionResults(null);
      setConfirmError(null);
      setCommitStatus('saved');
      showSavedToast(res.message_ta || 'Saved', savedEntryId !== null, savedEntryId);
      await loadAll();
      await deliverShortReply(res.message_ta, res.message_en);
    } catch (err) {
      setCommitStatus('pending_unknown');
      setConfirmError(err instanceof Error ? err.message : 'Network error — tap Retry safely');
    } finally {
      submitLockRef.current = false;
      setSubmittingConfirm(false);
      setSavingBill(false);
    }
  }, [
    clearPendingOpStorage,
    commitStatus,
    deliverShortReply,
    finalizeCommittedDraft,
    loadAll,
    mergeCatalogIntoState,
    requoteBillRows,
    showSavedToast,
  ]);

  const handleCancelConfirm = useCallback(() => {
    const draft = activeDraftRef.current;
    if (draft) {
      void api.cancelDraft(draft.id).catch(() => {});
    }
    approvedDraftKeyRef.current = null;
    approvalUnclearCountRef.current = 0;
    liveVoiceCoordinatorRef.current.invalidatePendingSpeech();
    liveTalkControlRef.current?.invalidatePendingUtterance();
    clearPendingOpStorage(metaRef.current?.shop_id || 'sri-murugan-maligai');
    setActiveDraft(null);
    setConfirmActions([]);
    setConfirmError(null);
    setConfirmActionResults(null);
    setCommitStatus('review');
  }, [clearPendingOpStorage]);

  handleConfirmCommitRef.current = handleConfirmCommit;
  handleCancelConfirmRef.current = handleCancelConfirm;

  // Application-controlled spoken payment & confirmation approval handler.
  // Decisions ONLY execute on finalized user utterances with a reliable endpoint,
  // bound to the same live session and same open draft ID/version, with per-utterance consumption.
  handleLiveInputTranscriptRef.current = (event: LiveInputTranscriptEvent) => {
    if (event.isFinal && event.utterance.trim()) {
      voiceEngineGuardRef.current.shouldProcessTranscript('live', event.utterance);
    }
    const openDraft = activeDraftRef.current;
    const rows = liveBillRowsRef.current;
    const hasUnpriced = rows.some(
      (r) => Boolean(r.priceUnknown) || ((r.lineTotalPaise ?? Math.round(r.lineTotal * 100)) <= 0)
    );
    const runningPaise = rows.reduce(
      (sum, r) => sum + (r.priceUnknown ? 0 : (r.lineTotalPaise ?? Math.round(r.lineTotal * 100))),
      0
    );
    const billTotalPaise =
      typeof liveBillTotalOverrideRef.current === 'number' && liveBillTotalOverrideRef.current > 0
        ? Math.round(liveBillTotalOverrideRef.current * 100)
        : runningPaise;
    const selectedCustomer = liveBillCustomerIdRef.current
      ? customersRef.current.find((c) => c.id === liveBillCustomerIdRef.current) ?? null
      : null;
    const openingBalancePaise = selectedCustomer
      ? selectedCustomer.balance_paise ?? Math.round(selectedCustomer.balance_inr * 100)
      : 0;
    const hasCustomer = Boolean(liveBillCustomerIdRef.current) || Boolean(proposedCustomerRef.current);

    const effect = liveVoiceCoordinatorRef.current.handleInputTranscript(event, {
      activeSessionId: liveTalkControlRef.current?.getActiveSessionId() ?? null,
      openDraftKey: openDraft ? `${openDraft.id}:v${openDraft.version}` : null,
      approvedDraftKey: approvedDraftKeyRef.current,
      submitLocked: submitLockRef.current,
      rowCount: rows.length,
      hasUnpriced,
      awaitingPaymentMethod: awaitingPaymentMethodRef.current,
      offerCreditOnPayment: offerCreditOnPaymentRef.current,
      hasCustomer,
      billTotalPaise,
      openingBalancePaise,
    });

    if (effect.effect === 'commit_draft') {
      approvedDraftKeyRef.current = effect.draftKey;
      approvalUnclearCountRef.current = 0;
      setLiveHelperText(LIVE_TAMIL_MESSAGES.saving);
      void handleConfirmCommitRef.current();
      return;
    }

    if (effect.effect === 'cancel_draft') {
      approvalUnclearCountRef.current = 0;
      handleCancelConfirmRef.current();
      setLiveHelperText(LIVE_TAMIL_MESSAGES.cancelledReview);
      showAssistantReply({ ta: LIVE_TAMIL_MESSAGES.cancelledReview, en: '' }, 3000);
      return;
    }

    if (effect.effect === 'prompt_unclear') {
      approvalUnclearCountRef.current = liveVoiceCoordinatorRef.current.getUnclearCount();
      setLiveHelperText(
        effect.fallbackToTap ? LIVE_TAMIL_MESSAGES.askSaveFallbackTap : LIVE_TAMIL_MESSAGES.askSave
      );
      return;
    }

    if (effect.effect === 'blocked_unpriced') {
      setLiveHelperText(LIVE_TAMIL_MESSAGES.unpricedBlocksReview);
      return;
    }

    if (effect.effect === 'split_payment_review') {
      // Explicitly block unsupported single-entry split, preserve customer & bill intact
      awaitingPaymentMethodRef.current = false;
      setAwaitingPaymentMethod(false);
      setSplitPaymentReview(effect.resolution);
      setLiveHelperText(effect.resolution.summaryTa);
      return;
    }

    if (effect.effect === 'select_payment_and_review') {
      setSplitPaymentReview(null);
      awaitingPaymentMethodRef.current = false;
      setAwaitingPaymentMethod(false);
      setLiveBillPaymentMode(effect.mode);
      void (async () => {
        const opened = await openConfirmForLiveBillRef.current(
          rows,
          effect.mode,
          effect.mode === 'credit' ? liveBillCustomerIdRef.current : null,
          effect.mode === 'credit' ? proposedCustomerRef.current : null,
          liveBillTotalOverrideRef.current
        );
        if (opened && effect.autoCommit && !submitLockRef.current) {
          setLiveHelperText(LIVE_TAMIL_MESSAGES.saving);
          await handleConfirmCommitRef.current();
        }
      })();
      return;
    }

    if (effect.effect === 'clarify_payment') {
      awaitingPaymentMethodRef.current = true;
      setAwaitingPaymentMethod(true);
      const allowCredit = offerCreditOnPaymentRef.current || hasCustomer;
      offerCreditOnPaymentRef.current = allowCredit;
      setOfferCreditOnPayment(allowCredit);
      setLiveHelperText(
        effect.reason === 'credit_needs_customer'
          ? LIVE_TAMIL_MESSAGES.askCustomerForCredit
          : allowCredit
            ? LIVE_TAMIL_MESSAGES.askPaymentCashUpiCredit
            : LIVE_TAMIL_MESSAGES.askPaymentCashUpi
      );
      return;
    }

    if (effect.effect === 'ask_payment_method') {
      awaitingPaymentMethodRef.current = true;
      setAwaitingPaymentMethod(true);
      offerCreditOnPaymentRef.current = effect.allowCredit;
      setOfferCreditOnPayment(effect.allowCredit);
      setLiveHelperText(
        effect.allowCredit
          ? LIVE_TAMIL_MESSAGES.askPaymentCashUpiCredit
          : LIVE_TAMIL_MESSAGES.askPaymentCashUpi
      );
    }
  };

  const handleRetryRecoveredPendingOp = async () => {
    if (!recoveredPendingOp) return;
    const shopId = metaRef.current?.shop_id || 'sri-murugan-maligai';
    setSavingBill(true);
    try {
      const status = await api.getOperationStatus(recoveredPendingOp.operation_id);
      if (status.found && status.result) {
        clearPendingOpStorage(shopId);
        clearDraftStorage(shopId);
        setRecoveredPendingOp(null);
        showSavedToast(
          status.result.message_ta || recoveredPendingOp.summary_ta,
          typeof status.result.entry?.id === 'number',
          status.result.entry?.id ?? null
        );
        await loadAll();
        return;
      }
      const committed = await api.commitDraft(
        recoveredPendingOp.draft_id,
        recoveredPendingOp.version,
        recoveredPendingOp.operation_id
      );
      clearPendingOpStorage(shopId);
      clearDraftStorage(shopId);
      setRecoveredPendingOp(null);
      showSavedToast(
        committed.message_ta || recoveredPendingOp.summary_ta,
        typeof committed.entry?.id === 'number',
        committed.entry?.id ?? null
      );
      await loadAll();
    } catch (err) {
      if (err instanceof ApiHttpError && err.status < 500) {
        clearPendingOpStorage(shopId);
        setRecoveredPendingOp(null);
        await deliverShortReply(
          'முந்தைய வரைவு காலாவதியானது. மீண்டும் சேமிக்கவும்.',
          err.message
        );
      } else {
        await deliverShortReply(
          'இணைப்பு இல்லை. மீண்டும் முயற்சிக்கவும்.',
          'Still offline — your pending operation is safely held.'
        );
      }
    } finally {
      setSavingBill(false);
    }
  };

  // Live Talk server-validated tool actions (ZERO commit action — model cannot commit money)
  handleLiveActionRef.current = (payload: LiveTalkActionPayload) => {
    if (payload.action === 'add_items') {
      const inputs = payload.items.map((it) => {
        const canonical = resolvePriceEntry(
          it.canonical_item,
          priceListRef.current,
          lexiconRef.current
        ).canonical;
        const tamilLabel = getTamilItemLabel(
          it.canonical_item,
          lexiconRef.current,
          priceListRef.current
        );
        const explicitTotalInr =
          typeof it.explicit_price_inr === 'number' && it.explicit_price_inr > 0
            ? it.explicit_price_inr
            : undefined;
        return {
          line_id: it.line_id ?? null,
          canonical_item: canonical,
          tamil_label: tamilLabel,
          spoken_alias: it.spoken_alias || it.canonical_item,
          quantity: it.quantity,
          unit: it.unit,
          qty_milli: it.qty_milli,
          display_qty: it.display_qty,
          catalog_item_id: it.catalog_item_id ?? null,
          unit_price_paise: it.unit_price_paise,
          amount_paise: explicitTotalInr ? Math.round(explicitTotalInr * 100) : it.amount_paise,
          line_total_inr: explicitTotalInr,
          explicit_price: Boolean(explicitTotalInr),
          price_unknown: Boolean(it.price_unknown),
          price_reason: it.price_reason,
          needs_quantity_check: it.needs_quantity_check,
          sanity_warning: it.sanity_warning ?? null,
        };
      });
      if (inputs.length > 0) {
        invalidateDraftConfirmation();
        const next = commitBillDraftState((state) =>
          applyAddItemsToBill(state, inputs, { eventId: payload.event_id })
        );
        if (next.rows.length > 0) {
          void requoteBillRows(next.rows);
        }
      }
      if (
        payload.payment_type === 'cash' ||
        payload.payment_type === 'upi' ||
        payload.payment_type === 'credit'
      ) {
        invalidateDraftConfirmation();
        setLiveBillPaymentMode(payload.payment_type);
        if (payload.payment_type !== 'credit') {
          setLiveBillCustomerId(null);
          setProposedCustomer(null);
        }
      }
      if (payload.customer_name) {
        const lower = payload.customer_name.toLowerCase();
        const matches = customersRef.current.filter(
          (c) =>
            c.name.toLowerCase() === lower ||
            c.name_ta === payload.customer_name ||
            c.aliases.some((a) => a.toLowerCase() === lower)
        );
        if (matches.length === 1) {
          invalidateDraftConfirmation();
          setLiveBillCustomerId(matches[0].id);
          setProposedCustomer(null);
          setLiveBillPaymentMode('credit');
        }
      }
      return;
    }

    if (payload.action === 'replace_bill_item') {
      invalidateDraftConfirmation();
      setPendingClarification(null);
      const next = commitBillDraftState((state) =>
        applyReplaceBillItemToBill(state, {
          event_id: payload.event_id,
          target_line_id: payload.target_line_id,
          target_item: payload.target_item,
          item: payload.item,
        })
      );
      if (!payload.item.price_unknown && next.rows.length > 0) {
        void requoteBillRows(next.rows);
      }
      return;
    }

    if (payload.action === 'clarify_line_replacement') {
      invalidateDraftConfirmation();
      // Do NOT mutate any row when ambiguous — ask one short Tamil question with line choices
      setPendingClarification({
        action_index: 0,
        reason: 'disambiguate_line_replacement',
        draft: { intent: 'general_sale', items: [] },
        remaining_drafts: [],
        resolved_actions: [],
        target_item: payload.replacement_item,
        replacement_target_query: payload.replacement_item,
        replacement_explicit_qty: payload.explicit_quantity ?? null,
        replacement_explicit_unit: payload.explicit_unit ?? null,
        line_candidates: payload.candidates.map((c) => ({
          line_id: c.line_id,
          item: c.canonical_item,
          tamil_label: c.name_ta,
          qty: c.quantity,
          unit: c.unit,
        })),
        question_ta: payload.question_ta || 'எந்த வரியை மாற்ற வேண்டும்?',
        question_en: payload.question_en || 'Which line should be changed?',
        quick_replies: [
          ...payload.candidates.map((c) => ({
            label: `${c.name_ta} (${c.quantity} ${c.unit})`,
            value: `replace_line:${c.line_id}`,
          })),
          { label: 'வேண்டாம் · Cancel', value: 'no' },
        ],
      });
      return;
    }

    if (payload.action === 'update_item_quantity') {
      invalidateDraftConfirmation();
      const targetLower = payload.canonical_item.toLowerCase();
      const next = commitBillDraftState((state) =>
        setBillDraftRows(
          state,
          state.rows.map((r) => {
            if (r.item.toLowerCase() !== targetLower) return r;
            return {
              ...r,
              qty: payload.quantity,
              unit: payload.unit || r.unit,
              displayQty: undefined,
              explicitPrice: false,
            };
          })
        )
      );
      if (next.rows.length > 0) void requoteBillRows(next.rows);
      return;
    }

    if (payload.action === 'clarify_catalog_item') {
      invalidateDraftConfirmation();
      // Ensure the spoken addition is visibly present on the bill while clarifying
      commitBillDraftState((state) =>
        applyProposeNewProductToBill(state, {
          event_id: payload.event_id ? `${payload.event_id}:pending` : null,
          line_id: payload.line_id ?? null,
          spoken_phrase: payload.spoken_phrase,
          name_ta: payload.spoken_phrase,
          name_en: payload.spoken_phrase,
          quantity: payload.quantity,
          unit: payload.unit,
        })
      );
      const sug = payload.suggestion;
      const isSuggestion = payload.reason === 'confirm_catalog_suggestion' && Boolean(sug);
      const qEn =
        isSuggestion && sug
          ? `Did you mean ${sug.name_en} (${sug.name_ta})?`
          : `Add '${payload.spoken_phrase}' as a new item?`;
      const qTa =
        isSuggestion && sug
          ? `"${payload.spoken_phrase}" என்பது ${sug.name_ta} (${sug.name_en}) தானா?`
          : `'${payload.spoken_phrase}' என்பதைப் புதிய பொருளாகச் சேர்க்கவா?`;
      const quickReplies =
        isSuggestion && sug
          ? [
              {
                label: `Yes: ${sug.name_ta} (${sug.name_en})`,
                value: `learn_alias:${sug.catalog_item_id}:${payload.spoken_phrase}`,
              },
              ...payload.candidates
                .filter((c) => c.id !== sug.catalog_item_id)
                .slice(0, 2)
                .map((c) => ({
                  label: `${c.name_ta} (${c.name_en})`,
                  value: `learn_alias:${c.id}:${payload.spoken_phrase}`,
                })),
              {
                label: `Add "${payload.spoken_phrase}" as new`,
                value: `add_new_item:${payload.spoken_phrase}`,
              },
              { label: 'வேண்டாம் · Cancel', value: 'no' },
            ]
          : [
              {
                label: `Add '${payload.spoken_phrase}'`,
                value: `add_new_item:${payload.spoken_phrase}`,
              },
              ...payload.candidates.slice(0, 2).map((c) => ({
                label: `${c.name_ta} (${c.name_en})`,
                value: `learn_alias:${c.id}:${payload.spoken_phrase}`,
              })),
              { label: 'வேண்டாம் · Cancel', value: 'no' },
            ];

      setPendingClarification({
        action_index: 0,
        reason: payload.reason,
        draft: { intent: 'general_sale', items: [] },
        remaining_drafts: [],
        resolved_actions: [],
        target_item: payload.spoken_phrase,
        target_line_id: payload.line_id ?? null,
        unresolved_item: {
          spoken_phrase: payload.spoken_phrase,
          qty: payload.quantity,
          unit: payload.unit,
          ...(typeof payload.explicit_price_inr === 'number' && payload.explicit_price_inr > 0
            ? { amount_inr: payload.explicit_price_inr, explicit_price: true }
            : {}),
        },
        catalog_suggestion: sug,
        catalog_candidates: payload.candidates,
        question_ta: qTa,
        question_en: qEn,
        quick_replies: quickReplies,
      });
      return;
    }

    if (payload.action === 'cancel_items') {
      invalidateDraftConfirmation();
      const next = commitBillDraftState((state) =>
        setBillDraftRows(
          state,
          applyCancellationsToBillRows(
            state.rows,
            payload.cancellations,
            priceListRef.current,
            lexiconRef.current
          )
        )
      );
      if (next.rows.length > 0) void requoteBillRows(next.rows);
      return;
    }

    if (payload.action === 'disambiguate_customer') {
      const cands = payload.candidates;
      if (cands.length === 0) return;
      invalidateDraftConfirmation();
      const streetsTa = cands.map((c) => c.area).join(' / ');
      const streetsEn = cands.map((c) => c.area).join(' or ');
      setPendingClarification({
        action_index: 0,
        reason: 'disambiguate_customer',
        draft: {
          intent: 'khata_credit',
          customer_name: cands[0].name,
          items: [],
        },
        remaining_drafts: [],
        resolved_actions: [],
        candidates: cands,
        question_ta: `${cands[0].name_ta} பெயரில் ${cands.length} பேர் உள்ளனர் — எந்த தெரு (${streetsTa})?`,
        question_en: `Two customers named ${cands[0].name} — which street: ${streetsEn}?`,
        quick_replies: cands.map((c) => ({
          label: `#${c.id} ${c.name} — ${c.area} • Due ₹${formatPaiseDisplay(
            c.balance_paise ?? Math.round(c.balance_inr * 100)
          )}`,
          value: `#${c.id}`,
        })),
      });
      return;
    }

    if (payload.action === 'select_customer') {
      setPendingClarification(null);
      if (payload.intent === 'balance_query') {
        const balPaise =
          typeof payload.balance_inr === 'number'
            ? Math.round(payload.balance_inr * 100)
            : payload.customer.balance_paise ?? Math.round(payload.customer.balance_inr * 100);
        showAssistantReply({
          ta:
            payload.message_ta ||
            `${payload.customer.name_ta} (${payload.customer.area}) பாக்கி ₹${formatPaiseDisplay(balPaise)}`,
          en:
            payload.message_en ||
            `${payload.customer.name} (${payload.customer.area}) balance Rs ${formatPaiseDisplay(balPaise)}`,
        });
        return;
      }

      if (payload.intent === 'repayment' && payload.amount_inr && payload.amount_inr > 0) {
        const payMode = payload.payment_mode === 'upi' ? 'upi' : 'cash';
        void openServerDraftForAction({
          action_index: 0,
          intent: 'khata_repayment',
          idempotency_key: generateKey(),
          customer_id: payload.customer.id,
          customer_name: payload.customer.name,
          customer_name_ta: payload.customer.name_ta,
          customer_area: payload.customer.area,
          items: [{ item: 'repayment', qty: 1, unit: 'unit' }],
          amount_paise: Math.round(payload.amount_inr * 100),
          amount_inr: payload.amount_inr,
          payment_mode: payMode,
          confidence: 1,
          low_confidence: false,
          requires_confirmation: true,
          summary_en: `${payload.customer.name} (${payload.customer.area}) Rs ${payload.amount_inr} repayment`,
          summary_ta: `${payload.customer.name_ta} (${payload.customer.area}) ₹${payload.amount_inr} வரவு`,
        });
        return;
      }

      invalidateDraftConfirmation();
      setLiveBillCustomerId(payload.customer.id);
      setProposedCustomer(null);
      setLiveBillPaymentMode('credit');
      return;
    }

    if (payload.action === 'add_customer') {
      invalidateDraftConfirmation();
      const proposed: ProposedNewCustomer = {
        name_en: payload.customer_name,
        name_ta: payload.customer_name_ta || payload.customer_name,
        area: payload.area || 'Local',
        is_new: true,
      };
      if (payload.standalone && liveBillRowsRef.current.length === 0) {
        void openServerDraftForAction({
          action_index: 0,
          intent: 'add_customer',
          idempotency_key: generateKey(),
          customer_id: null,
          customer_name: proposed.name_en,
          customer_name_ta: proposed.name_ta,
          customer_area: proposed.area,
          is_new_customer: true,
          proposed_customer: proposed,
          items: [],
          confidence: 1,
          low_confidence: false,
          requires_confirmation: true,
          summary_en: `Add new customer: ${proposed.name_en}`,
          summary_ta: `புதிய வாடிக்கையாளர் சேர்: ${proposed.name_ta}`,
        });
      } else {
        setProposedCustomer(proposed);
        setLiveBillCustomerId(null);
        setLiveBillPaymentMode('credit');
      }
      return;
    }

    if (payload.action === 'propose_reversal') {
      void openServerDraftForAction({
        action_index: 0,
        intent: 'undo',
        idempotency_key: generateKey(),
        target_entry_id: payload.entry_id,
        items: [],
        confidence: 1,
        low_confidence: false,
        requires_confirmation: true,
        summary_en: `Reverse entry #${payload.entry_id}`,
        summary_ta: `பதிவு #${payload.entry_id} ரத்து செய்`,
      });
      return;
    }

    if (payload.action === 'preview_whatsapp_reminder') {
      showAssistantReply({
        ta: payload.message_ta,
        en: payload.message_en,
        whatsappUrl: payload.whatsapp_url ?? null,
      });
      return;
    }

    if (payload.action === 'propose_new_product') {
      invalidateDraftConfirmation();
      commitBillDraftState((state) =>
        applyProposeNewProductToBill(state, {
          event_id: payload.event_id,
          line_id: payload.line_id,
          spoken_phrase: payload.spoken_phrase,
          name_ta: payload.name_ta,
          name_en: payload.name_en,
          quantity: payload.quantity,
          unit: payload.unit,
        })
      );
      return;
    }

    if (payload.action === 'product_learned') {
      invalidateDraftConfirmation();
      void api
        .getCatalog()
        .then((c) => mergeCatalogIntoState(c.items))
        .catch(() => {});

      const next = commitBillDraftState((state) =>
        applyProductLearnedToBill(state, {
          event_id: payload.event_id,
          line_id: payload.line_id,
          for_bill_line: payload.for_bill_line,
          is_correction: payload.is_correction,
          spoken_phrase: payload.spoken_phrase,
          catalog_item: payload.catalog_item,
          item: payload.item
            ? {
                line_id: payload.item.line_id ?? payload.line_id ?? null,
                canonical_item: payload.item.canonical_item,
                name_ta: payload.item.name_ta || payload.catalog_item.name_ta,
                spoken_alias: payload.item.spoken_alias,
                quantity: payload.item.quantity,
                unit: payload.item.unit,
                qty_milli: payload.item.qty_milli,
                display_qty: payload.item.display_qty,
                catalog_item_id: payload.item.catalog_item_id ?? payload.catalog_item.id,
                price_unknown: payload.item.price_unknown,
                unit_price_paise: payload.item.unit_price_paise,
                amount_paise: payload.item.amount_paise,
                estimated_unit_price_inr: payload.item.estimated_unit_price_inr,
                estimated_line_total_inr: payload.item.estimated_line_total_inr,
              }
            : null,
        })
      );
      setPendingClarification((cur) => {
        if (!cur) return null;
        if (
          (payload.line_id && cur.target_line_id === payload.line_id) ||
          (payload.spoken_phrase &&
            cur.target_item &&
            cur.target_item.trim().toLowerCase() === payload.spoken_phrase.trim().toLowerCase())
        ) {
          return null;
        }
        return cur;
      });
      if (payload.for_bill_line !== false && next.rows.length > 0) {
        void requoteBillRows(next.rows);
      }
      return;
    }

    if (payload.action === 'request_payment_method') {
      const hasUnpriced = liveBillRowsRef.current.some(
        (r) => Boolean(r.priceUnknown) || ((r.lineTotalPaise ?? Math.round(r.lineTotal * 100)) <= 0)
      );
      if (hasUnpriced) {
        setLiveHelperText(LIVE_TAMIL_MESSAGES.unpricedBlocksReview);
        return;
      }
      setSplitPaymentReview(null);
      awaitingPaymentMethodRef.current = true;
      offerCreditOnPaymentRef.current = Boolean(payload.offer_credit);
      setAwaitingPaymentMethod(true);
      setOfferCreditOnPayment(Boolean(payload.offer_credit));
      return;
    }

    if (payload.action === 'set_payment_mode') {
      const activeUtt = liveTalkControlRef.current?.getCurrentUtteranceId();
      if (activeUtt && liveVoiceCoordinatorRef.current.isUtteranceConsumed(activeUtt)) {
        return;
      }
      setSplitPaymentReview(null);
      awaitingPaymentMethodRef.current = false;
      setAwaitingPaymentMethod(false);
      setLiveBillPaymentMode(payload.payment_mode);
      return;
    }

    if (payload.action === 'request_save') {
      const activeUtt = liveTalkControlRef.current?.getCurrentUtteranceId();
      if (activeUtt && !liveVoiceCoordinatorRef.current.consumeUtterance(activeUtt)) {
        return;
      }
      const rows = liveBillRowsRef.current;
      if (rows.length === 0) return;
      const hasUnpriced = rows.some(
        (r) => Boolean(r.priceUnknown) || ((r.lineTotalPaise ?? Math.round(r.lineTotal * 100)) <= 0)
      );
      if (hasUnpriced) {
        setLiveHelperText(LIVE_TAMIL_MESSAGES.unpricedBlocksReview);
        return;
      }
      setSplitPaymentReview(null);
      awaitingPaymentMethodRef.current = false;
      setAwaitingPaymentMethod(false);
      const mode: PaymentMode =
        payload.payment_type === 'cash' ||
        payload.payment_type === 'upi' ||
        payload.payment_type === 'credit'
          ? payload.payment_type
          : liveBillPaymentModeRef.current;
      if (mode !== liveBillPaymentModeRef.current) {
        setLiveBillPaymentMode(mode);
      }
      const totalOverride =
        typeof payload.bill_total_inr === 'number' && payload.bill_total_inr > 0
          ? payload.bill_total_inr
          : liveBillTotalOverrideRef.current;
      if (typeof payload.bill_total_inr === 'number' && payload.bill_total_inr > 0) {
        setLiveBillTotalOverride(payload.bill_total_inr);
      }
      void openConfirmForLiveBill(
        rows,
        mode,
        mode === 'credit' ? liveBillCustomerIdRef.current : null,
        mode === 'credit' ? proposedCustomerRef.current : null,
        totalOverride
      );
      return;
    }

    if (payload.action === 'cancel_save') {
      liveVoiceCoordinatorRef.current.consumeUtterance(
        liveTalkControlRef.current?.getCurrentUtteranceId()
      );
      handleCancelConfirm();
    }
  };

  const submitCommandText = useCallback(
    async (rawText: string, sttConfidence?: number, audio?: AudioCapturePayload) => {
      const trimmed = rawText.trim();
      if (!trimmed && !audio) return;

      // 1. Only cancellation allowed via voice when ConfirmSheet is open (shopkeeper taps Save explicitly)
      if ((activeDraftRef.current || confirmActionsRef.current.length > 0) && trimmed) {
        if (isVoiceNo(trimmed)) {
          setInputText('');
          handleCancelConfirm();
          await deliverShortReply('சரி, ரத்து செய்யப்பட்டது.', 'Okay, cancelled.');
          return;
        }
      }

      // 2. Voice shortcuts when Live Bill is active (always routes via ConfirmSheet, NEVER commits blindly)
      if (liveBillRowsRef.current.length > 0 && !pendingClarification && trimmed) {
        const lower = trimmed.toLowerCase();
        if (isVoiceYes(trimmed)) {
          setInputText('');
          await openConfirmForLiveBill();
          return;
        }
        if (isVoiceNo(trimmed)) {
          setInputText('');
          resetLiveBillDraft();
          voice.setTapeWords([]);
          await deliverShortReply('பில் நீக்கப்பட்டது.', 'Bill discarded.', null, 3000);
          return;
        }
        if (/^(கேஷ்|ரொக்கம்|cash|rokkam)$/i.test(lower)) {
          setInputText('');
          setLiveBillPaymentMode('cash');
          setLiveBillCustomerId(null);
          setProposedCustomer(null);
          invalidateDraftConfirmation();
          await deliverShortReply(
            'ரொக்கம் தேர்வு செய்யப்பட்டது. சேமிக்கவா?',
            'Cash selected. Tap Save to confirm.'
          );
          return;
        }
        if (/^(யுபிஐ|ஜிபே|upi|gpay)$/i.test(lower)) {
          setInputText('');
          setLiveBillPaymentMode('upi');
          setLiveBillCustomerId(null);
          setProposedCustomer(null);
          invalidateDraftConfirmation();
          await deliverShortReply(
            'UPI தேர்வு செய்யப்பட்டது. சேமிக்கவா?',
            'UPI selected. Tap Save to confirm.'
          );
          return;
        }
        const matchingCustomers = customersRef.current.filter(
          (c) =>
            trimmed.includes(c.name_ta) ||
            lower.includes(c.name.toLowerCase()) ||
            c.aliases.some((a) => lower.includes(a.toLowerCase()))
        );
        if (
          matchingCustomers.length === 1 &&
          (/கடன்|பாக்கி|credit|khata|kanakla|kanakkula/i.test(trimmed) ||
            liveBillPaymentModeRef.current === 'credit')
        ) {
          setInputText('');
          setLiveBillPaymentMode('credit');
          setProposedCustomer(null);
          setLiveBillCustomerId(matchingCustomers[0].id);
          invalidateDraftConfirmation();
          await openConfirmForLiveBill(
            liveBillRowsRef.current,
            'credit',
            matchingCustomers[0].id,
            null,
            liveBillTotalOverrideRef.current
          );
          return;
        }
      }

      const normalized = trimmed ? normalizeTranscriptWithLexicon(trimmed, lexiconRef.current) : '';
      parseAbortRef.current?.abort();
      const controller = new AbortController();
      parseAbortRef.current = controller;
      const heardPreview = trimmed.startsWith('learn_alias:')
        ? `Confirmed "${trimmed.split(':').slice(2).join(':') || 'item'}"`
        : trimmed.startsWith('new_catalog_item:')
          ? `New item "${trimmed.slice('new_catalog_item:'.length)}"`
          : trimmed || '(audio)';
      setParsing(true);
      voice.setState('thinking');
      setUtteranceStatus({
        phase: 'parsing',
        heard: heardPreview,
        detail: 'Parsing...',
      });

      try {
        const openBillLines = liveBillRowsRef.current.map((r) => ({
          line_id: r.id,
          item: r.item,
          tamil_label: r.tamilLabel,
          qty: r.qty,
          unit: r.unit,
          catalog_item_id: r.catalogItemId ?? null,
          price_unknown: Boolean(r.priceUnknown),
        }));

        const isPaymentOrCancelReply =
          /^(?:cash|upi|gpay|credit|khata|kadan|rokkam|ரொக்கம்|யூபிஐ|யுபிஐ|ஜிபே|கடன்|பாக்கி|no|cancel|illa|vendam|இல்லை|வேண்டாம்)$/i.test(
            trimmed
          );
        const pendingForParse =
          pendingClarification?.reason === 'missing_payment_mode' && !isPaymentOrCancelReply
            ? null
            : pendingClarification;

        const result = await api.parseCommand(
          normalized || trimmed,
          sttConfidence,
          pendingForParse,
          {
            audioBase64: audio?.base64,
            audioMimeType: audio?.mimeType,
            signal: controller.signal,
            openBillLines,
          }
        );
        setInputText('');

        if (result.parser_mode === 'gemini') {
          setLastParserMode('gemini');
          setBasicModeNotice(null);
        } else {
          setLastParserMode('rules');
          setBasicModeNotice(result.notice || 'Rules (fallback)');
        }

        const rawReturnedTranscript = result.transcript?.trim() || '';
        const returnedTranscript = rawReturnedTranscript.startsWith('learn_alias:')
          ? `Confirmed "${rawReturnedTranscript.split(':').slice(2).join(':') || 'item'}"`
          : rawReturnedTranscript.startsWith('new_catalog_item:')
            ? `New item "${rawReturnedTranscript.slice('new_catalog_item:'.length)}"`
            : rawReturnedTranscript;
        if (returnedTranscript && !trimmed) {
          const tokens = returnedTranscript.split(/\s+/).filter(Boolean).slice(-12);
          voice.setTapeWords(
            tokens.map((word, idx) => ({
              id: `gem-${Date.now()}-${idx}-${word}`,
              text: word,
              isFinal: true,
            }))
          );
        }

        // Spoken or typed brand replacement of an existing bill line (preserves row.id & qty/unit)
        if (result.status === 'replace_item' && result.replacement) {
          invalidateDraftConfirmation();
          const rep = result.replacement;
          const next = commitBillDraftState((state) =>
            applyReplaceBillItemToBill(state, {
              target_line_id: rep.target_line_id,
              item: rep.item,
            })
          );
          if (
            pendingClarification?.reason === 'missing_price' ||
            pendingClarification?.reason === 'confirm_new_catalog_item'
          ) {
            void api
              .getCatalog()
              .then((c) => mergeCatalogIntoState(c.items))
              .catch(() => {});
          }
          if (result.pending) {
            setPendingClarification(result.pending);
            setUtteranceStatus({
              phase: 'clarify',
              heard: returnedTranscript || heardPreview,
              detail: result.pending.question_en || result.message_en,
              parserMode: result.parser_mode,
            });
            await deliverShortReply(result.pending.question_ta, result.pending.question_en);
          } else {
            preClarificationRowsRef.current = [];
            setPendingClarification(null);
            if (!rep.item.price_unknown && next.rows.length > 0) {
              void requoteBillRows(next.rows);
            }
            setUtteranceStatus({
              phase: 'added',
              heard: returnedTranscript || heardPreview,
              detail: result.message_en || 'Line updated',
              parserMode: result.parser_mode,
            });
            await deliverShortReply(result.message_ta, result.message_en);
          }
          return;
        }

        if (result.status === 'cancelled') {
          preClarificationRowsRef.current = [];
          setPendingClarification(null);
          setUtteranceStatus({
            phase: 'added',
            heard: returnedTranscript || heardPreview,
            detail: result.message_en || 'Cancelled',
            parserMode: result.parser_mode,
          });
          await deliverShortReply(result.message_ta, result.message_en, null, 2500);
          return;
        }

        // Apply unit-normalized cancellations
        let updatedExistingRows = liveBillRowsRef.current;
        if (result.cancellations && result.cancellations.length > 0) {
          invalidateDraftConfirmation();
          const next = commitBillDraftState((state) =>
            setBillDraftRows(
              state,
              applyCancellationsToBillRows(
                state.rows,
                result.cancellations!,
                priceListRef.current,
                lexiconRef.current
              )
            )
          );
          updatedExistingRows = next.rows;
          if (updatedExistingRows.length > 0) void requoteBillRows(updatedExistingRows);
        }

        // Handle customer disambiguation completion when Live Bill already holds items
        if (
          pendingClarification?.reason === 'disambiguate_customer' &&
          updatedExistingRows.length > 0 &&
          ((result.status === 'ready' && result.actions[0]?.customer_id) ||
            (result.status === 'needs_clarification' && result.pending?.reason === 'missing_amount'))
        ) {
          const hashMatch = trimmed.match(/#(\d+)/);
          const candidateByHash = hashMatch
            ? pendingClarification.candidates?.find((c) => c.id === Number(hashMatch[1]))
            : undefined;
          const candidateByArea = pendingClarification.candidates?.find((c) =>
            c.area.toLowerCase().includes(trimmed.toLowerCase())
          );
          const chosenCust =
            candidateByHash ||
            candidateByArea ||
            (result.actions[0]?.customer_id
              ? pendingClarification.candidates?.find((c) => c.id === result.actions[0].customer_id)
              : undefined);

          if (chosenCust) {
            setLiveBillCustomerId(chosenCust.id);
            setProposedCustomer(null);
            setLiveBillPaymentMode('credit');
            setPendingClarification(null);
            invalidateDraftConfirmation();
            await openConfirmForLiveBill(
              updatedExistingRows,
              'credit',
              chosenCust.id,
              null,
              liveBillTotalOverrideRef.current
            );
            return;
          }
        }

        if (
          pendingClarification?.reason === 'confirm_catalog_suggestion' ||
          pendingClarification?.reason === 'confirm_new_catalog_item' ||
          pendingClarification?.reason === 'missing_price'
        ) {
          void api
            .getCatalog()
            .then((c) => mergeCatalogIntoState(c.items))
            .catch(() => {});
        }

        const draftItems: LedgerItem[] =
          result.pending?.draft?.items && result.pending.draft.items.length > 0
            ? result.pending.draft.items
            : result.actions[0]?.items && result.actions[0].items.length > 0
              ? result.actions[0].items
              : [];
        const realGroceryItems = draftItems.filter((it) => it.item !== 'groceries' && !it.missing_quantity);

        if (
          realGroceryItems.length > 0 &&
          (result.status === 'needs_clarification' ||
            (result.status === 'ready' &&
              result.actions.length === 1 &&
              (result.actions[0].intent === 'general_sale' ||
                result.actions[0].intent === 'khata_credit')))
        ) {
          const builtRows = buildBillRowsFromItems(realGroceryItems);
          if (builtRows.length > 0) {
            voice.markTapeDetached();
            invalidateDraftConfirmation();
            const correlatedTargetLineId = pendingForParse?.target_line_id ?? null;
            if (!pendingForParse && result.status === 'needs_clarification') {
              preClarificationRowsRef.current = updatedExistingRows;
            }
            const nextState = commitBillDraftState((state) => {
              let working = state;
              if (pendingForParse && !correlatedTargetLineId) {
                working = setBillDraftRows(working, preClarificationRowsRef.current);
              }
              return applyAddItemsToBill(
                working,
                builtRows.map((row, idx) => ({
                  line_id: idx === 0 && correlatedTargetLineId ? correlatedTargetLineId : row.id,
                  canonical_item: row.item,
                  tamil_label: row.tamilLabel,
                  spoken_alias: row.spokenAlias ?? row.item,
                  quantity: row.qty,
                  unit: row.unit,
                  qty_milli: row.qtyMilli,
                  display_qty: row.displayQty,
                  catalog_item_id: row.catalogItemId ?? null,
                  unit_price_inr: row.unitPrice,
                  unit_price_paise: row.unitPricePaise,
                  amount_paise: row.lineTotalPaise,
                  line_total_inr: row.lineTotal,
                  explicit_price: row.explicitPrice,
                  price_unknown: row.priceUnknown,
                  price_reason: row.priceReason,
                  needs_quantity_check: row.needsQuantityCheck,
                  sanity_warning: row.sanityWarning ?? null,
                })),
                { mergeSameCatalogUnit: !pendingForParse }
              );
            });
            const mergedRows = nextState.rows;
            void requoteBillRows(mergedRows);

            const nextTotalOverride =
              result.actions[0]?.bill_total_inr ??
              result.pending?.draft?.bill_total_inr ??
              null;
            if (typeof nextTotalOverride === 'number' && nextTotalOverride > 0) {
              setLiveBillTotalOverride(nextTotalOverride);
            } else if (pendingClarification && preClarificationRowsRef.current.length === 0) {
              setLiveBillTotalOverride(null);
            }

            const modeFromAction =
              result.actions[0]?.payment_mode ?? result.pending?.draft?.payment_mode ?? null;
            if (modeFromAction === 'upi' || modeFromAction === 'cash' || modeFromAction === 'credit') {
              setLiveBillPaymentMode(modeFromAction);
              if (modeFromAction !== 'credit') {
                setLiveBillCustomerId(null);
                setProposedCustomer(null);
              }
            }

            const matchedCustId =
              result.actions[0]?.customer_id ??
              (result.pending?.reason === 'missing_amount'
                ? result.pending.candidates?.[0]?.id
                : undefined);

            const nextProposed: ProposedNewCustomer | null =
              result.actions[0]?.proposed_customer ??
              result.pending?.draft?.proposed_customer ??
              (result.actions[0]?.is_new_customer && result.actions[0]?.customer_name
                ? {
                    name_en: result.actions[0].customer_name,
                    name_ta: result.actions[0].customer_name_ta || result.actions[0].customer_name,
                    area: result.actions[0].customer_area || 'Local',
                    is_new: true,
                  }
                : null);

            if (nextProposed) {
              setProposedCustomer(nextProposed);
              setLiveBillCustomerId(null);
              if (!modeFromAction) setLiveBillPaymentMode('credit');
            } else if (matchedCustId) {
              setLiveBillCustomerId(matchedCustId);
              setProposedCustomer(null);
              if (!modeFromAction) setLiveBillPaymentMode('credit');
            }

            if (
              result.status === 'needs_clarification' &&
              result.pending &&
              result.pending.reason !== 'missing_amount'
            ) {
              setPendingClarification(result.pending);
              setUtteranceStatus({
                phase: 'clarify',
                heard: returnedTranscript || heardPreview,
                detail: `Added ${builtRows.length} · ${result.pending.question_en}`,
                parserMode: result.parser_mode,
              });
              await deliverShortReply(result.pending.question_ta, result.pending.question_en);
              return;
            }

            preClarificationRowsRef.current = [];
            setPendingClarification(null);
            setUtteranceStatus({
              phase: 'added',
              heard: returnedTranscript || heardPreview,
              detail: `Added ${builtRows.length} item${builtRows.length === 1 ? '' : 's'} to bill`,
              parserMode: result.parser_mode,
            });
            if (result.status === 'ready' && result.actions.length === 1) {
              const effMode: PaymentMode =
                modeFromAction === 'upi' || modeFromAction === 'credit' || modeFromAction === 'cash'
                  ? modeFromAction
                  : liveBillPaymentModeRef.current;
              const effCustId = matchedCustId ?? liveBillCustomerIdRef.current;
              const effProposed = nextProposed ?? proposedCustomerRef.current;

              const hasCheckBlocker = mergedRows.some(
                (r) => r.priceUnknown || (r.needsQuantityCheck && !r.quantityConfirmed)
              );
              if (!hasCheckBlocker) {
                await openConfirmForLiveBill(
                  mergedRows,
                  effMode,
                  effCustId,
                  effProposed,
                  typeof nextTotalOverride === 'number' && nextTotalOverride > 0
                    ? nextTotalOverride
                    : liveBillTotalOverrideRef.current
                );
              }
              await deliverShortReply(result.message_ta, result.message_en);
              return;
            }

            const runningPaise = mergedRows.reduce(
              (s, r) => s + (r.priceUnknown ? 0 : (r.lineTotalPaise ?? Math.round(r.lineTotal * 100))),
              0
            );
            const displayPaise =
              typeof nextTotalOverride === 'number' && nextTotalOverride > 0
                ? Math.round(nextTotalOverride * 100)
                : runningPaise;
            const amtLabel = formatPaiseDisplay(displayPaise);

            const replyTa = nextProposed
              ? `புதிய வாடிக்கையாளர் ${nextProposed.name_ta}, மொத்தம் ₹${amtLabel}. சேமிக்கவா?`
              : modeFromAction
                ? `${mergedRows.length} பொருட்கள், ₹${amtLabel}. சேமிக்கவா?`
                : `${mergedRows.length} பொருட்கள், மொத்தம் ₹${amtLabel}. கேஷா, கடனா?`;
            const replyEn = nextProposed
              ? `New customer ${nextProposed.name_en}, total Rs ${amtLabel}. Save now?`
              : modeFromAction
                ? `${mergedRows.length} items, Rs ${amtLabel}. Save now?`
                : `${mergedRows.length} items, total Rs ${amtLabel}. Cash or credit?`;

            await deliverShortReply(replyTa, replyEn);
            return;
          }
        }

        if (result.status === 'needs_repeat') {
          if (!trimmed && audio && result.parser_mode === 'rules') {
            setManualEntryOpen(true);
            setBasicModeNotice(result.notice || 'Basic mode');
          }
          setUtteranceStatus({
            phase: 'clarify',
            heard: returnedTranscript || heardPreview,
            detail: result.message_en || 'Please repeat clearly.',
            parserMode: result.parser_mode,
          });
          await deliverShortReply(
            result.message_ta || 'தெளிவாகக் கேட்கவில்லை. மீண்டும் சொல்லுங்கள்.',
            result.message_en || 'Please repeat clearly.'
          );
          return;
        }

        if (result.status === 'needs_clarification' && result.pending) {
          if (!pendingClarification) {
            preClarificationRowsRef.current = updatedExistingRows;
          }
          // Make unknown/ambiguous catalog additions immediately visible on the bill as Price needed
          if (
            (result.pending.reason === 'confirm_catalog_suggestion' ||
              result.pending.reason === 'confirm_new_catalog_item') &&
            result.pending.unresolved_item
          ) {
            const unres = result.pending.unresolved_item;
            const pendingLineId = result.pending.target_line_id || `clarify-${generateKey()}`;
            result.pending.target_line_id = pendingLineId;
            commitBillDraftState((state) =>
              applyProposeNewProductToBill(state, {
                line_id: pendingLineId,
                spoken_phrase: unres.spoken_phrase,
                name_ta: unres.spoken_phrase,
                name_en: unres.spoken_phrase,
                quantity: unres.qty,
                unit: unres.unit,
              })
            );
          }
          setPendingClarification(result.pending);
          setUtteranceStatus({
            phase: 'clarify',
            heard: returnedTranscript || heardPreview,
            detail: result.pending.question_en,
            parserMode: result.parser_mode,
          });
          await deliverShortReply(result.pending.question_ta, result.pending.question_en);
          return;
        }

        preClarificationRowsRef.current = [];
        setPendingClarification(null);

        if (result.status === 'completed_readonly') {
          const reminderAction = result.actions.find(
            (a) => a.intent === 'whatsapp_reminder' && a.read_only_result
          );
          const waUrl = reminderAction?.read_only_result?.whatsapp_url ?? null;
          const isPureCancel = Boolean(
            result.cancellations && result.cancellations.length > 0 && result.actions.length === 0
          );
          setUtteranceStatus({
            phase: 'added',
            heard: returnedTranscript || heardPreview,
            detail: result.message_en || 'Updated',
            parserMode: result.parser_mode,
          });
          await deliverShortReply(
            result.message_ta,
            result.message_en,
            waUrl,
            isPureCancel ? 3000 : undefined
          );
          return;
        }

        if (result.status === 'ready' && result.actions.length === 1) {
          setUtteranceStatus({
            phase: 'added',
            heard: returnedTranscript || heardPreview,
            detail: result.message_en || 'Ready to confirm',
            parserMode: result.parser_mode,
          });
          const opened = await openServerDraftForAction(result.actions[0]);
          if (opened) {
            await deliverShortReply(result.message_ta, result.message_en);
          }
          return;
        }

        if (result.status === 'ready' && result.actions.length > 1) {
          setConfirmError(null);
          setConfirmActionResults(null);
          setConfirmActions(result.actions);
          setCommitStatus('review');
          setUtteranceStatus({
            phase: 'added',
            heard: returnedTranscript || heardPreview,
            detail: `Prepared ${result.actions.length} actions`,
            parserMode: result.parser_mode,
          });
          await deliverShortReply(result.message_ta, result.message_en);
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        const reasonText = err instanceof Error ? err.message : 'Could not understand speech';
        setUtteranceStatus({
          phase: 'error',
          heard: heardPreview,
          detail: reasonText,
          retryPayload: { text: trimmed, confidence: sttConfidence, audio },
        });
        await deliverShortReply(
          'புரிந்துகொள்ள முடியவில்லை. மீண்டும் சொல்லுங்கள்.',
          reasonText
        );
      } finally {
        if (parseAbortRef.current === controller) {
          parseAbortRef.current = null;
          setParsing(false);
          if (!voiceConversationActiveRef.current) {
            voice.setState('idle');
          }
        }
      }
    },
    [
      buildBillRowsFromItems,
      commitBillDraftState,
      deliverShortReply,
      handleCancelConfirm,
      invalidateDraftConfirmation,
      mergeCatalogIntoState,
      openConfirmForLiveBill,
      openServerDraftForAction,
      pendingClarification,
      requoteBillRows,
      resetLiveBillDraft,
      voice,
    ]
  );

  submitCommandRef.current = submitCommandText;

  // Expose window hooks for automated E2E verification (simulated Live & manual text replay)
  useEffect(() => {
    window.kuralkhataSay = async (text: string) => {
      setActiveTab('home');
      await voice.streamWordsToTape(text);
      await submitCommandRef.current(text, 0.96);
    };
    window.kuralkhataTestLiveAction = (payload: LiveTalkActionPayload) => {
      setActiveTab('home');
      handleLiveActionRef.current(payload);
    };
    window.kuralkhataTestLiveTranscript = (text: string, opts) => {
      setActiveTab('home');
      const isFinal = opts?.isFinal !== false;
      const endpointReliable = opts?.endpointReliable !== false && isFinal;
      const activeSess = liveTalkControlRef.current?.getActiveSessionId();
      const sessionId = opts?.sessionId ?? activeSess ?? 1;
      const utteranceId =
        opts?.utteranceId ?? `test-u-${++testTranscriptSeqRef.current}`;
      handleLiveInputTranscriptRef.current({
        sessionId,
        utteranceId,
        chunk: text,
        utterance: text,
        isFinal,
        endpointReliable,
      });
    };
    window.kuralkhataTestLiveUnavailable = (message?: string) => {
      setActiveTab('home');
      handleLiveUnavailable(message);
    };
    return () => {
      delete window.kuralkhataSay;
      delete window.kuralkhataTestLiveAction;
      delete window.kuralkhataTestLiveTranscript;
      delete window.kuralkhataTestLiveUnavailable;
    };
  }, [handleLiveUnavailable, voice]);

  const handleFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    const text = inputText.trim();
    if (!text) return;
    void (async () => {
      await voice.streamWordsToTape(text);
      await submitCommandText(text, 1);
    })();
  };

  const stopAllVoiceEngines = useCallback(() => {
    liveVoiceCoordinatorRef.current.invalidatePendingSpeech();
    liveTalk.invalidatePendingUtterance();
    liveTalk.endSession();
    voice.endConversation();
    setLiveTalkEnabled(false);
  }, [liveTalk, voice]);

  const startLiveEngine = useCallback(() => {
    if (meta && !meta.gemini_configured) {
      handleLiveUnavailable(LIVE_TAMIL_MESSAGES.liveUnavailableFallback);
      return;
    }
    const { generation } = voiceEngineGuardRef.current.beginStart('live', stopAllVoiceEngines);
    activeMicGenerationRef.current = generation;
    syncMicGuardState();
    setLiveTalkNotice(null);
    setLiveHelperText(LIVE_TAMIL_MESSAGES.ready);
    liveHelperTurnDoneRef.current = true;
    setLiveTalkEnabled(true);
    void liveTalk.startSession(buildCurrentLiveUiState());
  }, [buildCurrentLiveUiState, handleLiveUnavailable, liveTalk, meta, stopAllVoiceEngines, syncMicGuardState]);

  const startBrowserFallbackEngine = useCallback(() => {
    if (!voice.micSupported) {
      setManualEntryOpen(true);
      return;
    }
    const { generation } = voiceEngineGuardRef.current.beginStart('browser', stopAllVoiceEngines);
    activeMicGenerationRef.current = generation;
    syncMicGuardState();
    setLiveTalkNotice(null);
    voice.startConversation();
  }, [stopAllVoiceEngines, syncMicGuardState, voice]);

  // Single primary billing mic toggle:
  // - Running (Live or Browser fallback) -> stop & release mic immediately without discarding bill
  // - After Live failure (when browser speech is supported) -> reuse SAME primary control in explicit browser fallback
  // - Otherwise -> start Gemini Live
  const handleToggleLiveTalk = () => {
    if (micEngine !== 'none' || liveTalkEnabled || liveTalk.conversationActive || voice.conversationActive) {
      voiceEngineGuardRef.current.markStopped(stopAllVoiceEngines);
      syncMicGuardState();
      setLiveTalkNotice(null);
      return;
    }
    if (micVisualState === 'failure' && micFallbackReady && voice.micSupported) {
      startBrowserFallbackEngine();
      return;
    }
    startLiveEngine();
  };

  const handleUpdateBillRow = (
    rowId: string,
    patch: { qty?: number; lineTotalPaise?: number; lineTotal?: number; quantityConfirmed?: boolean }
  ) => {
    invalidateDraftConfirmation();
    setLiveBillTotalOverride(null);
    const next = commitBillDraftState((state) =>
      setBillDraftRows(
        state,
        state.rows.map((row) => {
          if (row.id !== rowId) return row;
          const nextQty = patch.qty ?? row.qty;
          const nextQtyConfirmed =
            patch.quantityConfirmed !== undefined ? patch.quantityConfirmed : row.quantityConfirmed;

          if (patch.lineTotalPaise !== undefined || patch.lineTotal !== undefined) {
            const linePaise =
              patch.lineTotalPaise !== undefined
                ? patch.lineTotalPaise
                : Math.round((patch.lineTotal ?? 0) * 100);
            const unitPaise = Math.round(linePaise / Math.max(0.001, nextQty));
            return {
              ...row,
              qty: nextQty,
              unitPricePaise: unitPaise,
              unitPrice: unitPaise / 100,
              lineTotalPaise: linePaise,
              lineTotal: linePaise / 100,
              explicitPrice: true,
              priceUnknown: linePaise <= 0,
              priceReason: undefined,
              pendingClarification: false,
              quoteError: null,
              quantityConfirmed: nextQtyConfirmed,
            };
          }

          if (patch.quantityConfirmed !== undefined && patch.qty === undefined) {
            return {
              ...row,
              quantityConfirmed: nextQtyConfirmed,
            };
          }

          const priced = calculateRowPrice(
            row.item,
            nextQty,
            row.unit,
            priceListRef.current,
            lexiconRef.current
          );
          return {
            ...row,
            qty: nextQty,
            displayQty: undefined,
            unitPrice: priced.unitPrice,
            unitPricePaise: Math.round(priced.unitPrice * 100),
            lineTotal: priced.lineTotal,
            lineTotalPaise: Math.round(priced.lineTotal * 100),
            priceUnknown: priced.priceUnknown,
            priceReason: priced.priceReason,
            explicitPrice: false,
            quantityConfirmed: nextQtyConfirmed,
          };
        })
      )
    );
    void requoteBillRows(next.rows);
  };

  const handleAddManualItem = (spec: { catalogItem: CatalogItemRecord; qty: number; unit: string }) => {
    invalidateDraftConfirmation();
    setLiveBillTotalOverride(null);
    const unitPricePaise =
      typeof spec.catalogItem.default_price_paise === 'number' && spec.catalogItem.default_price_paise > 0
        ? spec.catalogItem.default_price_paise
        : typeof spec.catalogItem.default_price_inr === 'number' && spec.catalogItem.default_price_inr > 0
          ? Math.round(spec.catalogItem.default_price_inr * 100)
          : 0;
    const estPaise = unitPricePaise > 0 ? Math.round(unitPricePaise * spec.qty) : 0;
    const next = commitBillDraftState((state) =>
      applyAddItemsToBill(state, [
        {
          canonical_item: spec.catalogItem.name_en,
          tamil_label: spec.catalogItem.name_ta || spec.catalogItem.name_en,
          quantity: spec.qty,
          unit: spec.unit || spec.catalogItem.unit,
          catalog_item_id: spec.catalogItem.id,
          unit_price_paise: unitPricePaise,
          amount_paise: estPaise,
          price_unknown: unitPricePaise <= 0,
          price_reason: unitPricePaise <= 0 ? 'unknown_item' : undefined,
        },
      ])
    );
    void requoteBillRows(next.rows);
  };

  const handleRemoveBillRow = (rowId: string) => {
    invalidateDraftConfirmation();
    setLiveBillTotalOverride(null);
    commitBillDraftState((state) => removeBillDraftRow(state, rowId));
  };

  const handlePaymentModeSelect = (mode: PaymentMode) => {
    invalidateDraftConfirmation();
    setLiveBillPaymentMode(mode);
    if (mode !== 'credit') {
      setLiveBillCustomerId(null);
      setProposedCustomer(null);
      if (pendingClarification?.reason === 'missing_payment_mode') {
        setPendingClarification(null);
      }
    }
  };

  const handleCustomerSelect = (id: number | null) => {
    invalidateDraftConfirmation();
    setLiveBillCustomerId(id);
    if (id) {
      setProposedCustomer(null);
      if (
        pendingClarification &&
        (pendingClarification.reason === 'disambiguate_customer' ||
          pendingClarification.reason === 'missing_customer' ||
          pendingClarification.reason === 'new_customer_confirm')
      ) {
        setPendingClarification(null);
      }
    }
  };

  // Explicit entry_id reversal via immutable server confirmation draft
  const handleRequestUndoEntry = (entry: LedgerEntryRecord) => {
    void openServerDraftForAction({
      action_index: 0,
      intent: 'undo',
      idempotency_key: generateKey(),
      target_entry_id: entry.id,
      items: entry.items,
      amount_paise: entry.amount_paise ?? Math.round(entry.amount_inr * 100),
      amount_inr: entry.amount_inr,
      confidence: 1,
      low_confidence: false,
      requires_confirmation: true,
      summary_en: `Reverse entry #${entry.id}`,
      summary_ta: `பதிவு #${entry.id} ரத்து செய்யவா?`,
    });
  };

  const handleUndoToastEntry = () => {
    if (!savedToast?.entryId) return;
    const target = entries.find((e) => e.id === savedToast.entryId);
    if (target) {
      if (!target.is_reversed) handleRequestUndoEntry(target);
      return;
    }
    void openServerDraftForAction({
      action_index: 0,
      intent: 'undo',
      idempotency_key: generateKey(),
      target_entry_id: savedToast.entryId,
      items: [],
      confidence: 1,
      low_confidence: false,
      requires_confirmation: true,
      summary_en: `Reverse entry #${savedToast.entryId}`,
      summary_ta: `பதிவு #${savedToast.entryId} ரத்து செய்யவா?`,
    });
  };

  const handleResetDemo = async () => {
    setResettingDemo(true);
    try {
      await api.resetDemo();
      clearPendingOpStorage(currentShopId);
      setRecoveredPendingOp(null);
      setPendingClarification(null);
      resetLiveBillDraft();
      setAssistantReply({
        ta: 'மாதிரி தரவுகள் மீட்டமைக்கப்பட்டன.',
        en: 'Demo data reset.',
      });
      await loadAll();
    } catch (err) {
      setAssistantReply({
        ta: 'மாதிரி தரவை மீட்டமைக்க முடியவில்லை.',
        en: err instanceof Error ? err.message : 'Demo reset failed',
      });
    } finally {
      setResettingDemo(false);
    }
  };

  const timezone = meta?.timezone || 'Asia/Kolkata';

  // Authoritative daily summary — NEVER show ₹0 when dashboard failed to load; show "unavailable"!
  const dashboardUnavailable = Boolean(loadError) || (!loadingData && !dashboard);
  const todaySalesPaise =
    dashboard?.today_total_sales_paise ??
    (typeof dashboard?.today_total_sales_inr === 'number'
      ? Math.round(dashboard.today_total_sales_inr * 100)
      : null);
  const todayRepaymentsPaise =
    dashboard?.today_repayments_paise ??
    (typeof dashboard?.today_repayments_inr === 'number'
      ? Math.round(dashboard.today_repayments_inr * 100)
      : null);
  const todayCreditPaise =
    dashboard?.today_credit_given_paise ??
    (typeof dashboard?.today_credit_given_inr === 'number'
      ? Math.round(dashboard.today_credit_given_inr * 100)
      : null);
  const totalOutstandingPaise =
    dashboard?.total_pending_credit_paise ??
    (typeof dashboard?.total_pending_credit_inr === 'number'
      ? Math.round(dashboard.total_pending_credit_inr * 100)
      : null);

  const activeVoiceState =
    micEngine === 'live'
      ? liveTalk.state
      : micEngine === 'browser'
        ? voice.state
        : 'idle';
  const activeTapeWords =
    micEngine === 'live'
      ? liveTalk.tapeWords
      : micEngine === 'browser'
        ? voice.tapeWords
        : [];
  const activeWaveformBars =
    micEngine === 'live'
      ? liveTalk.waveformBars
      : micEngine === 'browser'
        ? voice.waveformBars
        : [];
  const isPrimaryMicActive = micEngine !== 'none';
  const primaryMicSpec = getBillingMicLabel(micVisualState, micEngine);
  const primaryMicActionLabel =
    micVisualState === 'failure' && micFallbackReady && voice.micSupported
      ? 'உலாவி குரல்'
      : primaryMicSpec.actionTa;

  // Distinct visible flow state (pure Tamil labels)
  const currentFlowStage: FlowStage =
    submittingConfirm && commitStatus !== 'saved'
      ? 'saving'
      : commitStatus === 'pending_unknown'
        ? 'pending_unknown'
        : activeDraft || confirmActions.length > 0
          ? 'review'
          : parsing || activeVoiceState === 'thinking'
            ? 'processing'
            : activeVoiceState === 'listening' || activeVoiceState === 'speaking'
              ? 'listening'
              : savedToast
                ? 'saved'
                : 'idle';
  const flowBadge = flowStageBadge(currentFlowStage);

  return (
    <div className="min-h-[100dvh] flex flex-col khata-paper text-[#1C1917] overflow-x-hidden">
      {/* Clean Top Bar */}
      <header className="sticky top-0 z-30 border-b-2 border-[#C7B797] bg-[#FAF5E6] safe-top">
        <div className="mx-auto max-w-5xl px-3 sm:px-4 h-[60px] flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h1 className="text-[17px] sm:text-[20px] font-extrabold tracking-tight text-[#1C1917] truncate leading-tight">
              குரல் கணக்கு
            </h1>
            <p className="text-[11px] sm:text-[12px] font-semibold text-[#574C3F] truncate">
              {meta?.shop_name || 'Sri Murugan Maligai'}
            </p>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <span
              data-testid="flow-stage-badge"
              className={`rounded-lg border px-1.5 sm:px-2 py-0.5 sm:py-1 text-[10px] sm:text-[11px] font-extrabold whitespace-nowrap ${flowBadge.tone}`}
            >
              {flowBadge.label}
            </span>

            <button
              type="button"
              data-testid="quick-mute-btn"
              onClick={() => handleVoiceEnabledChange(!voiceEnabled)}
              aria-label={voiceEnabled ? 'Mute voice replies' : 'Unmute voice replies'}
              className={`min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-xl border ${
                voiceEnabled
                  ? 'bg-[#FFFDF5] border-[#C7B797] text-[#1C1917]'
                  : 'bg-[#FEE2E2] border-[#FCA5A5] text-[#991B1B]'
              }`}
            >
              {voiceEnabled ? <Volume2 className="h-4 w-4" /> : <VolumeX className="h-4 w-4" />}
            </button>

            <button
              type="button"
              data-testid="settings-btn"
              onClick={() => setActiveTab(activeTab === 'settings' ? 'home' : 'settings')}
              aria-label="Open Settings"
              className={`min-h-[44px] min-w-[44px] inline-flex items-center justify-center gap-1.5 rounded-xl border px-2.5 font-bold text-[14px] ${
                activeTab === 'settings'
                  ? 'bg-[#1C1917] border-[#1C1917] text-[#FAF5E6]'
                  : 'bg-[#FFFDF5] border-[#C7B797] text-[#1C1917]'
              }`}
            >
              <Settings className="h-5 w-5 shrink-0" />
              <span className="hidden sm:inline">அமைப்புகள்</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main
        className={`flex-1 mx-auto w-full max-w-5xl px-4 py-4 ${
          activeVoiceState === 'listening' ? 'pb-44' : 'pb-28'
        }`}
      >
        {/* Storage & Read-Only Banners */}
        {meta?.storage_mode === 'volatile_demo' && (
          <div
            data-testid="storage-mode-banner"
            role="status"
            className="mb-3 rounded-xl border-2 border-[#D99B00] bg-[#FEF9E7] px-3.5 py-2 text-[13px] font-extrabold text-[#92400E]"
          >
            DEMO DATA - NOT SAVED · தற்காலிக மாதிரி தரவு (in-memory demo resets on restart)
          </div>
        )}
        {(meta?.storage_mode === 'postgres_unavailable' || meta?.writes_blocked) && (
          <div
            data-testid="db-unavailable-banner"
            role="alert"
            className="mb-3 rounded-xl border border-[#FCA5A5] bg-[#FEE2E2] px-3.5 py-2.5 text-[14px] font-extrabold text-[#991B1B]"
          >
            தரவுத்தளம் இணைக்கப்படவில்லை · Database unavailable — read-only mode, writes disabled until PostgreSQL reconnects.
          </div>
        )}

        {/* Pending/Unknown Operation Recovery Banner across reloads */}
        {recoveredPendingOp && !authLocked && (
          <div
            data-testid="recovered-pending-op-banner"
            role="alert"
            className="mb-3 rounded-xl border-2 border-[#B91C1C] bg-[#FEE2E2] p-3.5 flex flex-wrap items-center justify-between gap-2"
          >
            <div className="min-w-0">
              <p className="text-[14px] font-extrabold text-[#991B1B]">
                Pending / Unknown save · நிலை உறுதிப்படுத்தப்படவில்லை
              </p>
              <p className="text-[12px] font-bold text-[#7F1D1D]">
                {recoveredPendingOp.summary_ta} (₹{formatPaiseDisplay(recoveredPendingOp.total_paise)}) · Op {recoveredPendingOp.operation_id.slice(0, 8)}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleRetryRecoveredPendingOp()}
                disabled={savingBill}
                className="min-h-[44px] rounded-xl bg-[#B91C1C] text-white px-3.5 text-[13px] font-extrabold"
              >
                Check / Retry
              </button>
              <button
                type="button"
                onClick={() => {
                  clearPendingOpStorage(currentShopId);
                  setRecoveredPendingOp(null);
                }}
                className="min-h-[44px] rounded-xl border border-[#B91C1C] bg-white text-[#991B1B] px-3 text-[13px] font-bold"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {authLocked ? (
          <section
            aria-label="Shop Sign In Required"
            data-testid="auth-lock-card"
            className="mx-auto max-w-md khata-card rounded-2xl p-6 space-y-4 mt-4"
          >
            <div className="flex items-center gap-3">
              <div className="h-11 w-11 rounded-xl bg-[#F7EED8] border border-[#C7B797] flex items-center justify-center">
                <Lock className="h-5 w-5 text-[#1C1917]" />
              </div>
              <div>
                <h2 className="text-[20px] font-extrabold text-[#1C1917]">
                  கடை உள்நுழைவு · Shop Sign In
                </h2>
                <p className="text-[13px] font-semibold text-[#574C3F]">
                  Enter shop code &amp; PIN to unlock {meta?.shop_name || 'KuralKhata'}
                </p>
              </div>
            </div>
            <form onSubmit={(e) => void handlePasscodeUnlock(e)} className="space-y-3">
              <input
                type="text"
                data-testid="shop-code-input"
                value={shopCodeInput}
                onChange={(e) => setShopCodeInput(e.target.value)}
                placeholder="Shop Code (optional, e.g. MURUGAN01)"
                autoComplete="username"
                className="w-full min-h-[52px] rounded-xl border border-[#C7B797] bg-white px-4 text-[16px] font-bold text-[#1C1917]"
              />
              <input
                type="password"
                data-testid="shop-passcode-input"
                value={passcodeInput}
                onChange={(e) => setPasscodeInput(e.target.value)}
                placeholder="Shop PIN"
                autoComplete="current-password"
                className="w-full min-h-[56px] rounded-xl border border-[#C7B797] bg-white px-4 text-[18px] font-bold text-[#1C1917]"
              />
              {passcodeError && (
                <p className="text-[14px] font-bold text-[#B91C1C]" role="alert">
                  {passcodeError}
                </p>
              )}
              <button
                type="submit"
                data-testid="shop-passcode-submit"
                disabled={unlockingAuth || !passcodeInput.trim()}
                className="w-full min-h-[56px] rounded-xl bg-[#15803D] text-white font-extrabold text-[17px] disabled:opacity-50"
              >
                {unlockingAuth ? 'திறக்கிறது...' : 'திற · Unlock Shop'}
              </button>
            </form>
          </section>
        ) : (
          <>
            {activeTab === 'home' && (
              <div className="space-y-4 lg:grid lg:grid-cols-12 lg:gap-6 lg:space-y-0 lg:items-start">
                {/* Primary Column */}
                <div className="space-y-4 lg:col-span-7">
                  {/* Asia/Kolkata Daily Summary Card */}
                  <section
                    aria-label="Today's Totals"
                    data-testid="summary-grid"
                    className="khata-card rounded-2xl overflow-hidden"
                  >
                    <div className="grid grid-cols-2 divide-x divide-[#DFD3B8]">
                      <div className="p-3.5 sm:p-4">
                        <div className="text-[14px] font-extrabold text-[#1C1917]">
                          இன்றைய விற்பனை
                        </div>
                        <div className="text-[11px] font-semibold text-[#574C3F]">
                          Today&apos;s Sales ({dashboard?.date_ist || 'IST'})
                        </div>
                        <div
                          data-testid="card-total-sales"
                          className="mt-1 font-slab tabular-nums text-[26px] sm:text-[30px] font-bold text-[#15803D] leading-none"
                        >
                          {loadingData
                            ? '—'
                            : dashboardUnavailable || todaySalesPaise === null
                              ? 'unavailable'
                              : `₹${formatPaiseDisplay(todaySalesPaise)}`}
                        </div>
                      </div>

                      <div className="p-3.5 sm:p-4">
                        <div className="text-[14px] font-extrabold text-[#1C1917]">
                          இன்றைய கடன்
                        </div>
                        <div className="text-[11px] font-semibold text-[#574C3F]">Credit Given</div>
                        <div
                          data-testid="card-credit-given"
                          className="mt-1 font-slab tabular-nums text-[26px] sm:text-[30px] font-bold text-[#B91C1C] leading-none"
                        >
                          {loadingData
                            ? '—'
                            : dashboardUnavailable || todayCreditPaise === null
                              ? 'unavailable'
                              : `₹${formatPaiseDisplay(todayCreditPaise)}`}
                        </div>
                      </div>
                    </div>

                    {/* Collections + Total Outstanding Strip */}
                    <div className="border-t border-[#DFD3B8] bg-[#FAF5E6] px-3.5 sm:px-4 py-2.5 grid grid-cols-2 gap-2">
                      <div>
                        <div className="text-[11px] font-extrabold text-[#574C3F]">
                          இன்றைய வரவு · Collections
                        </div>
                        <div
                          data-testid="card-today-collections"
                          className="font-slab tabular-nums text-[19px] font-bold text-[#15803D]"
                        >
                          {loadingData
                            ? '—'
                            : dashboardUnavailable || todayRepaymentsPaise === null
                              ? 'unavailable'
                              : `₹${formatPaiseDisplay(todayRepaymentsPaise)}`}
                        </div>
                      </div>
                      <div className="text-right">
                        <div className="text-[11px] font-extrabold text-[#574C3F]">
                          மொத்த பாக்கி · Outstanding
                        </div>
                        <div
                          data-testid="card-pending-credit"
                          className="font-slab tabular-nums text-[19px] font-bold text-[#B91C1C]"
                        >
                          {loadingData
                            ? '—'
                            : dashboardUnavailable || totalOutstandingPaise === null
                              ? 'unavailable'
                              : `₹${formatPaiseDisplay(totalOutstandingPaise)}`}
                        </div>
                      </div>
                    </div>
                  </section>

                  {/* Single Primary Billing Mic Card (Live default + explicit browser fallback on same control) */}
                  <section
                    aria-label="Live Voice Assistant"
                    data-testid="live-primary-card"
                    className={`khata-card rounded-2xl p-4 space-y-3 border-2 transition-colors ${
                      isPrimaryMicActive
                        ? 'border-[#15803D] bg-[#F4FBF6]'
                        : micVisualState === 'failure'
                          ? 'border-[#FCA5A5] bg-[#FFFDF5]'
                          : 'border-[#C7B797] bg-[#FFFDF5]'
                    }`}
                  >
                    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            id="live-talk-label"
                            className="text-[19px] font-extrabold text-[#1C1917] leading-tight"
                          >
                            நேரலை பேச்சு · Live
                          </span>
                          <span
                            data-testid="live-status-pill"
                            className={`rounded-lg border px-2 py-0.5 text-[12px] font-extrabold ${
                              micVisualState === 'failure'
                                ? 'bg-[#FEE2E2] text-[#991B1B] border-[#FCA5A5]'
                                : micVisualState === 'listening'
                                  ? 'bg-[#DCFCE7] text-[#166534] border-[#86EFAC]'
                                  : micVisualState === 'connecting'
                                    ? 'bg-[#E0F2FE] text-[#075985] border-[#38BDF8]'
                                    : 'bg-[#FAF5E6] text-[#574C3F] border-[#C7B797]'
                            }`}
                          >
                            {primaryMicSpec.ta}
                          </span>
                          {primaryMicSpec.engineBadgeTa && (
                            <span
                              data-testid="billing-mic-engine-badge"
                              className="rounded-lg border border-[#D99B00] bg-[#FEF9E7] px-2 py-0.5 text-[11px] font-extrabold text-[#92400E]"
                            >
                              {primaryMicSpec.engineBadgeTa}
                            </span>
                          )}
                        </div>
                        <p className="text-[13px] font-semibold text-[#574C3F] mt-1">
                          {micEngine === 'browser'
                            ? 'உலாவி குரல் வழியாக பொருட்களைச் சொல்லுங்கள்'
                            : isPrimaryMicActive
                              ? 'பொருட்கள் பேசப் பேச பில் தானாக சேரும்'
                              : 'இயக்கி பேசினால் பில் தானாக உருவாகும்'}
                        </p>
                      </div>

                      <button
                        type="button"
                        role="switch"
                        aria-checked={isPrimaryMicActive}
                        aria-labelledby="live-talk-label"
                        data-testid="live-talk-toggle"
                        onClick={handleToggleLiveTalk}
                        className={`w-full sm:w-auto min-h-[54px] sm:min-w-[148px] shrink-0 inline-flex items-center justify-center gap-2 rounded-2xl border-2 px-4 text-[16px] font-extrabold transition active:scale-[0.98] ${
                          isPrimaryMicActive
                            ? 'border-[#14532D] bg-[#15803D] text-white'
                            : 'border-[#1C1917] bg-[#EAB308] text-[#1C1917]'
                        }`}
                      >
                        {isPrimaryMicActive ? (
                          <>
                            <Mic className="h-5 w-5" />
                            <span>நிறுத்து</span>
                          </>
                        ) : (
                          <>
                            <MicOff className="h-5 w-5" />
                            <span>{primaryMicActionLabel}</span>
                          </>
                        )}
                      </button>
                    </div>

                    {isPrimaryMicActive && (
                      <div className="rounded-xl border border-[#DFD3B8] bg-[#FFFDF5] px-3.5 py-2.5 space-y-2">
                        <div className="flex items-center justify-between gap-3">
                          <div className="flex items-end gap-1 h-6" aria-hidden="true">
                            {activeWaveformBars.map((level, idx) => (
                              <span
                                key={idx}
                                className="w-1.5 rounded-full bg-[#15803D] transition-all duration-100"
                                style={{ height: `${Math.max(20, Math.round(level * 100))}%` }}
                              />
                            ))}
                          </div>
                          {micEngine === 'live' && liveTalk.state === 'speaking' && (
                            <button
                              type="button"
                              onClick={liveTalk.interruptAndListen}
                              className="min-h-[36px] rounded-lg border border-[#C7B797] bg-[#FAF5E6] px-2.5 text-[12px] font-extrabold text-[#1C1917]"
                            >
                              இடைமறி · Speak now
                            </button>
                          )}
                        </div>

                        {activeTapeWords.length > 0 && (
                          <p
                            data-testid="live-heard-words"
                            className="text-[14px] font-bold text-[#574C3F] truncate"
                          >
                            {activeTapeWords.map((w) => w.text).join(' ')}
                          </p>
                        )}
                      </div>
                    )}

                    {liveHelperText && (
                      <p
                        data-testid="live-helper-reply"
                        role="status"
                        className="rounded-xl border border-[#DFD3B8] bg-[#FAF5E6] px-3.5 py-2 text-[16px] font-extrabold text-[#1C1917]"
                      >
                        {liveHelperText}
                      </p>
                    )}

                    {liveTalkNotice && (
                      <div
                        data-testid="live-talk-notice"
                        role="alert"
                        className="rounded-xl border border-[#FCA5A5] bg-[#FEE2E2] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-[14px] font-extrabold text-[#991B1B]"
                      >
                        <span className="min-w-0 flex-1">{liveTalkNotice}</span>
                        <button
                          type="button"
                          data-testid="live-retry-btn"
                          onClick={startLiveEngine}
                          className="min-h-[40px] shrink-0 rounded-lg bg-[#991B1B] px-3 py-1.5 text-[13px] font-extrabold text-white"
                        >
                          மீண்டும் முயற்சி · Retry
                        </button>
                      </div>
                    )}
                  </section>

                  {/* Error State Banner */}
                  {loadError && (
                    <div
                      role="alert"
                      className="rounded-xl border border-[#FCA5A5] bg-[#FEE2E2] p-3.5 flex items-center justify-between gap-3"
                    >
                      <div className="flex items-center gap-2 text-[#991B1B] font-bold text-[15px]">
                        <AlertCircle className="h-5 w-5 shrink-0" />
                        <span>{loadError}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => void loadAll()}
                        className="min-h-[48px] shrink-0 rounded-xl bg-[#B91C1C] px-4 text-white font-bold text-[14px]"
                      >
                        மீண்டும் / Retry
                      </button>
                    </div>
                  )}

                  {/* Assistant Short Reply Card (Tamil-only text when in Live mode) */}
                  {assistantReply && (
                    <div
                      data-testid="assistant-reply"
                      className="khata-card rounded-2xl p-4 space-y-2 border-[#D99B00]"
                    >
                      <p className="text-[20px] font-extrabold text-[#1C1917] leading-snug">
                        {assistantReply.ta}
                      </p>
                      {!liveTalkEnabled && assistantReply.en && (
                        <p className="text-[14px] font-semibold text-[#574C3F]">{assistantReply.en}</p>
                      )}
                      {assistantReply.whatsappUrl && (
                        <a
                          href={assistantReply.whatsappUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex min-h-[52px] items-center justify-center gap-2 rounded-xl bg-[#15803D] px-4 py-2 text-[15px] font-extrabold text-white"
                        >
                          <MessageCircle className="h-5 w-5" />
                          <span>வாட்ஸ்அப்பில் அனுப்பு · Open WhatsApp</span>
                        </a>
                      )}
                    </div>
                  )}

                  {/* Clarification / Disambiguation Card */}
                  {pendingClarification && (
                    <ClarificationCard
                      pending={pendingClarification}
                      disabled={parsing}
                      onQuickReply={(val) => {
                        if (
                          pendingClarification.reason === 'disambiguate_line_replacement' &&
                          val === 'no'
                        ) {
                          setPendingClarification(null);
                          return;
                        }

                        if (
                          liveTalk.conversationActive &&
                          pendingClarification.reason === 'disambiguate_customer'
                        ) {
                          const hashMatch = val.match(/#(\d+)/);
                          const chosen = hashMatch
                            ? pendingClarification.candidates?.find(
                                (c) => c.id === Number(hashMatch[1])
                              )
                            : undefined;
                          if (chosen) {
                            setLiveBillCustomerId(chosen.id);
                            setProposedCustomer(null);
                            setLiveBillPaymentMode('credit');
                            setPendingClarification(null);
                            liveTalk.sendText(`${chosen.name} ${chosen.area}`);
                            return;
                          }
                        }

                        if (
                          liveTalk.conversationActive &&
                          (pendingClarification.reason === 'confirm_catalog_suggestion' ||
                            pendingClarification.reason === 'confirm_new_catalog_item')
                        ) {
                          const spec = pendingClarification.unresolved_item;
                          const targetLineId = pendingClarification.target_line_id ?? null;
                          if (val === 'no') {
                            if (targetLineId) {
                              commitBillDraftState((state) => removeBillDraftRow(state, targetLineId));
                            }
                            setPendingClarification(null);
                            liveTalk.sendText('no, skip that item');
                            return;
                          }
                          if (val.startsWith('learn_alias:') && spec) {
                            const rest = val.slice('learn_alias:'.length);
                            const sepIdx = rest.indexOf(':');
                            const itemId = Number(sepIdx > 0 ? rest.slice(0, sepIdx) : rest);
                            const alias = (
                              sepIdx > 0 ? rest.slice(sepIdx + 1) : spec.spoken_phrase
                            ).trim();
                            if (Number.isInteger(itemId) && itemId > 0 && alias) {
                              void (async () => {
                                try {
                                  const saved = await api.saveCatalogAlias({ item_id: itemId, alias });
                                  const catalogRes = await api.getCatalog().catch(() => null);
                                  if (catalogRes?.items) mergeCatalogIntoState(catalogRes.items);
                                  invalidateDraftConfirmation();
                                  const next = commitBillDraftState((state) =>
                                    applyAddItemsToBill(state, [
                                      {
                                        line_id: targetLineId,
                                        canonical_item: saved.item.name_en,
                                        tamil_label: saved.item.name_ta,
                                        spoken_alias: alias,
                                        quantity: spec.qty,
                                        unit: spec.unit || saved.item.unit,
                                        catalog_item_id: saved.item.id,
                                        unit_price_inr: saved.item.default_price_inr ?? 0,
                                        unit_price_paise: saved.item.default_price_paise ?? 0,
                                        amount_paise: spec.explicit_price
                                          ? Math.round((spec.amount_inr ?? 0) * 100)
                                          : undefined,
                                        line_total_inr: spec.explicit_price ? spec.amount_inr ?? 0 : 0,
                                        explicit_price: Boolean(spec.explicit_price),
                                        price_unknown:
                                          !spec.explicit_price && !saved.item.default_price_paise,
                                      },
                                    ])
                                  );
                                  void requoteBillRows(next.rows);
                                  setPendingClarification(null);
                                  liveTalk.sendText(
                                    `Confirmed: "${alias}" is ${saved.item.name_en}. Row already updated on the bill.`
                                  );
                                } catch {
                                  void submitCommandText(val);
                                }
                              })();
                              return;
                            }
                          }
                          if (val.startsWith('add_new_item:') && spec) {
                            const newName =
                              val.slice('add_new_item:'.length).trim() || spec.spoken_phrase;
                            void (async () => {
                              try {
                                const perUnitPaise =
                                  spec.explicit_price &&
                                  typeof spec.amount_inr === 'number' &&
                                  spec.qty > 0
                                    ? Math.round((spec.amount_inr * 100) / spec.qty)
                                    : null;
                                const created = await api.saveCatalogAlias({
                                  new_item: {
                                    name_en: newName,
                                    name_ta: newName,
                                    unit: spec.unit || 'unit',
                                    default_price_paise: perUnitPaise,
                                    alias: spec.spoken_phrase,
                                  },
                                });
                                const catalogRes = await api.getCatalog().catch(() => null);
                                if (catalogRes?.items) mergeCatalogIntoState(catalogRes.items);
                                invalidateDraftConfirmation();
                                const rowPaise =
                                  spec.explicit_price && typeof spec.amount_inr === 'number'
                                    ? Math.round(spec.amount_inr * 100)
                                    : 0;
                                const next = commitBillDraftState((state) =>
                                  applyAddItemsToBill(state, [
                                    {
                                      line_id: targetLineId,
                                      canonical_item: created.item.name_en,
                                      tamil_label: created.item.name_ta,
                                      spoken_alias: spec.spoken_phrase,
                                      quantity: spec.qty,
                                      unit: spec.unit || created.item.unit,
                                      catalog_item_id: created.item.id,
                                      unit_price_paise: perUnitPaise ?? 0,
                                      unit_price_inr: (perUnitPaise ?? 0) / 100,
                                      amount_paise: rowPaise,
                                      line_total_inr: rowPaise / 100,
                                      explicit_price: Boolean(spec.explicit_price),
                                      price_unknown: rowPaise <= 0,
                                      price_reason: rowPaise <= 0 ? 'unknown_item' : undefined,
                                    },
                                  ])
                                );
                                void requoteBillRows(next.rows);
                                setPendingClarification(null);
                                liveTalk.sendText(
                                  rowPaise > 0
                                    ? `Added new item ${created.item.name_en}, Rs ${formatPaiseDisplay(rowPaise)}.`
                                    : `Added new item ${created.item.name_en}. Ask the shopkeeper for its rupee price.`
                                );
                              } catch {
                                void submitCommandText(val);
                              }
                            })();
                            return;
                          }
                        }

                        void submitCommandText(val);
                      }}
                      onDismiss={() => {
                        preClarificationRowsRef.current = [];
                        setPendingClarification(null);
                      }}
                    />
                  )}

                  {/* Split / Partial Payment Review Guard (never silently marks full bill paid) */}
                  {splitPaymentReview && liveBillRows.length > 0 && (
                    <section
                      data-testid="split-payment-review"
                      role="alert"
                      aria-label="Split payment review"
                      className="khata-card rounded-2xl border-2 border-[#D99B00] bg-[#FEF9E7] p-4 space-y-3"
                    >
                      <div className="space-y-1">
                        <p className="text-[15px] font-extrabold text-[#92400E]">
                          {splitPaymentReview.summaryTa}
                        </p>
                        <p className="text-[13px] font-semibold text-[#78350F]">
                          {splitPaymentReview.summaryEn}
                        </p>
                      </div>

                      <div className="rounded-xl border border-[#E5CFA0] bg-[#FFFDF5] p-3 text-[13px] font-bold text-[#1C1917] space-y-1 tabular-nums">
                        <div className="flex justify-between">
                          <span>இன்றைய பில் · Today&apos;s Bill</span>
                          <span>₹{formatPaiseDisplay(splitPaymentReview.billTotalPaise)}</span>
                        </div>
                        {splitPaymentReview.openingBalancePaise > 0 && (
                          <div className="flex justify-between text-[#574C3F]">
                            <span>பழைய பாக்கி · Old Balance (once)</span>
                            <span>₹{formatPaiseDisplay(splitPaymentReview.openingBalancePaise)}</span>
                          </div>
                        )}
                        {splitPaymentReview.paidCashPaise > 0 && (
                          <div className="flex justify-between text-[#15803D]">
                            <span>ரொக்கம் · Cash Paid</span>
                            <span>₹{formatPaiseDisplay(splitPaymentReview.paidCashPaise)}</span>
                          </div>
                        )}
                        {splitPaymentReview.paidUpiPaise > 0 && (
                          <div className="flex justify-between text-[#15803D]">
                            <span>யூபிஐ · UPI Paid</span>
                            <span>₹{formatPaiseDisplay(splitPaymentReview.paidUpiPaise)}</span>
                          </div>
                        )}
                        <div className="flex justify-between border-t border-[#E5CFA0] pt-1 text-[#B91C1C]">
                          <span>மீதி பாக்கி · Remaining Due</span>
                          <span>₹{formatPaiseDisplay(splitPaymentReview.remainingDuePaise)}</span>
                        </div>
                      </div>

                      {splitPaymentReview.missingCustomer && (
                        <p
                          data-testid="split-missing-customer"
                          className="text-[13px] font-extrabold text-[#B91C1C]"
                        >
                          {LIVE_TAMIL_MESSAGES.askCustomerForCredit} · Select a customer below for the credit balance.
                        </p>
                      )}

                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          data-testid="split-option-credit"
                          onClick={() => {
                            setSplitPaymentReview(null);
                            setLiveBillPaymentMode('credit');
                            if (liveBillCustomerIdRef.current || proposedCustomerRef.current) {
                              void openConfirmForLiveBill(
                                liveBillRowsRef.current,
                                'credit',
                                liveBillCustomerIdRef.current,
                                proposedCustomerRef.current,
                                liveBillTotalOverrideRef.current
                              );
                            }
                          }}
                          className="min-h-[44px] rounded-xl bg-[#B91C1C] px-3.5 text-[13px] font-extrabold text-white"
                        >
                          கடன் பதிவு (பிறகு வரவு) · Credit + Log Payment
                        </button>
                        <button
                          type="button"
                          data-testid="split-option-cash"
                          onClick={() => {
                            setSplitPaymentReview(null);
                            setLiveBillPaymentMode('cash');
                            void openConfirmForLiveBill(
                              liveBillRowsRef.current,
                              'cash',
                              null,
                              null,
                              liveBillTotalOverrideRef.current
                            );
                          }}
                          className="min-h-[44px] rounded-xl border border-[#C7B797] bg-white px-3 text-[13px] font-extrabold text-[#1C1917]"
                        >
                          முழு ரொக்கம் · Full Cash
                        </button>
                        <button
                          type="button"
                          data-testid="split-option-upi"
                          onClick={() => {
                            setSplitPaymentReview(null);
                            setLiveBillPaymentMode('upi');
                            void openConfirmForLiveBill(
                              liveBillRowsRef.current,
                              'upi',
                              null,
                              null,
                              liveBillTotalOverrideRef.current
                            );
                          }}
                          className="min-h-[44px] rounded-xl border border-[#C7B797] bg-white px-3 text-[13px] font-extrabold text-[#1C1917]"
                        >
                          முழு யூபிஐ · Full UPI
                        </button>
                        <button
                          type="button"
                          data-testid="split-option-dismiss"
                          onClick={() => setSplitPaymentReview(null)}
                          className="min-h-[44px] rounded-xl border border-[#DFD3B8] bg-[#FAF5E6] px-3 text-[13px] font-bold text-[#574C3F]"
                        >
                          மூடு · Dismiss
                        </button>
                      </div>
                    </section>
                  )}

                  {/* Mobile Live Bill */}
                  <div className="lg:hidden">
                    <LiveBillLedger
                      rows={liveBillRows}
                      paymentMode={liveBillPaymentMode}
                      selectedCustomerId={liveBillCustomerId}
                      proposedCustomer={proposedCustomer}
                      explicitBillTotal={liveBillTotalOverride}
                      writesBlocked={Boolean(meta?.writes_blocked)}
                      blockedReason={
                        pendingClarification
                          ? 'கேள்விக்கு பதில் அளிக்கவும் / Answer Question'
                          : null
                      }
                      customers={customers}
                      catalogItems={catalogItems}
                      saving={savingBill}
                      onPaymentModeChange={handlePaymentModeSelect}
                      onCustomerChange={handleCustomerSelect}
                      onProposedCustomerChange={(next) => {
                        invalidateDraftConfirmation();
                        setProposedCustomer(next);
                        if (next) setLiveBillCustomerId(null);
                      }}
                      onUpdateRow={handleUpdateBillRow}
                      onRemoveRow={handleRemoveBillRow}
                      onRetryQuote={() => void requoteBillRows(liveBillRowsRef.current)}
                      onAddManualItem={handleAddManualItem}
                      onClearBill={resetLiveBillDraft}
                      onSaveBill={() => void openConfirmForLiveBill()}
                    />
                  </div>

                  {/* Secondary Fallback: Typing Only ("டைப் செய்ய / Type instead" — zero duplicate mic) */}
                  <div className="space-y-2.5">
                    <button
                      type="button"
                      data-testid="manual-entry-toggle"
                      aria-expanded={manualEntryOpen}
                      onClick={() => setManualEntryOpen((open) => !open)}
                      className={`w-full min-h-[44px] flex items-center justify-between rounded-xl border px-3.5 py-2 text-[14px] font-bold transition ${
                        liveTalkNotice
                          ? 'border-[#D99B00] bg-[#FEF9E7] text-[#92400E]'
                          : 'border-[#DFD3B8] bg-[#FAF5E6] text-[#574C3F]'
                      }`}
                    >
                      <span>டைப் செய்ய / Type instead</span>
                      {manualEntryOpen ? (
                        <ChevronUp className="h-4 w-4 shrink-0" />
                      ) : (
                        <ChevronDown className="h-4 w-4 shrink-0" />
                      )}
                    </button>

                    {manualEntryOpen && (
                      <div
                        data-testid="manual-entry-panel"
                        className="space-y-3 rounded-2xl border border-[#DFD3B8] bg-[#FAF5E6]/70 p-3"
                      >
                        {/* Typed Input Backup (text input + send button ONLY; no second mic) */}
                        <form
                          onSubmit={handleFormSubmit}
                          className="khata-card rounded-2xl p-3 flex items-center gap-2"
                        >
                          <label htmlFor="command-input" className="sr-only">
                            Type Tamil or English shop bill
                          </label>
                          <input
                            id="command-input"
                            data-testid="command-input"
                            type="text"
                            value={inputText}
                            onChange={(e) => setInputText(e.target.value)}
                            placeholder="தட்டச்சு: ஒன்றரை கிலோ சர்க்கரை..."
                            className="min-w-0 flex-1 min-h-[56px] rounded-xl border border-[#C7B797] bg-white px-3.5 py-2 text-[17px] font-semibold text-[#1C1917] placeholder:text-[#7A6D5A] focus:border-[#1C1917] focus:outline-none"
                          />
                          <button
                            type="submit"
                            data-testid="send-btn"
                            disabled={parsing || !inputText.trim()}
                            className="min-h-[56px] min-w-[72px] shrink-0 inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#EAB308] hover:bg-[#D99B00] border border-[#1C1917] px-4 text-[16px] font-extrabold text-[#1C1917] disabled:opacity-45"
                          >
                            <Send className="h-5 w-5" />
                            <span className="hidden sm:inline">{parsing ? '...' : 'அனுப்பு'}</span>
                          </button>
                        </form>

                        {utteranceStatus && (
                          <div
                            data-testid="utterance-status"
                            role="status"
                            className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[12px] font-bold ${
                              utteranceStatus.phase === 'error'
                                ? 'border-[#FCA5A5] bg-[#FEE2E2] text-[#991B1B]'
                                : utteranceStatus.phase === 'clarify'
                                  ? 'border-[#FCD34D] bg-[#FEF9E7] text-[#92400E]'
                                  : utteranceStatus.phase === 'added'
                                    ? 'border-[#86EFAC] bg-[#DCFCE7] text-[#166534]'
                                    : 'border-[#DFD3B8] bg-[#FAF5E6] text-[#1C1917]'
                            }`}
                          >
                            <div className="min-w-0 truncate">
                              <span className="font-extrabold">“{utteranceStatus.heard}”</span>
                              {' · '}
                              <span>{utteranceStatus.detail}</span>
                            </div>
                            {utteranceStatus.phase === 'error' && utteranceStatus.retryPayload && (
                              <button
                                type="button"
                                data-testid="utterance-retry-btn"
                                onClick={() => {
                                  const rp = utteranceStatus.retryPayload;
                                  if (rp) {
                                    void submitCommandText(rp.text, rp.confidence, rp.audio);
                                  }
                                }}
                                className="shrink-0 rounded-md bg-[#991B1B] px-2.5 py-1 text-[11px] font-extrabold text-white"
                              >
                                Retry
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Scripted Demo Runner Bar when ?demo=1 is present */}
                  {isDemoMode && (
                    <div className="khata-card rounded-2xl p-3.5 space-y-2 border-[#D99B00]">
                      <p className="text-[14px] font-extrabold text-[#1C1917]">
                        Demo Mode (?demo=1) · window.kuralkhataSay(...)
                      </p>
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          data-testid="demo-4item-btn"
                          onClick={() => void window.kuralkhataSay?.(DEMO_FOUR_ITEM_SENTENCE)}
                          className="min-h-[48px] inline-flex items-center gap-1.5 rounded-xl bg-[#1C1917] text-[#FAF5E6] px-3.5 text-[14px] font-bold"
                        >
                          <Play className="h-4 w-4" />
                          <span>4-Item Tamil Bill</span>
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            void window.kuralkhataSay?.(
                              'முருகன் குமரன் கணக்கில் இருநூறு ரூபா கடன் எழுதிக்கோ'
                            )
                          }
                          className="min-h-[48px] inline-flex items-center gap-1.5 rounded-xl border border-[#1C1917] bg-[#FFFDF5] text-[#1C1917] px-3.5 text-[14px] font-bold"
                        >
                          <Play className="h-4 w-4" />
                          <span>Murugan Credit</span>
                        </button>
                      </div>
                    </div>
                  )}

                  {basicModeNotice && (
                    <p
                      data-testid="home-key-status"
                      className="px-1 text-[12px] font-semibold text-[#574C3F]"
                    >
                      {basicModeNotice}
                    </p>
                  )}
                </div>

                {/* Desktop Secondary Column */}
                <aside className="hidden lg:block lg:col-span-5 space-y-4">
                  {liveBillRows.length > 0 ? (
                    <LiveBillLedger
                      rows={liveBillRows}
                      paymentMode={liveBillPaymentMode}
                      selectedCustomerId={liveBillCustomerId}
                      proposedCustomer={proposedCustomer}
                      explicitBillTotal={liveBillTotalOverride}
                      writesBlocked={Boolean(meta?.writes_blocked)}
                      blockedReason={
                        pendingClarification
                          ? 'கேள்விக்கு பதில் அளிக்கவும் / Answer Question'
                          : null
                      }
                      customers={customers}
                      catalogItems={catalogItems}
                      saving={savingBill}
                      onPaymentModeChange={handlePaymentModeSelect}
                      onCustomerChange={handleCustomerSelect}
                      onProposedCustomerChange={(next) => {
                        invalidateDraftConfirmation();
                        setProposedCustomer(next);
                        if (next) setLiveBillCustomerId(null);
                      }}
                      onUpdateRow={handleUpdateBillRow}
                      onRemoveRow={handleRemoveBillRow}
                      onRetryQuote={() => void requoteBillRows(liveBillRowsRef.current)}
                      onAddManualItem={handleAddManualItem}
                      onClearBill={resetLiveBillDraft}
                      onSaveBill={() => void openConfirmForLiveBill()}
                    />
                  ) : (
                    <div className="khata-card rounded-2xl p-5 space-y-3">
                      <div>
                        <h2 className="text-[19px] font-extrabold text-[#1C1917]">
                          தற்போதைய பில் · Live Bill
                        </h2>
                        <p className="text-[13px] font-semibold text-[#574C3F]">
                          Spoken items drop here priced from the server catalog
                        </p>
                      </div>
                      <div className="rounded-xl border border-dashed border-[#C7B797] bg-[#FAF5E6] p-4 text-[14px] text-[#574C3F]">
                        <p className="font-bold text-[#1C1917]">
                          உதாரணம்: &ldquo;{DEMO_FIXTURE_SENTENCE}&rdquo;
                        </p>
                      </div>
                    </div>
                  )}

                  {/* Quick Customer Dues Notebook Page */}
                  <div className="khata-card rounded-2xl p-4 space-y-2.5">
                    <div className="flex items-baseline justify-between">
                      <h2 className="text-[18px] font-extrabold text-[#1C1917]">
                        பாக்கி கணக்கு · Khata Dues
                      </h2>
                      <button
                        type="button"
                        onClick={() => setActiveTab('khata')}
                        className="text-[14px] font-extrabold text-[#B91C1C] underline"
                      >
                        அனைத்தும் →
                      </button>
                    </div>

                    {loadingData ? (
                      <div className="py-4 text-center text-[14px] text-[#574C3F]">
                        <RefreshCw className="h-4 w-4 inline animate-spin mr-1.5" />
                        Loading...
                      </div>
                    ) : loadError ? (
                      <p className="text-[14px] font-bold text-[#991B1B]">
                        Balances unavailable
                      </p>
                    ) : (
                      <div className="divide-y divide-[#EDE3CC]">
                        {customers.slice(0, 5).map((cust) => {
                          const balPaise = cust.balance_paise ?? Math.round(cust.balance_inr * 100);
                          const hasDue = balPaise > 0;
                          return (
                            <button
                              key={cust.id}
                              type="button"
                              onClick={() => setActiveTab('khata')}
                              className="w-full py-2.5 flex items-end gap-1 text-left"
                            >
                              <span className="text-[16px] font-extrabold text-[#1C1917]">
                                {cust.name_ta}
                                <span className="ml-1.5 text-[12px] font-semibold text-[#574C3F]">
                                  {cust.area}
                                </span>
                              </span>
                              <span className="dotted-leader" aria-hidden="true" />
                              <span
                                className={`font-slab tabular-nums text-[19px] font-bold shrink-0 ${
                                  hasDue ? 'text-[#B91C1C]' : 'text-[#15803D]'
                                }`}
                              >
                                ₹{formatPaiseDisplay(balPaise)}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </aside>
              </div>
            )}

            {activeTab === 'sales' && (
              <div className="mx-auto max-w-2xl">
                <SalesTab
                  entries={entries}
                  timezone={timezone}
                  filter={salesFilter}
                  loading={loadingData}
                  error={loadError}
                  lexicon={lexicon}
                  priceList={priceList}
                  onFilterChange={setSalesFilter}
                  onUndo={handleRequestUndoEntry}
                  onRetry={() => void loadAll()}
                />
              </div>
            )}

            {activeTab === 'khata' && (
              <div className="mx-auto max-w-2xl">
                <KhataTab
                  customers={customers}
                  entries={entries}
                  timezone={timezone}
                  loading={loadingData}
                  error={loadError}
                  lexicon={lexicon}
                  priceList={priceList}
                  onQuickCommand={(text) => {
                    setInputText(text);
                    setActiveTab('home');
                  }}
                  onUndoEntry={handleRequestUndoEntry}
                  onRetry={() => void loadAll()}
                />
              </div>
            )}

            {activeTab === 'settings' && (
              <div className="mx-auto max-w-2xl">
                <SettingsPanel
                  meta={meta}
                  voiceHealth={voiceHealth}
                  onRefreshVoiceHealth={() => refreshVoiceHealth(true)}
                  lang={lang}
                  voiceEnabled={voiceEnabled}
                  hasTamilVoice={voice.hasTamilVoice}
                  catalogItems={catalogItems}
                  onCatalogUpdated={(items) => {
                    mergeCatalogIntoState(items);
                    if (liveBillRowsRef.current.length > 0) {
                      void requoteBillRows(liveBillRowsRef.current);
                    }
                  }}
                  priceList={priceList}
                  lexicon={lexicon}
                  resettingDemo={resettingDemo}
                  onBack={() => setActiveTab('home')}
                  onLangChange={handleLangChange}
                  onVoiceEnabledChange={handleVoiceEnabledChange}
                  onPriceListChange={handlePriceListChange}
                  onLexiconChange={handleLexiconChange}
                  onResetLexicon={() => handleLexiconChange(DEFAULT_LEXICON)}
                  onResetDemo={() => void handleResetDemo()}
                  onSignOut={() => void handleSignOut()}
                />
              </div>
            )}
          </>
        )}
      </main>

      {/* Green Save Toast: ONLY shown after committed server response */}
      {savedToast && (
        <div
          role="status"
          data-testid="saved-toast"
          className="toast-enter fixed bottom-24 inset-x-4 z-40 mx-auto max-w-md rounded-xl bg-[#15803D] text-white px-4 py-3 flex items-center justify-between gap-3 border border-[#14532D]"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <CheckCircle2 className="h-6 w-6 shrink-0" />
            <div className="min-w-0">
              <div className="text-[17px] font-extrabold leading-tight">
                சேமிக்கப்பட்டது / Saved
              </div>
              <div className="text-[13px] font-semibold opacity-95 truncate">
                {savedToast.detail}
              </div>
            </div>
          </div>

          {savedToast.canUndo && savedToast.entryId !== null && (
            <button
              type="button"
              data-testid="toast-undo-btn"
              onClick={handleUndoToastEntry}
              className="min-h-[44px] shrink-0 inline-flex items-center gap-1 rounded-lg bg-[#FFFDF5] text-[#1C1917] px-3 text-[13px] font-extrabold"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>Undo</span>
            </button>
          )}
        </div>
      )}

      {/* Bottom Tab Bar */}
      <nav
        aria-label="Primary navigation"
        className="fixed bottom-0 inset-x-0 z-30 border-t-2 border-[#C7B797] bg-[#FAF5E6] px-2 py-1.5 safe-bottom"
      >
        <div className="mx-auto max-w-md grid grid-cols-3 gap-1.5">
          {(
            [
              { key: 'home', ta: 'முகப்பு', en: 'Home', Icon: Home },
              { key: 'sales', ta: 'விற்பனை', en: 'Sales', Icon: Receipt },
              { key: 'khata', ta: 'கடன்', en: 'Khata', Icon: BookOpen },
            ] as const
          ).map(({ key, ta, en, Icon }) => {
            const active = activeTab === key;
            return (
              <button
                key={key}
                type="button"
                data-testid={`tab-${key}`}
                onClick={() => setActiveTab(key)}
                className={`min-h-[58px] flex flex-col items-center justify-center rounded-xl px-2 py-1 transition ${
                  active
                    ? 'bg-[#EAB308] border border-[#1C1917] text-[#1C1917]'
                    : 'text-[#574C3F] hover:bg-[#F2E8CF]'
                }`}
              >
                <Icon className="h-5 w-5 shrink-0" />
                <span className="text-[15px] font-extrabold leading-tight mt-0.5 whitespace-nowrap">
                  {ta}
                </span>
                <span className="text-[10px] font-bold leading-none whitespace-nowrap">{en}</span>
              </button>
            );
          })}
        </div>
      </nav>

      {/* Immutable Server-Priced Confirmation Receipt Sheet */}
      <ConfirmSheet
        draft={activeDraft}
        actions={confirmActions}
        actionResults={confirmActionResults}
        submitting={submittingConfirm}
        commitStatus={commitStatus}
        errorMessage={confirmError}
        onConfirm={() => void handleConfirmCommit()}
        onCancel={handleCancelConfirm}
      />
    </div>
  );
}

export default App;
