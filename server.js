import express from 'express';
import ExcelJS from 'exceljs';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  CARDS, CATEGORIES, CATEGORY_SETS, DEFAULT_CARDS, DEFAULT_TAX_RATES, LOCATIONS, DEFAULT_SETTINGS, applyConfig, category, computeTax, taxRule,
} from './public/shared.js';
import { mountAuth } from './auth.js';

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || './data';
// The app's public URL, such as https://money.up.railway.app. Writes from any other origin are refused.
const ORIGIN = process.env.APP_ORIGIN?.replace(/\/$/, '');
// Signs session cookies. Changing it signs everyone out.
const AUTH_SECRET = process.env.BETTER_AUTH_SECRET;
if (!AUTH_SECRET || AUTH_SECRET.length < 32) {
  console.error('BETTER_AUTH_SECRET must be set to at least 32 characters');
  process.exit(1);
}
if (!ORIGIN) console.warn('APP_ORIGIN is not set; using each request\'s Host header (fine for local dev only)');

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'money.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS purchases (
    id INTEGER PRIMARY KEY,
    date TEXT NOT NULL,
    item TEXT NOT NULL,
    category TEXT NOT NULL,
    card TEXT NOT NULL,
    location TEXT NOT NULL,
    price_cents INTEGER NOT NULL,
    tax_cents INTEGER NOT NULL,
    content INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS purchases_date ON purchases(date);
  CREATE TABLE IF NOT EXISTS income (
    id INTEGER PRIMARY KEY,
    date TEXT NOT NULL,
    source TEXT NOT NULL,
    amount_cents INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS income_date ON income(date);
  CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL);
  -- The budget and category limits from each month on, so past months keep the ones they had.
  -- '0000-00' holds what applied before any change.
  CREATE TABLE IF NOT EXISTS budget_history (month TEXT PRIMARY KEY, budget_cents INTEGER NOT NULL);
