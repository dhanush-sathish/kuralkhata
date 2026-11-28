import type { PendingClarification } from '../types';

interface ClarificationCardProps {
  pending: PendingClarification;
  disabled: boolean;
  onQuickReply: (value: string) => void;
  onDismiss: () => void;
}

function formatInr(amount: number): string {
  return new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(amount);
}

export function ClarificationCard({
  pending,
  disabled,
  onQuickReply,
  onDismiss,
}: ClarificationCardProps) {
  return (
    <div
      className="rounded-2xl border-2 border-amber-400 bg-amber-50 p-4 shadow-sm"
      data-testid="clarification-card"
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <p className="text-base font-bold text-slate-900">{pending.question_en}</p>
          <p className="text-sm font-semibold text-amber-950 mt-0.5">{pending.question_ta}</p>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          className="min-h-[48px] min-w-[48px] -mr-2 -mt-2 rounded-xl px-2 text-sm font-bold text-slate-600 hover:bg-amber-100"
          aria-label="Cancel question"
        >
          ✕
        </button>
      </div>

      {pending.candidates && pending.candidates.length > 0 && pending.reason === 'disambiguate_customer' && (
        <div className="mt-3 space-y-2">
          {pending.candidates.map((cand) => (
            <button
              key={cand.id}
              type="button"
              disabled={disabled}
              onClick={() => onQuickReply(`#${cand.id}`)}
              className="w-full min-h-[56px] flex items-center justify-between gap-3 rounded-xl border border-amber-300 bg-white px-3.5 py-2.5 text-left active:bg-amber-100"
            >
              <div className="min-w-0">
                <div className="text-base font-bold text-slate-900 truncate">
                  {cand.name} ({cand.name_ta}) — {cand.area}
                </div>
                <div className="text-sm text-slate-600 truncate">
                  Last: {cand.last_purchase || 'No recent entry'}
                </div>
              </div>
              <div className="shrink-0 text-right">
                <div className="text-base font-extrabold text-rose-700">
                  ₹{formatInr(cand.balance_inr)}
                </div>
                <div className="text-xs font-semibold text-slate-500">Due</div>
              </div>
            </button>
          ))}
        </div>
      )}

      {pending.reason !== 'disambiguate_customer' && pending.quick_replies.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-2">
          {pending.quick_replies.map((opt) => (
            <button
              key={opt.value}
              type="button"
              disabled={disabled}
              onClick={() => onQuickReply(opt.value)}
              className="min-h-[48px] rounded-xl border border-amber-400 bg-white px-4 py-2 text-base font-bold text-slate-900 active:bg-amber-100"
            >
              {opt.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
