import { ChevronDown, ChevronUp, MapPin, MessageCircle, Plus, Search } from 'lucide-react';
import { useState } from 'react';
import { api } from '../api/client';
import type {
  CustomerWithBalance,
  LedgerEntryRecord,
  WhatsAppReminderResponse,
} from '../types';
import { TransactionCard } from './TransactionCard';

interface KhataTabProps {
  customers: CustomerWithBalance[];
  timezone: string;
  onQuickCommand: (text: string) => void;
  onUndoEntry: (entry: LedgerEntryRecord) => void;
}

const AVATAR_TONES = [
  'bg-teal-50 text-[#0F766E] border-teal-200',
  'bg-amber-50 text-[#B45309] border-amber-200',
  'bg-emerald-50 text-[#047857] border-emerald-200',
  'bg-sky-50 text-sky-800 border-sky-200',
  'bg-rose-50 text-[#DC2626] border-rose-200',
];

function formatInr(amount: number): string {
  return new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(amount);
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return name.trim().slice(0, 2).toUpperCase();
}

export function KhataTab({
  customers,
  timezone,
  onQuickCommand,
  onUndoEntry,
}: KhataTabProps) {
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [historyEntries, setHistoryEntries] = useState<LedgerEntryRecord[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [reminder, setReminder] = useState<WhatsAppReminderResponse | null>(null);
  const [reminderError, setReminderError] = useState<string | null>(null);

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
    setHistoryLoading(true);
    try {
      const data = await api.getCustomerHistory(customer.id);
      setHistoryEntries(data.entries);
    } catch {
      setHistoryEntries([]);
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
    <div className="space-y-3.5">
      <div className="relative">
        <label htmlFor="khata-search" className="sr-only">
          Search customer
        </label>
        <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
        <input
          id="khata-search"
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search customer or street (e.g. Murugan, Kumaran)"
          className="w-full min-h-[48px] rounded-2xl border border-slate-200 bg-white pl-10 pr-4 py-2.5 text-base text-slate-900 placeholder:text-slate-400 shadow-sm focus:border-[#0F766E] focus:outline-none"
        />
      </div>

      {filtered.length === 0 ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-base text-slate-600 shadow-sm">
          No matching customers found.
        </div>
      ) : (
        <div className="space-y-2.5" data-testid="customer-list">
          {filtered.map((cust, idx) => {
            const isExpanded = selectedId === cust.id;
            const avatarTone = AVATAR_TONES[idx % AVATAR_TONES.length];
            const hasDue = cust.balance_inr > 0;

            return (
              <div
                key={cust.id}
                data-testid={`customer-card-${cust.id}`}
                className="rounded-2xl border border-slate-200 bg-white shadow-[0_1px_3px_rgba(15,23,42,0.05)] overflow-hidden"
              >
                <div className="p-3.5">
                  <div className="flex items-center justify-between gap-3">
                    <button
                      type="button"
                      onClick={() => void handleToggleCustomer(cust)}
                      className="min-w-0 flex-1 min-h-[52px] flex items-center gap-3 text-left"
                    >
                      <div
                        className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full border text-sm font-bold ${avatarTone}`}
                      >
                        {getInitials(cust.name)}
                      </div>

                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="text-base font-bold text-slate-900 truncate">
                            {cust.name}
                          </span>
                          <span className="text-sm font-semibold text-[#0F766E] truncate">
                            {cust.name_ta}
                          </span>
                          {isExpanded ? (
                            <ChevronUp className="h-4 w-4 shrink-0 text-slate-400" />
                          ) : (
                            <ChevronDown className="h-4 w-4 shrink-0 text-slate-400" />
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 text-xs text-slate-500 mt-0.5 truncate">
                          <MapPin className="h-3 w-3 shrink-0 text-slate-400" />
                          <span className="font-medium text-slate-600">{cust.area}</span>
                          <span>•</span>
                          <span className="truncate">{cust.last_purchase || 'No entries yet'}</span>
                        </div>
                      </div>
                    </button>

                    <div className="shrink-0 text-right">
                      <div
                        data-testid={`customer-balance-${cust.id}`}
                        className={`font-mono tabular-nums text-lg font-bold ${
                          hasDue ? 'text-[#B45309]' : 'text-[#047857]'
                        }`}
                      >
                        ₹{formatInr(cust.balance_inr)}
                      </div>
                      <span
                        className={`inline-block rounded-full px-2 py-0.5 text-[11px] font-bold ${
                          hasDue
                            ? 'bg-[#FEF3C7] text-[#B45309]'
                            : 'bg-[#D1FAE5] text-[#047857]'
                        }`}
                      >
                        {hasDue ? 'Due' : 'Settled'}
                      </span>
                    </div>
                  </div>

                  {hasDue && (
                    <div className="mt-3 pt-2.5 border-t border-slate-100 flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handleReminder(cust.id)}
                        className="min-h-[48px] flex-1 inline-flex items-center justify-center gap-2 rounded-xl bg-[#25D366] hover:bg-[#1EBE5D] px-3.5 py-2 text-sm font-bold text-[#052E16] shadow-sm transition active:scale-[0.99]"
                      >
                        <MessageCircle className="h-4 w-4" />
                        WhatsApp Reminder
                      </button>
                      <button
                        type="button"
                        onClick={() => onQuickCommand(`#${cust.id} ${cust.name} `)}
                        className="min-h-[48px] inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2 text-sm font-bold text-slate-700 hover:bg-slate-100"
                      >
                        <Plus className="h-4 w-4" />
                        Entry
                      </button>
                    </div>
                  )}
                </div>

                {isExpanded && (
                  <div className="border-t border-slate-200 bg-[#F8FAFC] p-4 space-y-3">
                    {!hasDue && (
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={() => void handleReminder(cust.id)}
                          className="min-h-[48px] flex-1 inline-flex items-center justify-center gap-2 rounded-xl border border-emerald-300 bg-[#D1FAE5] px-4 py-2 text-sm font-bold text-[#047857]"
                        >
                          <MessageCircle className="h-4 w-4" />
                          Check Reminder Status
                        </button>
                        <button
                          type="button"
                          onClick={() => onQuickCommand(`#${cust.id} ${cust.name} `)}
                          className="min-h-[48px] inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-300 bg-white px-4 py-2 text-sm font-bold text-slate-800"
                        >
                          <Plus className="h-4 w-4" />
                          Entry
                        </button>
                      </div>
                    )}

                    {reminderError && (
                      <div className="rounded-xl bg-[#FEE2E2] border border-red-200 p-3 text-sm font-semibold text-[#DC2626]">
                        {reminderError}
                      </div>
                    )}

                    {reminder && reminder.customer_id === cust.id && (
                      <div className="rounded-xl border border-emerald-200 bg-[#D1FAE5]/50 p-3.5 space-y-2">
                        <p className="text-sm font-bold text-slate-900">{reminder.message_ta}</p>
                        <p className="text-sm text-slate-700">{reminder.message_en}</p>
                        {reminder.whatsapp_url ? (
                          <a
                            href={reminder.whatsapp_url}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex min-h-[48px] items-center justify-center gap-2 rounded-xl bg-[#25D366] hover:bg-[#1EBE5D] px-4 py-2 text-sm font-bold text-[#052E16] shadow-sm"
                          >
                            <MessageCircle className="h-4 w-4" />
                            Send via WhatsApp
                          </a>
                        ) : (
                          <span className="inline-block rounded-lg bg-white px-3 py-1 text-xs font-bold text-[#047857] border border-emerald-200">
                            No dues — no WhatsApp link needed
                          </span>
                        )}
                      </div>
                    )}

                    <div>
                      <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500 mb-2">
                        Customer Ledger History
                      </h4>
                      {historyLoading ? (
                        <p className="text-sm text-slate-500">Loading history...</p>
                      ) : historyEntries.length === 0 ? (
                        <p className="text-sm text-slate-500">No entries recorded.</p>
                      ) : (
                        <div className="space-y-2">
                          {historyEntries.map((entry) => (
                            <TransactionCard
                              key={entry.id}
                              entry={entry}
                              timezone={timezone}
                              onUndo={onUndoEntry}
                            />
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