`);
if (!db.prepare('PRAGMA table_info(budget_history)').all().some((c) => c.name === 'limits_json')) {
  db.exec('ALTER TABLE budget_history ADD COLUMN limits_json TEXT');
}
// skip_budget: still money out, but doesn't use up the budget or category limits.
if (!db.prepare('PRAGMA table_info(purchases)').all().some((c) => c.name === 'skip_budget')) {
  db.exec('ALTER TABLE purchases ADD COLUMN skip_budget INTEGER NOT NULL DEFAULT 0');
}

// Audit log: every change and sign-in, with who made it. Only the admin can read it, and nothing edits or deletes it.
db.exec(`CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  username TEXT,
  action TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT ''
)`);
const audit = (username, action, details = '') =>
  db.prepare('INSERT INTO audit_log (username, action, details) VALUES (?, ?, ?)').run(username ?? null, action, details);
const who = (req) => req.user.username ?? req.user.name;
const usd = (c) => (c / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
const describePurchase = (p) =>
  [p.item, usd(p.price_cents + p.tax_cents), p.category, p.card, p.date, p.content ? 'Content' : '', p.skip_budget ? 'Not in budget' : '']
    .filter(Boolean).join(' · ');
const describeIncome = (x) => `${x.source} · ${usd(x.amount_cents)} · ${x.date}`;

const getSettings = () => {
  const row = db.prepare('SELECT json FROM settings WHERE id = 1').get();
  const { taxRates, ...rest } = row ? JSON.parse(row.json) : {}; // tax rates moved to the admin config
  return { ...DEFAULT_SETTINGS, ...rest };
};

// Categories, cards, and tax rates: the admin edits these, she uses them.
// The first run seeds categories from CATEGORY_SET and tax rates from her old settings.
db.exec('CREATE TABLE IF NOT EXISTS config (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL)');
const getConfig = () => {
  const row = db.prepare('SELECT json FROM config WHERE id = 1').get();
  if (row) return JSON.parse(row.json);
  const old = db.prepare('SELECT json FROM settings WHERE id = 1').get();
  return {
    categories: CATEGORY_SETS[process.env.CATEGORY_SET] ?? CATEGORY_SETS.personal,
    cards: DEFAULT_CARDS,
    taxRates: (old && JSON.parse(old.json).taxRates) || DEFAULT_TAX_RATES,
  };
};
applyConfig(getConfig());

// The budget and limits that applied in a month. Rows saved before limits were tracked fall back to today's limits.
const settingsFor = (ym) => {
  const row = db.prepare('SELECT budget_cents, limits_json FROM budget_history WHERE month <= ? ORDER BY month DESC LIMIT 1').get(ym);
  const now = getSettings();
  return {
    budgetCents: row?.budget_cents ?? now.monthlyBudgetCents,
    limitsCents: row?.limits_json ? JSON.parse(row.limits_json) : now.categoryLimitsCents,
  };
};

const app = express();
app.set('trust proxy', 1); // Railway's edge is the one proxy in front; don't trust client-supplied X-Forwarded-For beyond it
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.set({
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...(ORIGIN?.startsWith('https:') ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
  });
  next();
});

app.get('/healthz', (_req, res) => res.send('ok'));

await mountAuth(app, db, { origin: ORIGIN, secret: AUTH_SECRET, audit });
app.use(express.json({ limit: '20kb' }));

// --- validation ---
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-\d{2}$/;
class Bad extends Error {}
const text = (v, name) => {
  const s = String(v ?? '').trim();
  if (!s || s.length > 120) throw new Bad(`${name} is required`);
  return s;
};
const cents = (v, name, { allowNegative = false } = {}) => {
  const n = Number(v);
  if (!Number.isInteger(n) || Math.abs(n) > 1e9 || (!allowNegative && n <= 0) || n === 0) throw new Bad(`${name} must be a non-zero amount`);
  return n;
};
const date = (v) => {
  if (!DATE.test(String(v))) throw new Bad('Date must be YYYY-MM-DD');
  return v;
};
const oneOf = (v, list, name) => {
  if (!list.includes(v)) throw new Bad(`Unknown ${name}`);
  return v;
};

// --- data ---
app.get('/api/settings', (_req, res) => res.json(getSettings()));

app.put('/api/settings', (req, res) => {
  const b = req.body || {};
  const settings = {
    monthlyBudgetCents: cents(b.monthlyBudgetCents, 'Monthly budget'),
    categoryLimitsCents: Object.fromEntries(
      Object.entries(b.categoryLimitsCents || {})
        .filter(([k, v]) => category(k) && Number.isInteger(v) && v > 0)
    ),
  };
  // The client sends its own month, since the server runs on UTC and she doesn't.
  const fromMonth = MONTH.test(String(b.month)) ? b.month : new Date().toISOString().slice(0, 7);
  const before = getSettings();
  const changes = [];
  if (before.monthlyBudgetCents !== settings.monthlyBudgetCents) changes.push(`Budget ${usd(before.monthlyBudgetCents)} → ${usd(settings.monthlyBudgetCents)}`);
  for (const k of new Set([...Object.keys(before.categoryLimitsCents), ...Object.keys(settings.categoryLimitsCents)])) {
    const a = before.categoryLimitsCents[k], b2 = settings.categoryLimitsCents[k];
    if (a !== b2) changes.push(`${k} limit ${a ? usd(a) : 'none'} → ${b2 ? usd(b2) : 'none'}`);
  }
  const beforeLimits = JSON.stringify(before.categoryLimitsCents);
  const limits = JSON.stringify(settings.categoryLimitsCents);
  if (before.monthlyBudgetCents !== settings.monthlyBudgetCents || beforeLimits !== limits) {
    db.prepare("INSERT OR IGNORE INTO budget_history (month, budget_cents) VALUES ('0000-00', ?)").run(before.monthlyBudgetCents);
    db.prepare('UPDATE budget_history SET limits_json = ? WHERE limits_json IS NULL').run(beforeLimits);
    db.prepare(
      'INSERT INTO budget_history (month, budget_cents, limits_json) VALUES (?, ?, ?) ON CONFLICT(month) DO UPDATE SET budget_cents = excluded.budget_cents, limits_json = excluded.limits_json'
    ).run(fromMonth, settings.monthlyBudgetCents, limits);
  }
  db.prepare('INSERT INTO settings (id, json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json').run(JSON.stringify(settings));
  if (changes.length) audit(who(req), 'Changed budget', `${changes.join('; ')} (from ${fromMonth})`);
  res.json(settings);
});

app.get('/api/config', (_req, res) => res.json(getConfig()));

// Admin only. Each category and card may carry \`from\`, its old name, so a rename carries over to existing
// purchases and limits. Amounts, items, and dates are never touched.
app.put('/api/admin/config', (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Only the admin can change this' });
  const b = req.body || {};
  const RULES = { taxed: {}, none: { noTax: true }, groceries: { groceries: true }, clothing: { clothing: true } };
  const names = (list, label, max) => {
    if (!Array.isArray(list) || !list.length || list.length > max) throw new Bad(`Add between 1 and ${max} ${label}`);
    const seen = new Set();
    return list.map((x) => {
      const name = String(x?.name ?? '').trim();
      if (!name || name.length > 40) throw new Bad(`Each of the ${label} needs a name of up to 40 characters`);
      if (seen.has(name.toLowerCase())) throw new Bad(`"${name}" is listed twice`);
      seen.add(name.toLowerCase());
      return { name, from: typeof x.from === 'string' ? x.from : null };
    });
  };
  const cats = names(b.categories, 'categories', 40);
  const cards = names(b.cards, 'cards', 10);
  const rate = (v, label) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > 25) throw new Bad(`${label} tax must be between 0 and 25%`);
    return n;
  };
  const config = {
    categories: cats.map(({ name }, i) => {
      const rule = RULES[b.categories[i].rule];
      if (!rule) throw new Bad(`Pick a tax rule for ${name}`);
      return { id: name, ...rule };
    }),
    cards: cards.map((c) => c.name),
    taxRates: { nyc: rate(b.taxRates?.nyc, 'NYC'), tx: rate(b.taxRates?.tx, 'Texas') },
  };

  const before = getConfig();
  const renames = (list, old) => new Map(list.filter((x) => x.from && x.from !== x.name && old.includes(x.from)).map((x) => [x.from, x.name]));
  const catRenames = renames(cats, before.categories.map((c) => c.id));
  const cardRenames = renames(cards, before.cards);
  const remap = (obj) => Object.fromEntries(Object.entries(obj || {}).map(([k, v]) => [catRenames.get(k) ?? k, v]));
  // One UPDATE per column so swapping two names (A→B, B→A) works.
  const renameColumn = (column, map) => {
    if (!map.size) return;
    const pairs = [...map];
    db.prepare(
      `UPDATE purchases SET ${column} = CASE ${column} ${pairs.map(() => 'WHEN ? THEN ?').join(' ')} END WHERE ${column} IN (${pairs.map(() => '?').join(',')})`
    ).run(...pairs.flat(), ...pairs.map(([from]) => from));
  };

  db.exec('BEGIN');
  try {
    renameColumn('category', catRenames);
    renameColumn('card', cardRenames);
    if (catRenames.size) {
      const settings = getSettings();
      db.prepare('INSERT INTO settings (id, json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json').run(
        JSON.stringify({ ...settings, categoryLimitsCents: remap(settings.categoryLimitsCents) })
      );
      for (const row of db.prepare('SELECT month, limits_json FROM budget_history WHERE limits_json IS NOT NULL').all()) {
        db.prepare('UPDATE budget_history SET limits_json = ? WHERE month = ?').run(JSON.stringify(remap(JSON.parse(row.limits_json))), row.month);
      }
    }
    db.prepare('INSERT INTO config (id, json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json').run(JSON.stringify(config));
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  applyConfig(config);
  audit(who(req), 'Changed categories, cards, or tax', describeConfigChanges(before, config, catRenames, cardRenames) || 'No changes');
  res.json(config);
});

app.get('/api/month/:ym', (req, res) => {
  const ym = req.params.ym;
  if (!MONTH.test(ym)) throw new Bad('Month must be YYYY-MM');
  res.json({
    purchases: db.prepare("SELECT * FROM purchases WHERE substr(date, 1, 7) = ? ORDER BY date DESC, id DESC").all(ym),
    income: db.prepare("SELECT * FROM income WHERE substr(date, 1, 7) = ? ORDER BY date DESC, id DESC").all(ym),
    ...settingsFor(ym),
  });
});

// Totals for the 12 months ending at :ym, newest first.
app.get('/api/history/:ym', (req, res) => {
  const ym = req.params.ym;
  if (!MONTH.test(ym)) throw new Bad('Month must be YYYY-MM');
  const months = Array.from({ length: 12 }, (_, i) => {
    const d = new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7) - 1 - i, 1));
    return d.toISOString().slice(0, 7);
  });
  const spent = db.prepare('SELECT COALESCE(SUM(price_cents + tax_cents), 0) AS total, COUNT(*) AS n FROM purchases WHERE substr(date, 1, 7) = ?');
  const income = db.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS total FROM income WHERE substr(date, 1, 7) = ?');
  const budgetSpent = db.prepare('SELECT COALESCE(SUM(price_cents + tax_cents), 0) AS total FROM purchases WHERE substr(date, 1, 7) = ? AND NOT skip_budget');
  const byCategory = db.prepare(
    'SELECT category, SUM(price_cents + tax_cents) AS total FROM purchases WHERE substr(date, 1, 7) = ? AND NOT skip_budget GROUP BY category ORDER BY total DESC'
  );
  res.json(
    months.map((m) => {
      const s = spent.get(m);
      const { budgetCents, limitsCents } = settingsFor(m);
      return {
        month: m,
        spentCents: s.total,
        budgetSpentCents: budgetSpent.get(m).total,
        purchases: s.n,
        incomeCents: income.get(m).total,
        budgetCents,
        // Biggest first; overCents is how far past its limit that month, or 0.
        categories: byCategory.all(m).map((c) => ({
          category: c.category,
          spentCents: c.total,
          limitCents: limitsCents[c.category] ?? null,
          overCents: limitsCents[c.category] ? Math.max(0, c.total - limitsCents[c.category]) : 0,
        })),
      };
    })
  );
});

app.post('/api/purchases', (req, res) => {
  const b = req.body || {};
  const cat = oneOf(b.category, CATEGORIES.map((c) => c.id), 'category');
  const location = oneOf(b.location, LOCATIONS.map((l) => l.id), 'tax location');
  const priceCents = cents(b.priceCents, 'Price');
  const { taxCents } = computeTax(priceCents, cat, location, getConfig().taxRates);
  const row = db
    .prepare(
      `INSERT INTO purchases (date, item, category, card, location, price_cents, tax_cents, content, skip_budget)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`
    )
    .get(date(b.date), text(b.item, 'Item'), cat, oneOf(b.card, CARDS, 'card'), location, priceCents, taxCents, b.content ? 1 : 0, b.skipBudget ? 1 : 0);
  audit(who(req), 'Added purchase', describePurchase(row));
  res.status(201).json(row);
});

// Flip whether a past purchase counts toward the budget.
app.patch('/api/purchases/:id', (req, res) => {
  const row = db
    .prepare('UPDATE purchases SET skip_budget = ? WHERE id = ? RETURNING *')
    .get(req.body?.skipBudget ? 1 : 0, Number(req.params.id));
  if (!row) throw new Bad('Purchase not found');
  audit(who(req), row.skip_budget ? 'Took purchase out of budget' : 'Put purchase back in budget', describePurchase(row));
  res.json(row);
});

app.delete('/api/purchases/:id', (req, res) => {
  const row = db.prepare('DELETE FROM purchases WHERE id = ? RETURNING *').get(Number(req.params.id));
  if (row) audit(who(req), 'Deleted purchase', describePurchase(row));
  res.status(204).end();
});

app.post('/api/income', (req, res) => {
  const b = req.body || {};
  const row = db
    .prepare('INSERT INTO income (date, source, amount_cents) VALUES (?, ?, ?) RETURNING *')
    .get(date(b.date), text(b.source, 'Source'), cents(b.amountCents, 'Amount', { allowNegative: true }));
  audit(who(req), 'Added income', describeIncome(row));
  res.status(201).json(row);
});

app.delete('/api/income/:id', (req, res) => {
  const row = db.prepare('DELETE FROM income WHERE id = ? RETURNING *').get(Number(req.params.id));
  if (row) audit(who(req), 'Deleted income', describeIncome(row));
  res.status(204).end();
});

// Admin only: the audit log, newest first, 100 at a time. ?before=<id> pages back.
app.get('/api/admin/audit', (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Only the admin can see this' });
  const before = Number(req.query.before) || Number.MAX_SAFE_INTEGER;
  res.json(db.prepare('SELECT * FROM audit_log WHERE id < ? ORDER BY id DESC LIMIT 100').all(before));
});

function describeConfigChanges(before, after, catRenames, cardRenames) {
  const out = [];
  const RULE = { taxed: 'taxed', none: 'no sales tax', groceries: 'grocery', clothing: 'clothing' };
  const oldCats = new Map(before.categories.map((c) => [c.id, c]));
  const renamedTo = new Map([...catRenames].map(([a, b]) => [b, a]));
  for (const [a, b] of catRenames) out.push(`Renamed category ${a} → ${b}`);
  for (const c of after.categories) {
    const old = oldCats.get(renamedTo.get(c.id) ?? c.id);
    if (!old) out.push(`Added category ${c.id} (${RULE[taxRule(c)]})`);
    else if (taxRule(old) !== taxRule(c)) out.push(`${c.id} tax ${RULE[taxRule(old)]} → ${RULE[taxRule(c)]}`);
  }
  const kept = new Set(after.categories.map((c) => renamedTo.get(c.id) ?? c.id));
  for (const c of before.categories) if (!kept.has(c.id)) out.push(`Removed category ${c.id}`);
  const cardFrom = new Map([...cardRenames].map(([a, b]) => [b, a]));
  for (const [a, b] of cardRenames) out.push(`Renamed card ${a} → ${b}`);
  for (const c of after.cards) if (!before.cards.includes(cardFrom.get(c) ?? c)) out.push(`Added card ${c}`);
  const keptCards = new Set(after.cards.map((c) => cardFrom.get(c) ?? c));
  for (const c of before.cards) if (!keptCards.has(c)) out.push(`Removed card ${c}`);
  for (const [k, label] of [['nyc', 'NYC'], ['tx', 'Texas']]) {
    if (before.taxRates[k] !== after.taxRates[k]) out.push(`${label} tax ${before.taxRates[k]}% → ${after.taxRates[k]}%`);
  }
  return out.join('; ');
}

// --- year-end workbook for the CPA ---
app.get('/api/export/:year.xlsx', async (req, res) => {
  const year = req.params.year;
  if (!/^\d{4}$/.test(year)) throw new Bad('Bad year');
  const purchases = db.prepare("SELECT * FROM purchases WHERE substr(date, 1, 4) = ? ORDER BY date, id").all(year);
  const income = db.prepare("SELECT * FROM income WHERE substr(date, 1, 4) = ? ORDER BY date, id").all(year);
  const buf = await buildWorkbook(year, purchases, income);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="money-${year}.xlsx"`);
  res.send(buf);
});

