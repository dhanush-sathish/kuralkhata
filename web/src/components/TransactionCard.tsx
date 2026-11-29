import { RotateCcw } from 'lucide-react';
import { getTamilItemLabel, getTamilUnitLabel } from '../data/defaultLexicon';
import type { LedgerEntryRecord, PriceListMap, TamilShopLexicon } from '../types';

interface TransactionCardProps {
  entry: LedgerEntryRecord;
  timezone: string;
  lexicon?: TamilShopLexicon;
  priceList?: PriceListMap;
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

export function TransactionCard({
  entry,
  timezone,
  lexicon,
  priceList,
  onUndo,
}: TransactionCardProps) {
  const isReversal = entry.entry_type === 'reversal';
  const isReversed = Boolean(entry.is_reversed);

  const itemsList =
    entry.items && entry.items.length > 0
      ? entry.items
      : [{ item: entry.entry_type, qty: 1, unit: 'unit' }];

  const typeLabel =
    entry.entry_type === 'credit'
      ? { ta: 'கடன்', en: 'Credit', tone: 'text-[#B91C1C]' }
      : entry.entry_type === 'repayment'
        ? { ta: 'வரவு', en: 'Paid', tone: 'text-[#15803D]' }
        : entry.entry_type === 'reversal'
          ? { ta: `ரத்து #${entry.reverses_entry_id}`, en: 'Reversal', tone: 'text-[#574C3F]' }
          : entry.payment_mode === 'upi'
            ? { ta: 'UPI விற்பனை', en: 'UPI Sale', tone: 'text-[#1C1917]' }
            : { ta: 'ரொக்க விற்பனை', en: 'Cash Sale', tone: 'text-[#15803D]' };

  return (
    <article
      className={`rounded-xl border px-4 py-3 ${
        isReversal
          ? 'border-[#DFD3B8] bg-[#F2E8CF]'
          : isReversed
            ? 'border-[#DFD3B8] bg-[#FAF5E6] opacity-70'
            : 'border-[#DFD3B8] bg-[#FFFDF5]'
      }`}
    >
      {/* Clean unboxed metadata header line */}
      <div className="flex items-center justify-between gap-2 text-[13px] font-bold mb-1.5">
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 min-w-0">
          <span className={typeLabel.tone}>
            {typeLabel.ta} · {typeLabel.en}
          </span>
          {isReversed && <span className="text-[#B91C1C]">· ரத்தானது / Reversed</span>}
        </div>
        <time className="shrink-0 text-[#574C3F] font-semibold">
          {formatTime(entry.created_at, timezone)}
        </time>
      </div>

      {/* Customer line if Khata */}
      {entry.customer_name && (
        <div className="text-[17px] font-extrabold text-[#1C1917] mb-1">
          {entry.customer_name_ta || entry.customer_name}{' '}
          <span className="text-[13px] font-semibold text-[#574C3F]">
            ({entry.customer_name}
            {entry.customer_area ? ` · ${entry.customer_area}` : ''})
          </span>
        </div>
      )}

      {/* Ledger Item Rows with Dotted Leaders */}
      <div className="space-y-1">
        {itemsList.map((it, idx) => {
          const tamilName = lexicon ? getTamilItemLabel(it.item, lexicon, priceList) : it.item;
          const qtyDisplay =
            it.unit === 'unit' && it.qty === 1
              ? ''
              : `${it.qty} ${getTamilUnitLabel(it.unit)} `;
          const showLineAmt = itemsList.length > 1 && typeof it.amount_inr === 'number';
          return (
            <div key={`${entry.id}-${idx}`} className="flex items-end gap-1">
              <span
                className={`text-[17px] font-bold leading-snug ${
                  isReversed || isReversal ? 'line-through text-[#574C3F]' : 'text-[#1C1917]'
                }`}
              >
                {qtyDisplay}
                {tamilName}
                {tamilName !== it.item && (
                  <span className="ml-1.5 text-[12px] font-semibold text-[#574C3F]">
                    {it.item}
                  </span>
                )}
              </span>
              <span className="dotted-leader" aria-hidden="true" />
              {idx === itemsList.length - 1 ? (
                <span
                  className={`font-slab tabular-nums text-[22px] font-bold shrink-0 ${
                    isReversed || isReversal
                      ? 'text-[#574C3F] line-through'
                      : entry.entry_type === 'credit'
                        ? 'text-[#B91C1C]'
                        : entry.entry_type === 'repayment'
                          ? 'text-[#15803D]'
                          : 'text-[#1C1917]'
                  }`}
                >
                  {isReversal ? `-₹${formatInr(entry.amount_inr)}` : `₹${formatInr(entry.amount_inr)}`}
                </span>
              ) : showLineAmt ? (
                <span className="font-slab tabular-nums text-[16px] font-semibold text-[#574C3F] shrink-0">
                  ₹{formatInr(it.amount_inr!)}
                </span>
              ) : (
                <span className="text-[13px] font-semibold text-[#574C3F] shrink-0">
                  {it.qty} {it.unit}
                </span>
              )}
            </div>
          );
        })}
      </div>

      {/* Undo Action */}
      {!isReversal && !isReversed && onUndo && (
        <div className="mt-2.5 pt-2 border-t border-dashed border-[#DFD3B8] flex justify-end">
          <button
            type="button"
            onClick={() => onUndo(entry)}
            className="min-h-[48px] inline-flex items-center gap-1.5 rounded-xl border border-[#C7B797] bg-[#FAF5E6] hover:bg-[#F2E8CF] px-3.5 py-2 text-[14px] font-bold text-[#1C1917]"
          >
            <RotateCcw className="h-4 w-4" />
            <span>ரத்து · Undo</span>
          </button>
        </div>
      )}
    </article>
  );
}
