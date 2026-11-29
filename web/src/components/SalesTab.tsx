import { AlertCircle, RefreshCw } from 'lucide-react';
import type { LedgerEntryRecord, PriceListMap, TamilShopLexicon } from '../types';
import { TransactionCard } from './TransactionCard';

interface SalesTabProps {
  entries: LedgerEntryRecord[];
  timezone: string;
  filter: 'all' | 'cash' | 'upi';
  loading: boolean;
  error: string | null;
  lexicon: TamilShopLexicon;
  priceList: PriceListMap;
  onFilterChange: (mode: 'all' | 'cash' | 'upi') => void;
  onUndo: (entry: LedgerEntryRecord) => void;
  onRetry: () => void;
}

function formatInr(amount: number): string {
  return new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(amount);
}

function getDateKey(iso: string, timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso.slice(0, 10);
  }
}

function getHourBucket(iso: string, timezone: string): { key: string; labelTa: string; labelEn: string } {
  const date = new Date(iso);
  const todayKey = getDateKey(new Date().toISOString(), timezone);
  const entryKey = getDateKey(iso, timezone);

  if (entryKey !== todayKey) {
    const dayStr = new Intl.DateTimeFormat('en-IN', {
      timeZone: timezone,
      month: 'short',
      day: 'numeric',
    }).format(date);
    return {
      key: `day-${entryKey}`,
      labelTa: `முந்தைய நாள் (${dayStr})`,
      labelEn: `Earlier · ${dayStr}`,
    };
  }

  try {
    const hourStr = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hour: 'numeric',
      hour12: false,
    }).format(date);
    const hour = Number.parseInt(hourStr, 10) % 24;
    const fmtHour = (h: number) => {
      const h12 = h % 12 === 0 ? 12 : h % 12;
      const suffix = h < 12 ? 'AM' : 'PM';
      return `${h12}:00 ${suffix}`;
    };
    const nextHour = (hour + 1) % 24;
    return {
      key: `today-h-${String(hour).padStart(2, '0')}`,
      labelTa: `${fmtHour(hour)} – ${fmtHour(nextHour)}`,
      labelEn: 'Today · இன்றைய மணிநேரம்',
    };
  } catch {
    return { key: 'today-other', labelTa: 'இன்று', labelEn: 'Today' };
  }
}

export function SalesTab({
  entries,
  timezone,
  filter,
  loading,
  error,
  lexicon,
  priceList,
  onFilterChange,
  onUndo,
  onRetry,
}: SalesTabProps) {
  const salesEntries = entries.filter((e) => {
    if (e.ledger !== 'general') return false;
    if (filter === 'all') return true;
    return e.payment_mode === filter;
  });

  // Group bills by hour preserving newest-first order
  const groups: Array<{
    key: string;
    labelTa: string;
    labelEn: string;
    totalInr: number;
    items: LedgerEntryRecord[];
  }> = [];
  const groupMap = new Map<string, (typeof groups)[number]>();

  for (const entry of salesEntries) {
    const bucket = getHourBucket(entry.created_at, timezone);
    let grp = groupMap.get(bucket.key);
    if (!grp) {
      grp = {
        key: bucket.key,
        labelTa: bucket.labelTa,
        labelEn: bucket.labelEn,
        totalInr: 0,
        items: [],
      };
      groupMap.set(bucket.key, grp);
      groups.push(grp);
    }
    grp.items.push(entry);
    if (entry.entry_type === 'sale' && !entry.is_reversed) {
      grp.totalInr += entry.amount_inr;
    }
  }

  return (
    <section aria-label="Sales Ledger" className="space-y-4">
      <div className="flex items-end justify-between gap-2">
        <div>
          <h2 className="text-[22px] font-extrabold text-[#1C1917] leading-tight">
            விற்பனைப் பதிவேடு
          </h2>
          <p className="text-[13px] font-semibold text-[#574C3F]">
            Today&apos;s bills grouped by hour
          </p>
        </div>
      </div>

      {/* Filter Segmented Controls */}
      <div className="grid grid-cols-3 gap-2">
        {(
          [
            { key: 'all', ta: 'அனைத்தும்', en: 'All' },
            { key: 'cash', ta: 'ரொக்கம்', en: 'Cash' },
            { key: 'upi', ta: 'UPI', en: 'GPay' },
          ] as const
        ).map((opt) => {
          const active = filter === opt.key;
          return (
            <button
              key={opt.key}
              type="button"
              onClick={() => onFilterChange(opt.key)}
              className={`min-h-[56px] rounded-xl border px-2 py-1.5 text-center transition ${
                active
                  ? 'bg-[#EAB308] border-[#1C1917] text-[#1C1917]'
                  : 'bg-[#FFFDF5] border-[#DFD3B8] text-[#574C3F]'
              }`}
            >
              <span className="block text-[16px] font-extrabold leading-tight">{opt.ta}</span>
              <span className="block text-[11px] font-semibold">{opt.en}</span>
            </button>
          );
        })}
      </div>

      {/* Error State */}
      {error && (
        <div
          role="alert"
          className="rounded-xl border border-[#FCA5A5] bg-[#FEE2E2] p-4 flex items-center justify-between gap-3"
        >
          <div className="flex items-center gap-2 text-[#991B1B] font-bold text-[15px]">
            <AlertCircle className="h-5 w-5 shrink-0" />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={onRetry}
            className="min-h-[48px] shrink-0 rounded-xl bg-[#B91C1C] px-4 text-white font-bold text-[14px]"
          >
            மீண்டும் / Retry
          </button>
        </div>
      )}

      {/* Loading State */}
      {loading ? (
        <div className="khata-card rounded-2xl p-6 text-center space-y-2">
          <RefreshCw className="h-6 w-6 mx-auto text-[#574C3F] animate-spin" />
          <p className="text-[17px] font-bold text-[#1C1917]">பதிவுகள் ஏற்றப்படுகிறது...</p>
          <p className="text-[13px] text-[#574C3F]">Loading today&apos;s sales...</p>
        </div>
      ) : groups.length === 0 ? (
        /* Empty State */
        <div className="khata-card rounded-2xl p-6 text-center space-y-1">
          <p className="text-[19px] font-extrabold text-[#1C1917]">
            இன்னும் விற்பனை பதிவு இல்லை
          </p>
          <p className="text-[14px] font-medium text-[#574C3F]">
            No sales bills recorded for this filter yet. Tap Home and speak a bill.
          </p>
        </div>
      ) : (
        <div className="space-y-5">
          {groups.map((grp) => (
            <div key={grp.key} className="space-y-2.5">
              <div className="flex items-baseline justify-between border-b-2 border-[#DFD3B8] pb-1.5 px-1">
                <div>
                  <h3 className="text-[17px] font-extrabold text-[#1C1917]">{grp.labelTa}</h3>
                  <p className="text-[12px] font-semibold text-[#574C3F]">
                    {grp.labelEn} · {grp.items.length} பில்
                  </p>
                </div>
                <span className="font-slab tabular-nums text-[20px] font-bold text-[#15803D]">
                  ₹{formatInr(grp.totalInr)}
                </span>
              </div>

              <div className="space-y-2.5">
                {grp.items.map((entry) => (
                  <TransactionCard
                    key={entry.id}
                    entry={entry}
                    timezone={timezone}
                    lexicon={lexicon}
                    priceList={priceList}
                    onUndo={onUndo}
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
