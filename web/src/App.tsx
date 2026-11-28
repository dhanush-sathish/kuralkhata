import { FormEvent, useCallback, useEffect, useState } from 'react';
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

const DEMO_WORKFLOW_CHIPS: Array<{ label: string; phrase: string }> = [
  {
    label: '1. Tanglish Credit',
    phrase: 'Murugan Kumaran account-la nooru muppadhu rupees credit podu',
  },
  {
    label: '2. Cash Sale',
    phrase: '2 packet paal 90 rupees cash sale',
  },
  {
    label: '3. 2-in-1 Command',
    phrase:
      'Selvi account-la 130 rupees credit podu, general ledger-la 45 rupees milk cash sale add pannu',
  },
  {
    label: '4. Balance Query',
    phrase: 'Murugan Kumaran baakki evlo',
  },
  {
    label: '5. Repayment',
    phrase: 'Anwar 200 rupees thandhaanga',
  },
  {
    label: '6. Two Murugans',
    phrase: 'Murugan 450 credit podu',
  },
  {
    label: '7. Undo Last',
    phrase: 'undo',
  },
  {
    label: '8. WhatsApp Reminder',
    phrase: 'Murugan Kumaran whatsapp reminder anuppu',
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

export function App() {
  const [activeTab, setActiveTab] = useState<TabKey>('home');
  const [meta, setMeta] = useState<ApiMeta | null>(null);
  const [summary, setSummary] = useState<DashboardSummary | null>(null);
  const [customers, setCustomers] = useState<CustomerWithBalance[]>([]);
  const [entries, setEntries] = useState<LedgerEntryRecord[]>([]);
  const [salesFilter, setSalesFilter] = useState<'all' | 'cash' | 'upi'>('all');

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
  } | null>(null);
  const [resettingDemo, setResettingDemo] = useState(false);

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
        setConfirmActions([]);
        setConfirmError(null);
        setPendingClarification(null);
        setStatusBanner({
          tone: 'success',
          ta: res.message_ta,
          en: res.message_en,
        });
        speakReply(res.message_ta);
        await loadAll();
      } catch (err) {
        setConfirmError(err instanceof Error ? err.message : 'Network error');
      } finally {
        setSubmittingConfirm(false);
      }
    },
    [loadAll]
  );

  const submitCommandText = useCallback(
    async (rawText: string, sttConfidence?: number) => {
      const trimmed = rawText.trim();
      if (!trimmed) return;

      // Support spoken/typed confirmation when the confirm sheet is open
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
          speakReply(parsed.message_ta);
          return;
        }

        if (parsed.status === 'needs_clarification' && parsed.pending) {
          setPendingClarification(parsed.pending);
          speakReply(parsed.pending.question_ta);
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
          speakReply(parsed.message_ta);
          return;
        }

        if (parsed.status === 'ready' && parsed.actions.length > 0) {
          setConfirmError(null);
          setConfirmActions(parsed.actions);
          speakReply(parsed.message_ta);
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
    [confirmActions, executeConfirmedActions, pendingClarification]
  );

  const speech = useSpeechInput((transcript, confidence) => {
    setInputText(transcript);
    void submitCommandText(transcript, confidence);
  });

  const handleFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submitCommandText(inputText);
  };

  const handleRequestUndoEntry = (entry: LedgerEntryRecord) => {
    const desc = entry.customer_name
      ? `${entry.customer_name} ₹${formatInr(entry.amount_inr)}`
      : `General Sale ₹${formatInr(entry.amount_inr)}`;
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

  const voiceChipText = meta?.gemini_configured
    ? `Gemini AI (${meta.gemini_model || 'active'})`
    : 'Voice AI key not set - using built-in parser';

  return (
    <div className="min-h-[100dvh] h-[100dvh] flex flex-col bg-slate-50 text-slate-900 overflow-x-hidden">
      {/* Header */}
      <header className="shrink-0 bg-teal-800 text-white px-4 pt-3 pb-3 shadow-sm safe-top">
        <div className="mx-auto max-w-lg">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <h1 className="text-xl font-extrabold tracking-tight truncate">
                {meta?.shop_name || 'KuralKhata'}
              </h1>
              <p className="text-xs font-medium text-teal-100 truncate">
                KuralKhata • குரல்கணக்கு
              </p>
            </div>

            {meta?.enable_demo_reset && (
              <button
                type="button"
                onClick={() => void handleResetDemo()}
                disabled={resettingDemo}
                className="min-h-[48px] shrink-0 rounded-xl bg-teal-700 border border-teal-500 px-3 py-1.5 text-sm font-bold text-white active:bg-teal-900 disabled:opacity-60"
              >
                {resettingDemo ? 'Resetting...' : 'Reset demo data'}
              </button>
            )}
          </div>

          <div className="mt-2.5 flex flex-wrap gap-1.5">
            <span className="rounded-full bg-teal-900/70 border border-teal-600 px-2.5 py-0.5 text-xs font-semibold text-teal-50">
              {meta?.db_provider === 'supabase' ? 'Supabase DB' : 'Local database'}
            </span>
            <span
              data-testid="voice-key-chip"
              className="rounded-full bg-teal-900/70 border border-teal-600 px-2.5 py-0.5 text-xs font-semibold text-teal-50"
            >
              {voiceChipText}
            </span>
            {meta?.seed_demo_data && (
              <span className="rounded-full bg-amber-400/20 border border-amber-300/60 px-2.5 py-0.5 text-xs font-bold text-amber-100">
                Demo data
              </span>
            )}
          </div>
        </div>
      </header>

      {/* Scrollable Main Content */}
      <main className="flex-1 overflow-y-auto overflow-x-hidden px-4 py-4">
        <div className="mx-auto max-w-lg space-y-4 pb-4">
          {loadError && (
            <div className="rounded-2xl border border-red-300 bg-red-50 p-4 text-base font-semibold text-red-900 flex items-center justify-between gap-2">
              <span>{loadError}</span>
              <button
                type="button"
                onClick={() => void loadAll()}
                className="min-h-[48px] rounded-xl bg-red-700 px-3 text-sm font-bold text-white"
              >
                Retry
              </button>
            </div>
          )}

          {/* Status Banner (Saved / Read-only / Error) */}
          {statusBanner && (
            <div
              data-testid="status-banner"
              className={`rounded-2xl border p-4 shadow-sm ${
                statusBanner.tone === 'success'
                  ? 'border-emerald-300 bg-emerald-50 text-emerald-950'
                  : statusBanner.tone === 'error'
                    ? 'border-red-300 bg-red-50 text-red-950'
                    : 'border-teal-300 bg-teal-50 text-teal-950'
              }`}
            >
              <p className="text-base font-bold">{statusBanner.ta}</p>
              <p className="text-sm font-medium mt-0.5 opacity-90">{statusBanner.en}</p>
              {statusBanner.whatsappUrl && (
                <a
                  href={statusBanner.whatsappUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="mt-3 inline-flex min-h-[48px] items-center justify-center rounded-xl bg-emerald-700 px-4 py-2 text-base font-bold text-white"
                >
                  Open WhatsApp Reminder
                </a>
              )}
            </div>
          )}

          {/* Clarification Prompt */}
          {pendingClarification && (
            <ClarificationCard
              pending={pendingClarification}
              disabled={parsing}
              onQuickReply={(val) => void submitCommandText(val)}
              onDismiss={() => setPendingClarification(null)}
            />
          )}

          {activeTab === 'home' && (
            <>
              {/* 6 Summary Cards in a 2-column grid */}
              <section aria-label="Today's summary">
                <div className="grid grid-cols-2 gap-3" data-testid="summary-grid">
                  <div className="rounded-2xl border border-slate-200 bg-white p-3.5 shadow-sm">
                    <div className="text-xs font-bold uppercase tracking-wide text-slate-500">
                      Today&apos;s Total Sales
                    </div>
                    <div
                      data-testid="card-total-sales"
                      className="mt-1 text-2xl font-extrabold text-slate-900"
                    >
                      ₹{formatInr(summary?.today_total_sales_inr ?? 0)}
                    </div>
                  </div>

                  <div className="rounded-2xl border border-slate-200 bg-white p-3.5 shadow-sm">
                    <div className="text-xs font-bold uppercase tracking-wide text-slate-500">
                      Pending Credit (பாக்கி)
                    </div>
                    <div
                      data-testid="card-pending-credit"
                      className="mt-1 text-2xl font-extrabold text-rose-700"
                    >
                      ₹{formatInr(summary?.total_pending_credit_inr ?? 0)}
                    </div>
                  </div>

                  <div className="rounded-2xl border border-slate-200 bg-white p-3.5 shadow-sm">
                    <div className="text-xs font-bold uppercase tracking-wide text-slate-500">
                      Cash Sales
                    </div>
                    <div
                      data-testid="card-cash"
                      className="mt-1 text-2xl font-extrabold text-teal-800"
                    >
                      ₹{formatInr(summary?.today_cash_inr ?? 0)}
                    </div>
                  </div>

                  <div className="rounded-2xl border border-slate-200 bg-white p-3.5 shadow-sm">
                    <div className="text-xs font-bold uppercase tracking-wide text-slate-500">
                      UPI Sales
                    </div>
                    <div
                      data-testid="card-upi"
                      className="mt-1 text-2xl font-extrabold text-indigo-700"
                    >
                      ₹{formatInr(summary?.today_upi_inr ?? 0)}
                    </div>
                  </div>

                  <div className="rounded-2xl border border-slate-200 bg-white p-3.5 shadow-sm">
                    <div className="text-xs font-bold uppercase tracking-wide text-slate-500">
                      Credit Given Today
                    </div>
                    <div
                      data-testid="card-credit-given"
                      className="mt-1 text-2xl font-extrabold text-amber-800"
                    >
                      ₹{formatInr(summary?.today_credit_given_inr ?? 0)}
                    </div>
                  </div>

                  <div className="rounded-2xl border border-slate-200 bg-white p-3.5 shadow-sm">
                    <div className="text-xs font-bold uppercase tracking-wide text-slate-500">
                      Today&apos;s Repayments
                    </div>
                    <div
                      data-testid="card-repayments"
                      className="mt-1 text-2xl font-extrabold text-emerald-700"
                    >
                      ₹{formatInr(summary?.today_repayments_inr ?? 0)}
                    </div>
                  </div>
                </div>
              </section>

              {/* 8 Demo Workflow Chips */}
              <section aria-label="Sample voice commands">
                <h2 className="text-sm font-bold uppercase tracking-wide text-slate-600 mb-2">
                  Try 8 Workflows (tap to fill)
                </h2>
                <div className="flex flex-wrap gap-2">
                  {DEMO_WORKFLOW_CHIPS.map((chip) => (
                    <button
                      key={chip.label}
                      type="button"
                      onClick={() => setInputText(chip.phrase)}
                      className="min-h-[48px] rounded-xl border border-teal-200 bg-white px-3 py-2 text-sm font-semibold text-teal-900 shadow-sm active:bg-teal-50"
                    >
                      {chip.label}
                    </button>
                  ))}
                </div>
              </section>

              {/* Recent Transactions */}
              <section aria-label="Recent transactions">
                <div className="flex items-center justify-between mb-2">
                  <h2 className="text-sm font-bold uppercase tracking-wide text-slate-600">
                    Recent Transactions
                  </h2>
                  <span className="text-xs font-semibold text-slate-500">
                    {entries.length} shown
                  </span>
                </div>
                {loadingData ? (
                  <p className="text-base text-slate-500">Loading ledger...</p>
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
            </>
          )}

          {activeTab === 'sales' && (
            <section className="space-y-3" aria-label="Sales Ledger">
              <div className="flex items-center gap-2">
                {(['all', 'cash', 'upi'] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => setSalesFilter(mode)}
                    className={`min-h-[48px] flex-1 rounded-xl px-3 py-2 text-base font-bold capitalize border ${
                      salesFilter === mode
                        ? 'border-teal-700 bg-teal-700 text-white'
                        : 'border-slate-300 bg-white text-slate-700'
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
            <KhataTab
              customers={customers}
              timezone={timezone}
              onQuickCommand={(text) => {
                setInputText(text);
                setActiveTab('home');
              }}
              onUndoEntry={handleRequestUndoEntry}
            />
          )}
        </div>
      </main>

      {/* Fixed Bottom Controls: Text Input + Big Mic Button + Tab Bar */}
      <footer className="shrink-0 border-t border-slate-200 bg-white px-3 pt-2.5 pb-2 shadow-[0_-4px_12px_rgba(15,23,42,0.06)] safe-bottom">
        <div className="mx-auto max-w-lg space-y-2">
          {/* Interim speech or disabled mic notice */}
          {(speech.interimText || speech.speechError || speech.disabledReason) && (
            <div className="rounded-xl bg-slate-100 px-3 py-1.5 text-sm text-slate-700">
              {speech.interimText ? (
                <span className="font-semibold text-teal-800">
                  Listening: &ldquo;{speech.interimText}&rdquo;
                </span>
              ) : (
                <span>{speech.speechError || speech.disabledReason}</span>
              )}
            </div>
          )}

          {/* Always-visible text input directly above mic & tab bar */}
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
              className="min-w-0 flex-1 min-h-[48px] rounded-2xl border border-slate-300 bg-slate-50 px-3.5 py-2 text-base text-slate-900 placeholder:text-slate-400 focus:border-teal-600 focus:bg-white focus:outline-none"
            />
            <button
              type="submit"
              data-testid="send-btn"
              disabled={parsing || !inputText.trim()}
              className="min-h-[48px] min-w-[68px] shrink-0 rounded-2xl bg-teal-700 px-4 py-2 text-base font-bold text-white active:bg-teal-800 disabled:opacity-45"
            >
              {parsing ? '...' : 'Send'}
            </button>
          </form>

          {/* Mic row (centered big mic button + language selector) */}
          <div className="flex items-center justify-between gap-2 pt-0.5">
            <div className="w-28">
              <label htmlFor="speech-lang" className="sr-only">
                Voice language
              </label>
              <select
                id="speech-lang"
                value={speech.lang}
                onChange={(e) => speech.setLang(e.target.value as SpeechLang)}
                className="w-full min-h-[48px] rounded-xl border border-slate-300 bg-white px-2 text-base font-semibold text-slate-800"
              >
                <option value="ta-IN">தமிழ் (ta-IN)</option>
                <option value="en-IN">English (en-IN)</option>
                <option value="hi-IN">हिन्दी (hi-IN)</option>
              </select>
            </div>

            <button
              type="button"
              data-testid="mic-btn"
              disabled={!speech.micSupported || parsing}
              onClick={speech.listening ? speech.stopListening : speech.startListening}
              aria-label={speech.listening ? 'Stop voice input' : 'Start voice input'}
              className={`min-h-[56px] min-w-[112px] rounded-full px-5 py-2 text-base font-extrabold text-white shadow-md transition ${
                !speech.micSupported
                  ? 'bg-slate-400 cursor-not-allowed'
                  : speech.listening
                    ? 'bg-rose-600 animate-pulse'
                    : 'bg-teal-700 active:bg-teal-900'
              }`}
            >
              {speech.listening ? '● Listening' : '🎤 Speak'}
            </button>

            <div className="w-28 text-right text-xs font-semibold text-slate-500">
              {speech.micSupported ? 'Tap & speak' : 'Text ready'}
            </div>
          </div>

          {/* Bottom Tab Bar */}
          <nav
            aria-label="Primary navigation"
            className="grid grid-cols-3 gap-1.5 border-t border-slate-200 pt-1.5"
          >
            {(
              [
                { key: 'home', label: 'Home' },
                { key: 'sales', label: 'Sales Ledger' },
                { key: 'khata', label: 'Khata' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.key}
                type="button"
                data-testid={`tab-${tab.key}`}
                onClick={() => setActiveTab(tab.key)}
                className={`min-h-[48px] rounded-xl px-2 py-2 text-base font-bold transition ${
                  activeTab === tab.key
                    ? 'bg-teal-100 text-teal-900'
                    : 'text-slate-600 active:bg-slate-100'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </nav>
        </div>
      </footer>

      {/* Mandatory Confirmation Bottom Sheet */}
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
