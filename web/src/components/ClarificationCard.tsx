import { X } from 'lucide-react';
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
      className="rounded-2xl border-2 border-[#D99B00] bg-[#FEF9E7] p-4 space-y-3"
      data-testid="clarification-card"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[20px] font-extrabold text-[#1C1917] leading-snug">
            {pending.question_ta}
          </p>
          <p className="text-[14px] font-semibold text-[#574C3F] mt-0.5">{pending.question_en}</p>
          {(pending.reason === 'confirm_catalog_suggestion' ||
            pending.reason === 'confirm_new_catalog_item') &&
            pending.unresolved_item && (
              <div
                data-testid="clarify-spoken-word"
                className="mt-2 inline-flex items-center gap-2 rounded-lg border border-[#C7B797] bg-[#FFFDF5] px-2.5 py-1 text-[13px] font-extrabold text-[#1C1917]"
              >
                <span>&ldquo;{pending.unresolved_item.spoken_phrase}&rdquo;</span>
                <span className="text-[#574C3F]">
                  · {pending.unresolved_item.qty} {pending.unresolved_item.unit}
                </span>
              </div>
            )}
        </div>
        <button
          type="button"
          onClick={onDismiss}
          className="min-h-[48px] min-w-[48px] -mr-1 -mt-1 inline-flex items-center justify-center rounded-xl text-[#574C3F] hover:bg-[#F7EED8]"
          aria-label="Cancel question"
        >
          <X className="h-5 w-5" />
        </button>
      </div>

      {pending.candidates &&
        pending.candidates.length > 0 &&
        pending.reason === 'disambiguate_customer' && (
          <div className="space-y-2">
            {pending.candidates.map((cand) => (
              <button
                key={cand.id}
                type="button"
                disabled={disabled}
                data-testid={`clarify-candidate-${cand.id}`}
                onClick={() => onQuickReply(`#${cand.id}`)}
                className="w-full min-h-[60px] flex items-center justify-between gap-3 rounded-xl border border-[#C7B797] bg-[#FFFDF5] px-4 py-2.5 text-left active:bg-[#F7EED8]"
              >
                <div className="min-w-0">
                  <div className="text-[18px] font-extrabold text-[#1C1917]">
                    {cand.name_ta} ({cand.name})
                  </div>
                  <div className="text-[14px] font-extrabold text-[#B45309] truncate">
                    தெரு · {cand.area}
                  </div>
                  <div className="text-[12px] font-semibold text-[#574C3F] truncate">
                    {cand.last_purchase || 'No recent entry'}
                  </div>
                </div>
                <div className="shrink-0 text-right">
                  <div className="font-slab tabular-nums text-[22px] font-bold text-[#B91C1C]">
                    ₹{formatInr(cand.balance_inr)}
                  </div>
                  <div className="text-[12px] font-bold text-[#574C3F]">பாக்கி · Due</div>
                </div>
              </button>
            ))}
          </div>
        )}

      {pending.reason !== 'disambiguate_customer' && pending.quick_replies.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {pending.quick_replies.map((opt) => (
            <button
              key={opt.value}
              type="button"
              disabled={disabled}
              onClick={() => onQuickReply(opt.value)}
              className="min-h-[56px] rounded-xl border border-[#1C1917] bg-[#FFFDF5] hover:bg-[#EAB308] px-4 py-2 text-[16px] font-extrabold text-[#1C1917]"
            >
              {opt.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
