// Shared by the browser and the server, so tax math is identical on both sides.

export const CARDS = ['Chase', 'Discover', 'Debit'];

// content: business expense (deductible, split out for the CPA).
// noTax: the amount you type is already what you pay (pump prices, subscriptions, commissions).
const CATEGORY_SETS = {
  // Her own categories, used on the live app.
  personal: [
    { id: 'Editors', content: true, noTax: true },
    { id: 'Vtuber model', content: true, noTax: true },
    { id: 'Art', content: true, noTax: true },
    { id: 'Books' },
    { id: 'Eating out' },
    { id: 'Groceries', groceries: true },
    { id: 'Accessories' },
    { id: 'Bookish items' },
    { id: 'Clothes', clothing: true },
    { id: 'Gas/transport', noTax: true },
    { id: 'Monthly subscriptions', noTax: true },
    { id: 'Other' },
  ],
  // Everyday categories for demos.
  generic: [
    { id: 'Housing', noTax: true },
    { id: 'Utilities', noTax: true },
    { id: 'Groceries', groceries: true },
    { id: 'Dining' },
    { id: 'Transportation', noTax: true },
    { id: 'Shopping' },
    { id: 'Clothing', clothing: true },
    { id: 'Health' },
    { id: 'Entertainment' },
    { id: 'Subscriptions', noTax: true },
    { id: 'Business', content: true },
    { id: 'Other' },
  ],
};

// Picked once at startup: from CATEGORY_SET on the server, from /config.json in the browser.
export let CATEGORIES = CATEGORY_SETS.personal;
export const useCategories = (name) => {
  CATEGORIES = CATEGORY_SETS[name] ?? CATEGORY_SETS.personal;
};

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
  if (cat?.noTax) return { taxCents: 0, rate: 0, note: 'No sales tax for this category' };
  if (cat?.groceries) return { taxCents: 0, rate: 0, note: 'Groceries are tax-free (candy and soda are taxed)' };
  if (cat?.clothing && location === 'nyc' && priceCents < 11000) {
    return { taxCents: 0, rate: 0, note: 'NYC: clothing under $110 per item is tax-free' };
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
