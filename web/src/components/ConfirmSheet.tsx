import { AlertTriangle, Check, MapPin, RotateCcw, ShieldCheck, X } from 'lucide-react';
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

function getActionBadge(action: ResolvedAction): {
  label: string;
  classes: string;
} {
  if (action.intent === 'khata_credit') {
    return {
      label: 'UDHAAR +₹',
      classes: 'bg-[#FEF3C7] text-[#B45309] border border-amber-300',
    };
  }
  if (action.intent === 'khata_repayment') {
    return {
      label: 'REPAYMENT -₹',
      classes: 'bg-[#D1FAE5] text-[#047857] border border-emerald-300',
    };
  }
  if (action.intent === 'undo') {
    return {
      label: 'UNDO REVERSAL',
      classes: 'bg-[#FEE2E2] text-[#DC2626] border border-red-300',
    };
  }
  if (action.payment_mode === 'upi') {
    return {
      label: 'UPI SALE',
      classes: 'bg-teal-50 text-[#0F766E] border border-teal-200',
    };
  }
  return {
    label: 'CASH SALE',
    classes: 'bg-[#D1FAE5] text-[#047857] border border-emerald-300',
  };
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
  const anyLowConf = actions.some((a) => a.low_confidence);
  const isUndo = actions.length === 1 && actions[0].intent === 'undo';

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-900/55 backdrop-blur-[2px] sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-sheet-title"
    >
      <div className="w-full max-w-lg rounded-t-3xl sm:rounded-3xl bg-white border border-slate-200 shadow-2xl overflow-hidden safe-bottom">
        {/* Receipt Top Accent */}
        <div className="bg-slate-50 border-b border-slate-200 px-5 pt-3 pb-3.5">
          <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-slate-300 sm:hidden" />
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#0F766E] text-white">
                {isUndo ? <RotateCcw className="h-4 w-4" /> : <ShieldCheck className="h-4 w-4" />}
              </span>
              <span
                id="confirm-sheet-title"
                className="text-xs font-bold uppercase tracking-wider text-slate-700"
              >
                {isUndo ? 'Confirm Undo • ரத்து செய்யவா?' : 'Verify Entry • உறுதிப்படுத்தவும்'}
              </span>
            </div>

            {anyLowConf && (
              <span className="inline-flex items-center gap-1 rounded-full bg-[#FEF3C7] border border-amber-300 px-2.5 py-0.5 text-xs font-bold text-[#B45309]">
                <AlertTriangle className="h-3.5 w-3.5" />
                Check amount
              </span>
            )}
          </div>
        </div>

        <div className="p-5 space-y-4">
          {!isUndo && totalDisplay > 0 && (
            <div
              className={`rounded-2xl p-4 text-center border ${
                anyLowConf
                  ? 'bg-[#FEF3C7]/60 border-amber-300'
                  : 'bg-[#F8FAFC] border-slate-200'
              }`}
            >
              <div className="text-xs font-semibold uppercase tracking-wider text-slate-500 mb-1">
                {actions.length > 1 ? 'Combined Receipt Amount' : 'Exact Transaction Amount'}
              </div>
              <div className="font-mono tabular-nums text-4xl font-bold tracking-tight text-slate-900">
                ₹{formatInr(totalDisplay)}
              </div>
            </div>
          )}

          {/* Receipt-style preview rows */}
          <div className="space-y-2.5 max-h-48 overflow-y-auto">
            {actions.map((action) => {
              const badge = getActionBadge(action);
              return (
                <div
                  key={action.idempotency_key}
                  className="rounded-2xl border border-slate-200 bg-white p-3.5 shadow-sm"
                >
                  <div className="flex items-center justify-between gap-2 mb-1.5">
                    <span className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${badge.classes}`}>
                      {badge.label}
                    </span>
                    {typeof action.amount_inr === 'number' && action.amount_inr > 0 && (
                      <span className="font-mono tabular-nums text-base font-bold text-slate-900">
                        ₹{formatInr(action.amount_inr)}
                      </span>
                    )}
                  </div>

                  {action.customer_name && (
                    <div className="flex flex-wrap items-center gap-1.5 mb-1">
                      <span className="text-sm font-bold text-slate-900">
                        {action.customer_name}
                        {action.customer_name_ta ? ` (${action.customer_name_ta})` : ''}
                      </span>
                      {action.customer_area && (
                        <span className="inline-flex items-center gap-1 rounded-md bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-600">
                          <MapPin className="h-3 w-3 text-slate-500" />
                          {action.customer_area}
                        </span>
                      )}
                    </div>
                  )}

                  <p className="text-sm font-semibold text-slate-800">{action.summary_en}</p>
                  <p className="text-xs font-medium text-slate-600 mt-0.5">{action.summary_ta}</p>
                </div>
              );
            })}
          </div>

          {errorMessage && (
            <div
              role="alert"
              className="rounded-xl border border-red-300 bg-[#FEE2E2] px-3.5 py-2.5 text-sm font-semibold text-[#DC2626]"
            >
              Save failed: {errorMessage}. Tap Retry — no duplicate entry will be created.
            </div>
          )}

          <div className="grid grid-cols-2 gap-3 pt-1">
            <button
              type="button"
              onClick={onCancel}
              disabled={submitting}
              className="min-h-[52px] inline-flex items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-4 py-3 text-base font-bold text-slate-700 hover:bg-slate-50 active:bg-slate-100 disabled:opacity-50"
            >
              <X className="h-4 w-4" />
              Cancel
            </button>
            <button
              type="button"
              onClick={onConfirm}
              disabled={submitting}
              data-testid="confirm-save-btn"
              className={`min-h-[52px] inline-flex items-center justify-center gap-2 rounded-xl px-4 py-3 text-base font-bold text-white shadow-sm transition active:scale-[0.99] disabled:opacity-60 ${
                errorMessage
                  ? 'bg-[#B45309] hover:bg-amber-800'
                  : isUndo
                    ? 'bg-[#DC2626] hover:bg-red-700'
                    : 'bg-[#0F766E] hover:bg-[#115E59]'
              }`}
            >
              {submitting ? (
                'Saving...'
              ) : errorMessage ? (
                <>
                  <RotateCcw className="h-4 w-4" />
                  Retry
                </>
              ) : (
                <>
                  <Check className="h-4 w-4" />
                  Confirm • ஆமா
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
