import {
  AlertCircle,
  ArrowDownLeft,
  ArrowUpRight,
  Banknote,
  BookOpen,
  CheckCircle2,
  Database,
  HelpCircle,
  Home,
  IndianRupee,
  MessageCircle,
  Mic,
  MicOff,
  Receipt,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Users,
  Wallet,
  X,
} from 'lucide-react';
import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api/client';
import { ClarificationCard } from './components/ClarificationCard';
import { ConfirmSheet } from './components/ConfirmSheet';
import { KhataTab } from './components/KhataTab';
import { TransactionCard } from './components/TransactionCard';
import { speakReply, type SpeechLang, useSpeechInput } from './hooks/useSpeech';
import type {
  ApiMeta,
  CustomerWithBalance,
  DashboardSummary,
  LedgerEntryRecord,
  PendingClarification,
  ResolvedAction,
} from './types';

type TabKey = 'home' | 'sales' | 'khata';

interface WorkflowChip {
  label: string;
  tag: string;
  phrase: string;
  toneClass: string;
}

const DEMO_WORKFLOW_CHIPS: WorkflowChip[] = [
  {
    label: 'Tanglish Credit',
    tag: 'Udhaar',
    phrase: 'Murugan Kumaran account-la nooru muppadhu rupees credit podu',
    toneClass: 'border-amber-200 bg-[#FEF3C7]/60 text-[#B45309] hover:bg-[#FEF3C7]',
  },
  {
    label: 'Cash Sale',
    tag: 'Cash',
    phrase: '2 packet paal 90 rupees cash sale',
    toneClass: 'border-emerald-200 bg-[#D1FAE5]/60 text-[#047857] hover:bg-[#D1FAE5]',
  },
  {
    label: '2-in-1 Command',
    tag: 'Compound',
    phrase:
      'Selvi account-la 130 rupees credit podu, general ledger-la 45 rupees milk cash sale add pannu',
    toneClass: 'border-teal-200 bg-teal-50 text-[#0F766E] hover:bg-teal-100/70',
  },
  {
    label: 'Balance Check',
    tag: 'Query',
    phrase: 'Murugan Kumaran baakki evlo',
    toneClass: 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100',
  },
  {
    label: 'Repayment',
    tag: 'Paid',
    phrase: 'Anwar 200 rupees thandhaanga',
    toneClass: 'border-emerald-200 bg-[#D1FAE5]/60 text-[#047857] hover:bg-[#D1FAE5]',
  },
  {
    label: 'Two Murugans',
    tag: 'Disambiguate',
    phrase: 'Murugan 450 credit podu',
    toneClass: 'border-amber-200 bg-[#FEF3C7]/60 text-[#B45309] hover:bg-[#FEF3C7]',
  },
  {
    label: 'Undo Last',
    tag: 'Undo',
    phrase: 'undo',
    toneClass: 'border-red-200 bg-[#FEE2E2]/60 text-[#DC2626] hover:bg-[#FEE2E2]',
  },
  {
    label: 'WhatsApp Remind',
    tag: 'WhatsApp',
    phrase: 'Murugan Kumaran whatsapp reminder anuppu',
    toneClass: 'border-emerald-300 bg-[#D1FAE5]/40 text-[#047857] hover:bg-[#D1FAE5]',
  },
];

function formatInr(amount: number): string {
  return new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(amount);
}

function generateIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `kk-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function KuralKhataLogo() {
  return (
    <svg
      viewBox="0 0 40 40"
      className="h-9 w-9 shrink-0"
      aria-hidden="true"
    >
      <rect width="40" height="40" rx="11" fill="#0F766E" />
      <rect x="8" y="8" width="24" height="24" rx="5" fill="#FFFFFF" fillOpacity="0.14" />
      <path
        d="M20 12v10m-4.5-6.5v3m9-4.5v6m-9.5 4.5h10"
        stroke="#FFFFFF"
        strokeWidth="2.4"
        strokeLinecap="round"
      />
      <circle cx="29.5" cy="11.5" r="3" fill="#34D399" />
    </svg>
  );
}

export function App() {
  const [activeTab, setActiveTab] = useState<TabKey>('home');
  const [meta, setMeta] = useState<ApiMeta | null>(null);
  const [summary, setSummary] = useState<DashboardSummary | null>(null);
  const [customers, setCustomers] = useState<CustomerWithBalance[]>([]);
  const [entries, setEntries] = useState<LedgerEntryRecord[]>([]);
  const [salesFilter, setSalesFilter] = useState<'all' | 'cash' | 'upi'>('all');

  const [showValueBanner, setShowValueBanner] = useState(true);
  const [showDemoGuide, setShowDemoGuide] = useState(false);

  const [inputText, setInputText] = useState('');
  const [parsing, setParsing] = useState(false);
  const [loadingData, setLoadingData] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [pendingClarification, setPendingClarification] = useState<PendingClarification | null>(
    null
  );
  const [confirmActions, setConfirmActions] = useState<ResolvedAction[]>([]);
  const [submittingConfirm, setSubmittingConfirm] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  const [statusBanner, setStatusBanner] = useState<{
    tone: 'success' | 'info' | 'error';
    ta: string;
    en: string;
    whatsappUrl?: string | null;
    canUndoLatest?: boolean;
  } | null>(null);
  const [resettingDemo, setResettingDemo] = useState(false);
  const preferEnglishReplyRef = useRef(false);
  const speechLangRef = useRef<SpeechLang>('ta-IN');

  const speakBilingual = useCallback((taText: string, enText: string) => {
    if (speechLangRef.current === 'en-IN' || preferEnglishReplyRef.current) {
      speakReply(enText, 'en-IN');
    } else {
      speakReply(taText, speechLangRef.current);
    }
  }, []);

  const loadAll = useCallback(async () => {
    try {
      setLoadError(null);
      const [metaData, dashData, custData, entryData] = await Promise.all([
        api.getMeta(),
        api.getDashboard(),
        api.getCustomers(),
        api.getEntries(undefined, 60),
      ]);
      setMeta(metaData);
      setSummary(dashData);
      setCustomers(custData.customers);
      setEntries(entryData.entries);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to reach API');
    } finally {
      setLoadingData(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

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
        setConfirmActions([]);
        setConfirmError(null);
        setPendingClarification(null);
        setStatusBanner({
          tone: 'success',
          ta: res.message_ta,
          en: res.message_en,
          canUndoLatest: !wasUndo,
        });
        speakBilingual(res.message_ta, res.message_en);
        await loadAll();
      } catch (err) {
        setConfirmError(err instanceof Error ? err.message : 'Network error');
      } finally {
        setSubmittingConfirm(false);
      }
    },
    [loadAll, speakBilingual]
  );

  const submitCommandText = useCallback(
    async (rawText: string, sttConfidence?: number) => {
      const trimmed = rawText.trim();
      if (!trimmed) return;

      const looksEnglish =
        !/[\u0B80-\u0BFF]/.test(trimmed) &&
        !/\b(podu|pannu|baakki|evlo|thandhaanga|kuduthaanga|nooru|irunooru|aayiram|arisi|paal|sakkarai|ennai|paruppu|arai|oda|udaiya|rooba)\b/i.test(
          trimmed
        ) &&
        /\b(add|credit|sold|sale|paid|repay|check|balance|send|reminder|cash|upi|rupees|for|of)\b/i.test(
          trimmed
        );
      preferEnglishReplyRef.current = looksEnglish;

      if (confirmActions.length > 0) {
        const norm = trimmed.toLowerCase();
        if (/^(aama|seri|yes|ok|confirm|ஆமா|சரி)$/i.test(norm)) {
          setInputText('');
          await executeConfirmedActions(confirmActions);
          return;
        }
        if (/^(illa|vendam|no|cancel|இல்லை|வேண்டாம்)$/i.test(norm)) {
          setInputText('');
          setConfirmActions([]);
          setConfirmError(null);
          setStatusBanner({
            tone: 'info',
            ta: 'ரத்து செய்யப்பட்டது. எதுவும் சேமிக்கப்படவில்லை.',
            en: 'Cancelled. Nothing was saved.',
          });
          return;
        }
      }

      setParsing(true);
      setStatusBanner(null);

      try {
        const parsed = await api.parseCommand(trimmed, sttConfidence, pendingClarification);
        setInputText('');

        if (parsed.status === 'needs_repeat') {
          setPendingClarification(null);
          setStatusBanner({
            tone: 'info',
            ta: parsed.message_ta,
            en: parsed.message_en,
          });
          speakBilingual(parsed.message_ta, parsed.message_en);
          return;
        }

        if (parsed.status === 'needs_clarification' && parsed.pending) {
          setPendingClarification(parsed.pending);
          speakBilingual(parsed.pending.question_ta, parsed.pending.question_en);
          return;
        }

        setPendingClarification(null);

        if (parsed.status === 'completed_readonly') {
          const reminderAction = parsed.actions.find(
            (a) => a.intent === 'whatsapp_reminder' && a.read_only_result
          );
          const waUrl = reminderAction?.read_only_result?.whatsapp_url ?? null;
          setStatusBanner({
            tone: 'info',
            ta: parsed.message_ta,
            en: parsed.message_en,
            whatsappUrl: waUrl,
          });
          speakBilingual(parsed.message_ta, parsed.message_en);
          return;
        }

        if (parsed.status === 'ready' && parsed.actions.length > 0) {
          setConfirmError(null);
          setConfirmActions(parsed.actions);
          speakBilingual(parsed.message_ta, parsed.message_en);
        }
      } catch (err) {
        setStatusBanner({
          tone: 'error',
          ta: 'கட்டளையைப் புரிந்துகொள்ள முடியவில்லை.',
          en: err instanceof Error ? err.message : 'Failed to parse command',
        });
      } finally {
        setParsing(false);
      }
    },
    [confirmActions, executeConfirmedActions, pendingClarification, speakBilingual]
  );

  const speech = useSpeechInput((transcript, confidence) => {
    setInputText(transcript);
    void submitCommandText(transcript, confidence);
  });
  speechLangRef.current = speech.lang;

  const handleFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submitCommandText(inputText);
  };

  const handleRequestUndoEntry = (entry: LedgerEntryRecord) => {
    const desc = entry.customer_name
      ? `${entry.customer_name} ₹${formatInr(entry.amount_inr)}`
      : `Counter Sale ₹${formatInr(entry.amount_inr)}`;
    setConfirmError(null);
    setConfirmActions([
      {
        action_index: 0,
        intent: 'undo',
        idempotency_key: generateIdempotencyKey(),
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
    } else {
      void submitCommandText('undo');
    }
  };

  const handleResetDemo = async () => {
    setResettingDemo(true);
    try {
      const res = await api.resetDemo();
      setConfirmActions([]);
      setPendingClarification(null);
      setStatusBanner({
        tone: 'info',
        ta: res.message_ta,
        en: res.message_en,
      });
      await loadAll();
    } catch (err) {
      setStatusBanner({
        tone: 'error',
        ta: 'மீட்டமைக்க முடியவில்லை.',
        en: err instanceof Error ? err.message : 'Reset failed',
      });
    } finally {
      setResettingDemo(false);
    }
  };

  const timezone = meta?.timezone || 'Asia/Kolkata';
  const generalEntries = entries.filter((e) => {
    if (e.ledger !== 'general') return false;
    if (salesFilter === 'all') return true;
    return e.payment_mode === salesFilter;
  });

  const dueCustomersCount = customers.filter((c) => c.balance_inr > 0).length;
  const settledCustomersCount = customers.length - dueCustomersCount;

  const voiceChipText = meta?.gemini_configured
    ? `Gemini AI (${meta.gemini_model || 'active'})`
    : 'Tamil + Tanglish • built-in parser';

  return (
    <div className="min-h-[100dvh] flex flex-col bg-[#F8FAFC] text-slate-900 overflow-x-hidden">
      {/* Top Brand & Value-Hook Sticky Header */}
      <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur supports-[backdrop-filter]:bg-white/85 safe-top">
        <div className="mx-auto max-w-6xl px-4 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <KuralKhataLogo />
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h1 className="text-base sm:text-lg font-extrabold tracking-tight text-slate-900 truncate">
                    KuralKhata
                  </h1>
                  <span className="hidden sm:inline-flex items-center gap-1.5 rounded-full bg-[#D1FAE5] px-2.5 py-0.5 text-[11px] font-bold text-[#047857]">
                    <span className="h-1.5 w-1.5 rounded-full bg-[#047857]" />
                    Tamil + Tanglish Voice Ready
                  </span>
                </div>
                <p className="text-xs font-medium text-slate-500 truncate">
                  {meta?.shop_name || 'Sri Murugan Maligai'} • Voice-First Kirana Khata
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => setShowDemoGuide((v) => !v)}
                aria-expanded={showDemoGuide}
                className="min-h-[44px] inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-100"
              >
                <HelpCircle className="h-4 w-4 text-[#0F766E]" />
                <span className="hidden sm:inline">How It Works</span>
                <span className="sm:hidden">Guide</span>
              </button>

              {meta?.enable_demo_reset && (
                <button
                  type="button"
                  onClick={() => void handleResetDemo()}
                  disabled={resettingDemo}
                  className="min-h-[44px] inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-60"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${resettingDemo ? 'animate-spin' : ''}`} />
                  <span className="hidden sm:inline">
                    {resettingDemo ? 'Resetting...' : 'Reset Demo'}
                  </span>
                </button>
              )}
            </div>
          </div>

          {/* Compact Status Badges Row */}
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 border border-slate-200 px-2.5 py-0.5 text-[11px] font-semibold text-slate-700">
              <Database className="h-3 w-3 text-[#0F766E]" />
              {meta?.db_provider === 'supabase' ? 'Supabase DB' : 'Local database'}
            </span>
            <span
              data-testid="voice-key-chip"
              className="inline-flex items-center gap-1 rounded-full bg-teal-50 border border-teal-200 px-2.5 py-0.5 text-[11px] font-semibold text-[#0F766E]"
            >
              <Sparkles className="h-3 w-3" />
              {voiceChipText}
            </span>
            <span className="sm:hidden inline-flex items-center gap-1 rounded-full bg-[#D1FAE5] px-2 py-0.5 text-[11px] font-bold text-[#047857]">
              Voice Ready
            </span>
          </div>

          {/* Popover Demo Guide */}
          {showDemoGuide && (
            <div className="mt-2.5 rounded-2xl border border-teal-200 bg-teal-50/70 p-3.5 text-xs text-slate-700 space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="font-bold text-[#0F766E] uppercase tracking-wider">
                  How KuralKhata Works
                </span>
                <button
                  type="button"
                  onClick={() => setShowDemoGuide(false)}
                  className="rounded-lg p-1 text-slate-500 hover:bg-white"
                  aria-label="Close guide"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <p>
                1. <strong>Speak or tap a chip</strong> in Tamil, Tanglish, or English (e.g.
                &ldquo;Murugan Kumaran 450 credit podu&rdquo;).
              </p>
              <p>
                2. <strong>Verify on the Receipt Card</strong> — nothing saves until you tap
                Confirm.
              </p>
              <p>
                3. <strong>Append-Only Ledger</strong> — undo adds a reversal row without erasing
                history, and repayments never inflate sales totals.
              </p>
            </div>
          )}
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 mx-auto w-full max-w-6xl px-4 py-4 pb-24 lg:pb-8">
        {/* Compact Dismissible 1-Line Value Hook */}
        {showValueBanner && (
          <div className="mb-4 flex items-center justify-between gap-3 rounded-2xl border border-teal-200/80 bg-white px-4 py-2.5 shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
            <div className="flex items-center gap-2.5 min-w-0">
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-teal-50 text-[#0F766E]">
                <ShieldCheck className="h-4 w-4" />
              </span>
              <p className="text-xs sm:text-sm font-medium text-slate-700">
                Speak or type your shop&apos;s daily udhaar, cash sales, and repayments in Tamil or
                English — <span className="font-semibold text-[#0F766E]">verified before saving</span>.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowValueBanner(false)}
              className="shrink-0 rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
              aria-label="Dismiss banner"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        {loadError && (
          <div className="mb-4 rounded-2xl border border-red-200 bg-[#FEE2E2] p-4 text-sm font-semibold text-[#DC2626] flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <AlertCircle className="h-5 w-5 shrink-0" />
              <span>{loadError}</span>
            </div>
            <button
              type="button"
              onClick={() => void loadAll()}
              className="min-h-[44px] rounded-xl bg-[#DC2626] px-4 text-sm font-bold text-white"
            >
              Retry
            </button>
          </div>
        )}

        {activeTab === 'home' && (
          <div className="space-y-4 lg:grid lg:grid-cols-12 lg:gap-6 lg:space-y-0 lg:items-start">
            {/* LEFT COLUMN: Voice & Command Studio + Clarification + Undo Banner */}
            <div className="space-y-4 lg:col-span-5 lg:sticky lg:top-28">
              {/* Command & Voice Studio Card */}
              <section
                aria-label="Voice and Command Studio"
                className="rounded-3xl border border-slate-200 bg-white p-4 sm:p-5 shadow-[0_2px_10px_rgba(15,23,42,0.05)]"
              >
                <div className="flex items-center justify-between gap-2 mb-3">
                  <div>
                    <h2 className="text-sm font-extrabold uppercase tracking-wider text-slate-800">
                      Voice &amp; Command Studio
                    </h2>
                    <p className="text-xs text-slate-500">
                      Speak Tamil/Tanglish or type below
                    </p>
                  </div>

                  <div>
                    <label htmlFor="speech-lang" className="sr-only">
                      Voice language
                    </label>
                    <select
                      id="speech-lang"
                      value={speech.lang}
                      onChange={(e) => speech.setLang(e.target.value as SpeechLang)}
                      className="min-h-[40px] rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1 text-base font-semibold text-slate-800 focus:border-[#0F766E] focus:outline-none"
                    >
                      <option value="ta-IN">தமிழ் (ta-IN)</option>
                      <option value="en-IN">English (en-IN)</option>
                      <option value="hi-IN">हिन्दी (hi-IN)</option>
                    </select>
                  </div>
                </div>

                {/* Tactile Microphone Button with Concentric Pulse Rings */}
                <div className="flex items-center gap-4 rounded-2xl border border-slate-200 bg-[#F8FAFC] p-3.5 mb-3">
                  <div className="relative flex items-center justify-center shrink-0">
                    {speech.listening && (
                      <>
                        <span className="absolute inset-0 rounded-full bg-red-400/35 animate-voice-ring pointer-events-none" />
                        <span className="absolute inset-0 rounded-full bg-red-400/25 animate-voice-ring-delayed pointer-events-none" />
                      </>
                    )}
                    <button
                      type="button"
                      data-testid="mic-btn"
                      disabled={!speech.micSupported || parsing}
                      onClick={speech.listening ? speech.stopListening : speech.startListening}
                      aria-label={speech.listening ? 'Stop voice input' : 'Start voice input'}
                      className={`relative z-10 min-h-[56px] min-w-[56px] h-14 w-14 inline-flex items-center justify-center rounded-full text-white shadow-md transition ${
                        !speech.micSupported
                          ? 'bg-slate-400 cursor-not-allowed'
                          : speech.listening
                            ? 'bg-[#DC2626]'
                            : 'bg-[#0F766E] hover:bg-[#115E59] active:scale-95'
                      }`}
                    >
                      {speech.micSupported ? (
                        <Mic className="h-6 w-6" />
                      ) : (
                        <MicOff className="h-6 w-6" />
                      )}
                    </button>
                  </div>

                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-bold text-slate-900">
                      {speech.listening
                        ? 'Listening... speak clearly'
                        : speech.micSupported
                          ? 'Tap mic to speak entry'
                          : 'Voice mic unavailable here'}
                    </div>
                    <p className="text-xs text-slate-500 mt-0.5 leading-snug">
                      {speech.interimText
                        ? `“${speech.interimText}”`
                        : speech.speechError ||
                          speech.disabledReason ||
                          'Try: “Murugan Kumaran 450 credit podu”'}
                    </p>
                  </div>
                </div>

                {/* Text Input + Send */}
                <form onSubmit={handleFormSubmit} className="flex items-center gap-2">
                  <label htmlFor="command-input" className="sr-only">
                    Speak or type command in Tamil, Tanglish, or English
                  </label>
                  <input
                    id="command-input"
                    data-testid="command-input"
                    type="text"
                    value={inputText}
                    onChange={(e) => setInputText(e.target.value)}
                    placeholder="Type: Murugan Kumaran 450 credit podu..."
                    className="min-w-0 flex-1 min-h-[48px] rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-base text-slate-900 placeholder:text-slate-400 focus:border-[#0F766E] focus:outline-none"
                  />
                  <button
                    type="submit"
                    data-testid="send-btn"
                    disabled={parsing || !inputText.trim()}
                    className="min-h-[48px] min-w-[76px] shrink-0 inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#0F766E] hover:bg-[#115E59] px-3.5 py-2 text-sm font-bold text-white shadow-sm transition disabled:opacity-45"
                  >
                    <Send className="h-4 w-4" />
                    <span>{parsing ? '...' : 'Send'}</span>
                  </button>
                </form>

                {/* Categorized Quick-Try Chips */}
                <div className="mt-3.5 pt-3 border-t border-slate-100">
                  <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-2">
                    Quick-Try Demo Workflows
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {DEMO_WORKFLOW_CHIPS.map((chip) => (
                      <button
                        key={chip.label}
                        type="button"
                        onClick={() => setInputText(chip.phrase)}
                        className={`min-h-[40px] inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs font-bold transition ${chip.toneClass}`}
                      >
                        <span className="opacity-75 text-[10px] uppercase">{chip.tag}</span>
                        <span>{chip.label}</span>
                      </button>
                    ))}
                  </div>
                </div>
              </section>

              {/* Inline Undo / Result Confirmation Banner */}
              {statusBanner && (
                <div
                  data-testid="status-banner"
                  className={`rounded-2xl border p-4 shadow-sm ${
                    statusBanner.tone === 'success'
                      ? 'border-emerald-200 bg-[#D1FAE5]/60 text-slate-900'
                      : statusBanner.tone === 'error'
                        ? 'border-red-200 bg-[#FEE2E2] text-[#DC2626]'
                        : 'border-teal-200 bg-teal-50 text-slate-900'
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-start gap-2.5 min-w-0">
                      {statusBanner.tone === 'success' ? (
                        <CheckCircle2 className="h-5 w-5 shrink-0 text-[#047857] mt-0.5" />
                      ) : statusBanner.tone === 'error' ? (
                        <AlertCircle className="h-5 w-5 shrink-0 text-[#DC2626] mt-0.5" />
                      ) : (
                        <IndianRupee className="h-5 w-5 shrink-0 text-[#0F766E] mt-0.5" />
                      )}
                      <div className="min-w-0">
                        <p className="text-sm font-bold text-slate-900">{statusBanner.en}</p>
                        <p className="text-xs font-medium text-slate-700 mt-0.5">
                          {statusBanner.ta}
                        </p>
                      </div>
                    </div>

                    {statusBanner.canUndoLatest && (
                      <button
                        type="button"
                        onClick={handleUndoLatest}
                        className="min-h-[44px] shrink-0 inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-bold text-slate-800 shadow-sm hover:bg-slate-50"
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                        Undo
                      </button>
                    )}
                  </div>

                  {statusBanner.whatsappUrl && (
                    <a
                      href={statusBanner.whatsappUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="mt-3 inline-flex min-h-[48px] items-center justify-center gap-2 rounded-xl bg-[#25D366] hover:bg-[#1EBE5D] px-4 py-2 text-sm font-bold text-[#052E16] shadow-sm"
                    >
                      <MessageCircle className="h-4 w-4" />
                      Open WhatsApp Reminder
                    </a>
                  )}
                </div>
              )}

              {/* Clarification / Two-Murugan Disambiguation Card */}
              {pendingClarification && (
                <ClarificationCard
                  pending={pendingClarification}
                  disabled={parsing}
                  onQuickReply={(val) => void submitCommandText(val)}
                  onDismiss={() => setPendingClarification(null)}
                />
              )}
            </div>

            {/* RIGHT COLUMN: KPI Bento Strip (3 Cards) + Recent Ledger Entries */}
            <div className="space-y-4 lg:col-span-7">
              {/* KPI Summary Bento Strip (3 Cards) */}
              <section aria-label="Shop KPI Summary">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3" data-testid="summary-grid">
                  {/* Card 1: Total Udhaar Receivable */}
                  <div className="rounded-2xl border border-amber-200 bg-white p-4 shadow-[0_1px_3px_rgba(15,23,42,0.05)]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold uppercase tracking-wider text-slate-500">
                        Total Udhaar Due
                      </span>
                      <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#FEF3C7] text-[#B45309]">
                        <Wallet className="h-4 w-4" />
                      </span>
                    </div>
                    <div
                      data-testid="card-pending-credit"
                      className="mt-1.5 font-mono tabular-nums text-2xl font-bold text-[#B45309]"
                    >
                      ₹{formatInr(summary?.total_pending_credit_inr ?? 0)}
                    </div>
                    <div className="mt-2 pt-2 border-t border-slate-100 flex items-center justify-between text-xs">
                      <span className="text-slate-500 font-medium">
                        {dueCustomersCount} due • Today:
                      </span>
                      <span
                        data-testid="card-credit-given"
                        className="font-mono tabular-nums font-bold text-[#B45309]"
                      >
                        ₹{formatInr(summary?.today_credit_given_inr ?? 0)}
                      </span>
                    </div>
                  </div>

                  {/* Card 2: Cash Sales Recorded & Today's Inflow */}
                  <div className="rounded-2xl border border-emerald-200 bg-white p-4 shadow-[0_1px_3px_rgba(15,23,42,0.05)]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold uppercase tracking-wider text-slate-500">
                        Cash Sales Today
                      </span>
                      <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#D1FAE5] text-[#047857]">
                        <Banknote className="h-4 w-4" />
                      </span>
                    </div>
                    <div
                      data-testid="card-cash"
                      className="mt-1.5 font-mono tabular-nums text-2xl font-bold text-[#047857]"
                    >
                      ₹{formatInr(summary?.today_cash_inr ?? 0)}
                    </div>
                    <div className="mt-2 pt-2 border-t border-slate-100 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-600">
                      <span className="inline-flex items-center gap-1">
                        <ArrowUpRight className="h-3 w-3 text-[#0F766E]" />
                        Sales:{' '}
                        <strong
                          data-testid="card-total-sales"
                          className="font-mono tabular-nums text-slate-900"
                        >
                          ₹{formatInr(summary?.today_total_sales_inr ?? 0)}
                        </strong>
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <Smartphone className="h-3 w-3 text-[#0F766E]" />
                        UPI:{' '}
                        <strong
                          data-testid="card-upi"
                          className="font-mono tabular-nums text-[#0F766E]"
                        >
                          ₹{formatInr(summary?.today_upi_inr ?? 0)}
                        </strong>
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <ArrowDownLeft className="h-3 w-3 text-[#047857]" />
                        Repaid:{' '}
                        <strong
                          data-testid="card-repayments"
                          className="font-mono tabular-nums text-[#047857]"
                        >
                          ₹{formatInr(summary?.today_repayments_inr ?? 0)}
                        </strong>
                      </span>
                    </div>
                  </div>

                  {/* Card 3: Active Customers / Khata Ledger */}
                  <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-[0_1px_3px_rgba(15,23,42,0.05)]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold uppercase tracking-wider text-slate-500">
                        Active Khata
                      </span>
                      <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-teal-50 text-[#0F766E]">
                        <Users className="h-4 w-4" />
                      </span>
                    </div>
                    <div className="mt-1.5 font-mono tabular-nums text-2xl font-bold text-slate-900">
                      {customers.length}
                    </div>
                    <div className="mt-2 pt-2 border-t border-slate-100 flex items-center justify-between text-xs text-slate-600">
                      <span>{dueCustomersCount} pending</span>
                      <span className="font-semibold text-[#047857]">
                        {settledCustomersCount} settled
                      </span>
                    </div>
                  </div>
                </div>
              </section>

              {/* Recent Ledger Entries + Desktop Customer Khata Panel */}
              <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
                <section
                  aria-label="Recent Ledger Entries"
                  className="xl:col-span-7"
                >
                  <div className="flex items-center justify-between mb-2.5">
                    <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500">
                      Recent Ledger Entries
                    </h2>
                    <span className="text-xs font-semibold text-slate-500">
                      {entries.length} records • append-only
                    </span>
                  </div>

                  {loadingData ? (
                    <div className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-500">
                      Loading ledger...
                    </div>
                  ) : (
                    <div className="space-y-2.5" data-testid="recent-transactions">
                      {entries.slice(0, 15).map((entry) => (
                        <TransactionCard
                          key={entry.id}
                          entry={entry}
                          timezone={timezone}
                          onUndo={handleRequestUndoEntry}
                        />
                      ))}
                    </div>
                  )}
                </section>

                <section
                  aria-label="Customer Khata Overview"
                  className="hidden lg:block xl:col-span-5 rounded-2xl border border-slate-200 bg-white p-4 shadow-[0_1px_3px_rgba(15,23,42,0.05)]"
                >
                  <div className="flex items-center justify-between mb-3">
                    <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500">
                      Customer Khata
                    </h2>
                    <button
                      type="button"
                      onClick={() => setActiveTab('khata')}
                      className="text-xs font-bold text-[#0F766E] hover:underline"
                    >
                      View all →
                    </button>
                  </div>
                  <div className="space-y-2">
                    {customers.map((cust) => {
                      const hasDue = cust.balance_inr > 0;
                      return (
                        <button
                          key={cust.id}
                          type="button"
                          onClick={() => setActiveTab('khata')}
                          className="w-full flex items-center justify-between gap-2 rounded-xl border border-slate-100 bg-[#F8FAFC] px-3 py-2.5 text-left hover:border-teal-200 transition"
                        >
                          <div className="min-w-0">
                            <div className="text-sm font-bold text-slate-900 truncate">
                              {cust.name}{' '}
                              <span className="text-xs font-semibold text-[#0F766E]">
                                {cust.name_ta}
                              </span>
                            </div>
                            <div className="text-[11px] text-slate-500 truncate">{cust.area}</div>
                          </div>
                          <div className="shrink-0 text-right">
                            <div
                              className={`font-mono tabular-nums text-sm font-bold ${
                                hasDue ? 'text-[#B45309]' : 'text-[#047857]'
                              }`}
                            >
                              ₹{formatInr(cust.balance_inr)}
                            </div>
                            <div className="text-[10px] font-semibold text-slate-500">
                              {hasDue ? 'Due' : 'Settled'}
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </section>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'sales' && (
          <section className="mx-auto max-w-2xl space-y-3.5" aria-label="Sales Ledger">
            <div className="flex items-center gap-2">
              {(['all', 'cash', 'upi'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setSalesFilter(mode)}
                  className={`min-h-[48px] flex-1 rounded-xl px-3 py-2 text-sm font-bold capitalize border transition ${
                    salesFilter === mode
                      ? 'border-[#0F766E] bg-[#0F766E] text-white shadow-sm'
                      : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  {mode === 'all' ? 'All Sales' : mode.toUpperCase()}
                </button>
              ))}
            </div>

            {generalEntries.length === 0 ? (
              <div className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-base text-slate-600">
                No sales entries yet.
              </div>
            ) : (
              <div className="space-y-2.5">
                {generalEntries.map((entry) => (
                  <TransactionCard
                    key={entry.id}
                    entry={entry}
                    timezone={timezone}
                    onUndo={handleRequestUndoEntry}
                  />
                ))}
              </div>
            )}
          </section>
        )}

        {activeTab === 'khata' && (
          <div className="mx-auto max-w-2xl">
            <KhataTab
              customers={customers}
              timezone={timezone}
              onQuickCommand={(text) => {
                setInputText(text);
                setActiveTab('home');
              }}
              onUndoEntry={handleRequestUndoEntry}
            />
          </div>
        )}
      </main>

      {/* Bottom Navigation Tab Bar (Sticky Mobile / Compact Desktop Dock) */}
      <nav
        aria-label="Primary navigation"
        className="fixed bottom-0 inset-x-0 z-30 border-t border-slate-200 bg-white/95 backdrop-blur px-3 py-1.5 shadow-[0_-4px_14px_rgba(15,23,42,0.06)] safe-bottom"
      >
        <div className="mx-auto max-w-md grid grid-cols-3 gap-1.5">
          {(
            [
              { key: 'home', label: 'Home', Icon: Home },
              { key: 'sales', label: 'Sales Ledger', Icon: Receipt },
              { key: 'khata', label: 'Khata', Icon: BookOpen },
            ] as const
          ).map(({ key, label, Icon }) => {
            const active = activeTab === key;
            return (
              <button
                key={key}
                type="button"
                data-testid={`tab-${key}`}
                onClick={() => setActiveTab(key)}
                className={`min-h-[48px] inline-flex items-center justify-center gap-2 rounded-xl px-2 py-2 text-sm font-bold transition ${
                  active
                    ? 'bg-teal-50 text-[#0F766E] border border-teal-200'
                    : 'text-slate-600 hover:bg-slate-50 active:bg-slate-100'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span>{label}</span>
              </button>
            );
          })}
        </div>
      </nav>

      {/* Mandatory Confirmation Receipt Sheet */}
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
