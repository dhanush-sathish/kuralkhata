import {
  AlertCircle,
  BookOpen,
  CheckCircle2,
  Home,
  MessageCircle,
  Play,
  Receipt,
  RefreshCw,
  RotateCcw,
  Send,
  Settings,
} from 'lucide-react';
import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api/client';
import { BillTapeVoice } from './components/BillTapeVoice';
import { ClarificationCard } from './components/ClarificationCard';
import { ConfirmSheet } from './components/ConfirmSheet';
import { KhataTab } from './components/KhataTab';
import { LiveBillLedger } from './components/LiveBillLedger';
import { SalesTab } from './components/SalesTab';
import { SettingsPanel } from './components/SettingsPanel';
import {
  buildDefaultPriceList,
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
import { type SpeechLang, useLiveVoiceConversation } from './hooks/useSpeech';
import {
  LIVE_UNAVAILABLE_MESSAGE,
  type LivePriceItemSetup,
  type LiveTalkActionPayload,
  useLiveTalk,
} from './hooks/useLiveTalk';
import type {
  ApiMeta,
  AudioCapturePayload,
  CustomerWithBalance,
  LedgerEntryRecord,
  LedgerItem,
  LiveBillRow,
  PaymentMode,
  PendingClarification,
  PriceListMap,
  ResolvedAction,
  TamilShopLexicon,
  VoiceParsedCancellation,
} from './types';

declare global {
  interface Window {
    kuralkhataSay?: (text: string) => Promise<void>;
  }
}

type TabKey = 'home' | 'sales' | 'khata' | 'settings';

const DEMO_FOUR_ITEM_SENTENCE =
  'அஞ்சு கிலோ பருப்பு, ஆ... பத்து கிலோ அரிசி, மூணு கிலோ வெங்காயம், ஒன்றரை கிலோ தக்காளி';

function formatInr(amount: number): string {
  return new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(Math.round(amount));
}

function getDateKey(iso: string, timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso.slice(0, 10);
  }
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

    let remaining = cancel.quantity_to_remove;
    for (let i = next.length - 1; i >= 0 && remaining > 0; i--) {
      const rowCanonical = resolvePriceEntry(next[i].item, priceList, lexicon).canonical.toLowerCase();
      if (rowCanonical !== targetCanonical && next[i].item.toLowerCase() !== cancel.canonical_item.toLowerCase()) {
        continue;
      }
      if (next[i].qty <= remaining + 1e-6) {
        remaining -= next[i].qty;
        next.splice(i, 1);
      } else {
        const updatedQty = Math.round((next[i].qty - remaining) * 1000) / 1000;
        const priced = calculateRowPrice(next[i].item, updatedQty, next[i].unit, priceList, lexicon);
        next[i].qty = updatedQty;
        next[i].unitPrice = priced.unitPrice;
        next[i].lineTotal = priced.lineTotal;
        remaining = 0;
      }
    }
  }
  return next;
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
        lang: parsed.lang === 'en-IN' ? 'en-IN' : 'ta-IN',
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

