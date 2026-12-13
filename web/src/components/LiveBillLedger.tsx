import { AlertTriangle, Check, Minus, Pencil, Plus, Trash2, UserPlus } from 'lucide-react';
import { useState } from 'react';
import { getTamilUnitLabel } from '../data/defaultLexicon';
import type {
  CatalogItemRecord,
  CustomerWithBalance,
  LiveBillRow,
  PaymentMode,
  ProposedNewCustomer,
} from '../types';
import { formatPaiseDisplay } from './ConfirmSheet';

interface LiveBillLedgerProps {
  rows: LiveBillRow[];
  paymentMode: PaymentMode;
  selectedCustomerId: number | null;
  proposedCustomer?: ProposedNewCustomer | null;
  newCustomerName?: string | null;
  explicitBillTotal?: number | null;
  writesBlocked?: boolean;
  blockedReason?: string | null;
  customers: CustomerWithBalance[];
  catalogItems?: CatalogItemRecord[];
  saving: boolean;
  onPaymentModeChange: (mode: PaymentMode) => void;
  onCustomerChange: (customerId: number | null) => void;
  onProposedCustomerChange?: (next: ProposedNewCustomer | null) => void;
  onUpdateRow: (
    rowId: string,
    patch: { qty?: number; lineTotalPaise?: number; lineTotal?: number; quantityConfirmed?: boolean }
  ) => void;
  onRemoveRow: (rowId: string) => void;
  onRetryQuote?: () => void;
  onAddManualItem?: (item: { catalogItem: CatalogItemRecord; qty: number; unit: string }) => void;
  onClearBill: () => void;
  onSaveBill: () => void;
}

function getRowPaise(row: LiveBillRow): number {
  if (row.priceUnknown) return 0;
  if (typeof row.lineTotalPaise === 'number' && row.lineTotalPaise > 0) return row.lineTotalPaise;
  return Math.round(row.lineTotal * 100);
}

