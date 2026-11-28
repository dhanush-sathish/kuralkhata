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

function formatInr(amount: number): string {
  return new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(amount);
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
    } catch (err) {
      setReminderError(err instanceof Error ? err.message : 'Failed to load reminder');
    }
  };

  return (
    <div className="space-y-4">
      <div>
        <label htmlFor="khata-search" className="sr-only">
          Search customer
        </label>
        <input
          id="khata-search"
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search customer or area (e.g. Murugan, Kumaran)"
          className="w-full min-h-[48px] rounded-2xl border border-slate-300 bg-white px-4 py-2.5 text-base text-slate-900 placeholder:text-slate-400 focus:border-teal-600 focus:outline-none"
        />
      </div>

      {filtered.length === 0 ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-base text-slate-600">
          No matching customers found.
        </div>
      ) : (
        <div className="space-y-3" data-testid="customer-list">
          {filtered.map((cust) => {
            const isExpanded = selectedId === cust.id;
            return (
              <div
                key={cust.id}
                data-testid={`customer-card-${cust.id}`}
                className="rounded-2xl border border-slate-200 bg-white shadow-sm overflow-hidden"
              >
                <button
                  type="button"
                  onClick={() => void handleToggleCustomer(cust)}
                  className="w-full min-h-[68px] flex items-center justify-between gap-3 p-4 text-left active:bg-slate-50"
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-base font-bold text-slate-900 truncate">
                      {cust.name} <span className="text-teal-800">({cust.name_ta})</span>
                    </div>
                    <div className="text-sm text-slate-600 truncate">
                      {cust.area} • {cust.last_purchase || 'No entries yet'}
                    </div>
                  </div>
                  <div className="shrink-0 text-right">
                    <div
                      data-testid={`customer-balance-${cust.id}`}
                      className={`text-xl font-extrabold ${
                        cust.balance_inr > 0 ? 'text-rose-700' : 'text-emerald-700'
                      }`}
                    >
                      ₹{formatInr(cust.balance_inr)}
                    </div>
                    <div className="text-xs font-semibold text-slate-500">
                      {cust.balance_inr > 0 ? 'Due' : 'No dues'}
                    </div>
                  </div>
                </button>

                {isExpanded && (
                  <div className="border-t border-slate-200 bg-slate-50 p-4 space-y-3">
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => void handleReminder(cust.id)}
                        className="min-h-[48px] flex-1 rounded-xl bg-emerald-700 px-4 py-2 text-base font-bold text-white active:bg-emerald-800"
                      >
                        WhatsApp Reminder
                      </button>
                      <button
                        type="button"
                        onClick={() => onQuickCommand(`#${cust.id} ${cust.name} `)}
                        className="min-h-[48px] rounded-xl border border-slate-300 bg-white px-4 py-2 text-base font-bold text-slate-800 active:bg-slate-100"
                      >
                        + Entry
                      </button>
                    </div>

                    {reminderError && (
                      <div className="rounded-xl bg-red-50 border border-red-200 p-3 text-sm font-semibold text-red-800">
                        {reminderError}
                      </div>
                    )}

                    {reminder && reminder.customer_id === cust.id && (
                      <div className="rounded-xl border border-emerald-300 bg-emerald-50 p-3 space-y-2">
                        <p className="text-sm font-bold text-slate-900">{reminder.message_ta}</p>
                        <p className="text-sm text-slate-700">{reminder.message_en}</p>
                        {reminder.whatsapp_url ? (
                          <a
                            href={reminder.whatsapp_url}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex min-h-[48px] items-center justify-center rounded-xl bg-emerald-700 px-4 py-2 text-base font-bold text-white"
                          >
                            Open WhatsApp Link
                          </a>
                        ) : (
                          <span className="inline-block rounded-lg bg-white px-3 py-1 text-sm font-bold text-emerald-800">
                            No dues — no WhatsApp link needed
                          </span>
                        )}
                      </div>
                    )}

                    <div>
                      <h4 className="text-sm font-bold uppercase tracking-wide text-slate-600 mb-2">
                        Customer History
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