export function App() {
  const initialSettings = loadUserSettings();
  const [activeTab, setActiveTab] = useState<TabKey>('home');
  const [lang, setLang] = useState<SpeechLang>(initialSettings.lang);
  const [voiceEnabled, setVoiceEnabled] = useState<boolean>(initialSettings.voiceEnabled);

  const [lexicon, setLexicon] = useState<TamilShopLexicon>(() => loadStoredLexicon());
  const [priceList, setPriceList] = useState<PriceListMap>(() =>
    loadStoredPriceList(loadStoredLexicon())
  );

  const [meta, setMeta] = useState<ApiMeta | null>(null);
  const [customers, setCustomers] = useState<CustomerWithBalance[]>([]);
  const [entries, setEntries] = useState<LedgerEntryRecord[]>([]);
  const [salesFilter, setSalesFilter] = useState<'all' | 'cash' | 'upi'>('all');
  const [basicModeNotice, setBasicModeNotice] = useState<string | null>(null);

  const [loadingData, setLoadingData] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [inputText, setInputText] = useState('');
  const [parsing, setParsing] = useState(false);

  // Optional Gemini Live mode toggle (OFF by default; tap-to-record stays default)
  const [liveTalkEnabled, setLiveTalkEnabled] = useState(false);
  const [liveTalkNotice, setLiveTalkNotice] = useState<string | null>(null);

  // Assistant short spoken/displayed reply (<15 words)
  const [assistantReply, setAssistantReply] = useState<{
    ta: string;
    en: string;
    whatsappUrl?: string | null;
  } | null>(null);
  const replyTimerRef = useRef<number | null>(null);

  // Live Bill draft built incrementally as the user speaks
  const [liveBillRows, setLiveBillRows] = useState<LiveBillRow[]>([]);
  const [liveBillPaymentMode, setLiveBillPaymentMode] = useState<PaymentMode>('cash');
  const [liveBillCustomerId, setLiveBillCustomerId] = useState<number | null>(null);
  const [liveBillNewCustomerName, setLiveBillNewCustomerName] = useState<string | null>(null);
  const [savingBill, setSavingBill] = useState(false);

  // Clarification & Confirmation states
  const [pendingClarification, setPendingClarification] = useState<PendingClarification | null>(
    null
  );
  const [confirmActions, setConfirmActions] = useState<ResolvedAction[]>([]);
  const [submittingConfirm, setSubmittingConfirm] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  // Refs synced to latest state for real-time Live Talk callbacks
  const customersRef = useRef(customers);
  const lexiconRef = useRef(lexicon);
  const priceListRef = useRef(priceList);
  const liveBillRowsRef = useRef(liveBillRows);
  const liveBillPaymentModeRef = useRef(liveBillPaymentMode);
  const liveBillCustomerIdRef = useRef(liveBillCustomerId);
  const liveBillNewCustomerNameRef = useRef(liveBillNewCustomerName);
  const confirmActionsRef = useRef(confirmActions);

  customersRef.current = customers;
  lexiconRef.current = lexicon;
  priceListRef.current = priceList;
  liveBillRowsRef.current = liveBillRows;
  liveBillPaymentModeRef.current = liveBillPaymentMode;
  liveBillCustomerIdRef.current = liveBillCustomerId;
  liveBillNewCustomerNameRef.current = liveBillNewCustomerName;
  confirmActionsRef.current = confirmActions;

  // Saved green toast
  const [savedToast, setSavedToast] = useState<{
    detail: string;
    canUndo: boolean;
  } | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const [resettingDemo, setResettingDemo] = useState(false);

  const isDemoMode =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('demo') === '1';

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

  const showSavedToast = useCallback((detail: string, canUndo = true) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    setSavedToast({ detail, canUndo });
    toastTimerRef.current = window.setTimeout(() => {
      setSavedToast(null);
    }, 5000);
  }, []);

  const loadAll = useCallback(async () => {
    try {
      setLoadError(null);
      const [metaData, custData, entryData] = await Promise.all([
        api.getMeta(),
        api.getCustomers(),
        api.getEntries(undefined, 200),
      ]);
      setMeta(metaData);
      setCustomers(custData.customers);
      setEntries(entryData.entries);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to connect to shop ledger');
    } finally {
      setLoadingData(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
    // Sync default lexicon from server if user hasn't customized local storage yet
    if (!window.localStorage.getItem('kuralkhata.lexicon.v1')) {
      api
        .getLexicon()
        .then((serverLex) => {
          setLexicon(serverLex);
          setPriceList((prev) => ({ ...buildDefaultPriceList(serverLex), ...prev }));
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

  const handleLangChange = (nextLang: SpeechLang) => {
    setLang(nextLang);
    saveUserSettings({ lang: nextLang, voiceEnabled });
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

  // Convert parsed LedgerItem[] into LiveBillRow[] strictly using editable price list (unitPrice * qty)
  const buildBillRowsFromItems = useCallback(
    (items: LedgerItem[]): LiveBillRow[] => {
      const validItems = items.filter((it) => it.item && it.item !== 'groceries');
      if (validItems.length === 0) return [];

      return validItems.map((it) => {
        const priced = calculateRowPrice(it.item, it.qty, it.unit, priceList, lexicon);
        return {
          id: generateKey(),
          item: resolvePriceEntry(it.item, priceList, lexicon).canonical,
          tamilLabel: getTamilItemLabel(it.item, lexicon, priceList),
          qty: it.qty,
          unit: it.unit,
          unitPrice: priced.unitPrice,
          lineTotal: priced.lineTotal,
        };
      });
    },
    [lexicon, priceList]
  );

  // Voice hook ref wrapper so callbacks always see latest state
  const submitCommandRef = useRef<
    (rawText: string, sttConfidence?: number, audio?: AudioCapturePayload) => Promise<void>
  >(async () => {});

  const voice = useLiveVoiceConversation({
    lang,
    voiceEnabled,
    onFinalUtterance: (transcript, confidence, audio) => {
      void submitCommandRef.current(transcript, confidence, audio);
    },
  });

  const liveTalkActiveRef = useRef(false);
  const handleLiveActionRef = useRef<(payload: LiveTalkActionPayload) => void>(() => {});
  const executeConfirmedRef = useRef<(actionsToSave: ResolvedAction[]) => Promise<void>>(async () => {});

  const handleLiveUnavailable = useCallback((message: string) => {
    setLiveTalkEnabled(false);
    setLiveTalkNotice(message || LIVE_UNAVAILABLE_MESSAGE);
  }, []);

  const liveTalk = useLiveTalk({
    lang,
    onAction: (payload) => handleLiveActionRef.current(payload),
    onUnavailable: handleLiveUnavailable,
  });

  liveTalkActiveRef.current = liveTalk.conversationActive;

  useEffect(() => {
    if (liveTalk.conversationActive) {
      liveTalk.sendUiState(confirmActions.length > 0);
    }
  }, [confirmActions.length, liveTalk]);

  const deliverShortReply = useCallback(
    async (ta: string, en: string, whatsappUrl?: string | null, autoDismissMs?: number) => {
      showAssistantReply({ ta, en, whatsappUrl: whatsappUrl ?? null }, autoDismissMs);
      if (!liveTalkActiveRef.current) {
        await voice.speakAndResume(ta, en);
      }
    },
    [showAssistantReply, voice]
  );

  const buildBillConfirmAction = useCallback(
    (
      rowsToSave: LiveBillRow[],
      mode: PaymentMode,
      customerId: number | null,
      newCustName: string | null
    ): ResolvedAction | null => {
      if (rowsToSave.length === 0) return null;
      const totalAmount = rowsToSave.reduce((sum, r) => sum + r.lineTotal, 0);
      const ledgerItems: LedgerItem[] = rowsToSave.map((r) => ({
        item: r.item,
        qty: r.qty,
        unit: r.unit,
        amount_inr: r.lineTotal,
      }));
      const customer = customerId ? customersRef.current.find((c) => c.id === customerId) : null;

      if (mode === 'credit' && customer) {
        return {
          action_index: 0,
          intent: 'khata_credit',
          idempotency_key: generateKey(),
          customer_id: customer.id,
          customer_name: customer.name,
          customer_name_ta: customer.name_ta,
          customer_area: customer.area,
          items: ledgerItems,
          amount_inr: totalAmount,
          payment_mode: 'credit',
          confidence: 1,
          low_confidence: false,
          requires_confirmation: true,
          summary_en: `${customer.name} Rs ${formatInr(totalAmount)} credit`,
          summary_ta: `${customer.name_ta} ₹${formatInr(totalAmount)} கடன்`,
        };
      }

      if (mode === 'credit' && newCustName) {
        return {
          action_index: 0,
          intent: 'khata_credit',
          idempotency_key: generateKey(),
          customer_id: null,
          customer_name: newCustName,
          customer_name_ta: newCustName,
          customer_area: 'Local',
          is_new_customer: true,
          items: ledgerItems,
          amount_inr: totalAmount,
          payment_mode: 'credit',
          confidence: 1,
          low_confidence: false,
          requires_confirmation: true,
          summary_en: `New customer ${newCustName} Rs ${formatInr(totalAmount)} credit`,
          summary_ta: `புதிய வாடிக்கையாளர் ${newCustName} ₹${formatInr(totalAmount)} கடன்`,
        };
      }

      return {
        action_index: 0,
        intent: 'general_sale',
        idempotency_key: generateKey(),
        items: ledgerItems,
        amount_inr: totalAmount,
        payment_mode: mode === 'upi' ? 'upi' : 'cash',
        confidence: 1,
        low_confidence: false,
        requires_confirmation: true,
        summary_en: `Bill Rs ${formatInr(totalAmount)} (${mode.toUpperCase()})`,
        summary_ta: `பில் ₹${formatInr(totalAmount)}`,
      };
    },
    []
  );

  const saveLiveBill = useCallback(
    async (
      rowsToSave: LiveBillRow[] = liveBillRows,
      mode: PaymentMode = liveBillPaymentMode,
      customerId: number | null = liveBillCustomerId,
      newCustName: string | null = liveBillNewCustomerName
    ) => {
      if (rowsToSave.length === 0) return;

      if (mode === 'credit' && !customerId && !newCustName) {
        await deliverShortReply('எந்த வாடிக்கையாளர் கணக்கு?', 'Which customer for credit?');
        return;
      }

      const action = buildBillConfirmAction(rowsToSave, mode, customerId, newCustName);
      if (!action) return;
      const totalAmount = action.amount_inr || 0;
      const customer = customerId ? customers.find((c) => c.id === customerId) : null;

      setSavingBill(true);
      try {
        const res = await api.executeActions([action]);
        if (!res.ok) {
          const errMsg = res.results.find((r) => !r.ok)?.error || 'Save failed';
          await deliverShortReply('சேமிக்க முடியவில்லை.', errMsg);
          return;
        }
        setLiveBillRows([]);
        setLiveBillCustomerId(null);
        setLiveBillNewCustomerName(null);
        setPendingClarification(null);
        voice.setTapeWords([]);
        liveTalk.setTapeWords([]);

        const customerDisplay = customer
          ? `${customer.name_ta} (${customer.name})`
          : newCustName;
        const detail = customerDisplay
          ? `${customerDisplay} · ₹${formatInr(totalAmount)}`
          : `₹${formatInr(totalAmount)} · ${mode === 'upi' ? 'UPI' : 'ரொக்கம்'}`;
        showSavedToast(detail, true);
        await loadAll();

        const shortTa = customer
          ? `${customer.name_ta} கணக்கில் ₹${formatInr(totalAmount)} சேமிக்கப்பட்டது.`
          : newCustName
            ? `${newCustName} கணக்கில் ₹${formatInr(totalAmount)} சேமிக்கப்பட்டது.`
            : `₹${formatInr(totalAmount)} பில் சேமிக்கப்பட்டது.`;
        const shortEn = customer
          ? `Saved Rs ${formatInr(totalAmount)} to ${customer.name}.`
          : newCustName
            ? `Saved Rs ${formatInr(totalAmount)} to ${newCustName}.`
            : `Saved Rs ${formatInr(totalAmount)} bill.`;
        await deliverShortReply(shortTa, shortEn);
      } catch (err) {
        await deliverShortReply(
          'சேமிக்க முடியவில்லை.',
          err instanceof Error ? err.message : 'Save failed'
        );
      } finally {
        setSavingBill(false);
      }
    },
    [
      buildBillConfirmAction,
      customers,
      deliverShortReply,
      liveBillCustomerId,
      liveBillNewCustomerName,
      liveBillPaymentMode,
      liveBillRows,
      loadAll,
      showSavedToast,
      voice,
    ]
  );

  const executeConfirmedActions = useCallback(
    async (actionsToSave: ResolvedAction[]) => {
      if (actionsToSave.length === 0) return;
      setSubmittingConfirm(true);
      setConfirmError(null);
      try {
        const res = await api.executeActions(actionsToSave);
        if (!res.ok) {
          const failedMsg =
            res.results.find((r) => !r.ok)?.error || res.message_en || 'Save failed';
          setConfirmError(failedMsg);
          return;
        }
        const wasUndo = actionsToSave.every((a) => a.intent === 'undo');
        const firstAction = actionsToSave[0];
        const totalAmt = actionsToSave.reduce((sum, a) => sum + (a.amount_inr || 0), 0);
        const detail = wasUndo
          ? 'கடைசி பதிவு ரத்து செய்யப்பட்டது'
          : firstAction.intent === 'add_customer'
            ? `புதிய வாடிக்கையாளர்: ${firstAction.customer_name || ''}`
            : firstAction.customer_name_ta
              ? `${firstAction.customer_name_ta} · ₹${formatInr(totalAmt)}`
              : `₹${formatInr(totalAmt)}`;

        setConfirmActions([]);
        setConfirmError(null);
        setPendingClarification(null);
        setLiveBillRows([]);
        setLiveBillCustomerId(null);
        setLiveBillNewCustomerName(null);
        voice.setTapeWords([]);
        liveTalk.setTapeWords([]);
        showSavedToast(detail, !wasUndo && firstAction.intent !== 'add_customer');
        await loadAll();

        const shortTa = wasUndo
          ? 'கடைசி பதிவு ரத்து செய்யப்பட்டது.'
          : firstAction.intent === 'add_customer'
            ? `புதிய வாடிக்கையாளர் ${firstAction.customer_name || ''} சேர்க்கப்பட்டார்.`
            : firstAction.customer_name_ta
              ? `${firstAction.customer_name_ta} ₹${formatInr(totalAmt)} சேமிக்கப்பட்டது.`
              : `₹${formatInr(totalAmt)} சேமிக்கப்பட்டது.`;
        await deliverShortReply(shortTa, res.message_en);
      } catch (err) {
        setConfirmError(err instanceof Error ? err.message : 'Network error');
      } finally {
        setSubmittingConfirm(false);
      }
    },
    [deliverShortReply, liveTalk, loadAll, showSavedToast, voice]
  );

  executeConfirmedRef.current = executeConfirmedActions;

  handleLiveActionRef.current = (payload: LiveTalkActionPayload) => {
    if (payload.action === 'add_items') {
      const ledgerItems: LedgerItem[] = payload.items.map((it) => ({
        item: it.canonical_item,
        qty: it.quantity,
        unit: it.unit,
      }));
      const addedRows = buildBillRowsFromItems(ledgerItems);
      if (addedRows.length > 0) {
        setLiveBillRows((prev) => [...prev, ...addedRows]);
      }
      if (
        payload.payment_type === 'cash' ||
        payload.payment_type === 'upi' ||
        payload.payment_type === 'credit'
      ) {
        setLiveBillPaymentMode(payload.payment_type);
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
          setLiveBillCustomerId(matches[0].id);
          setLiveBillNewCustomerName(null);
          setLiveBillPaymentMode('credit');
        }
      }
      return;
    }

    if (payload.action === 'cancel_items') {
      setLiveBillRows((prev) =>
        applyCancellationsToBillRows(
          prev,
          payload.cancellations,
          priceListRef.current,
          lexiconRef.current
        )
      );
      return;
    }

    if (payload.action === 'disambiguate_customer') {
      const cands = payload.candidates;
      if (cands.length === 0) return;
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
          label: `${c.name} — ${c.area} • Due ₹${formatInr(c.balance_inr)}`,
          value: `#${c.id}`,
        })),
      });
      return;
    }

    if (payload.action === 'select_customer') {
      setPendingClarification(null);
      if (payload.intent === 'balance_query') {
        const bal = payload.balance_inr ?? payload.customer.balance_inr;
        showAssistantReply({
          ta:
            payload.message_ta ||
            `${payload.customer.name_ta} (${payload.customer.area}) பாக்கி ₹${formatInr(bal)}`,
          en:
            payload.message_en ||
            `${payload.customer.name} (${payload.customer.area}) balance Rs ${formatInr(bal)}`,
        });
        return;
      }

      if (payload.intent === 'repayment' && payload.amount_inr && payload.amount_inr > 0) {
        const amt = payload.amount_inr;
        const payMode = payload.payment_mode === 'upi' ? 'upi' : 'cash';
        setConfirmError(null);
        setConfirmActions([
          {
            action_index: 0,
            intent: 'khata_repayment',
            idempotency_key: generateKey(),
            customer_id: payload.customer.id,
            customer_name: payload.customer.name,
            customer_name_ta: payload.customer.name_ta,
            customer_area: payload.customer.area,
            current_balance_inr: payload.customer.balance_inr,
            items: [{ item: 'repayment', qty: 1, unit: 'unit' }],
            amount_inr: amt,
            payment_mode: payMode,
            confidence: 1,
            low_confidence: false,
            requires_confirmation: true,
            summary_en: `${payload.customer.name} (${payload.customer.area}), Rs ${formatInr(amt)} repayment`,
            summary_ta: `${payload.customer.name_ta} (${payload.customer.area}), ₹${formatInr(amt)} திருப்பிச் செலுத்தல்`,
          },
        ]);
        return;
      }

      setLiveBillCustomerId(payload.customer.id);
      setLiveBillNewCustomerName(null);
      setLiveBillPaymentMode('credit');
      return;
    }

    if (payload.action === 'add_customer') {
      if (payload.standalone && liveBillRowsRef.current.length === 0) {
        setConfirmError(null);
        setConfirmActions([
          {
            action_index: 0,
            intent: 'add_customer',
            idempotency_key: generateKey(),
            customer_id: null,
            customer_name: payload.customer_name,
            customer_name_ta: payload.customer_name,
            customer_area: payload.area || 'Local',
            is_new_customer: true,
            items: [],
            confidence: 1,
            low_confidence: false,
            requires_confirmation: true,
            summary_en: `Add new customer: ${payload.customer_name}`,
            summary_ta: `புதிய வாடிக்கையாளர் சேர்: ${payload.customer_name}`,
          },
        ]);
      } else {
        setLiveBillNewCustomerName(payload.customer_name);
        setLiveBillCustomerId(null);
        setLiveBillPaymentMode('credit');
      }
      return;
    }

    if (payload.action === 'request_save') {
      const rows = liveBillRowsRef.current;
      if (rows.length === 0) return;
      const mode: PaymentMode =
        payload.payment_type === 'cash' ||
        payload.payment_type === 'upi' ||
        payload.payment_type === 'credit'
          ? payload.payment_type
          : liveBillPaymentModeRef.current;
      if (mode !== liveBillPaymentModeRef.current) {
        setLiveBillPaymentMode(mode);
      }
      const action = buildBillConfirmAction(
        rows,
        mode,
        liveBillCustomerIdRef.current,
        liveBillNewCustomerNameRef.current
      );
      if (action) {
        setConfirmError(null);
        setConfirmActions([action]);
      }
      return;
    }

    if (payload.action === 'confirm_save') {
      if (confirmActionsRef.current.length > 0) {
        void executeConfirmedRef.current(confirmActionsRef.current);
      }
      return;
    }

    if (payload.action === 'cancel_save') {
      setConfirmActions([]);
      setConfirmError(null);
    }
  };

  const submitCommandText = useCallback(
    async (rawText: string, sttConfidence?: number, audio?: AudioCapturePayload) => {
      const trimmed = rawText.trim();
      if (!trimmed && !audio) return;

      // 1. Voice confirmation / cancellation when ConfirmSheet is open
      if (confirmActions.length > 0 && trimmed) {
        if (isVoiceYes(trimmed)) {
          setInputText('');
          await executeConfirmedActions(confirmActions);
          return;
        }
        if (isVoiceNo(trimmed)) {
          setInputText('');
          setConfirmActions([]);
          setConfirmError(null);
          await deliverShortReply('சரி, ரத்து செய்யப்பட்டது.', 'Okay, cancelled.');
          return;
        }
      }

      // 2. Voice confirmation / payment selection when Live Bill is active
      if (liveBillRows.length > 0 && !pendingClarification && trimmed) {
        const lower = trimmed.toLowerCase();
        if (isVoiceYes(trimmed)) {
          setInputText('');
          await saveLiveBill(liveBillRows, liveBillPaymentMode, liveBillCustomerId, liveBillNewCustomerName);
          return;
        }
        if (isVoiceNo(trimmed)) {
          setInputText('');
          setLiveBillRows([]);
          setLiveBillCustomerId(null);
          setLiveBillNewCustomerName(null);
          voice.setTapeWords([]);
          await deliverShortReply('பில் நீக்கப்பட்டது.', 'Bill discarded.', null, 3000);
          return;
        }
        if (/^(கேஷ்|ரொக்கம்|cash|rokkam)$/i.test(lower)) {
          setInputText('');
          setLiveBillPaymentMode('cash');
          await saveLiveBill(liveBillRows, 'cash', null, null);
          return;
        }
        if (/^(யுபிஐ|ஜிபே|upi|gpay)$/i.test(lower)) {
          setInputText('');
          setLiveBillPaymentMode('upi');
          await saveLiveBill(liveBillRows, 'upi', null, null);
          return;
        }
        // Check if user said a single unambiguous customer's name for credit
        const matchingCustomers = customers.filter(
          (c) =>
            trimmed.includes(c.name_ta) ||
            lower.includes(c.name.toLowerCase()) ||
            c.aliases.some((a) => lower.includes(a.toLowerCase()))
        );
        if (
          matchingCustomers.length === 1 &&
          (/கடன்|பாக்கி|credit|khata|kanakla|kanakkula/i.test(trimmed) || liveBillPaymentMode === 'credit')
        ) {
          setInputText('');
          setLiveBillPaymentMode('credit');
          setLiveBillNewCustomerName(null);
          setLiveBillCustomerId(matchingCustomers[0].id);
          await saveLiveBill(liveBillRows, 'credit', matchingCustomers[0].id, null);
          return;
        }
      }

      // Normalize fillers with active user-editable lexicon before sending
      const normalized = trimmed ? normalizeTranscriptWithLexicon(trimmed, lexicon) : '';
      const priceItems = Object.entries(priceList).map(([canonical, info]) => ({
        canonical,
        tamil: info.tamil,
        unit: info.unit,
        price_inr: info.unitPrice,
      }));
      setParsing(true);
      voice.setState('thinking');

      try {
        const result = await api.parseCommand(
          normalized || trimmed,
          sttConfidence,
          pendingClarification,
          {
            audioBase64: audio?.base64,
            audioMimeType: audio?.mimeType,
            priceItems,
          }
        );
        setInputText('');

        if (result.notice) {
          setBasicModeNotice(result.notice);
        } else if (result.parser_mode === 'gemini') {
          setBasicModeNotice(null);
        }

        const returnedTranscript = result.transcript?.trim() || '';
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

        // Apply any mid-sentence / follow-up cancellations to existing live bill rows
        const updatedExistingRows =
          result.cancellations && result.cancellations.length > 0
            ? applyCancellationsToBillRows(liveBillRows, result.cancellations, priceList, lexicon)
            : liveBillRows;
        if (result.cancellations && result.cancellations.length > 0) {
          setLiveBillRows(updatedExistingRows);
        }

        // Handle customer disambiguation completion when Live Bill already holds the ordered items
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
            setLiveBillNewCustomerName(null);
            setLiveBillPaymentMode('credit');
            setPendingClarification(null);
            const runningTotal = updatedExistingRows.reduce((s, r) => s + r.lineTotal, 0);
            await deliverShortReply(
              `${chosenCust.name_ta} (${chosenCust.area}) — ₹${formatInr(runningTotal)} கடன். சேமிக்கவா?`,
              `${chosenCust.name} (${chosenCust.area}) — Rs ${formatInr(runningTotal)} credit. Save?`
            );
            return;
          }
        }

        // Check if response contains grocery items (even when amount/payment/customer is pending)
        const draftItems: LedgerItem[] =
          result.pending?.draft?.items && result.pending.draft.items.length > 0
            ? result.pending.draft.items
            : result.actions[0]?.items && result.actions[0].items.length > 0
              ? result.actions[0].items
              : [];

        const realGroceryItems = draftItems.filter((it) => it.item !== 'groceries');

        // Build / append to Live Bill when item list is understood (price = Price List unitPrice * qty)
        if (
          !pendingClarification &&
          realGroceryItems.length > 0 &&
          (result.status === 'needs_clarification' ||
            (result.status === 'ready' && result.actions.length === 1 && result.actions[0].intent === 'general_sale'))
        ) {
          const newRows = buildBillRowsFromItems(realGroceryItems);

          if (newRows.length > 0) {
            voice.markTapeDetached();
            const mergedRows = [...updatedExistingRows, ...newRows];
            setLiveBillRows(mergedRows);

            const modeFromAction =
              result.actions[0]?.payment_mode ?? result.pending?.draft?.payment_mode ?? null;
            if (modeFromAction === 'upi' || modeFromAction === 'cash' || modeFromAction === 'credit') {
              setLiveBillPaymentMode(modeFromAction);
            }

            const matchedCustId =
              result.actions[0]?.customer_id ??
              (result.pending?.reason === 'missing_amount' ? result.pending.candidates?.[0]?.id : undefined);
            const newCustName =
              result.actions[0]?.is_new_customer || result.pending?.draft?.is_new_customer
                ? (result.actions[0]?.customer_name || result.pending?.draft?.customer_name || null)
                : null;

            if (newCustName) {
              setLiveBillNewCustomerName(newCustName);
              setLiveBillCustomerId(null);
              if (!modeFromAction) setLiveBillPaymentMode('credit');
            } else if (matchedCustId) {
              setLiveBillCustomerId(matchedCustId);
              setLiveBillNewCustomerName(null);
            }

            // Preserve customer disambiguation / missing customer / AI clarification card even when items exist
            if (
              result.status === 'needs_clarification' &&
              result.pending &&
              (result.pending.reason === 'disambiguate_customer' ||
                result.pending.reason === 'missing_customer' ||
                result.pending.reason === 'gemini_clarification')
            ) {
              setPendingClarification(result.pending);
              await deliverShortReply(result.pending.question_ta, result.pending.question_en);
              return;
            }

            setPendingClarification(null);
            const runningTotal = mergedRows.reduce((s, r) => s + r.lineTotal, 0);

            const replyTa = newCustName
              ? `புதிய வாடிக்கையாளர் ${newCustName}, மொத்தம் ₹${formatInr(runningTotal)}. சேமிக்கவா?`
              : modeFromAction
                ? `${mergedRows.length} பொருட்கள், ₹${formatInr(runningTotal)}. சேமிக்கவா?`
                : `${mergedRows.length} பொருட்கள், மொத்தம் ₹${formatInr(runningTotal)}. கேஷா, கடனா?`;
            const replyEn = newCustName
              ? `New customer ${newCustName}, total Rs ${formatInr(runningTotal)}. Save now?`
              : modeFromAction
                ? `${mergedRows.length} items, Rs ${formatInr(runningTotal)}. Save now?`
                : `${mergedRows.length} items, total Rs ${formatInr(runningTotal)}. Cash or credit?`;

            await deliverShortReply(replyTa, replyEn);
            return;
          }
        }

        if (result.status === 'needs_repeat') {
          setPendingClarification(null);
          await deliverShortReply('தெளிவாகக் கேட்கவில்லை. மீண்டும் சொல்லுங்கள்.', 'Please repeat clearly.');
          return;
        }

        if (result.status === 'needs_clarification' && result.pending) {
          setPendingClarification(result.pending);
          await deliverShortReply(result.pending.question_ta, result.pending.question_en);
          return;
        }

        setPendingClarification(null);

        if (result.status === 'completed_readonly') {
          const reminderAction = result.actions.find(
            (a) => a.intent === 'whatsapp_reminder' && a.read_only_result
          );
          const waUrl = reminderAction?.read_only_result?.whatsapp_url ?? null;
          const isPureCancel = Boolean(result.cancellations && result.cancellations.length > 0 && result.actions.length === 0);
          await deliverShortReply(result.message_ta, result.message_en, waUrl, isPureCancel ? 3000 : undefined);
          return;
        }

        if (result.status === 'ready' && result.actions.length > 0) {
          const enrichedActions = result.actions.map((act) => {
            if (!act.items || act.items.length === 0) return act;
            const pricedItems = act.items.map((it) => {
              if (it.item === 'groceries' || it.item === 'repayment' || typeof it.amount_inr === 'number') {
                return it;
              }
              const calc = calculateRowPrice(it.item, it.qty, it.unit, priceList, lexicon);
              return { ...it, amount_inr: calc.lineTotal };
            });
            return { ...act, items: pricedItems };
          });
          setConfirmError(null);
          setConfirmActions(enrichedActions);
          await deliverShortReply(result.message_ta, result.message_en);
        }
      } catch (err) {
        await deliverShortReply(
          'புரிந்துகொள்ள முடியவில்லை. மீண்டும் சொல்லுங்கள்.',
          err instanceof Error ? err.message : 'Could not understand speech'
        );
      } finally {
        setParsing(false);
      }
    },
    [
      buildBillRowsFromItems,
      confirmActions,
      customers,
      deliverShortReply,
      executeConfirmedActions,
      lexicon,
      liveBillCustomerId,
      liveBillNewCustomerName,
      liveBillPaymentMode,
      liveBillRows,
      pendingClarification,
      priceList,
      saveLiveBill,
      voice,
    ]
  );

  submitCommandRef.current = submitCommandText;

  // Expose window.kuralkhataSay("text") for ?demo=1 automated demo recording
  useEffect(() => {
    window.kuralkhataSay = async (text: string) => {
      setActiveTab('home');
      await voice.streamWordsToTape(text);
      await submitCommandRef.current(text, 0.96);
    };
    return () => {
      delete window.kuralkhataSay;
    };
  }, [voice]);

  const handleFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    const text = inputText.trim();
    if (!text) return;
    // Also show typed words briefly on the tape if live talk isn't active
    void (async () => {
      await voice.streamWordsToTape(text);
      await submitCommandText(text, 1);
    })();
  };

  const getPriceItemsSetup = useCallback((): LivePriceItemSetup[] => {
    return Object.entries(priceList).map(([canonical, info]) => ({
      canonical,
      tamil: info.tamil,
      unit: info.unit,
      price_inr: info.unitPrice,
    }));
  }, [priceList]);

  const handleToggleLiveTalk = () => {
    if (liveTalkEnabled) {
      liveTalk.endSession();
      setLiveTalkEnabled(false);
      setLiveTalkNotice(null);
      return;
    }
    if (meta && !meta.gemini_configured) {
      setLiveTalkEnabled(false);
      setLiveTalkNotice(LIVE_UNAVAILABLE_MESSAGE);
      return;
    }
    if (voice.conversationActive) {
      voice.endConversation();
    }
    setLiveTalkNotice(null);
    setLiveTalkEnabled(true);
  };

  const handleStartVoice = () => {
    if (liveTalkEnabled) {
      if (meta && !meta.gemini_configured) {
        handleLiveUnavailable(LIVE_UNAVAILABLE_MESSAGE);
        return;
      }
      setLiveTalkNotice(null);
      void liveTalk.startSession(getPriceItemsSetup(), confirmActions.length > 0);
      return;
    }
    voice.startConversation();
  };

  const handlePillCancel = () => {
    if (liveTalkEnabled) {
      liveTalk.endSession();
      liveTalk.setTapeWords([]);
    } else {
      voice.discardUtterance();
    }
    setLiveBillRows([]);
    setLiveBillCustomerId(null);
    setLiveBillNewCustomerName(null);
    setPendingClarification(null);
    setConfirmActions([]);
    showAssistantReply({ ta: 'நீக்கப்பட்டது.', en: 'Discarded.' }, 3000);
  };

  const handleEndConversation = () => {
    if (liveTalkEnabled) {
      liveTalk.endSession();
      if (liveBillRows.length > 0 && confirmActions.length === 0) {
        const action = buildBillConfirmAction(
          liveBillRows,
          liveBillPaymentMode,
          liveBillCustomerId,
          liveBillNewCustomerName
        );
        if (action) {
          setConfirmError(null);
          setConfirmActions([action]);
        }
      }
      return;
    }
    void (async () => {
      const captured = await voice.endConversationWithAudio();
      if (captured && (captured.text || captured.audio)) {
        await submitCommandText(captured.text, 0.9, captured.audio);
      }
    })();
  };

  const handlePillConfirmNow = () => {
    if (liveTalkEnabled) {
      if (confirmActions.length > 0) {
        void executeConfirmedActions(confirmActions);
        return;
      }
      if (liveBillRows.length > 0) {
        const action = buildBillConfirmAction(
          liveBillRows,
          liveBillPaymentMode,
          liveBillCustomerId,
          liveBillNewCustomerName
        );
        if (action) {
          setConfirmError(null);
          setConfirmActions([action]);
        }
      }
      return;
    }
    void (async () => {
      const flushed = await voice.flushCurrentUtteranceWithAudio();
      if (flushed) {
        await submitCommandText(flushed.text, 0.92, flushed.audio);
        return;
      }
      if (confirmActions.length > 0) {
        await executeConfirmedActions(confirmActions);
        return;
      }
      if (liveBillRows.length > 0) {
        await saveLiveBill();
      }
    })();
  };

  const handleUpdateBillRow = (rowId: string, patch: { qty?: number; lineTotal?: number }) => {
    setLiveBillRows((prev) =>
      prev.map((row) => {
        if (row.id !== rowId) return row;
        const nextQty = patch.qty ?? row.qty;
        const nextTotal =
          patch.lineTotal !== undefined
            ? patch.lineTotal
            : calculateRowPrice(row.item, nextQty, row.unit, priceList, lexicon).lineTotal;
        return { ...row, qty: nextQty, lineTotal: nextTotal };
      })
    );
  };

  const handleRemoveBillRow = (rowId: string) => {
    setLiveBillRows((prev) => prev.filter((r) => r.id !== rowId));
  };

  const handleRequestUndoEntry = (entry: LedgerEntryRecord) => {
    const desc = entry.customer_name
      ? `${entry.customer_name_ta || entry.customer_name} ₹${formatInr(entry.amount_inr)}`
      : `பில் ₹${formatInr(entry.amount_inr)}`;
    setConfirmError(null);
    setConfirmActions([
      {
        action_index: 0,
        intent: 'undo',
        idempotency_key: generateKey(),
        target_entry_id: entry.id,
        items: entry.items,
        amount_inr: entry.amount_inr,
        confidence: 1,
        low_confidence: false,
        requires_confirmation: true,
        summary_en: `Undo entry #${entry.id}: ${desc}`,
        summary_ta: `பதிவு #${entry.id} (${desc}) ரத்து செய்யவா?`,
      },
    ]);
  };

  const handleUndoLatest = () => {
    const latestEffective = entries.find((e) => e.entry_type !== 'reversal' && !e.is_reversed);
    if (latestEffective) {
      handleRequestUndoEntry(latestEffective);
    }
  };

  const handleResetDemo = async () => {
    setResettingDemo(true);
    try {
      await api.resetDemo();
      setConfirmActions([]);
      setPendingClarification(null);
      setLiveBillRows([]);
      setAssistantReply({
        ta: 'மாதிரி தரவுகள் மீட்டமைக்கப்பட்டன.',
        en: 'Demo data reset.',
      });
      await loadAll();
    } finally {
      setResettingDemo(false);
    }
  };

  const timezone = meta?.timezone || 'Asia/Kolkata';

  // Compute Home totals directly from the same entries & customers rendered in Sales and Khata tabs
  const todayKey = getDateKey(new Date().toISOString(), timezone);
  const todaySalesInr = entries.reduce((sum, e) => {
    if (
      e.ledger === 'general' &&
      e.entry_type === 'sale' &&
      !e.is_reversed &&
      getDateKey(e.created_at, timezone) === todayKey
    ) {
      return sum + e.amount_inr;
    }
    return sum;
  }, 0);
  const todayCreditGivenInr = entries.reduce((sum, e) => {
    if (
      e.ledger === 'khata' &&
      e.entry_type === 'credit' &&
      !e.is_reversed &&
      getDateKey(e.created_at, timezone) === todayKey
    ) {
      return sum + e.amount_inr;
    }
    return sum;
  }, 0);
  const totalDuesInr = customers.reduce((sum, c) => sum + c.balance_inr, 0);
  const showBasicModeNote =
    Boolean(basicModeNotice) || Boolean(meta && !meta.gemini_configured);

  const activeVoiceConversation = liveTalkEnabled ? liveTalk.conversationActive : voice.conversationActive;
  const activeVoiceState = liveTalkEnabled ? liveTalk.state : voice.state;
  const activeTapeWords = liveTalkEnabled ? liveTalk.tapeWords : voice.tapeWords;
  const activeWaveformBars = liveTalkEnabled ? liveTalk.waveformBars : voice.waveformBars;
  const activeSpeechError = liveTalkEnabled ? liveTalk.speechError : voice.speechError;

  return (
    <div className="min-h-[100dvh] flex flex-col khata-paper text-[#1C1917] overflow-x-hidden">
      {/* Minimal Clean Top Bar — No badge rows, no AI labels, no marketing copy */}
      <header className="sticky top-0 z-30 border-b-2 border-[#C7B797] bg-[#FAF5E6] safe-top">
        <div className="mx-auto max-w-5xl px-4 h-[60px] flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-[20px] font-extrabold tracking-tight text-[#1C1917] truncate leading-tight">
              குரல் கணக்கு
            </h1>
            <p className="text-[12px] font-semibold text-[#574C3F] truncate">
              {meta?.shop_name || 'Sri Murugan Maligai'}
            </p>
          </div>

          <button
            type="button"
            data-testid="settings-btn"
            onClick={() => setActiveTab(activeTab === 'settings' ? 'home' : 'settings')}
            aria-label="Open Settings"
            className={`min-h-[52px] min-w-[52px] inline-flex items-center justify-center gap-1.5 rounded-xl border px-3 font-bold text-[14px] ${
              activeTab === 'settings'
                ? 'bg-[#1C1917] border-[#1C1917] text-[#FAF5E6]'
                : 'bg-[#FFFDF5] border-[#C7B797] text-[#1C1917]'
            }`}
          >
            <Settings className="h-5 w-5 shrink-0" />
            <span className="hidden sm:inline">அமைப்புகள்</span>
          </button>
        </div>
      </header>

      {/* Main Content */}
      <main
        className={`flex-1 mx-auto w-full max-w-5xl px-4 py-4 ${
          activeVoiceState === 'listening' ? 'pb-44' : 'pb-28'
        }`}
      >
        {activeTab === 'home' && (
          <div className="space-y-4 lg:grid lg:grid-cols-12 lg:gap-6 lg:space-y-0 lg:items-start">
            {/* Primary Column: Today's Khata Totals + Live Voice Conversation + Bill Tape + Typed Backup */}
            <div className="space-y-4 lg:col-span-7">
              {/* Today's Sales (from Sales tab) & Credit Given (from Khata tab) + Separate Total Dues Line */}
              <section
                aria-label="Today's Totals"
                data-testid="summary-grid"
                className="khata-card rounded-2xl overflow-hidden"
              >
                <div className="grid grid-cols-2 divide-x divide-[#DFD3B8]">
                  <div className="p-3.5 sm:p-4">
                    <div className="text-[14px] font-extrabold text-[#1C1917]">இன்றைய விற்பனை</div>
                    <div className="text-[11px] font-semibold text-[#574C3F]">Today&apos;s Sales</div>
                    <div
                      data-testid="card-total-sales"
                      className="mt-1 font-slab tabular-nums text-[28px] sm:text-[32px] font-bold text-[#15803D] leading-none"
                    >
                      {loadingData ? '—' : `₹${formatInr(todaySalesInr)}`}
                    </div>
                  </div>

                  <div className="p-3.5 sm:p-4">
                    <div className="text-[14px] font-extrabold text-[#1C1917]">இன்றைய கடன்</div>
                    <div className="text-[11px] font-semibold text-[#574C3F]">Credit Given</div>
                    <div
                      data-testid="card-credit-given"
                      className="mt-1 font-slab tabular-nums text-[28px] sm:text-[32px] font-bold text-[#B91C1C] leading-none"
                    >
                      {loadingData ? '—' : `₹${formatInr(todayCreditGivenInr)}`}
                    </div>
                  </div>
                </div>

                {/* Separate Total Dues Line */}
                <div className="border-t border-[#DFD3B8] bg-[#FAF5E6] px-3.5 sm:px-4 py-2.5 flex items-baseline justify-between gap-2">
                  <div className="text-[13px] font-extrabold text-[#574C3F]">
                    மொத்த பாக்கி · Total dues
                  </div>
                  <div
                    data-testid="card-pending-credit"
                    className="font-slab tabular-nums text-[22px] font-bold text-[#B91C1C]"
                  >
                    {loadingData ? '—' : `₹${formatInr(totalDuesInr)}`}
                  </div>
                </div>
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

              {/* Assistant Short Reply Card (Large Tamil text, especially clear when phone has no Tamil TTS) */}
              {assistantReply && (
                <div
                  data-testid="assistant-reply"
                  className="khata-card rounded-2xl p-4 space-y-2 border-[#D99B00]"
                >
                  <p className="text-[22px] font-extrabold text-[#1C1917] leading-snug">
                    {assistantReply.ta}
                  </p>
                  <p className="text-[14px] font-semibold text-[#574C3F]">{assistantReply.en}</p>
                  {assistantReply.whatsappUrl && (
                    <a
                      href={assistantReply.whatsappUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex min-h-[56px] items-center justify-center gap-2 rounded-xl bg-[#15803D] px-4 py-2 text-[16px] font-extrabold text-white"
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
                      liveTalk.conversationActive &&
                      pendingClarification.reason === 'disambiguate_customer'
                    ) {
                      const hashMatch = val.match(/#(\d+)/);
                      const chosen = hashMatch
                        ? pendingClarification.candidates?.find((c) => c.id === Number(hashMatch[1]))
                        : undefined;
                      if (chosen) {
                        setLiveBillCustomerId(chosen.id);
                        setLiveBillNewCustomerName(null);
                        setLiveBillPaymentMode('credit');
                        setPendingClarification(null);
                        liveTalk.sendText(`${chosen.name} ${chosen.area}`);
                        return;
                      }
                    }
                    void submitCommandText(val);
                  }}
                  onDismiss={() => setPendingClarification(null)}
                />
              )}

              {/* Optional Live Talk Toggle (OFF by default; tap-to-record remains default) */}
              <div className="khata-card rounded-2xl px-4 py-3 space-y-1.5">
                <div className="flex items-center justify-between gap-3">
                  <span
                    id="live-talk-label"
                    className="text-[15px] font-extrabold text-[#1C1917] leading-snug"
                  >
                    பேசிக்கொண்டே இருங்கள் · Live talk
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={liveTalkEnabled}
                    aria-labelledby="live-talk-label"
                    data-testid="live-talk-toggle"
                    onClick={handleToggleLiveTalk}
                    className={`relative inline-flex h-8 w-14 shrink-0 cursor-pointer items-center rounded-full border-2 transition-colors ${
                      liveTalkEnabled
                        ? 'border-[#14532D] bg-[#15803D]'
                        : 'border-[#C7B797] bg-[#EDE3CC]'
                    }`}
                  >
                    <span
                      className={`inline-block h-6 w-6 transform rounded-full bg-[#FFFDF5] border border-[#1C1917]/20 transition-transform ${
                        liveTalkEnabled ? 'translate-x-6' : 'translate-x-0.5'
                      }`}
                    />
                  </button>
                </div>
                {liveTalkNotice && (
                  <p
                    data-testid="live-talk-notice"
                    role="status"
                    className="text-[13px] font-bold text-[#991B1B]"
                  >
                    {liveTalkNotice}
                  </p>
                )}
              </div>

              {/* THE "BILL TAPE" VOICE VISUAL & LIVE CONVERSATION CONTROLS */}
              <BillTapeVoice
                conversationActive={activeVoiceConversation}
                state={activeVoiceState}
                tapeWords={activeTapeWords}
                waveformBars={activeWaveformBars}
                micSupported={voice.micSupported}
                disabledReason={voice.disabledReason}
                speechError={activeSpeechError}
                hasDraftToSave={liveBillRows.length > 0 || confirmActions.length > 0}
                onStartConversation={handleStartVoice}
                onEndConversation={handleEndConversation}
                onInterruptAndListen={
                  liveTalkEnabled ? liveTalk.interruptAndListen : voice.interruptAndListen
                }
                onCancelUtterance={handlePillCancel}
                onConfirmNow={handlePillConfirmNow}
              />

              {/* Mobile Live Bill (renders directly below controls on portrait phone) */}
              <div className="lg:hidden">
                <LiveBillLedger
                  rows={liveBillRows}
                  paymentMode={liveBillPaymentMode}
                  selectedCustomerId={liveBillCustomerId}
                  newCustomerName={liveBillNewCustomerName}
                  customers={customers}
                  saving={savingBill}
                  onPaymentModeChange={setLiveBillPaymentMode}
                  onCustomerChange={(id) => {
                    setLiveBillCustomerId(id);
                    if (id) setLiveBillNewCustomerName(null);
                  }}
                  onUpdateRow={handleUpdateBillRow}
                  onRemoveRow={handleRemoveBillRow}
                  onClearBill={() => {
                    setLiveBillRows([]);
                    setLiveBillCustomerId(null);
                    setLiveBillNewCustomerName(null);
                  }}
                  onSaveBill={() => void saveLiveBill()}
                />
              </div>

              {/* Always-Visible Typed Input Backup */}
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
                  placeholder="தட்டச்சு: அஞ்சு கிலோ பருப்பு... / Type here"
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
                        void window.kuralkhataSay?.('முருகன் குமரன் கணக்கில் இருநூறு ரூபா கடன் எழுதிக்கோ')
                      }
                      className="min-h-[48px] inline-flex items-center gap-1.5 rounded-xl border border-[#1C1917] bg-[#FFFDF5] text-[#1C1917] px-3.5 text-[14px] font-bold"
                    >
                      <Play className="h-4 w-4" />
                      <span>Murugan Credit</span>
                    </button>
                  </div>
                </div>
              )}

              {/* Small quiet note when using basic mode; hidden when Gemini works */}
              {showBasicModeNote && (
                <p
                  data-testid="home-key-status"
                  className="px-1 text-[13px] font-semibold text-[#574C3F]"
                >
                  {basicModeNotice || 'Basic mode'}
                </p>
              )}
            </div>

            {/* Desktop Secondary Column: Live Bill + Quick Khata Dues Glance */}
            <aside className="hidden lg:block lg:col-span-5 space-y-4">
              {liveBillRows.length > 0 ? (
                <LiveBillLedger
                  rows={liveBillRows}
                  paymentMode={liveBillPaymentMode}
                  selectedCustomerId={liveBillCustomerId}
                  newCustomerName={liveBillNewCustomerName}
                  customers={customers}
                  saving={savingBill}
                  onPaymentModeChange={setLiveBillPaymentMode}
                  onCustomerChange={(id) => {
                    setLiveBillCustomerId(id);
                    if (id) setLiveBillNewCustomerName(null);
                  }}
                  onUpdateRow={handleUpdateBillRow}
                  onRemoveRow={handleRemoveBillRow}
                  onClearBill={() => {
                    setLiveBillRows([]);
                    setLiveBillCustomerId(null);
                    setLiveBillNewCustomerName(null);
                  }}
                  onSaveBill={() => void saveLiveBill()}
                />
              ) : (
                <div className="khata-card rounded-2xl p-5 space-y-3">
                  <div>
                    <h2 className="text-[19px] font-extrabold text-[#1C1917]">
                      தற்போதைய பில் · Live Bill
                    </h2>
                    <p className="text-[13px] font-semibold text-[#574C3F]">
                      Spoken items drop here with prices from your Price List
                    </p>
                  </div>
                  <div className="rounded-xl border border-dashed border-[#C7B797] bg-[#FAF5E6] p-4 text-[15px] text-[#574C3F]">
                    <p className="font-bold text-[#1C1917]">
                      உதாரணம்: &ldquo;அஞ்சு கிலோ பருப்பு, பத்து கிலோ அரிசி, மூணு கிலோ வெங்காயம், ஒன்றரை கிலோ தக்காளி&rdquo;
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
                ) : (
                  <div className="divide-y divide-[#EDE3CC]">
                    {customers.slice(0, 5).map((cust) => {
                      const hasDue = cust.balance_inr > 0;
                      return (
                        <button
                          key={cust.id}
                          type="button"
                          onClick={() => setActiveTab('khata')}
                          className="w-full py-2.5 flex items-end gap-1 text-left"
                        >
                          <span className="text-[17px] font-extrabold text-[#1C1917]">
                            {cust.name_ta}
                            <span className="ml-1.5 text-[12px] font-semibold text-[#574C3F]">
                              {cust.area}
                            </span>
                          </span>
                          <span className="dotted-leader" aria-hidden="true" />
                          <span
                            className={`font-slab tabular-nums text-[20px] font-bold shrink-0 ${
                              hasDue ? 'text-[#B91C1C]' : 'text-[#15803D]'
                            }`}
                          >
                            ₹{formatInr(cust.balance_inr)}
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
              lang={lang}
              voiceEnabled={voiceEnabled}
              hasTamilVoice={voice.hasTamilVoice}
              priceList={priceList}
              lexicon={lexicon}
              resettingDemo={resettingDemo}
              onBack={() => setActiveTab('home')}
              onLangChange={handleLangChange}
              onVoiceEnabledChange={handleVoiceEnabledChange}
              onPriceListChange={handlePriceListChange}
              onResetPriceList={() => handlePriceListChange(buildDefaultPriceList(lexicon))}
              onLexiconChange={handleLexiconChange}
              onResetLexicon={() => handleLexiconChange(DEFAULT_LEXICON)}
              onResetDemo={() => void handleResetDemo()}
            />
          </div>
        )}
      </main>

      {/* Small Green Save Toast: "சேமிக்கப்பட்டது / Saved" */}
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

          {savedToast.canUndo && (
            <button
              type="button"
              onClick={handleUndoLatest}
              className="min-h-[44px] shrink-0 inline-flex items-center gap-1 rounded-lg bg-[#FFFDF5] text-[#1C1917] px-3 text-[13px] font-extrabold"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>Undo</span>
            </button>
          )}
        </div>
      )}

      {/* Bottom Tab Bar (முகப்பு Home, விற்பனை Sales, கடன் Khata) — solid cream, no blur */}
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

      {/* Confirmation Receipt Sheet for Khata Credit / Repayment / Undo */}
      <ConfirmSheet
        actions={confirmActions}
        submitting={submittingConfirm}
        errorMessage={confirmError}
        onConfirm={() => void executeConfirmedActions(confirmActions)}
        onCancel={() => {
          setConfirmActions([]);
          setConfirmError(null);
        }}
      />
    </div>
  );
}

export default App;
