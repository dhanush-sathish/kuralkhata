import {
  AlertCircle,
  ChevronDown,
  ChevronUp,
  MessageCircle,
  Plus,
  RefreshCw,
  Search,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { api } from '../api/client';
import type {
  CustomerWithBalance,
  LedgerEntryRecord,
  PriceListMap,
  TamilShopLexicon,
  WhatsAppReminderResponse,
} from '../types';
import { formatPaiseDisplay } from './ConfirmSheet';
import { TransactionCard } from './TransactionCard';

interface KhataTabProps {
  customers: CustomerWithBalance[];
  entries: LedgerEntryRecord[];
  timezone: string;
  loading: boolean;
  error: string | null;
  lexicon: TamilShopLexicon;
  priceList: PriceListMap;
  onQuickCommand: (text: string) => void;
  onUndoEntry: (entry: LedgerEntryRecord) => void;
  onRetry: () => void;
}

function formatDateShort(iso: string, timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: timezone,
      month: 'short',
      day: 'numeric',
    }).format(new Date(iso));
  } catch {
    return iso.slice(0, 10);
  }
}

export function KhataTab({
  customers,
  entries,
  timezone,
  loading,
  error,
  lexicon,
  priceList,
  onQuickCommand,
  onUndoEntry,
  onRetry,
}: KhataTabProps) {
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [historyEntries, setHistoryEntries] = useState<LedgerEntryRecord[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [reminder, setReminder] = useState<WhatsAppReminderResponse | null>(null);
  const [reminderError, setReminderError] = useState<string | null>(null);

  // Compute last payment date per customer from loaded ledger entries
  const lastPaymentByCustomer = useMemo(() => {
    const map = new Map<number, string>();
    for (const entry of entries) {
      if (
        entry.customer_id &&
        entry.entry_type === 'repayment' &&
        !entry.is_reversed &&
        !map.has(entry.customer_id)
      ) {
        map.set(entry.customer_id, formatDateShort(entry.created_at, timezone));
      }
    }
    return map;
  }, [entries, timezone]);

  const filtered = customers.filter((c) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      c.name.toLowerCase().includes(q) ||
      c.name_ta.includes(search.trim()) ||
      c.area.toLowerCase().includes(q) ||
      c.aliases.some((a) => a.toLowerCase().includes(q))
    );
  });

  const handleToggleCustomer = async (customer: CustomerWithBalance) => {
    if (selectedId === customer.id) {
      setSelectedId(null);
      setReminder(null);
      setReminderError(null);
      return;
    }
    setSelectedId(customer.id);
    setReminder(null);
    setReminderError(null);
    setHistoryError(null);
    setHistoryLoading(true);
    try {
      const data = await api.getCustomerHistory(customer.id);
      setHistoryEntries(data.entries);
    } catch (err) {
      setHistoryEntries([]);
      setHistoryError(err instanceof Error ? err.message : 'Unable to load history');
    } finally {
      setHistoryLoading(false);
    }
  };

  const handleReminder = async (customerId: number) => {
    setReminderError(null);
    try {
      const data = await api.getReminder(customerId);
      setReminder(data);
      if (selectedId !== customerId) {
        setSelectedId(customerId);
        setHistoryLoading(true);
        try {
          const hist = await api.getCustomerHistory(customerId);
          setHistoryEntries(hist.entries);
        } finally {
          setHistoryLoading(false);
        }
      }
    } catch (err) {
      setReminderError(err instanceof Error ? err.message : 'Failed to load reminder');
    }
  };

  return (
    <section aria-label="Customer Khata" className="space-y-4">
      <div>
        <h2 className="text-[22px] font-extrabold text-[#1C1917] leading-tight">
          வாடிக்கையாளர் கடன் கணக்கு
        </h2>
        <p className="text-[13px] font-semibold text-[#574C3F]">
          Customer Khata · dues, last payment, WhatsApp reminders
        </p>
      </div>

      {/* Search Box */}
      <div className="relative">
        <label htmlFor="khata-search" className="sr-only">
          Search customer
        </label>
        <Search className="pointer-events-none absolute left-3.5 top-1/2 h-5 w-5 -translate-y-1/2 text-[#574C3F]" />
        <input
          id="khata-search"
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="பெயர் அல்லது தெரு தேடுங்கள் (Murugan, குமரன்)..."
          className="w-full min-h-[56px] rounded-xl border border-[#C7B797] bg-[#FFFDF5] pl-11 pr-4 py-2.5 text-[17px] font-semibold text-[#1C1917] placeholder:text-[#7A6D5A] focus:border-[#1C1917] focus:outline-none"
        />
      </div>

      {/* Error State */}
      {error && (
        <div
          role="alert"
          className="rounded-xl border border-[#FCA5A5] bg-[#FEE2E2] p-4 flex items-center justify-between gap-3"
        >
          <div className="flex items-center gap-2 text-[#991B1B] font-bold text-[15px]">
            <AlertCircle className="h-5 w-5 shrink-0" />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={onRetry}
            className="min-h-[48px] shrink-0 rounded-xl bg-[#B91C1C] px-4 text-white font-bold text-[14px]"
          >
            மீண்டும் / Retry
          </button>
        </div>
      )}

      {/* Loading State */}
      {loading ? (
        <div className="khata-card rounded-2xl p-6 text-center space-y-2">
          <RefreshCw className="h-6 w-6 mx-auto text-[#574C3F] animate-spin" />
          <p className="text-[17px] font-bold text-[#1C1917]">கடன் கணக்குகள் ஏற்றப்படுகிறது...</p>
          <p className="text-[13px] text-[#574C3F]">Loading customer balances...</p>
        </div>
      ) : filtered.length === 0 ? (
        /* Empty State */
        <div className="khata-card rounded-2xl p-6 text-center space-y-1">
          <p className="text-[19px] font-extrabold text-[#1C1917]">வாடிக்கையாளர் இல்லை</p>
          <p className="text-[14px] font-medium text-[#574C3F]">
            No matching customers found for &ldquo;{search}&rdquo;.
          </p>
        </div>
      ) : (
        <div className="space-y-3" data-testid="customer-list">
          {filtered.map((cust) => {
            const isExpanded = selectedId === cust.id;
            const balPaise =
              typeof cust.balance_paise === 'number'
                ? cust.balance_paise
                : Math.round(cust.balance_inr * 100);
            const hasDue = balPaise > 0;
            const lastPaidDate = lastPaymentByCustomer.get(cust.id);

            return (
              <article
                key={cust.id}
                data-testid={`customer-card-${cust.id}`}
                className="khata-card rounded-2xl overflow-hidden"
              >
                <div className="p-4 space-y-3">
                  {/* Top Row: Customer Info + Large Due Amount */}
                  <button
                    type="button"
                    onClick={() => void handleToggleCustomer(cust)}
                    className="w-full min-h-[56px] flex items-start justify-between gap-3 text-left"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <h3 className="text-[21px] font-extrabold text-[#1C1917] truncate leading-tight">
                          {cust.name_ta}
                        </h3>
                        {isExpanded ? (
                          <ChevronUp className="h-5 w-5 shrink-0 text-[#574C3F]" />
                        ) : (
                          <ChevronDown className="h-5 w-5 shrink-0 text-[#574C3F]" />
                        )}
                      </div>
                      <p className="text-[14px] font-semibold text-[#574C3F] truncate">
                        #{cust.id} · {cust.name} · {cust.area}
                      </p>
                      <p className="text-[13px] font-semibold text-[#574C3F] mt-1">
                        {lastPaidDate
                          ? `கடைசி வரவு: ${lastPaidDate} · Last paid`
                          : 'வரவு இல்லை · No payment yet'}
                      </p>
                    </div>

                    <div className="shrink-0 text-right">
                      <div
                        data-testid={`customer-balance-${cust.id}`}
                        className={`font-slab tabular-nums text-[28px] font-bold leading-none ${
                          hasDue ? 'text-[#B91C1C]' : 'text-[#15803D]'
                        }`}
                      >
                        {error ? 'unavailable' : `₹${formatPaiseDisplay(balPaise)}`}
                      </div>
                      <div
                        className={`mt-1 text-[13px] font-extrabold ${
                          hasDue ? 'text-[#B91C1C]' : 'text-[#15803D]'
                        }`}
                      >
                        {error ? '' : hasDue ? 'பாக்கி · Due' : 'முடிந்தது · Paid'}
                      </div>
                    </div>
                  </button>

                  {/* Primary Action Row: WhatsApp Reminder + Entry */}
                  <div className="pt-2.5 border-t border-dashed border-[#DFD3B8] grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => void handleReminder(cust.id)}
                      className={`min-h-[56px] inline-flex items-center justify-center gap-2 rounded-xl px-4 py-2 font-bold text-[16px] transition active:scale-[0.99] ${
                        hasDue
                          ? 'bg-[#15803D] hover:bg-[#166534] text-white'
                          : 'bg-[#FAF5E6] border border-[#C7B797] text-[#1C1917]'
                      }`}
                    >
                      <MessageCircle className="h-5 w-5 shrink-0" />
                      <span>WhatsApp Reminder</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => onQuickCommand(`#${cust.id} ${cust.name} `)}
                      className="min-h-[56px] inline-flex items-center justify-center gap-2 rounded-xl bg-[#EAB308] hover:bg-[#D99B00] border border-[#1C1917] px-4 py-2 font-extrabold text-[16px] text-[#1C1917] transition active:scale-[0.99]"
                    >
                      <Plus className="h-5 w-5 shrink-0" />
                      <span>பதிவு · Entry</span>
                    </button>
                  </div>
                </div>

                {/* Expanded Ledger History & WhatsApp Message Preview */}
                {isExpanded && (
                  <div className="border-t border-[#DFD3B8] bg-[#FAF5E6] p-4 space-y-3">
                    {reminderError && (
                      <div className="rounded-xl border border-[#FCA5A5] bg-[#FEE2E2] p-3 text-[15px] font-bold text-[#991B1B]">
                        {reminderError}
                      </div>
                    )}

                    {reminder && reminder.customer_id === cust.id && (
                      <div className="rounded-xl border border-[#86EFAC] bg-[#F0FDF4] p-4 space-y-2.5">
                        <p className="text-[17px] font-extrabold text-[#1C1917]">
                          {reminder.message_ta}
                        </p>
                        <p className="text-[14px] font-medium text-[#574C3F]">
                          {reminder.message_en}
                        </p>
                        {reminder.whatsapp_url ? (
                          <a
                            href={reminder.whatsapp_url}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex min-h-[56px] w-full sm:w-auto items-center justify-center gap-2 rounded-xl bg-[#15803D] hover:bg-[#166534] px-5 py-2.5 text-[16px] font-extrabold text-white"
                          >
                            <MessageCircle className="h-5 w-5" />
                            <span>வாட்ஸ்அப்பில் அனுப்பு · Open WhatsApp</span>
                          </a>
                        ) : (
                          <p className="text-[14px] font-bold text-[#15803D]">
                            பாக்கி இல்லை — நினைவூட்டல் தேவையில்லை (No dues pending).
                          </p>
                        )}
                      </div>
                    )}

                    <div>
                      <h4 className="text-[15px] font-extrabold text-[#1C1917] mb-2">
                        கணக்கு வரலாறு · Ledger History
                      </h4>
                      {historyLoading ? (
                        <p className="text-[15px] font-semibold text-[#574C3F]">
                          வரலாறு ஏற்றப்படுகிறது... (Loading...)
                        </p>
                      ) : historyError ? (
                        <p className="text-[15px] font-bold text-[#B91C1C]">{historyError}</p>
                      ) : historyEntries.length === 0 ? (
                        <p className="text-[15px] font-semibold text-[#574C3F]">
                          பதிவுகள் இல்லை (No entries yet).
                        </p>
                      ) : (
                        <div className="space-y-2.5">
                          {historyEntries.map((entry) => (
                            <TransactionCard
                              key={entry.id}
                              entry={entry}
                              timezone={timezone}
                              lexicon={lexicon}
                              priceList={priceList}
                              onUndo={onUndoEntry}
                            />
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