export function LiveBillLedger({
  rows,
  paymentMode,
  selectedCustomerId,
  proposedCustomer,
  newCustomerName,
  explicitBillTotal,
  writesBlocked = false,
  blockedReason = null,
  customers,
  catalogItems = [],
  saving,
  onPaymentModeChange,
  onCustomerChange,
  onProposedCustomerChange,
  onUpdateRow,
  onRemoveRow,
  onRetryQuote,
  onAddManualItem,
  onClearBill,
  onSaveBill,
}: LiveBillLedgerProps) {
  const [editingRowId, setEditingRowId] = useState<string | null>(null);
  const [editPriceInput, setEditPriceInput] = useState('');
  const [showManualAdd, setShowManualAdd] = useState(false);
  const [manualCatalogId, setManualCatalogId] = useState<string>('');
  const [manualQty, setManualQty] = useState<string>('1');
  const [manualUnit, setManualUnit] = useState<string>('kg');
  const [editingProposed, setEditingProposed] = useState(false);
  const [isPickingCustomer, setIsPickingCustomer] = useState(false);
  const [priorCustomerSnapshot, setPriorCustomerSnapshot] = useState<{
    customerId: number | null;
    proposed: ProposedNewCustomer | null;
  } | null>(null);

  if (rows.length === 0) return null;

  const runningTotalPaise = rows.reduce((sum, r) => sum + getRowPaise(r), 0);
  const hasUnknownPrice = rows.some((r) => Boolean(r.priceUnknown) || getRowPaise(r) <= 0);
  const hasUnconfirmedQty = rows.some((r) => Boolean(r.needsQuantityCheck) && !r.quantityConfirmed);
  const displayedTotalPaise =
    typeof explicitBillTotal === 'number' && explicitBillTotal > 0
      ? Math.round(explicitBillTotal * 100)
      : runningTotalPaise;
  const effectiveNewCustomerName = proposedCustomer?.name_en || newCustomerName || null;
  const needsCustomer = paymentMode === 'credit' && !selectedCustomerId && !effectiveNewCustomerName;
  const saveDisabled =
    saving ||
    needsCustomer ||
    hasUnknownPrice ||
    hasUnconfirmedQty ||
    writesBlocked ||
    Boolean(blockedReason);

  const beginEditRow = (row: LiveBillRow) => {
    if (editingRowId === row.id) {
      setEditingRowId(null);
      return;
    }
    setEditingRowId(row.id);
    const paise = getRowPaise(row);
    setEditPriceInput(row.priceUnknown || paise <= 0 ? '' : (paise / 100).toString());
  };

  const commitPriceEdit = (rowId: string) => {
    const parsed = Number.parseFloat(editPriceInput);
    if (Number.isFinite(parsed) && parsed > 0) {
      const paise = Math.round(parsed * 100);
      onUpdateRow(rowId, { lineTotalPaise: paise, lineTotal: Math.round(paise / 100) });
      setEditingRowId(null);
    }
  };

  const handleManualAddSubmit = () => {
    if (!onAddManualItem || !manualCatalogId) return;
    const cat = catalogItems.find((c) => String(c.id) === manualCatalogId);
    const qtyNum = Number.parseFloat(manualQty);
    if (!cat || !Number.isFinite(qtyNum) || qtyNum <= 0) return;
    onAddManualItem({ catalogItem: cat, qty: qtyNum, unit: manualUnit || cat.unit });
    setManualQty('1');
    setShowManualAdd(false);
  };

  const saveLabel = saving
    ? 'சேமிக்கிறது... / Saving...'
    : writesBlocked
      ? 'தரவுத்தளம் இல்லை / DB Unavailable'
      : blockedReason
        ? blockedReason
        : hasUnconfirmedQty
          ? 'அளவைச் சரிபார்க்கவும் / Check quantity'
          : hasUnknownPrice
            ? 'விலை உள்ளிடவும் / Enter Price'
            : needsCustomer
              ? 'வாடிக்கையாளரைத் தேர்ந்தெடுக்கவும் / Pick Customer'
              : `பில் சேமி · Review & Save ₹${formatPaiseDisplay(displayedTotalPaise)}`;

  const selectedCust = selectedCustomerId
    ? customers.find((c) => c.id === selectedCustomerId)
    : null;

  const summaryEnLine =
    paymentMode === 'credit'
      ? `${rows.length} item(s), Rs ${formatPaiseDisplay(displayedTotalPaise)} credit (${
          selectedCust
            ? `${selectedCust.name} #${selectedCust.id}`
            : effectiveNewCustomerName
              ? `New: ${effectiveNewCustomerName}`
              : 'pick customer'
        })`
      : `${rows.length} item(s), Rs ${formatPaiseDisplay(displayedTotalPaise)} (${paymentMode.toUpperCase()})`;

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
            Live Bill · server-priced · tap pencil to edit
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          {onAddManualItem && catalogItems.length > 0 && (
            <button
              type="button"
              data-testid="toggle-manual-add-btn"
              onClick={() => {
                setShowManualAdd((v) => !v);
                if (!manualCatalogId && catalogItems[0]) {
                  setManualCatalogId(String(catalogItems[0].id));
                  setManualUnit(catalogItems[0].unit);
                }
              }}
              className="min-h-[44px] px-2.5 py-1.5 rounded-xl border border-[#C7B797] bg-[#FFFDF5] text-[13px] font-bold text-[#1C1917] inline-flex items-center gap-1"
            >
              <Plus className="h-4 w-4" />
              <span>Add</span>
            </button>
          )}
          <button
            type="button"
            onClick={onClearBill}
            className="min-h-[44px] px-3 py-1.5 rounded-xl border border-[#DFD3B8] bg-[#FFFDF5] text-[14px] font-bold text-[#991B1B]"
          >
            அழி / Clear
          </button>
        </div>
      </div>

      {/* Optional Structured Manual Add Item Row */}
      {showManualAdd && catalogItems.length > 0 && (
        <div className="px-4 py-3 border-b border-[#DFD3B8] bg-[#FAF5E6] space-y-2">
          <div className="grid grid-cols-12 gap-2">
            <select
              aria-label="Choose catalog item"
              value={manualCatalogId}
              onChange={(e) => {
                setManualCatalogId(e.target.value);
                const found = catalogItems.find((c) => String(c.id) === e.target.value);
                if (found) setManualUnit(found.unit);
              }}
              className="col-span-6 min-h-[44px] rounded-xl border border-[#C7B797] bg-white px-2.5 text-[14px] font-bold text-[#1C1917]"
            >
              {catalogItems.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name_ta} ({c.name_en})
                </option>
              ))}
            </select>
            <input
              type="number"
              step="0.25"
              min="0.05"
              aria-label="Manual quantity"
              value={manualQty}
              onChange={(e) => setManualQty(e.target.value)}
              className="col-span-3 min-h-[44px] rounded-xl border border-[#C7B797] bg-white px-2 font-slab font-bold text-[15px] text-[#1C1917]"
            />
            <select
              aria-label="Manual unit"
              value={manualUnit}
              onChange={(e) => setManualUnit(e.target.value)}
              className="col-span-3 min-h-[44px] rounded-xl border border-[#C7B797] bg-white px-1.5 text-[13px] font-bold text-[#1C1917]"
            >
              <option value="kg">kg</option>
              <option value="g">g</option>
              <option value="litre">litre</option>
              <option value="ml">ml</option>
              <option value="packet">packet</option>
              <option value="piece">piece</option>
              <option value="dozen">dozen</option>
              <option value="bag">bag</option>
            </select>
          </div>
          <button
            type="button"
            onClick={handleManualAddSubmit}
            className="w-full min-h-[44px] rounded-xl bg-[#1C1917] text-[#FAF5E6] text-[14px] font-extrabold"
          >
            + பில்லில் சேர் · Add to Bill
          </button>
        </div>
      )}

      {/* Ledger Rows with Canonical+Base Quantity & Integer-Paise Numerals */}
      <div className="divide-y divide-[#EDE3CC]">
        {rows.map((row) => {
          const isEditing = editingRowId === row.id;
          const rowPaise = getRowPaise(row);
          const isMissingPrice = Boolean(row.priceUnknown) || rowPaise <= 0;
          const needsQtyCheck = Boolean(row.needsQuantityCheck) && !row.quantityConfirmed;
          return (
            <div
              key={row.id}
              className={`bill-row-settle px-4 py-3 ${
                isMissingPrice || needsQtyCheck ? 'bg-[#FEF9E7]' : ''
              }`}
              data-testid="live-bill-row"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="text-[19px] font-extrabold text-[#1C1917] leading-snug break-words">
                    {row.tamilLabel}
                  </div>
                  <div className="text-[13px] font-semibold text-[#574C3F] flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                    <span>
                      {row.qty} {getTamilUnitLabel(row.unit)} (
                      {row.displayQty || `${row.qty} ${row.unit}`} {row.item})
                    </span>
                    {row.explicitPrice && !isMissingPrice && (
                      <span className="text-[11px] font-bold text-[#15803D]">· ₹ set</span>
                    )}
                    {row.unitAssumed && (
                      <span
                        data-testid="unit-assumed-badge"
                        className="rounded bg-[#EDE3CC] px-1.5 py-0.5 text-[11px] font-bold text-[#574C3F]"
                      >
                        unit assumed
                      </span>
                    )}
                    {row.quoteError && (
                      <span
                        data-testid="row-quote-error"
                        className="text-[11px] font-bold text-[#991B1B]"
                      >
                        · {row.quoteError}
                      </span>
                    )}
                  </div>
                </div>

                <div className="shrink-0 flex items-center gap-1.5">
                  {!isMissingPrice && (
                    <span className="font-slab tabular-nums text-[22px] font-bold text-[#1C1917]">
                      ₹{formatPaiseDisplay(rowPaise)}
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => beginEditRow(row)}
                    aria-label={`Edit ${row.item}`}
                    className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-xl border border-[#DFD3B8] bg-[#FAF5E6] text-[#1C1917]"
                  >
                    <Pencil className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onRemoveRow(row.id)}
                    aria-label={`Remove ${row.item}`}
                    className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-xl border border-[#FECACA] bg-[#FEF2F2] text-[#B91C1C]"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </div>

              {(isMissingPrice || (row.quoteError && onRetryQuote)) && (
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                  {isMissingPrice && (
                    <button
                      type="button"
                      onClick={() => beginEditRow(row)}
                      data-testid="row-price-unknown-btn"
                      className="min-h-[40px] rounded-xl border border-[#D99B00] bg-[#FEF3C7] px-3 py-1.5 text-[13px] font-extrabold text-[#92400E]"
                    >
                      {row.priceReason === 'unit_mismatch'
                        ? 'அலகு பொருந்தவில்லை / Unit mismatch'
                        : 'விலை தேவை / Price needed'}
                    </button>
                  )}
                  {row.quoteError && onRetryQuote && (
                    <button
                      type="button"
                      onClick={onRetryQuote}
                      data-testid="retry-quote-btn"
                      className="min-h-[40px] rounded-xl border border-[#D99B00] bg-[#FFFDF5] px-3 py-1.5 text-[12px] font-extrabold text-[#92400E]"
                    >
                      மீண்டும் · Retry
                    </button>
                  )}
                </div>
              )}

              {needsQtyCheck && (
                <div
                  data-testid="check-quantity-banner"
                  className="mt-2 rounded-xl border border-[#D99B00] bg-[#FEF3C7] px-3 py-2 flex items-center justify-between gap-2"
                >
                  <div className="flex items-center gap-1.5 text-[13px] font-extrabold text-[#92400E]">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <span>{row.sanityWarning || `Check quantity: ${row.qty} ${row.unit}`}</span>
                  </div>
                  <button
                    type="button"
                    data-testid="confirm-quantity-btn"
                    onClick={() => onUpdateRow(row.id, { quantityConfirmed: true })}
                    className="min-h-[36px] shrink-0 rounded-lg bg-[#92400E] px-2.5 text-[12px] font-extrabold text-white"
                  >
                    சரி · Confirm qty
                  </button>
                </div>
              )}

              {isEditing && (
                <div className="mt-3 pt-2.5 border-t border-dashed border-[#DFD3B8] flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        onUpdateRow(row.id, {
                          qty: Math.max(0.25, Math.round((row.qty - 0.25) * 1000) / 1000),
                        })
                      }
                      aria-label="Decrease quantity"
                      className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-xl border border-[#DFD3B8] bg-[#FAF5E6] text-[#1C1917]"
                    >
                      <Minus className="h-4 w-4" />
                    </button>
                    <span className="font-slab tabular-nums text-[17px] font-bold px-2">
                      {row.qty} {row.unit}
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        onUpdateRow(row.id, {
                          qty: Math.round((row.qty + 0.25) * 1000) / 1000,
                        })
                      }
                      aria-label="Increase quantity"
                      className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-xl border border-[#DFD3B8] bg-[#FAF5E6] text-[#1C1917]"
                    >
                      <Plus className="h-4 w-4" />
                    </button>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <label
                      htmlFor={`price-${row.id}`}
                      className="text-[14px] font-bold text-[#574C3F]"
                    >
                      ₹
                    </label>
                    <input
                      id={`price-${row.id}`}
                      data-testid="row-price-input"
                      type="number"
                      step="0.01"
                      min="0.01"
                      placeholder="₹"
                      value={editPriceInput}
                      onChange={(e) => setEditPriceInput(e.target.value)}
                      className="w-24 min-h-[44px] rounded-xl border border-[#C7B797] bg-white px-2.5 font-slab tabular-nums text-[17px] font-bold text-[#1C1917]"
                    />
                    <button
                      type="button"
                      data-testid="row-price-save"
                      onClick={() => commitPriceEdit(row.id)}
                      className="min-h-[44px] px-3 rounded-xl bg-[#15803D] text-white font-bold text-[14px]"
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
        <div>
          <div className="flex items-baseline justify-between gap-2">
            <div>
              <span className="text-[20px] font-extrabold text-[#1C1917]">மொத்தம்</span>
              <span className="ml-2 text-[13px] font-semibold text-[#574C3F]">
                {typeof explicitBillTotal === 'number' && explicitBillTotal > 0
                  ? 'Agreed Total'
                  : 'Total'}
              </span>
            </div>
            <span
              data-testid="live-bill-total"
              className="font-slab tabular-nums text-[30px] font-bold text-[#1C1917]"
            >
              ₹{formatPaiseDisplay(displayedTotalPaise)}
            </span>
          </div>
          {/* Single bilingual summary translation line only under final bill summary */}
          <p className="text-[12px] font-semibold text-[#574C3F] mt-0.5">{summaryEnLine}</p>
        </div>

        {hasUnknownPrice && (
          <div
            data-testid="live-bill-unknown-price-warning"
            className="rounded-xl border border-[#D99B00] bg-[#FEF9E7] px-3 py-2 text-[13px] font-bold text-[#92400E]"
          >
            விலை தெரியாத பொருளுக்கு விலை உள்ளிடவும் · Enter price for highlighted item(s) before
            saving.
          </div>
        )}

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
                data-testid={`payment-mode-${opt.mode}`}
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
          <div className="space-y-2" data-testid="credit-customer-section">
            {/* Single Credit Customer Summary Card when resolved (existing OR proposed new customer) */}
            {(selectedCust || effectiveNewCustomerName) && !isPickingCustomer ? (
              <div
                data-testid={
                  !selectedCust && (proposedCustomer || newCustomerName)
                    ? 'proposed-customer-chip'
                    : 'credit-customer-summary'
                }
                className={`rounded-xl border p-3 space-y-2 ${
                  selectedCust
                    ? 'border-[#C7B797] bg-[#FFFDF5]'
                    : 'border-[#D99B00] bg-[#FEF9E7]'
                }`}
              >
                <div
                  data-testid="credit-customer-summary-card"
                  className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-[15px] font-extrabold text-[#1C1917] leading-snug">
                      {!selectedCust && <UserPlus className="h-4 w-4 shrink-0 text-[#92400E]" />}
                      <span className="break-words">
                        {selectedCust
                          ? `${selectedCust.name_ta} (${selectedCust.name})`
                          : `புதிய வாடிக்கையாளர்: ${proposedCustomer?.name_ta || newCustomerName}`}
                      </span>
                    </div>
                    <p className="text-[12px] font-semibold text-[#574C3F] mt-0.5">
                      {selectedCust
                        ? `#${selectedCust.id}${selectedCust.area ? ` · ${selectedCust.area}` : ''} · நிலுவை ₹${formatPaiseDisplay(
                            typeof selectedCust.balance_paise === 'number'
                              ? selectedCust.balance_paise
                              : selectedCust.balance_inr * 100
                          )}`
                        : `${proposedCustomer?.name_en || newCustomerName}${
                            proposedCustomer?.area ? ` · ${proposedCustomer.area}` : ''
                          } · கடன் வாடிக்கையாளர்`}
                    </p>
                  </div>
                  <div className="shrink-0 flex flex-wrap items-center gap-2">
                    {!selectedCust && onProposedCustomerChange && (
                      <button
                        type="button"
                        data-testid="edit-proposed-customer-btn"
                        onClick={() => setEditingProposed((v) => !v)}
                        className="min-h-[36px] px-2.5 rounded-lg border border-[#D99B00] bg-[#FFFDF5] text-[12px] font-extrabold text-[#92400E]"
                      >
                        {editingProposed ? 'Done' : 'Edit'}
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid="change-customer-btn"
                      onClick={() => {
                        setPriorCustomerSnapshot({
                          customerId: selectedCustomerId,
                          proposed: proposedCustomer
                            ? { ...proposedCustomer }
                            : newCustomerName
                              ? {
                                  name_en: newCustomerName,
                                  name_ta: newCustomerName,
                                  area: 'Local',
                                  is_new: true,
                                }
                              : null,
                        });
                        setEditingProposed(false);
                        setIsPickingCustomer(true);
                      }}
                      className="min-h-[36px] px-2.5 rounded-lg border border-[#C7B797] bg-[#FAF5E6] text-[12px] font-extrabold text-[#1C1917]"
                    >
                      மாற்று / Change
                    </button>
                  </div>
                </div>
                {!selectedCust && editingProposed && onProposedCustomerChange && (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1">
                    <input
                      type="text"
                      value={proposedCustomer?.name_ta || newCustomerName || ''}
                      onChange={(e) =>
                        onProposedCustomerChange({
                          name_en: proposedCustomer?.name_en || newCustomerName || '',
                          name_ta: e.target.value,
                          area: proposedCustomer?.area || 'Local',
                          is_new: true,
                        })
                      }
                      placeholder="தமிழ் பெயர்"
                      className="min-h-[40px] rounded-lg border border-[#C7B797] bg-white px-2.5 text-[14px] font-bold"
                    />
                    <input
                      type="text"
                      value={proposedCustomer?.name_en || newCustomerName || ''}
                      onChange={(e) =>
                        onProposedCustomerChange({
                          name_en: e.target.value,
                          name_ta: proposedCustomer?.name_ta || e.target.value,
                          area: proposedCustomer?.area || 'Local',
                          is_new: true,
                        })
                      }
                      placeholder="English name"
                      className="min-h-[40px] rounded-lg border border-[#C7B797] bg-white px-2.5 text-[14px] font-bold"
                    />
                    <input
                      type="text"
                      value={proposedCustomer?.area || ''}
                      onChange={(e) =>
                        onProposedCustomerChange({
                          name_en: proposedCustomer?.name_en || newCustomerName || '',
                          name_ta: proposedCustomer?.name_ta || newCustomerName || '',
                          area: e.target.value,
                          is_new: true,
                        })
                      }
                      placeholder="Area (optional)"
                      className="min-h-[40px] rounded-lg border border-[#C7B797] bg-white px-2.5 text-[14px] font-bold"
                    />
                  </div>
                )}
              </div>
            ) : (
              /* Customer Picker: shown ONLY when credit customer is unresolved OR user explicitly tapped Change */
              <div data-testid="credit-customer-picker" className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="live-bill-customer"
                    className="block text-[14px] font-bold text-[#1C1917]"
                  >
                    வாடிக்கையாளர் · Select Customer
                  </label>
                  {isPickingCustomer && priorCustomerSnapshot && (
                    <button
                      type="button"
                      data-testid="cancel-customer-change-btn"
                      onClick={() => {
                        if (priorCustomerSnapshot.customerId) {
                          onCustomerChange(priorCustomerSnapshot.customerId);
                        } else if (priorCustomerSnapshot.proposed && onProposedCustomerChange) {
                          onProposedCustomerChange(priorCustomerSnapshot.proposed);
                        }
                        setIsPickingCustomer(false);
                        setPriorCustomerSnapshot(null);
                      }}
                      className="min-h-[34px] px-2.5 rounded-lg border border-[#C7B797] bg-[#FFFDF5] text-[12px] font-extrabold text-[#574C3F]"
                    >
                      ரத்து / Cancel
                    </button>
                  )}
                </div>
                <select
                  id="live-bill-customer"
                  value={selectedCustomerId ?? ''}
                  onChange={(e) => {
                    const nextId = e.target.value ? Number(e.target.value) : null;
                    if (nextId) {
                      onCustomerChange(nextId);
                      setIsPickingCustomer(false);
                      setPriorCustomerSnapshot(null);
                    } else if (isPickingCustomer && priorCustomerSnapshot?.proposed && onProposedCustomerChange) {
                      onProposedCustomerChange(priorCustomerSnapshot.proposed);
                      setIsPickingCustomer(false);
                      setPriorCustomerSnapshot(null);
                    } else {
                      onCustomerChange(null);
                    }
                  }}
                  className="w-full min-h-[52px] rounded-xl border border-[#C7B797] bg-[#FFFDF5] px-3 py-2 text-[16px] font-bold text-[#1C1917]"
                >
                  <option value="">
                    {effectiveNewCustomerName
                      ? `-- புதிய வாடிக்கையாளர்: ${effectiveNewCustomerName} --`
                      : '-- தேர்ந்தெடு / Choose customer --'}
                  </option>
                  {customers.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name_ta} ({c.name} #{c.id} · {c.area}) — ₹
                      {formatPaiseDisplay(
                        typeof c.balance_paise === 'number' ? c.balance_paise : c.balance_inr * 100
                      )}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
        )}

        <button
          type="button"
          data-testid="save-live-bill-btn"
          disabled={saveDisabled}
          onClick={onSaveBill}
          className="w-full min-h-[60px] inline-flex items-center justify-center gap-2 rounded-xl bg-[#15803D] hover:bg-[#166534] text-white font-extrabold text-[19px] transition active:scale-[0.99] disabled:opacity-50"
        >
          <Check className="h-6 w-6 stroke-[2.6]" />
          <span>{saveLabel}</span>
        </button>
      </div>
    </section>
  );
}
