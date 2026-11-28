import { HelpCircle, MapPin, X } from 'lucide-react';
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
      className="rounded-2xl border border-amber-300 bg-[#FEF3C7]/70 p-4 shadow-sm"
      data-testid="clarification-card"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2.5 min-w-0">
          <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-amber-200/80 text-[#B45309]">
            <HelpCircle className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <p className="text-base font-bold text-slate-900">{pending.question_en}</p>
            <p className="text-sm font-semibold text-amber-900 mt-0.5">{pending.question_ta}</p>
          </div>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          className="min-h-[48px] min-w-[48px] -mr-2 -mt-2 inline-flex items-center justify-center rounded-xl text-slate-600 hover:bg-amber-200/50"
          aria-label="Cancel question"
        >
          <X className="h-5 w-5" />
        </button>
      </div>

      {pending.candidates &&
        pending.candidates.length > 0 &&
        pending.reason === 'disambiguate_customer' && (
          <div className="mt-3 space-y-2">
            {pending.candidates.map((cand) => {
              const initials = cand.name.slice(0, 2).toUpperCase();
              return (
                <button
                  key={cand.id}
                  type="button"
                  disabled={disabled}
                  onClick={() => onQuickReply(`#${cand.id}`)}
                  className="w-full min-h-[60px] flex items-center justify-between gap-3 rounded-xl border border-amber-300 bg-white px-3.5 py-2.5 text-left shadow-sm hover:border-[#0F766E] active:bg-slate-50 transition"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-teal-50 border border-teal-200 text-sm font-bold text-[#0F766E]">
                      {initials}
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-base font-bold text-slate-900">
                          {cand.name} ({cand.name_ta})
                        </span>
                        <span className="inline-flex items-center gap-1 rounded-md bg-slate-100 px-2 py-0.5 text-xs font-semibold text-slate-700">
                          <MapPin className="h-3 w-3 text-[#0F766E]" />
                          {cand.area}
                        </span>
                      </div>
                      <div className="text-xs text-slate-500 truncate mt-0.5">
                        Last: {cand.last_purchase || 'No recent entry'}
                      </div>
                    </div>
                  </div>
                  <div className="shrink-0 text-right">
                    <div className="font-mono tabular-nums text-base font-bold text-[#B45309]">
                      ₹{formatInr(cand.balance_inr)}
                    </div>
                    <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                      Due
                    </div>
                  </div>
                </button>
              );
            })}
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
              className="min-h-[48px] rounded-xl border border-amber-300 bg-white px-4 py-2 text-sm font-bold text-slate-900 shadow-sm hover:border-[#0F766E] active:bg-slate-50"
            >
              {opt.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
