// Shared by the browser and the server, so tax math is identical on both sides.

// content: business expense (deductible, split out for the CPA).
// noTax: the amount you type is already what you pay (pump prices, subscriptions, commissions).
// Starting categories; after the first run the admin edits them in Settings.
export const CATEGORY_SETS = {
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

export const DEFAULT_CARDS = ['Chase', 'Discover', 'Debit'];
export const DEFAULT_TAX_RATES = { nyc: 8.875, tx: 8.25 };

// The admin-editable config: categories, cards, and tax rates. Loaded from the server on both sides.
export let CATEGORIES = CATEGORY_SETS.personal;
export let CARDS = DEFAULT_CARDS;
export const applyConfig = (config) => {
  CATEGORIES = config.categories;
  CARDS = config.cards;
};

// A category's sales tax rule, as the admin editor shows it.
export const taxRule = (c) => (c.noTax ? 'none' : c.groceries ? 'groceries' : c.clothing ? 'clothing' : 'taxed');

export const LOCATIONS = [
  { id: 'tx', label: 'Texas' },
  { id: 'nyc', label: 'NYC' },
  { id: 'none', label: 'No tax' },
];

export const DEFAULT_SETTINGS = {
  monthlyBudgetCents: 300000,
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
