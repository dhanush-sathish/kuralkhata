import { Check, Minus, Pencil, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { getTamilUnitLabel } from '../data/defaultLexicon';
import type { CustomerWithBalance, LiveBillRow, PaymentMode } from '../types';

interface LiveBillLedgerProps {
  rows: LiveBillRow[];
  paymentMode: PaymentMode;
  selectedCustomerId: number | null;
  newCustomerName?: string | null;
  customers: CustomerWithBalance[];
  saving: boolean;
  onPaymentModeChange: (mode: PaymentMode) => void;
  onCustomerChange: (customerId: number | null) => void;
  onUpdateRow: (rowId: string, patch: { qty?: number; lineTotal?: number }) => void;
  onRemoveRow: (rowId: string) => void;
  onClearBill: () => void;
  onSaveBill: () => void;
}

function formatInr(amount: number): string {
  return new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(Math.round(amount));
}

export function LiveBillLedger({
  rows,
  paymentMode,
  selectedCustomerId,
  newCustomerName,
  customers,
  saving,
  onPaymentModeChange,
  onCustomerChange,
  onUpdateRow,
  onRemoveRow,
  onClearBill,
  onSaveBill,
}: LiveBillLedgerProps) {
  const [editingRowId, setEditingRowId] = useState<string | null>(null);
  const [editPriceInput, setEditPriceInput] = useState('');

  if (rows.length === 0) return null;

  const runningTotal = rows.reduce((sum, r) => sum + r.lineTotal, 0);
  const needsCustomer = paymentMode === 'credit' && !selectedCustomerId && !newCustomerName;

  const beginEditRow = (row: LiveBillRow) => {
    if (editingRowId === row.id) {
      setEditingRowId(null);
      return;
    }
    setEditingRowId(row.id);
    setEditPriceInput(String(row.lineTotal));
  };

  const commitPriceEdit = (rowId: string) => {
    const parsed = Number.parseInt(editPriceInput, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      onUpdateRow(rowId, { lineTotal: parsed });
    }
    setEditingRowId(null);
  };

  return (
    <section
      aria-label="Live Bill"
      data-testid="live-bill-ledger"
      className="khata-card rounded-2xl overflow-hidden"
    >
      {/* Notebook Bill Header */}
      <div className="px-4 py-3 border-b border-[#DFD3B8] bg-[#F7EED8] flex items-center justify-between gap-2">
        <div>
          <h2 className="text-[19px] font-extrabold text-[#1C1917] leading-tight">
            தற்போதைய பில் ({rows.length})
          </h2>
          <p className="text-[12px] font-semibold text-[#574C3F]">
            Live Bill · tap a row to edit qty or ₹
          </p>
        </div>
        <button
          type="button"
          onClick={onClearBill}
          className="min-h-[48px] px-3 py-1.5 rounded-xl border border-[#DFD3B8] bg-[#FFFDF5] text-[14px] font-bold text-[#991B1B]"
        >
          அழி / Clear
        </button>
      </div>

      {/* Ledger Rows with Dotted Leaders & Right-Aligned Slab Numerals */}
      <div className="divide-y divide-[#EDE3CC]">
        {rows.map((row) => {
          const isEditing = editingRowId === row.id;
          return (
            <div key={row.id} className="bill-row-settle px-4 py-3" data-testid="live-bill-row">
              <div className="flex items-end gap-1">
                <div className="min-w-0">
                  <div className="text-[19px] font-extrabold text-[#1C1917] leading-snug">
                    {row.tamilLabel}
                  </div>
                  <div className="text-[13px] font-semibold text-[#574C3F]">
                    {row.qty} {getTamilUnitLabel(row.unit)} ({row.qty} {row.unit} {row.item})
                  </div>
                </div>

                <span className="dotted-leader" aria-hidden="true" />

                <div className="shrink-0 flex items-center gap-1.5">
                  <span className="font-slab tabular-nums text-[22px] font-bold text-[#1C1917]">
                    ₹{formatInr(row.lineTotal)}
                  </span>
                  <button
                    type="button"
                    onClick={() => beginEditRow(row)}
                    aria-label={`Edit ${row.item}`}
                    className="min-h-[48px] min-w-[48px] inline-flex items-center justify-center rounded-xl border border-[#DFD3B8] bg-[#FAF5E6] text-[#1C1917]"
                  >
                    <Pencil className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onRemoveRow(row.id)}
                    aria-label={`Remove ${row.item}`}
                    className="min-h-[48px] min-w-[48px] inline-flex items-center justify-center rounded-xl border border-[#FECACA] bg-[#FEF2F2] text-[#B91C1C]"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </div>

              {isEditing && (
                <div className="mt-3 pt-2.5 border-t border-dashed border-[#DFD3B8] flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        onUpdateRow(row.id, {
                          qty: Math.max(0.25, Math.round((row.qty - 0.5) * 100) / 100),
                        })
                      }
                      aria-label="Decrease quantity"
                      className="min-h-[48px] min-w-[48px] inline-flex items-center justify-center rounded-xl border border-[#DFD3B8] bg-[#FAF5E6] text-[#1C1917]"
                    >
                      <Minus className="h-4 w-4" />
                    </button>
                    <span className="font-slab tabular-nums text-[18px] font-bold px-2">
                      {row.qty} {row.unit}
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        onUpdateRow(row.id, {
                          qty: Math.round((row.qty + 0.5) * 100) / 100,
                        })
                      }
                      aria-label="Increase quantity"
                      className="min-h-[48px] min-w-[48px] inline-flex items-center justify-center rounded-xl border border-[#DFD3B8] bg-[#FAF5E6] text-[#1C1917]"
                    >
                      <Plus className="h-4 w-4" />
                    </button>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <label htmlFor={`price-${row.id}`} className="text-[14px] font-bold text-[#574C3F]">
                      ₹
                    </label>
                    <input
                      id={`price-${row.id}`}
                      type="number"
                      min={1}
                      value={editPriceInput}
                      onChange={(e) => setEditPriceInput(e.target.value)}
                      className="w-24 min-h-[48px] rounded-xl border border-[#C7B797] bg-white px-2.5 font-slab tabular-nums text-[18px] font-bold text-[#1C1917]"
                    />
                    <button
                      type="button"
                      onClick={() => commitPriceEdit(row.id)}
                      className="min-h-[48px] px-3 rounded-xl bg-[#15803D] text-white font-bold text-[14px]"
                    >
                      சரி
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Running Total & Payment Mode */}
      <div className="px-4 py-3.5 border-t-2 border-[#C7B797] bg-[#F7EED8] space-y-3">
        <div className="flex items-baseline justify-between gap-2">
          <div>
            <span className="text-[20px] font-extrabold text-[#1C1917]">மொத்தம்</span>
            <span className="ml-2 text-[13px] font-semibold text-[#574C3F]">Total</span>
          </div>
          <span
            data-testid="live-bill-total"
            className="font-slab tabular-nums text-[30px] font-bold text-[#1C1917]"
          >
            ₹{formatInr(runningTotal)}
          </span>
        </div>

        {/* Payment Mode Segmented Buttons */}
        <div className="grid grid-cols-3 gap-2">
          {(
            [
              { mode: 'cash', ta: 'ரொக்கம்', en: 'Cash' },
              { mode: 'upi', ta: 'UPI', en: 'GPay' },
              { mode: 'credit', ta: 'கடன்', en: 'Khata' },
            ] as const
          ).map((opt) => {
            const active = paymentMode === opt.mode;
            return (
              <button
                key={opt.mode}
                type="button"
                onClick={() => onPaymentModeChange(opt.mode)}
                className={`min-h-[56px] rounded-xl border px-2 py-1.5 text-center transition ${
                  active
                    ? opt.mode === 'credit'
                      ? 'bg-[#B91C1C] border-[#991B1B] text-white'
                      : 'bg-[#1C1917] border-[#1C1917] text-[#FAF5E6]'
                    : 'bg-[#FFFDF5] border-[#C7B797] text-[#1C1917]'
                }`}
              >
                <span className="block text-[16px] font-extrabold leading-tight">{opt.ta}</span>
                <span className="block text-[11px] font-semibold opacity-85">{opt.en}</span>
              </button>
            );
          })}
        </div>

        {paymentMode === 'credit' && (
          <div>
            {newCustomerName && !selectedCustomerId && (
              <div className="mb-2 rounded-xl border border-[#D99B00] bg-[#FEF9E7] px-3 py-2 text-[15px] font-extrabold text-[#1C1917]">
                புதிய வாடிக்கையாளர் · New customer: {newCustomerName}
              </div>
            )}
            <label
              htmlFor="live-bill-customer"
              className="block text-[14px] font-bold text-[#1C1917] mb-1"
            >
              வாடிக்கையாளர் · Select Customer
            </label>
            <select
              id="live-bill-customer"
              value={selectedCustomerId ?? ''}
              onChange={(e) => onCustomerChange(e.target.value ? Number(e.target.value) : null)}
              className="w-full min-h-[56px] rounded-xl border border-[#C7B797] bg-[#FFFDF5] px-3 py-2 text-[17px] font-bold text-[#1C1917]"
            >
              <option value="">
                {newCustomerName
                  ? `-- புதிய வாடிக்கையாளர்: ${newCustomerName} --`
                  : '-- தேர்ந்தெடு / Choose customer --'}
              </option>
              {customers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name_ta} ({c.name} · {c.area}) — ₹{formatInr(c.balance_inr)}
                </option>
              ))}
            </select>
          </div>
        )}

        <button
          type="button"
          data-testid="save-live-bill-btn"
          disabled={saving || needsCustomer}
          onClick={onSaveBill}
          className="w-full min-h-[60px] inline-flex items-center justify-center gap-2 rounded-xl bg-[#15803D] hover:bg-[#166534] text-white font-extrabold text-[19px] transition active:scale-[0.99] disabled:opacity-50"
        >
          <Check className="h-6 w-6 stroke-[2.6]" />
          <span>
            {saving
              ? 'சேமிக்கிறது... / Saving...'
              : needsCustomer
                ? 'வாடிக்கையாளரைத் தேர்ந்தெடுக்கவும் / Pick Customer'
                : `பில் சேமி · Save ₹${formatInr(runningTotal)}`}
          </span>
        </button>
      </div>
    </section>
  );
}