const MONEY_FMT = '"$"#,##0.00;[Red]-"$"#,##0.00';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

async function buildWorkbook(year, purchases, income) {
  const wb = new ExcelJS.Workbook();
  const d = (c) => c / 100;
  const total = (p) => p.price_cents + p.tax_cents;
  const style = (ws, moneyCols) => {
    ws.getRow(1).font = { bold: true };
    ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFDE4EC' } };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    for (const c of moneyCols) ws.getColumn(c).numFmt = MONEY_FMT;
  };
  const totalsRow = (ws, label, fromCol, toCol) => {
    const last = ws.rowCount;
    const row = ws.addRow([label]);
    // Formulas carry cached results so previews that don't recalculate (iOS Quick Look) still show totals.
    for (let c = fromCol; c <= toCol; c++) {
      const col = ws.getColumn(c).letter;
      let result = 0;
      for (let r = 2; r <= last; r++) {
        const v = ws.getRow(r).getCell(c).value;
        result += typeof v === 'number' ? v : (v?.result ?? 0);
      }
      row.getCell(c).value = { formula: `SUM(${col}2:${col}${last})`, result: Math.round(result * 100) / 100 };
    }
    row.font = { bold: true };
  };

  // Summary by month
  const sum = wb.addWorksheet(`Summary ${year}`);
  sum.columns = [
    { header: 'Month', width: 10 },
    { header: 'Income', width: 14 },
    { header: 'Personal expenses', width: 18 },
    { header: 'Content expenses', width: 18 },
    { header: 'Total spent', width: 14 },
    { header: 'Sales tax paid', width: 15 },
    { header: 'Leftover', width: 14 },
  ];
  MONTHS.forEach((m, i) => {
    const ym = `${year}-${String(i + 1).padStart(2, '0')}`;
    const ps = purchases.filter((p) => p.date.startsWith(ym));
    const inc = income.filter((x) => x.date.startsWith(ym)).reduce((a, x) => a + x.amount_cents, 0);
    const personal = ps.filter((p) => !p.content).reduce((a, p) => a + total(p), 0);
    const content = ps.filter((p) => p.content).reduce((a, p) => a + total(p), 0);
    const r = sum.rowCount + 1;
    sum.addRow([
      m,
      d(inc),
      d(personal),
      d(content),
      { formula: `C${r}+D${r}`, result: d(personal + content) },
      d(ps.reduce((a, p) => a + p.tax_cents, 0)),
      { formula: `B${r}-E${r}`, result: d(inc - personal - content) },
    ]);
  });
  totalsRow(sum, 'Total', 2, 7);
  style(sum, [2, 3, 4, 5, 6, 7]);

  // Category x month
  const cat = wb.addWorksheet('By category');
  cat.columns = [{ header: 'Category', width: 22 }, { header: 'Type', width: 10 }, ...MONTHS.map((m) => ({ header: m, width: 11 })), { header: 'Year', width: 13 }];
  // Today's categories first, then any old ones the year's purchases still use.
  const catNames = [...new Set([...CATEGORIES.map((c) => c.id), ...purchases.map((p) => p.category)])];
  for (const name of catNames) {
    const ps = purchases.filter((p) => p.category === name);
    if (!ps.length) continue;
    const r = cat.rowCount + 1;
    cat.addRow([
      name,
      // Business is marked per purchase, so a category can hold both kinds.
      ps.every((p) => p.content) ? 'Content' : ps.some((p) => p.content) ? 'Mixed' : 'Personal',
      ...MONTHS.map((_, i) => d(ps.filter((p) => p.date.slice(5, 7) === String(i + 1).padStart(2, '0')).reduce((a, p) => a + total(p), 0))),
      { formula: `SUM(C${r}:N${r})`, result: d(ps.reduce((a, p) => a + total(p), 0)) },
    ]);
  }
  totalsRow(cat, 'Total', 3, 15);
  style(cat, Array.from({ length: 13 }, (_, i) => i + 3));

  const purchaseSheet = (name, rows) => {
    const ws = wb.addWorksheet(name);
    ws.columns = [
      { header: 'Date', width: 12 },
      { header: 'Item', width: 30 },
      { header: 'Category', width: 20 },
      { header: 'Type', width: 10 },
      { header: 'Card', width: 10 },
      { header: 'Tax location', width: 12 },
      { header: 'Price', width: 12 },
      { header: 'Sales tax', width: 11 },
      { header: 'Total', width: 12 },
    ];
    for (const p of rows) {
      ws.addRow([p.date, p.item, p.category, p.content ? 'Content' : 'Personal', p.card, LOCATIONS.find((l) => l.id === p.location)?.label ?? p.location, d(p.price_cents), d(p.tax_cents), d(total(p))]);
    }
    totalsRow(ws, 'Total', 7, 9);
    style(ws, [7, 8, 9]);
  };
  purchaseSheet('Content expenses', purchases.filter((p) => p.content));
  purchaseSheet('All purchases', purchases);

  const inc = wb.addWorksheet('Income');
  inc.columns = [{ header: 'Date', width: 12 }, { header: 'Source', width: 30 }, { header: 'Amount', width: 14 }];
  for (const x of income) inc.addRow([x.date, x.source, d(x.amount_cents)]);
  totalsRow(inc, 'Total', 3, 3);
  style(inc, [3]);

  return Buffer.from(await wb.xlsx.writeBuffer());
}

app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

app.use(
  express.static('public', {
    // Every file is checked with the server on each load, so a phone never mixes a new page with an old script.
    setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
  })
);

app.use((err, _req, res, _next) => {
  if (err instanceof Bad) return res.status(400).json({ error: err.message });
  console.error(err);
  res.status(500).json({ error: 'Something went wrong' });
});

app.listen(PORT, () => console.log(`monthly-money listening on :${PORT}`));
