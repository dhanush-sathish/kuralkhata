import { AlertTriangle, Check, RotateCcw, X } from 'lucide-react';
import type { ConfirmationDraftRecord, ExecuteResponse, ResolvedAction } from '../types';

interface ConfirmSheetProps {
  draft?: ConfirmationDraftRecord | null;
  actions: ResolvedAction[];
  actionResults?: ExecuteResponse['results'] | null;
  submitting: boolean;
  commitStatus?: 'review' | 'saving' | 'pending_unknown' | 'saved';
  errorMessage: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}

export function formatPaiseDisplay(paise: number | null | undefined, alwaysDecimals = false): string {
  if (typeof paise !== 'number' || !Number.isFinite(paise)) return '';
  const safe = Math.round(paise);
  const abs = Math.abs(safe);
  const whole = Math.floor(abs / 100);
  const rem = abs % 100;
  const sign = safe < 0 ? '-' : '';
  const formattedWhole = whole.toLocaleString('en-IN');
  if (alwaysDecimals || rem !== 0) {
    return `${sign}${formattedWhole}.${String(rem).padStart(2, '0')}`;
  }
  return `${sign}${formattedWhole}`;
}

function formatInr(amount: number | null | undefined): string {
  if (typeof amount !== 'number') return '';
  return new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 }).format(amount);
}

function formatPaymentMethodLabel(
  intent: string,
  paymentMode?: string | null
): { ta: string; en: string; tone: string } {
  if (intent === 'undo' || intent === 'reversal') {
    return { ta: 'பதிவு ரத்து', en: 'Reverse Entry', tone: 'text-[#B91C1C]' };
  }
  if (intent === 'add_customer') {
    return { ta: 'புதிய வாடிக்கையாளர்', en: 'New Customer', tone: 'text-[#1C1917]' };
  }
  if (intent === 'khata_credit' || paymentMode === 'credit') {
    return { ta: 'கடன்', en: 'Khata Credit', tone: 'text-[#B91C1C]' };
  }
  if (intent === 'khata_repayment') {
    return paymentMode === 'upi'
      ? { ta: 'UPI வரவு', en: 'UPI Repayment', tone: 'text-[#15803D]' }
      : { ta: 'ரொக்க வரவு', en: 'Cash Repayment', tone: 'text-[#15803D]' };
  }
  if (paymentMode === 'upi') {
    return { ta: 'UPI · GPay', en: 'UPI Sale', tone: 'text-[#1C1917]' };
  }
  return { ta: 'ரொக்கம்', en: 'Cash Sale', tone: 'text-[#15803D]' };
}

