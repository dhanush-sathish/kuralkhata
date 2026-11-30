import { Check, RotateCcw, X } from 'lucide-react';
import type { ResolvedAction } from '../types';

interface ConfirmSheetProps {
  actions: ResolvedAction[];
  submitting: boolean;
  errorMessage: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}

function formatInr(amount: number | null | undefined): string {
  if (typeof amount !== 'number') return '';
  return new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(amount);
}

export function ConfirmSheet({
  actions,
  submitting,
  errorMessage,
  onConfirm,
  onCancel,
}: ConfirmSheetProps) {
  if (actions.length === 0) return null;

  const totalDisplay = actions.reduce((sum, a) => sum + (a.amount_inr || 0), 0);
  const isUndo = actions.length === 1 && actions[0].intent === 'undo';

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-[#1C1917]/60 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-sheet-title"
    >
      <div className="w-full max-w-lg rounded-t-2xl sm:rounded-2xl bg-[#FFFDF5] border-2 border-[#C7B797] overflow-hidden safe-bottom">
        <div className="bg-[#F7EED8] border-b border-[#DFD3B8] px-5 py-3.5">
          <h2 id="confirm-sheet-title" className="text-[20px] font-extrabold text-[#1C1917]">
            {isUndo ? 'ரத்து செய்யவா?' : 'உறுதிப்படுத்தவும்'}
          </h2>
          <p className="text-[13px] font-semibold text-[#574C3F]">
            {isUndo
              ? 'Confirm Undo · say "சரி / ஆமா" or tap Confirm'
              : 'Verify entry · say "சரி / ஆமா / சேர்த்துக்கோ" or tap Confirm'}
          </p>
        </div>

        <div className="p-5 space-y-4">
          {!isUndo && totalDisplay > 0 && (
            <div className="rounded-xl border border-[#DFD3B8] bg-[#FAF5E6] p-4 text-center">
              <div className="text-[13px] font-bold text-[#574C3F]">
                மொத்த தொகை · Total Amount
              </div>
              <div className="font-slab tabular-nums text-[40px] font-bold text-[#1C1917] leading-tight">
                ₹{formatInr(totalDisplay)}
              </div>
            </div>
          )}

          <div className="space-y-2.5 max-h-52 overflow-y-auto">
            {actions.map((action) => (
              <div
                key={action.idempotency_key}
                className="rounded-xl border border-[#DFD3B8] bg-[#FAF5E6] p-3.5 space-y-1.5"
              >
                {action.customer_name && (
                  <div className="text-[17px] font-extrabold text-[#1C1917]">
                    {action.is_new_customer ? 'புதிய வாடிக்கையாளர் · ' : ''}
                    {action.customer_name_ta || action.customer_name} ({action.customer_name}
                    {action.customer_area ? ` · ${action.customer_area}` : ''})
                  </div>
                )}
                {action.items && action.items.filter((it) => it.item !== 'groceries' && it.item !== 'repayment').length > 0 && (
                  <ul className="space-y-1 border-t border-dashed border-[#DFD3B8] pt-1.5">
                    {action.items
                      .filter((it) => it.item !== 'groceries' && it.item !== 'repayment')
                      .map((it, idx) => (
                        <li
                          key={`${action.idempotency_key}-item-${idx}`}
                          className="flex items-baseline justify-between gap-2 text-[14px] font-bold text-[#1C1917]"
                        >
                          <span>
                            {it.item} ({it.qty} {it.unit})
                          </span>
                          {typeof it.amount_inr === 'number' && (
                            <span className="font-slab tabular-nums">₹{formatInr(it.amount_inr)}</span>
                          )}
                        </li>
                      ))}
                  </ul>
                )}
                <p className="text-[17px] font-bold text-[#1C1917]">{action.summary_ta}</p>
                <p className="text-[13px] font-medium text-[#574C3F]">{action.summary_en}</p>
              </div>
            ))}
          </div>

          {errorMessage && (
            <div
              role="alert"
              className="rounded-xl border border-[#FCA5A5] bg-[#FEE2E2] px-3.5 py-2.5 text-[15px] font-bold text-[#991B1B]"
            >
              {errorMessage}
            </div>
          )}

          <div className="grid grid-cols-2 gap-3 pt-1">
            <button
              type="button"
              onClick={onCancel}
              disabled={submitting}
              className="min-h-[56px] inline-flex items-center justify-center gap-2 rounded-xl border border-[#C7B797] bg-[#FAF5E6] px-4 py-3 text-[17px] font-extrabold text-[#1C1917] disabled:opacity-50"
            >
              <X className="h-5 w-5" />
              <span>வேண்டாம் · No</span>
            </button>
            <button
              type="button"
              onClick={onConfirm}
              disabled={submitting}
              data-testid="confirm-save-btn"
              className={`min-h-[56px] inline-flex items-center justify-center gap-2 rounded-xl px-4 py-3 text-[17px] font-extrabold text-white disabled:opacity-60 ${
                isUndo ? 'bg-[#B91C1C]' : 'bg-[#15803D]'
              }`}
            >
              {submitting ? (
                <span>சேமிக்கிறது...</span>
              ) : errorMessage ? (
                <>
                  <RotateCcw className="h-5 w-5" />
                  <span>Retry</span>
                </>
              ) : (
                <>
                  <Check className="h-5 w-5" />
                  <span>சரி · Save</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
