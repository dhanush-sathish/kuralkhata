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
    ? `${entry.customer_name} (${entry.customer_area || ''}) • ${itemsText}`
    : `General Sale • ${itemsText}`;

  const typeLabel =
    entry.entry_type === 'credit'
      ? 'CREDIT'
      : entry.entry_type === 'repayment'
        ? 'REPAID'
        : entry.entry_type === 'reversal'
          ? `UNDO #${entry.reverses_entry_id}`
          : entry.payment_mode.toUpperCase();

  return (
    <div
      className={`rounded-2xl border p-3.5 shadow-sm ${
        isReversal
          ? 'border-slate-200 bg-slate-100'
          : isReversed
            ? 'border-slate-200 bg-slate-50 opacity-75'
            : 'border-slate-200 bg-white'
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5 mb-1">
            <span
              className={`rounded-md px-2 py-0.5 text-xs font-bold ${
                entry.entry_type === 'credit'
                  ? 'bg-rose-100 text-rose-800'
                  : entry.entry_type === 'repayment'
                    ? 'bg-emerald-100 text-emerald-800'
                    : entry.entry_type === 'reversal'
                      ? 'bg-slate-200 text-slate-800'
                      : 'bg-teal-100 text-teal-800'
              }`}
            >
              {typeLabel}
            </span>

            {isReversal ? (
              <span className="rounded-md bg-slate-200 px-2 py-0.5 text-xs font-semibold text-slate-700">
                reversal
              </span>
            ) : isReversed ? (
              <span className="rounded-md bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-900">
                reversed
              </span>
            ) : (
              <span className="rounded-md bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-xs font-semibold text-emerald-800">
                saved
              </span>
            )}

            <span className="text-xs text-slate-500">{formatTime(entry.created_at, timezone)}</span>
          </div>

          <p
            className={`text-base font-semibold text-slate-900 break-words ${
              isReversed ? 'line-through text-slate-500' : ''
            }`}
          >
            {title}
          </p>
        </div>

        <div className="shrink-0 text-right flex flex-col items-end gap-1.5">
          <span
            className={`text-lg font-extrabold ${
              isReversed || isReversal
                ? 'text-slate-500 line-through'
                : entry.entry_type === 'credit'
                  ? 'text-rose-700'
                  : entry.entry_type === 'repayment'
                    ? 'text-emerald-700'
                    : 'text-slate-900'
            }`}
          >
            {isReversal ? `-₹${formatInr(entry.amount_inr)}` : `₹${formatInr(entry.amount_inr)}`}
          </span>

          {!isReversal && !isReversed && onUndo && (
            <button
              type="button"
              onClick={() => onUndo(entry)}
              className="min-h-[48px] min-w-[64px] rounded-xl border border-slate-300 bg-slate-50 px-3 py-1.5 text-sm font-bold text-slate-700 active:bg-slate-200"
            >
              Undo
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
