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
  const anyLowConf = actions.some((a) => a.low_confidence);
  const isUndo = actions.length === 1 && actions[0].intent === 'undo';

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-900/60 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-sheet-title"
    >
      <div className="w-full max-w-lg rounded-t-3xl bg-white p-5 pb-7 shadow-2xl border-t border-slate-200 safe-bottom">
        <div className="mx-auto mb-3 h-1.5 w-12 rounded-full bg-slate-300" />

        <div className="flex items-center justify-between gap-2 mb-2">
          <span
            id="confirm-sheet-title"
            className="text-sm font-bold uppercase tracking-wide text-teal-800"
          >
            {isUndo ? 'Confirm Undo • ரத்து செய்யவா?' : 'Confirm Entry • உறுதிப்படுத்தவும்'}
          </span>
          {anyLowConf && (
            <span className="rounded-full bg-amber-100 border border-amber-300 px-2.5 py-0.5 text-xs font-bold text-amber-900">
              Check amount • சரிபார்க்கவும்
            </span>
          )}
        </div>

        {!isUndo && totalDisplay > 0 && (
          <div
            className={`my-2 rounded-2xl p-3 text-center ${
              anyLowConf
                ? 'bg-amber-50 border-2 border-amber-400'
                : 'bg-teal-50 border border-teal-200'
            }`}
          >
            <div className="text-4xl font-extrabold tracking-tight text-slate-900">
              ₹{formatInr(totalDisplay)}
            </div>
          </div>
        )}

        <div className="space-y-2 my-3 max-h-48 overflow-y-auto">
          {actions.map((action) => (
            <div
              key={action.idempotency_key}
              className="rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5"
            >
              <p className="text-base font-bold text-slate-900">{action.summary_en}</p>
              <p className="text-sm font-medium text-slate-700 mt-0.5">{action.summary_ta}</p>
            </div>
          ))}
        </div>

        {errorMessage && (
          <div
            role="alert"
            className="mb-3 rounded-xl border border-red-300 bg-red-50 px-3.5 py-2.5 text-sm font-semibold text-red-800"
          >
            Save failed: {errorMessage}. Tap Retry — no duplicate will be created.
          </div>
        )}

        <div className="grid grid-cols-2 gap-3 mt-4">
          <button
            type="button"
            onClick={onCancel}
            disabled={submitting}
            className="min-h-[54px] rounded-2xl border-2 border-slate-300 bg-white px-4 py-3 text-base font-bold text-slate-800 active:bg-slate-100 disabled:opacity-50"
          >
            No / வேண்டாம்
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={submitting}
            data-testid="confirm-save-btn"
            className={`min-h-[54px] rounded-2xl px-4 py-3 text-base font-bold text-white shadow-sm active:opacity-90 disabled:opacity-60 ${
              errorMessage
                ? 'bg-amber-700 hover:bg-amber-800'
                : isUndo
                  ? 'bg-rose-700 hover:bg-rose-800'
                  : 'bg-teal-700 hover:bg-teal-800'
            }`}
          >
            {submitting
              ? 'Saving...'
              : errorMessage
                ? 'Retry • மீண்டும் முயற்சி'
                : 'Yes, Save • ஆமா'}
          </button>
        </div>
      </div>
    </div>
  );
}