export function ConfirmSheet({
  draft,
  actions,
  actionResults,
  submitting,
  commitStatus = 'review',
  errorMessage,
  onConfirm,
  onCancel,
}: ConfirmSheetProps) {
  if (!draft && actions.length === 0) return null;

  const isUndo = draft
    ? draft.intent === 'reversal'
    : actions.length === 1 && actions[0].intent === 'undo';

  const totalPaise = draft
    ? draft.total_paise
    : actions.reduce((sum, a) => {
        if (typeof a.bill_total_paise === 'number' && a.bill_total_paise > 0) {
          return sum + a.bill_total_paise;
        }
        if (typeof a.amount_paise === 'number' && a.amount_paise > 0) {
          return sum + a.amount_paise;
        }
        return sum + Math.round((a.bill_total_inr ?? a.amount_inr ?? 0) * 100);
      }, 0);

  const isPendingUnknown = commitStatus === 'pending_unknown';
  const statusPillText =
    commitStatus === 'saving'
      ? 'சேமிக்கிறேன்'
      : isPendingUnknown
        ? 'நிலுவையில்'
        : commitStatus === 'saved'
          ? 'சேமிக்கப்பட்டது'
          : 'சரிபார்க்கவும்';

  return (
    <div
      data-testid="confirm-sheet"
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-[#1C1917]/60 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-sheet-title"
    >
      <div className="w-full max-w-lg rounded-t-2xl sm:rounded-2xl bg-[#FFFDF5] border-2 border-[#C7B797] overflow-hidden safe-bottom">
        <div className="bg-[#F7EED8] border-b border-[#DFD3B8] px-5 py-3.5 flex items-start justify-between gap-2">
          <div>
            <h2 id="confirm-sheet-title" className="text-[20px] font-extrabold text-[#1C1917]">
              {isUndo ? 'ரத்து செய்யவா?' : 'உறுதிப்படுத்தவும்'}
            </h2>
            <p className="text-[13px] font-semibold text-[#574C3F]">
              {isUndo
                ? 'Confirm Reversal · tap Confirm to reverse exact entry'
                : 'சேமிக்க "ஆமா" சொல்லவும் அல்லது கீழே அழுத்தவும்'}
            </p>
          </div>
          <span
            data-testid="confirm-status-badge"
            className={`shrink-0 rounded-lg px-2.5 py-1 text-[12px] font-extrabold border ${
              isPendingUnknown
                ? 'bg-[#FEF3C7] border-[#D99B00] text-[#92400E]'
                : commitStatus === 'saving'
                  ? 'bg-[#E0F2FE] border-[#0284C7] text-[#0369A1]'
                  : 'bg-[#FFFDF5] border-[#C7B797] text-[#1C1917]'
            }`}
          >
            {statusPillText}
          </span>
        </div>

        <div className="p-5 space-y-4">
          {!isUndo && totalPaise > 0 && (
            <div className="rounded-xl border border-[#DFD3B8] bg-[#FAF5E6] p-4 text-center">
              <div className="text-[13px] font-bold text-[#574C3F]">
                மொத்த தொகை · Server Total
              </div>
              <div
                data-testid="confirm-sheet-total"
                className="font-slab tabular-nums text-[40px] font-bold text-[#1C1917] leading-tight"
              >
                ₹{formatPaiseDisplay(totalPaise)}
              </div>
              {draft && (
                <div className="mt-1 text-[11px] font-semibold text-[#574C3F]">
                  Draft v{draft.version} · Op {draft.operation_id.slice(0, 8)}
                </div>
              )}
            </div>
          )}

          <div className="space-y-2.5 max-h-60 overflow-y-auto">
            {draft ? (
              <div
                data-testid="confirm-action-0"
                className="rounded-xl border border-[#DFD3B8] bg-[#FAF5E6] p-3.5 space-y-1.5"
              >
                <div className="flex items-center justify-between gap-2 text-[13px] font-extrabold">
                  <span
                    className={formatPaymentMethodLabel(draft.intent, draft.payment_mode).tone}
                    data-testid="confirm-payment-method"
                  >
                    {formatPaymentMethodLabel(draft.intent, draft.payment_mode).ta} ·{' '}
                    {formatPaymentMethodLabel(draft.intent, draft.payment_mode).en}
                  </span>
                </div>

                {(draft.customer_name || draft.proposed_customer) && (
                  <div
                    data-testid="confirm-customer-label"
                    className="text-[17px] font-extrabold text-[#1C1917]"
                  >
                    {draft.proposed_customer ? 'புதிய வாடிக்கையாளர் · ' : ''}
                    {draft.customer_name_ta || draft.proposed_customer?.name_ta || draft.customer_name}{' '}
                    ({draft.customer_name || draft.proposed_customer?.name_en}
                    {draft.customer_id ? ` #${draft.customer_id}` : ''}
                    {draft.customer_area || draft.proposed_customer?.area
                      ? ` · ${draft.customer_area || draft.proposed_customer?.area}`
                      : ''}
                    )
                  </div>
                )}

                {draft.items.filter((it) => it.item !== 'groceries' && it.item !== 'repayment').length > 0 && (
                  <ul className="space-y-1 border-t border-dashed border-[#DFD3B8] pt-1.5">
                    {draft.items
                      .filter((it) => it.item !== 'groceries' && it.item !== 'repayment')
                      .map((it, idx) => (
                        <li
                          key={`${draft.id}-item-${idx}`}
                          className="flex items-baseline justify-between gap-2 text-[14px] font-bold text-[#1C1917]"
                        >
                          <span>
                            {it.item} ({it.display_qty || `${it.qty} ${it.unit}`})
                          </span>
                          {typeof it.amount_paise === 'number' && it.amount_paise > 0 ? (
                            <span className="font-slab tabular-nums">
                              ₹{formatPaiseDisplay(it.amount_paise)}
                            </span>
                          ) : typeof it.amount_inr === 'number' && it.amount_inr > 0 ? (
                            <span className="font-slab tabular-nums">₹{formatInr(it.amount_inr)}</span>
                          ) : (
                            <span className="text-[12px] text-[#B45309]">Price?</span>
                          )}
                        </li>
                      ))}
                  </ul>
                )}

                <p className="text-[17px] font-bold text-[#1C1917]">{draft.summary_ta}</p>
                <p className="text-[13px] font-medium text-[#574C3F]">{draft.summary_en}</p>
              </div>
            ) : (
              actions.map((action) => {
                const method = formatPaymentMethodLabel(action.intent, action.payment_mode);
                const resultMatch = actionResults?.find((r) => r.action_index === action.action_index);
                const visibleItems = (action.items || []).filter(
                  (it) => it.item !== 'groceries' && it.item !== 'repayment'
                );
                return (
                  <div
                    key={action.idempotency_key}
                    data-testid={`confirm-action-${action.action_index}`}
                    className="rounded-xl border border-[#DFD3B8] bg-[#FAF5E6] p-3.5 space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2 text-[13px] font-extrabold">
                      <span className={method.tone} data-testid="confirm-payment-method">
                        {method.ta} · {method.en}
                      </span>
                      {resultMatch && (
                        <span
                          className={resultMatch.ok ? 'text-[#15803D]' : 'text-[#B91C1C]'}
                          data-testid={`confirm-result-${action.action_index}`}
                        >
                          {resultMatch.ok ? '✓ Saved' : `✗ ${resultMatch.error || 'Failed'}`}
                        </span>
                      )}
                    </div>

                    {action.customer_name && (
                      <div
                        data-testid="confirm-customer-label"
                        className="text-[17px] font-extrabold text-[#1C1917]"
                      >
                        {action.is_new_customer ? 'புதிய வாடிக்கையாளர் · ' : ''}
                        {action.customer_name_ta || action.customer_name} ({action.customer_name}
                        {action.customer_id ? ` #${action.customer_id}` : ''}
                        {action.customer_area ? ` · ${action.customer_area}` : ''})
                      </div>
                    )}

                    {visibleItems.length > 0 && (
                      <ul className="space-y-1 border-t border-dashed border-[#DFD3B8] pt-1.5">
                        {visibleItems.map((it, idx) => (
                          <li
                            key={`${action.idempotency_key}-item-${idx}`}
                            className="flex items-baseline justify-between gap-2 text-[14px] font-bold text-[#1C1917]"
                          >
                            <span>
                              {it.item} ({it.display_qty || `${it.qty} ${it.unit}`})
                            </span>
                            {typeof it.amount_paise === 'number' && it.amount_paise > 0 ? (
                              <span className="font-slab tabular-nums">
                                ₹{formatPaiseDisplay(it.amount_paise)}
                              </span>
                            ) : typeof it.amount_inr === 'number' && it.amount_inr > 0 ? (
                              <span className="font-slab tabular-nums">₹{formatInr(it.amount_inr)}</span>
                            ) : (
                              <span className="text-[12px] text-[#B45309]">Price?</span>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}

                    <p className="text-[17px] font-bold text-[#1C1917]">{action.summary_ta}</p>
                    <p className="text-[13px] font-medium text-[#574C3F]">{action.summary_en}</p>
                  </div>
                );
              })
            )}
          </div>

          {isPendingUnknown && (
            <div
              role="alert"
              data-testid="confirm-pending-unknown-banner"
              className="rounded-xl border border-[#D99B00] bg-[#FEF3C7] px-3.5 py-2.5 text-[14px] font-bold text-[#92400E] flex items-start gap-2"
            >
              <AlertTriangle className="h-5 w-5 shrink-0 mt-0.5" />
              <span>
                இணைப்பு துண்டிக்கப்பட்டது — சேமித்ததா எனத் தெரியவில்லை. மீண்டும் அழுத்தினால் இரட்டைப் பதிவு ஆகாது.
                (Status unknown — tap Retry / Check Status safely using the same operation ID.)
              </span>
            </div>
          )}

          {errorMessage && !isPendingUnknown && (
            <div
              role="alert"
              data-testid="confirm-error-banner"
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
                isPendingUnknown
                  ? 'bg-[#B45309]'
                  : isUndo
                    ? 'bg-[#B91C1C]'
                    : 'bg-[#15803D]'
              }`}
            >
              {submitting ? (
                <span>சேமிக்கிறது...</span>
              ) : isPendingUnknown ? (
                <>
                  <RotateCcw className="h-5 w-5" />
                  <span>Check / Retry</span>
                </>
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
