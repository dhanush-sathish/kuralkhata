export function formatInr(amount: number): string {
  return new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(Math.round(amount));
}

export function formatItemsSummary(
  items: Array<{ item: string; qty: number; unit: string }>
): string {
  if (!items || items.length === 0) return 'items';
  return items
    .map((it) => {
      const qtyStr = Number.isInteger(it.qty) ? String(it.qty) : String(it.qty);
      if (it.unit === 'unit' && it.qty === 1) return it.item;
      return `${qtyStr} ${it.unit} ${it.item}`;
    })
    .join(', ');
}
