// Shared by the browser and the server, so tax math is identical on both sides.

export const CARDS = ['Chase', 'Discover', 'Debit'];

// content: business expense for her content work (deductible, split out for the CPA).
// noTax: the amount you type is already what you pay (pump prices, subscriptions, commissions).
export const CATEGORIES = [
  { id: 'Editors', emoji: '🎬', content: true, noTax: true },
  { id: 'Vtuber model', emoji: '🦊', content: true, noTax: true },
  { id: 'Art', emoji: '🎨', content: true, noTax: true },
  { id: 'Books', emoji: '📚' },
  { id: 'Eating out', emoji: '🍔' },
  { id: 'Groceries', emoji: '🛒', groceries: true },
  { id: 'Accessories', emoji: '👜' },
  { id: 'Bookish items', emoji: '🔖' },
  { id: 'Clothes', emoji: '👗', clothing: true },
  { id: 'Gas/transport', emoji: '🚗', noTax: true },
  { id: 'Monthly subscriptions', emoji: '🔁', noTax: true },
  { id: 'Other', emoji: '✨' },
];

export const LOCATIONS = [
  { id: 'tx', label: 'Texas' },
  { id: 'nyc', label: 'NYC' },
  { id: 'none', label: 'No tax' },
];

export const DEFAULT_SETTINGS = {
  monthlyBudgetCents: 300000,
  taxRates: { nyc: 8.875, tx: 8.25 },
  categoryLimitsCents: {},
};

export const category = (id) => CATEGORIES.find((c) => c.id === id);

export function computeTax(priceCents, categoryId, location, taxRates) {
  const cat = category(categoryId);
  if (location === 'none' || !(location in taxRates)) return { taxCents: 0, rate: 0, note: '' };
  if (cat?.noTax) return { taxCents: 0, rate: 0, note: 'no sales tax added for this category' };
  if (cat?.groceries) return { taxCents: 0, rate: 0, note: 'groceries are tax-free (candy & soda still get taxed)' };
  if (cat?.clothing && location === 'nyc' && priceCents < 11000) {
    return { taxCents: 0, rate: 0, note: 'NYC: clothes & shoes under $110 per item are tax-free' };
  }
  const rate = Number(taxRates[location]) || 0;
  return { taxCents: Math.round((priceCents * rate) / 100), rate, note: '' };
}

export function toCents(value) {
  const n = Number(String(value).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) : NaN;
}

export const money = (cents) =>
  (cents < 0 ? '-' : '') + '$' + (Math.abs(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
