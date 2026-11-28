import { Clock, RotateCcw } from 'lucide-react';
import type { LedgerEntryRecord } from '../types';

interface TransactionCardProps {
  entry: LedgerEntryRecord;
  timezone: string;
  onUndo?: (entry: LedgerEntryRecord) => void;
}

function formatInr(amount: number): string {
  return new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(amount);
}

function formatTime(iso: string, timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: timezone,
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso.slice(0, 16);
  }
}

export function TransactionCard({ entry, timezone, onUndo }: TransactionCardProps) {
  const isReversal = entry.entry_type === 'reversal';
  const isReversed = Boolean(entry.is_reversed);

  const itemsText =
    entry.items && entry.items.length > 0
      ? entry.items
          .map((it) =>
            it.unit === 'unit' && it.qty === 1 ? it.item : `${it.qty} ${it.unit} ${it.item}`
          )
          .join(', ')
      : entry.entry_type;

  const title = entry.customer_name
    ? `${entry.customer_name}${entry.customer_area ? ` (${entry.customer_area})` : ''} • ${itemsText}`
    : `Counter Sale • ${itemsText}`;

  const typeBadge =
    entry.entry_type === 'credit'
      ? { label: 'UDHAAR +₹', classes: 'bg-[#FEF3C7] text-[#B45309]' }
      : entry.entry_type === 'repayment'
        ? { label: 'REPAID -₹', classes: 'bg-[#D1FAE5] text-[#047857]' }
        : entry.entry_type === 'reversal'
          ? { label: `UNDO #${entry.reverses_entry_id}`, classes: 'bg-slate-200 text-slate-700' }
          : entry.payment_mode === 'upi'
            ? { label: 'UPI SALE', classes: 'bg-teal-50 text-[#0F766E]' }
            : { label: 'CASH SALE', classes: 'bg-[#D1FAE5] text-[#047857]' };

  return (
    <div
      className={`rounded-2xl border p-3.5 transition ${
        isReversal
          ? 'border-slate-200 bg-slate-100/80'
          : isReversed
            ? 'border-slate-200 bg-slate-50 opacity-75'
            : 'border-slate-200 bg-white shadow-[0_1px_2px_rgba(15,23,42,0.04)]'
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5 mb-1.5">
            <span className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold ${typeBadge.classes}`}>
              {typeBadge.label}
            </span>

            {isReversal ? (
              <span className="rounded-full bg-slate-200 px-2 py-0.5 text-[11px] font-semibold text-slate-700">
                reversal
              </span>
            ) : isReversed ? (
              <span className="rounded-full bg-[#FEE2E2] px-2 py-0.5 text-[11px] font-semibold text-[#DC2626]">
                reversed
              </span>
            ) : (
              <span className="rounded-full bg-[#D1FAE5]/70 px-2 py-0.5 text-[11px] font-semibold text-[#047857]">
                saved
              </span>
            )}

            <span className="inline-flex items-center gap-1 text-xs text-slate-500">
              <Clock className="h-3 w-3" />
              {formatTime(entry.created_at, timezone)}
            </span>
          </div>

          <p
            className={`text-sm font-semibold text-slate-900 break-words leading-snug ${
              isReversed ? 'line-through text-slate-500' : ''
            }`}
          >
            {title}
          </p>
        </div>

        <div className="shrink-0 text-right flex flex-col items-end gap-1.5">
          <span
            className={`font-mono tabular-nums text-base font-bold ${
              isReversed || isReversal
                ? 'text-slate-500 line-through'
                : entry.entry_type === 'credit'
                  ? 'text-[#B45309]'
                  : entry.entry_type === 'repayment'
                    ? 'text-[#047857]'
                    : 'text-slate-900'
            }`}
          >
            {isReversal ? `-₹${formatInr(entry.amount_inr)}` : `₹${formatInr(entry.amount_inr)}`}
          </span>

          {!isReversal && !isReversed && onUndo && (
            <button
              type="button"
              onClick={() => onUndo(entry)}
              className="min-h-[48px] inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-100 active:bg-slate-200"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Undo
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
