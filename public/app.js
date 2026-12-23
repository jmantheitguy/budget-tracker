import { CARDS, CATEGORIES, LOCATIONS, applyConfig, category, computeTax, money, taxRule, toCents } from './shared.js';

const app = document.getElementById('app');
const tabs = document.getElementById('tabs');

const state = {
  tab: 'home',
  settings: null,
  viewMonth: null,
  months: {}, // 'YYYY-MM' -> { purchases, income }
  prefs: JSON.parse(localStorage.getItem('prefs') || '{"card":"Chase","location":"tx"}'),
};
// The admin account sees everything but can't change the budget; the server enforces this too.
const viewOnly = () => state.user?.role === 'admin';
const savePrefs = () => localStorage.setItem('prefs', JSON.stringify(state.prefs));

// ---------- helpers ----------
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const pad = (n) => String(n).padStart(2, '0');
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const thisMonth = () => today().slice(0, 7);
const daysInMonth = (ym) => new Date(+ym.slice(0, 4), +ym.slice(5, 7), 0).getDate();
const addMonths = (ym, n) => {
  const d = new Date(+ym.slice(0, 4), +ym.slice(5, 7) - 1 + n, 1);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
};
const monthLabel = (ym) => new Date(+ym.slice(0, 4), +ym.slice(5, 7) - 1, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
const dayLabel = (date) => new Date(date + 'T12:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
const total = (p) => p.price_cents + p.tax_cents;
const sum = (xs) => xs.reduce((a, b) => a + b, 0);

function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), 2200);
}

async function api(path, { method = 'GET', body, headers = {} } = {}) {
  if (method !== 'GET') state.history = null; // any change can move the monthly totals
  const res = await fetch('/api' + path, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && !path.startsWith('/auth/')) {
    renderLogin();
    throw new Error('Signed out');
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(res.status === 429 ? 'Too many attempts. Try again in a few minutes.' : err.error || err.message || 'Something went wrong');
  }
  return res.status === 204 ? null : res.json();
}

async function loadMonth(ym) {
  state.months[ym] = await api('/month/' + ym);
  return state.months[ym];
}

function summary(ym) {
  const { purchases = [], income = [] } = state.months[ym] || {};
  const spent = sum(purchases.map(total));
  const budget = state.months[ym]?.budgetCents ?? state.settings.monthlyBudgetCents;
  const isCurrent = ym === thisMonth();
  const daysLeft = isCurrent ? daysInMonth(ym) - new Date().getDate() + 1 : 0;
  // Purchases marked skip_budget are still money out but don't use up the budget or limits.
  const counted = purchases.filter((p) => !p.skip_budget);
  const budgetSpent = sum(counted.map(total));
  const byCat = {};
  const byCard = {};
  for (const p of counted) byCat[p.category] = (byCat[p.category] || 0) + total(p);
  for (const p of purchases) byCard[p.card] = (byCard[p.card] || 0) + total(p);
  const incomeTotal = sum(income.map((x) => x.amount_cents));
  return {
    purchases,
    income,
    spent,
    budgetSpent,
    skipped: spent - budgetSpent,
    budget,
    left: budget - budgetSpent,
    daysLeft,
    byCat,
    byCard,
    content: sum(purchases.filter((p) => p.content).map(total)),
    incomeTotal,
    leftover: incomeTotal - spent,
  };
}

function verdict(totalCents, categoryId) {
  const s = summary(thisMonth());
  const after = s.left - totalCents;
  const limit = state.settings.categoryLimitsCents[categoryId];
  const catAfter = (s.byCat[categoryId] || 0) + totalCents;
  const leftoverAfter = s.leftover - totalCents;
  const base = { after, leftoverAfter, s };
  if (after < 0) return { ...base, tone: 'bad', title: 'Over budget', line: `This would put you ${money(-after)} over this month's budget.` };
  if (leftoverAfter < 0)
    return { ...base, tone: 'bad', title: "More than you've brought in", line: `You've logged ${money(s.incomeTotal)} in this month. This would put you ${money(-leftoverAfter)} past it.` };
  if (limit && catAfter > limit)
    return { ...base, tone: 'meh', title: 'Over category limit', line: `This fits the budget but puts ${categoryId} ${money(catAfter - limit)} over its ${money(limit)} limit.` };
  if (totalCents > s.left * 0.25)
    return { ...base, tone: 'meh', title: 'Large purchase', line: `This is ${Math.round((totalCents / s.left) * 100)}% of what's left in your budget this month.` };
  return { ...base, tone: 'good', title: 'Within budget', line: `You would have ${money(after)} left in your budget and ${money(leftoverAfter)} left over.` };
}

// ---------- shared pieces ----------
const chips = (name, options, selected, cls = '') =>
  `<div class="chips ${cls}" data-name="${name}" role="radiogroup">${options
    .map((o) => `<button type="button" role="radio" aria-checked="${o.value === selected}" class="${o.value === selected ? 'on' : ''}" data-value="${esc(o.value)}">${o.label}</button>`)
    .join('')}</div>`;

const chipValue = (form, name) => form.querySelector(`.chips[data-name="${name}"] .on`)?.dataset.value;

const categoryChips = (selected) =>
  chips('category', CATEGORIES.map((c) => ({ value: c.id, label: esc(c.id) })), selected, 'wrap');

function purchaseFields(kind) {
  return `
    <label class="field"><span>Item</span>
      <input name="item" autocomplete="off" maxlength="120" placeholder="e.g. Coffee" required /></label>
    <label class="field money-field"><span>Price <small>(before tax)</small></span>
      <div class="money-input"><b>$</b><input name="price" inputmode="decimal" autocomplete="off" placeholder="0.00" required /></div></label>
    <div class="field"><span>Category</span>${categoryChips(null)}</div>
    <div class="field"><span>Sales tax</span>${chips('location', LOCATIONS.map((l) => ({ value: l.id, label: esc(l.label) })), state.prefs.location)}
      <p class="taxline" data-taxline></p></div>`;
}

const cardAndContent = (kind) => `
  <div class="field"><span>Card</span>${chips('card', CARDS.map((c) => ({ value: c, label: esc(c) })), CARDS.includes(state.prefs.card) ? state.prefs.card : CARDS[0])}</div>
  <label class="toggle"><input type="checkbox" name="content" /> <span>Content expense <small>(business, for the CPA)</small></span></label>
  <label class="toggle"><input type="checkbox" name="skipBudget" /> <span>Don't count toward budget <small>(still money out)</small></span></label>
  ${kind === 'add' ? `<label class="field inline"><span>Date</span><input type="date" name="date" value="${today()}" max="${today()}" /></label>` : ''}`;

function readPurchase(form) {
  const priceCents = toCents(form.price.value);
  const categoryId = chipValue(form, 'category');
  const location = chipValue(form, 'location');
  const tax = categoryId && priceCents > 0 ? computeTax(priceCents, categoryId, location, state.config.taxRates) : null;
  return {
    item: form.item.value.trim(),
    priceCents,
    category: categoryId,
    location,
    card: chipValue(form, 'card'),
    content: form.content?.checked,
    skipBudget: form.skipBudget?.checked,
    date: form.date?.value || today(),
    tax,
    totalCents: tax ? priceCents + tax.taxCents : NaN,
  };
}

function updateTaxLine(form) {
  const p = readPurchase(form);
  const el = form.querySelector('[data-taxline]');
  if (!p.tax) el.innerHTML = p.location === 'none' ? 'Enter the total you paid.' : '&nbsp;';
  else if (p.tax.taxCents) el.innerHTML = `+ ${money(p.tax.taxCents)} tax (${p.tax.rate}%) → <b>${money(p.totalCents)}</b>`;
  else el.innerHTML = p.tax.note ? `${esc(p.tax.note)} → <b>${money(p.totalCents)}</b>` : `<b>${money(p.totalCents)}</b>`;
  if (form.dataset.form === 'check') renderVerdict(form, p);
}

async function savePurchase(form) {
  const p = readPurchase(form);
  if (!p.item) return toast('Enter an item.');
  if (!(p.priceCents > 0)) return toast('Enter a price.');
  if (!p.category) return toast('Choose a category.');
  if (!p.card) return toast('Choose a card.');
  const btn = form.querySelector('button[type=submit]');
  btn.disabled = true;
  try {
    const row = await api('/purchases', { method: 'POST', body: p });
    state.prefs.card = p.card;
    state.prefs.location = p.location;
    savePrefs();
    const ym = row.date.slice(0, 7);
    if (state.months[ym]) state.months[ym].purchases.unshift(row);
    state.months[ym]?.purchases.sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
    toast(`Saved ${money(total(row))}`);
    state.tab = 'home';
    render();
  } catch (e) {
    toast(e.message);
    btn.disabled = false;
  }
}

// The Overview's one-line add: she types what she paid, so no tax is added on top.
async function saveQuick(form) {
  const body = {
    item: form.item.value.trim(),
    priceCents: toCents(form.amount.value),
    category: form.category.value,
    card: form.card.value,
    location: 'none',
    content: form.dataset.content === '1',
    date: today(),
  };
  if (!body.item) return toast('Enter an item.');
  if (!(body.priceCents > 0)) return toast('Enter an amount.');
  if (!body.category) return toast('Choose a category.');
  const btn = form.querySelector('button[type=submit]');
  btn.disabled = true;
  try {
    const row = await api('/purchases', { method: 'POST', body });
    state.prefs.card = body.card;
    savePrefs();
    state.months[thisMonth()]?.purchases.unshift(row);
    toast(`Saved ${money(total(row))}`);
    render();
  } catch (e) {
    toast(e.message);
    btn.disabled = false;
  }
}

const purchaseRow = (p) => `
  <li class="row">
    <span class="grow"><b>${esc(p.item)}</b><small>${esc(p.category)} · ${esc(p.card)}${p.tax_cents ? ` · incl. ${money(p.tax_cents)} tax` : ''}${p.content ? ' · Content' : ''}${p.skip_budget ? ' · Not in budget' : ''}</small>
      ${viewOnly() ? '' : `<button class="link" data-skip-budget="${p.id}">${p.skip_budget ? 'Count toward budget' : "Don't count toward budget"}</button>`}</span>
    <span class="amt ${p.skip_budget ? 'muted' : ''}">${money(total(p))}</span>
    ${viewOnly() ? '' : `<button class="x" data-del-purchase="${p.id}" aria-label="Delete ${esc(p.item)}">×</button>`}
  </li>`;

// Money in for a month: each income source, plus a form to add one.
// Folded shut on the overview so the purchase form stays near the top.
function incomeCard(s, ym, open) {
  return `
    <details class="card fold" ${open ? 'open' : ''}>
      <summary><h2>Money in</h2><span class="amt">${money(s.incomeTotal)}</span></summary>
      ${s.income.length ? `<ul class="list">${s.income.map((x) => `
        <li class="row"><span class="grow"><b>${esc(x.source)}</b><small>${dayLabel(x.date)}</small></span><span class="amt ${x.amount_cents < 0 ? 'neg' : ''}">${money(x.amount_cents)}</span>${viewOnly() ? '' : `<button class="x" data-del-income="${x.id}" aria-label="Delete ${esc(x.source)}">×</button>`}</li>`).join('')}</ul>` : '<p class="empty">No income logged this month.</p>'}
      ${viewOnly() ? '' : `
      <form data-form="income" data-month="${ym}" class="income-form">
        <input name="source" placeholder="Source, e.g. Twitch" maxlength="120" autocomplete="off" />
        <div class="money-input"><b>$</b><input name="amount" inputmode="decimal" placeholder="0.00" autocomplete="off" /></div>
        <button type="submit" class="primary small">Add</button>
      </form>
      <p class="hint">Enter savings, such as a Roth contribution, as a negative amount.</p>`}
    </details>`;
}

// ---------- screens ----------
function renderHome() {
  const s = summary(thisMonth());
  const personal = s.purchases.filter((p) => !p.content);
  const business = s.purchases.filter((p) => p.content);
  const usedPct = s.budget > 0 ? Math.min(100, Math.max(0, (s.budgetSpent / s.budget) * 100)) : 100;
  return `
    <header class="top"><h1>${esc(monthLabel(thisMonth()))}</h1></header>
    <section class="totals">
      <div class="tile t-in"><small>Total income</small><b>${money(s.incomeTotal)}</b></div>
      <div class="tile t-out"><small>Total expenses</small><b>${money(s.spent)}</b></div>
      <div class="tile t-left ${s.leftover < 0 ? 'over' : ''}"><small>Leftover</small><b>${money(s.leftover)}</b></div>
    </section>
    <p class="status ${s.leftover < 0 ? 'over' : ''}">${s.leftover >= 0 ? "yay you're in the green ✿" : `oops, overspent by ${money(-s.leftover)} this month, it's ok tho ♡`}</p>
    <div class="budgetline">
      <span>Budget: ${money(s.budgetSpent)} of ${money(s.budget)} used${s.skipped ? ` <small>(${money(s.skipped)} not counted)</small>` : ''}</span>
      <b class="${s.left < 0 ? 'neg' : ''}">${s.left >= 0 ? `${money(s.left)} left` : `${money(-s.left)} over`}</b>
      <span class="bar"><i class="${s.left < 0 ? 'over' : ''}" style="width:${usedPct}%"></i></span>
    </div>
    ${viewOnly() ? '<p class="banner">View only. You can see the budget but not change it.</p>' : ''}
    <div class="sheet">
      ${expenseSection('Personal expenses', 'personal', personal, false)}
      ${expenseSection('Content expenses', 'content', business, true)}
      ${incomeSection(s)}
    </div>`;
}

// One column of her spreadsheet: item and amount, a total, and a one-line add row.
function expenseSection(title, cls, rows, isContent) {
  return `
    <section class="sec ${cls}">
      <h2>${title}</h2>
      <ul class="srows">${rows.map(sheetPurchaseRow).join('') || '<li class="empty">Nothing yet</li>'}</ul>
      <p class="stotal"><span>Total ✿</span><b>${money(sum(rows.map(total)))}</b></p>
      ${viewOnly() ? '' : `
      <form class="quick" data-form="quick" data-content="${isContent ? 1 : 0}">
        <input name="item" placeholder="Item" maxlength="120" autocomplete="off" aria-label="Item" />
        <div class="money-input"><b>$</b><input name="amount" inputmode="decimal" placeholder="0.00" autocomplete="off" aria-label="Amount" /></div>
        <select name="category" aria-label="Category"><option value="">Category</option>${CATEGORIES.map((c) => `<option>${esc(c.id)}</option>`).join('')}</select>
        <select name="card" aria-label="Card">${CARDS.map((c) => `<option ${c === state.prefs.card ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select>
        <button type="submit" class="primary">Add</button>
      </form>`}
    </section>`;
}

function incomeSection(s) {
  return `
    <section class="sec income">
      <h2>Income</h2>
      <ul class="srows">${s.income.map((x) => sheetRow(esc(x.source), dayLabel(x.date), x.amount_cents, `<button class="ghost small danger" data-del-income="${x.id}">Delete</button>`)).join('') || '<li class="empty">Nothing yet</li>'}</ul>
      <p class="stotal"><span>Total ✿</span><b>${money(s.incomeTotal)}</b></p>
      ${viewOnly() ? '' : `
      <form class="quick income-quick" data-form="income" data-month="${thisMonth()}">
        <input name="source" placeholder="Source, e.g. Twitch" maxlength="120" autocomplete="off" aria-label="Source" />
        <div class="money-input"><b>$</b><input name="amount" inputmode="decimal" placeholder="0.00" autocomplete="off" aria-label="Amount" /></div>
        <button type="submit" class="primary">Add</button>
      </form>
      <p class="hint">Savings, like a Roth contribution, go in as a negative amount.</p>`}
    </section>`;
}

// A sheet row: name and amount. Tapping it shows the details and actions.
const sheetRow = (name, detail, cents, actions, muted = false) => `
  <li><details class="srow"><summary><span class="sname">${name}</span><span class="samt ${muted ? 'muted' : ''} ${cents < 0 ? 'neg' : ''}">${money(cents)}</span></summary>
    <div class="sdetail"><small>${detail}</small>${viewOnly() ? '' : `<span class="sactions">${actions}</span>`}</div></details></li>`;
const sheetPurchaseRow = (p) => sheetRow(
  esc(p.item),
  `${esc(p.category)} · ${esc(p.card)} · ${dayLabel(p.date)}${p.tax_cents ? ` · incl. ${money(p.tax_cents)} tax` : ''}${p.skip_budget ? ' · not in budget' : ''}`,
  total(p),
  `<button class="ghost small" data-skip-budget="${p.id}">${p.skip_budget ? 'Count toward budget' : "Don't count toward budget"}</button><button class="ghost small danger" data-del-purchase="${p.id}">Delete</button>`,
  !!p.skip_budget
);

function renderCheck() {
  return `
    <header class="top"><h1>Check a purchase</h1><p class="lede">See how a purchase fits your money in and your budget, including tax.</p></header>
    <form class="card" data-form="check">
      ${purchaseFields('check')}
      <div data-verdict></div>
      <div data-buy hidden>
        ${cardAndContent('check')}
        <div class="two">
          <button type="button" class="ghost" data-skip>Skip it</button>
          <button type="submit" class="primary">Bought it</button>
        </div>
      </div>
    </form>`;
}

function renderVerdict(form, p) {
  const box = form.querySelector('[data-verdict]');
  const buy = form.querySelector('[data-buy]');
  if (!p.tax) {
    box.innerHTML = '<p class="hint">Enter a price and choose a category to see how it fits.</p>';
    buy.hidden = true;
    return;
  }
  const v = verdict(p.totalCents, p.category);
  const perDay = v.s.daysLeft ? Math.max(0, v.after) / v.s.daysLeft : 0;
  box.innerHTML = `
    <div class="verdict ${v.tone}">
      <p class="vtitle">${v.title}</p>
      <p>${esc(v.line)}</p>
      <dl>
        <dt>Price</dt><dd>${money(p.priceCents)}</dd>
        <dt>Sales tax</dt><dd>${money(p.tax.taxCents)}</dd>
        <dt>Total</dt><dd><b>${money(p.totalCents)}</b></dd>
        <dt>Budget left after</dt><dd><b>${money(v.after)}</b></dd>
        <dt>Left over after</dt><dd><b class="${v.leftoverAfter < 0 ? 'neg' : ''}">${money(v.leftoverAfter)}</b></dd>
        ${v.s.daysLeft ? `<dt>Per day after</dt><dd>${money(Math.floor(perDay))} × ${v.s.daysLeft} days</dd>` : ''}
      </dl>
    </div>`;
  buy.hidden = false;
}

// Whole dollars keep the history rows on one line; the month view has the exact amounts.
const dollars = (c) => '$' + Math.round(c / 100).toLocaleString('en-US');

const catLabel = (id) => esc(id);

// The month's three biggest categories, plus any other one that went past its limit.
function topCategories(m) {
  const shown = m.categories.filter((c, i) => i < 3 || c.overCents > 0);
  if (!shown.length) return '';
  return `<span class="hcats">${shown.map((c) => `
    <span class="hcat ${c.overCents ? 'over' : ''}">${catLabel(c.category)} ${dollars(c.spentCents)}${c.overCents ? ` <b>${dollars(c.overCents)} over</b>` : ''}</span>`).join('')}</span>`;
}

// One line on where the money goes: the category most often over its limit, else the biggest one overall.
function historyTakeaway(months) {
  const over = {};
  const totals = {};
  for (const m of months) {
    for (const c of m.categories) {
      totals[c.category] = (totals[c.category] || 0) + c.spentCents;
      if (c.overCents) over[c.category] = (over[c.category] || 0) + 1;
    }
  }
  const [worst, count] = Object.entries(over).sort((a, b) => b[1] - a[1] || totals[b[0]] - totals[a[0]])[0] ?? [];
  if (worst) {
    return `<p class="takeaway over">Most often over its limit: <b>${catLabel(worst)}</b>, ${count} of ${months.length} month${months.length === 1 ? '' : 's'}</p>`;
  }
  const [biggest, total] = Object.entries(totals).sort((a, b) => b[1] - a[1])[0] ?? [];
  if (!biggest) return '';
  return `<p class="takeaway">Biggest category: <b>${catLabel(biggest)}</b>, ${dollars(total)} in these months${Object.keys(state.settings.categoryLimitsCents).length ? '' : '. Set category limits in Settings to track overspending.'}</p>`;
}

// The last 12 months at a glance; tapping one opens it.
function historyCard(viewing) {
  if (!state.history) {
    state.history = 'loading';
    api('/history/' + thisMonth()).then((h) => {
      state.history = h;
      if (state.tab === 'month') render();
    }, (e) => {
      state.history = null;
      toast(e.message);
    });
  }
  if (!Array.isArray(state.history)) return '<section class="card"><h2>History</h2><p class="hint">Loading…</p></section>';
  const first = state.history.findLastIndex((m) => m.purchases || m.incomeCents);
  const months = first < 0 ? state.history.slice(0, 1) : state.history.slice(0, first + 1);
  return `
    <section class="card">
      <h2>History <small>(last ${months.length} month${months.length === 1 ? '' : 's'})</small></h2>
      ${historyTakeaway(months)}
      <ul class="history">${months.map((m) => {
        const budgetSpent = m.budgetSpentCents ?? m.spentCents;
        const left = m.budgetCents - budgetSpent;
        const net = m.incomeCents - m.spentCents;
        const pct = m.budgetCents > 0 ? Math.min(100, (budgetSpent / m.budgetCents) * 100) : 100;
        const name = new Date(+m.month.slice(0, 4), +m.month.slice(5, 7) - 1, 1).toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
        return `
        <li><button class="hrow ${m.month === viewing ? 'on' : ''}" data-goto-month="${m.month}">
          <span class="hname">${esc(name)}</span>
          <span class="hmid"><span class="hamts">In ${dollars(m.incomeCents)} · Out ${dollars(m.spentCents)} <small>${budgetSpent !== m.spentCents ? `(${dollars(budgetSpent)} in budget) ` : ''}of ${dollars(m.budgetCents)}</small></span><span class="bar"><i class="${left < 0 ? 'over' : ''}" style="width:${pct}%"></i></span></span>
          <span class="hleft ${net < 0 ? 'neg' : 'pos'}">${dollars(Math.abs(net))}<small>${net < 0 ? 'short' : 'left over'}</small></span>
          ${topCategories(m)}
        </button></li>`;
      }).join('')}</ul>
    </section>`;
}

function renderMonth() {
  const ym = state.viewMonth;
  const data = state.months[ym];
  if (!data) {
    loadMonth(ym).then(render, (e) => toast(e.message));
    return `<header class="top"><h1>${esc(monthLabel(ym))}</h1></header><p class="loading">Loading…</p>`;
  }
  const s = summary(ym);
  const limits = data.limitsCents ?? state.settings.categoryLimitsCents;
  const cats = CATEGORIES.filter((c) => s.byCat[c.id] || limits[c.id]);
  const byDay = {};
  for (const p of s.purchases) (byDay[p.date] ||= []).push(p);
  return `
    <header class="top month-nav">
      <button class="ghost round" data-month="-1" aria-label="Previous month">‹</button>
      <h1>${esc(monthLabel(ym))}</h1>
      <button class="ghost round" data-month="1" aria-label="Next month" ${ym >= thisMonth() ? 'disabled' : ''}>›</button>
    </header>
    <section class="card stats">
      <div><small>Money in</small><b>${money(s.incomeTotal)}</b></div>
      <div><small>Money out</small><b>${money(s.spent)}</b></div>
      <div><small>Left over</small><b class="${s.leftover < 0 ? 'neg' : 'pos'}">${money(s.leftover)}</b></div>
      <p class="sub">Budget ${money(s.budget)} · ${s.left >= 0 ? `${money(s.left)} under` : `${money(-s.left)} over`} · Personal ${money(s.spent - s.content)} · Content ${money(s.content)}</p>
    </section>
    ${historyCard(ym)}
    <section class="card">
      <h2>By category</h2>
      ${cats.length ? `<ul class="bars">${cats.map((c) => {
        const spent = s.byCat[c.id] || 0;
        const lim = limits[c.id];
        const w = lim ? Math.min(100, (spent / lim) * 100) : Math.min(100, (spent / Math.max(1, s.spent)) * 100);
        return `<li><span>${esc(c.id)}</span><span class="amt ${lim && spent > lim ? 'neg' : ''}">${money(spent)}${lim ? ` <small>/ ${money(lim)}</small>` : ''}</span><div class="bar"><i class="${lim && spent > lim ? 'over' : ''}" style="width:${w}%"></i></div></li>`;
      }).join('')}</ul>` : '<p class="empty">No spending yet.</p>'}
      <p class="sub cards">${CARDS.map((c) => `${c} ${money(s.byCard[c] || 0)}`).join(' · ')}</p>
    </section>
    ${incomeCard(s, ym, true)}
    <section class="card">
      <h2>Purchases</h2>
      ${Object.keys(byDay).length ? Object.entries(byDay).map(([day, ps]) => `<h3>${dayLabel(day)}</h3><ul class="list">${ps.map(purchaseRow).join('')}</ul>`).join('') : '<p class="empty">No purchases.</p>'}
    </section>`;
}

const RULE_LABELS = { taxed: 'Taxed', none: 'No sales tax', groceries: 'Grocery (tax-free)', clothing: 'Clothing (NYC under $110 tax-free)' };
const categoryRow = (c = { id: '' }) => `
  <div class="cfg-row" data-cat data-from="${esc(c.id)}">
    <input name="catName" value="${esc(c.id)}" placeholder="Category name" maxlength="40" aria-label="Category name" />
    <select name="catRule" aria-label="Sales tax rule">${Object.entries(RULE_LABELS).map(([v, l]) => `<option value="${v}" ${taxRule(c) === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
    <button type="button" class="x" data-remove-row aria-label="Remove category">×</button>
  </div>`;
const cardRow = (name = '') => `
  <div class="cfg-row cfg-card" data-card data-from="${esc(name)}">
    <input name="cardName" value="${esc(name)}" placeholder="Card name" maxlength="40" aria-label="Card name" />
    <button type="button" class="x" data-remove-row aria-label="Remove card">×</button>
  </div>`;

// Admin only: categories, cards, and tax rates. Her purchases stay read-only.
function configEditor() {
  const cfg = state.config;
  return `
    <form class="card" data-form="config">
      <h2>Categories, cards, and sales tax</h2>
      <p class="hint">Renaming a category or card also renames it on past purchases. Removing one keeps past purchases as they are.</p>
      <h3>Categories</h3>
      <div data-cat-list>${cfg.categories.map((c) => categoryRow(c)).join('')}</div>
      <button type="button" class="ghost add-row" data-add-cat>Add category</button>
      <h3>Cards</h3>
      <div data-card-list>${cfg.cards.map((c) => cardRow(c)).join('')}</div>
      <button type="button" class="ghost add-row" data-add-card>Add card</button>
      <h3>Sales tax</h3>
      <div class="two">
        <label class="field"><span>NYC %</span><input name="nyc" inputmode="decimal" value="${cfg.taxRates.nyc}" /></label>
        <label class="field"><span>Texas %</span><input name="tx" inputmode="decimal" value="${cfg.taxRates.tx}" /></label>
      </div>
      <button type="submit" class="primary">Save</button>
    </form>`;
}

function renderSettings() {
  const st = state.settings;
  const year = new Date().getFullYear();
  return `
    <header class="top"><h1>Settings</h1></header>
${viewOnly() ? `
    <section class="card">
      <h2>Budget <small>(view only)</small></h2>
      <dl class="readonly">
        <dt>Monthly budget</dt><dd>${money(st.monthlyBudgetCents)}</dd>
        ${CATEGORIES.filter((c) => st.categoryLimitsCents[c.id]).map((c) => `<dt>${esc(c.id)} limit</dt><dd>${money(st.categoryLimitsCents[c.id])}</dd>`).join('')}
      </dl>
    </section>
    ${configEditor()}
    <section class="card">
      <h2>People</h2>
      <ul class="list" data-people><li class="hint">Loading…</li></ul>
      <form data-form="create-user" class="people-form">
        <h3>Add an account</h3>
        <label class="field"><span>Username</span><input name="newUsername" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" minlength="3" maxlength="30" required /></label>
        <label class="field"><span>Temporary password <small>(10+ characters; they can change it)</small></span><input name="tempPassword" type="text" autocomplete="off" minlength="10" required /></label>
        <button type="submit" class="primary">Add account</button>
      </form>
    </section>
    <section class="card">
      <h2>Activity <small>(every change and sign-in)</small></h2>
      <ul class="list" data-audit><li class="hint">Loading…</li></ul>
      <button class="ghost small" data-audit-more hidden>Show older</button>
    </section>` : `
    <form class="card" data-form="settings">
      <label class="field"><span>Monthly budget</span><div class="money-input"><b>$</b><input name="budget" inputmode="decimal" value="${(st.monthlyBudgetCents / 100).toFixed(2)}" /></div></label>
      <p class="hint taxes">Sales tax: NYC ${state.config.taxRates.nyc}% · Texas ${state.config.taxRates.tx}%</p>
      <h2>Category limits <small>(optional, per month)</small></h2>
      <div class="limits">${CATEGORIES.map((c) => `
        <label><span>${esc(c.id)}</span><div class="money-input"><b>$</b><input name="limit:${esc(c.id)}" inputmode="decimal" placeholder="—" value="${st.categoryLimitsCents[c.id] ? (st.categoryLimitsCents[c.id] / 100).toFixed(2) : ''}" /></div></label>`).join('')}
      </div>
      <button type="submit" class="primary">Save settings</button>
    </form>`}
    <section class="card">
      <h2>Export for CPA</h2>
      <p class="hint">An Excel file with a monthly summary, spending by category, content (business) expenses, every purchase, and income.</p>
      <div class="two">
        <a class="button ghost" href="/api/export/${year - 1}.xlsx" download>${year - 1} (Excel)</a>
        <a class="button primary" href="/api/export/${year}.xlsx" download>${year} (Excel)</a>
      </div>
    </section>
    <form class="card" data-form="password">
      <h2>Account</h2>
      <p class="hint signed-in">Signed in as <b>${esc(state.user?.username ?? '')}</b></p>
      <input type="text" name="username" autocomplete="username" value="${esc(state.user?.username ?? '')}" hidden />
      <label class="field"><span>Current password</span><input name="currentPassword" type="password" autocomplete="current-password" required /></label>
      <label class="field"><span>New password <small>(10+ characters)</small></span><input name="newPassword" type="password" autocomplete="new-password" minlength="10" required /></label>
      <button type="submit" class="primary">Change password</button>
      <p class="hint">Changing your password signs out your other devices.</p>
    </form>
    <section class="card"><button class="ghost" data-sign-out-others>Sign out other devices</button></section>
    <section class="card"><button class="ghost" data-logout>Sign out</button></section>`;
}

function renderLogin(error = '') {
  tabs.hidden = true;
  app.innerHTML = `
    <section class="card login">
      <h1>Sign in</h1>
      <form data-form="signin">
        <label class="field"><span>Username</span><input name="username" autocomplete="username" autocapitalize="off" autocorrect="off" spellcheck="false" minlength="3" maxlength="30" required /></label>
        <label class="field"><span>Password</span><input name="password" type="password" autocomplete="current-password" required /></label>
        <button type="submit" class="primary">Sign in</button>
      </form>
      ${error ? `<p class="error">${esc(error)}</p>` : ''}
    </section>`;
}

function render() {
  tabs.hidden = false;
  tabs.querySelector('[data-tab=check]').hidden = viewOnly();
  for (const b of tabs.querySelectorAll('button')) b.classList.toggle('on', b.dataset.tab === state.tab);
  app.innerHTML = { home: renderHome, check: renderCheck, month: renderMonth, settings: renderSettings }[state.tab]();
  for (const f of app.querySelectorAll('[data-form=add],[data-form=check]')) updateTaxLine(f);
  if (state.tab === 'settings' && viewOnly()) {
    loadPeople();
    loadAudit();
  }
}

async function loadPeople() {
  const list = app.querySelector('[data-people]');
  try {
    const { users } = await api('/auth/admin/list-users?limit=50&sortBy=createdAt');
    list.innerHTML = users.map((u) => `
      <li class="row person">
        <span class="grow"><b>${esc(u.username ?? u.name)}${u.role === 'admin' ? ' <small class="pill">Admin</small>' : ''}</b>
          <small>Joined ${dayLabel(u.createdAt.slice(0, 10))}</small></span>
        ${u.role === 'admin' ? '' : `
        <span class="person-actions">
          <button class="ghost small" data-reset-user="${esc(u.id)}" data-name="${esc(u.username)}">Reset password</button>
          <button class="ghost small" data-signout-user="${esc(u.id)}" data-name="${esc(u.username)}">Sign out</button>
          <button class="ghost small danger" data-remove-user="${esc(u.id)}" data-name="${esc(u.username)}">Remove</button>
        </span>`}
      </li>`).join('');
  } catch (e) {
    list.innerHTML = `<li class="hint">${esc(e.message)}</li>`;
  }
}

// The admin's audit log. `before` pages back from the oldest entry shown.
async function loadAudit(before) {
  const list = app.querySelector('[data-audit]');
  const more = app.querySelector('[data-audit-more]');
  try {
    const rows = await api('/admin/audit' + (before ? `?before=${before}` : ''));
    const html = rows.map((r) => {
      const t = new Date(r.at);
      const when = t.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
      return `
      <li class="row audit ${r.action === 'Failed sign-in' ? 'warn' : ''}">
        <span class="grow"><b>${esc(r.action)}</b><small>${esc(r.username ?? 'unknown')} · ${esc(when)}</small>${r.details ? `<span class="detail">${esc(r.details)}</span>` : ''}</span>
      </li>`;
    }).join('');
    if (before) list.insertAdjacentHTML('beforeend', html);
    else list.innerHTML = html || '<li class="hint">Nothing yet.</li>';
    more.hidden = rows.length < 100;
    more.dataset.auditMore = rows.at(-1)?.id ?? '';
  } catch (e) {
    list.innerHTML = `<li class="hint">${esc(e.message)}</li>`;
  }
}

// ---------- events ----------
tabs.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tab]');
  if (!b) return;
  state.tab = b.dataset.tab;
  if (state.tab === 'month') state.viewMonth = thisMonth();
  render();
  scrollTo(0, 0);
});

app.addEventListener('click', async (e) => {
  const chip = e.target.closest('.chips button');
  if (chip) {
    const group = chip.parentElement;
    for (const b of group.children) {
      b.classList.toggle('on', b === chip);
      b.setAttribute('aria-checked', b === chip);
    }
    const form = chip.closest('form');
    if (form.dataset.form === 'add' || form.dataset.form === 'check') updateTaxLine(form);
    return;
  }
  const t = e.target.closest('button, a');
  if (!t) return;
  if (t.dataset.resetUser) {
    const pw = prompt(`New password for ${t.dataset.name} (10+ characters). This also signs them out everywhere.`);
    if (!pw) return;
    try {
      await api('/auth/admin/set-user-password', { method: 'POST', body: { userId: t.dataset.resetUser, newPassword: pw } });
      await api('/auth/admin/revoke-user-sessions', { method: 'POST', body: { userId: t.dataset.resetUser } });
      toast(`Password reset for ${t.dataset.name}`);
    } catch (err) {
      toast(err.message);
    }
  } else if (t.dataset.signoutUser) {
    try {
      await api('/auth/admin/revoke-user-sessions', { method: 'POST', body: { userId: t.dataset.signoutUser } });
      toast(`${t.dataset.name} was signed out everywhere`);
    } catch (err) {
      toast(err.message);
    }
  } else if (t.dataset.removeUser) {
    if (!confirm(`Remove ${t.dataset.name}'s account? The budget data stays.`)) return;
    try {
      await api('/auth/admin/remove-user', { method: 'POST', body: { userId: t.dataset.removeUser } });
      loadPeople();
    } catch (err) {
      toast(err.message);
    }
  } else if (t.dataset.addCat !== undefined) {
    app.querySelector('[data-cat-list]').insertAdjacentHTML('beforeend', categoryRow());
    app.querySelector('[data-cat-list] .cfg-row:last-child input').focus();
  } else if (t.dataset.addCard !== undefined) {
    app.querySelector('[data-card-list]').insertAdjacentHTML('beforeend', cardRow());
    app.querySelector('[data-card-list] .cfg-row:last-child input').focus();
  } else if (t.dataset.removeRow !== undefined) {
    t.closest('.cfg-row').remove();
  } else if (t.dataset.signOutOthers !== undefined) {
    await api('/auth/revoke-other-sessions', { method: 'POST', body: {} });
    toast('Other devices signed out');
  } else if (t.dataset.gotoMonth) {
    state.viewMonth = t.dataset.gotoMonth;
    render();
    scrollTo(0, 0);
  } else if (t.dataset.month) {
    state.viewMonth = addMonths(state.viewMonth, +t.dataset.month);
    render();
  } else if (t.dataset.delPurchase || t.dataset.delIncome) {
    const isP = !!t.dataset.delPurchase;
    const id = +(t.dataset.delPurchase || t.dataset.delIncome);
    if (!confirm(isP ? 'Delete this purchase?' : 'Delete this income?')) return;
    try {
      await api(`/${isP ? 'purchases' : 'income'}/${id}`, { method: 'DELETE' });
      for (const m of Object.values(state.months)) {
        m.purchases = m.purchases.filter((p) => !(isP && p.id === id));
        m.income = m.income.filter((x) => !(!isP && x.id === id));
      }
      render();
    } catch (err) {
      toast(err.message);
    }
  } else if (t.dataset.auditMore) {
    loadAudit(t.dataset.auditMore);
  } else if (t.dataset.skipBudget) {
    const id = +t.dataset.skipBudget;
    const p = Object.values(state.months).flatMap((m) => m.purchases).find((x) => x.id === id);
    try {
      const row = await api(`/purchases/${id}`, { method: 'PATCH', body: { skipBudget: !p?.skip_budget } });
      for (const m of Object.values(state.months)) m.purchases = m.purchases.map((x) => (x.id === id ? row : x));
      toast(row.skip_budget ? 'Not counted toward budget' : 'Counted toward budget');
      render();
    } catch (err) {
      toast(err.message);
    }
  } else if (t.dataset.skip) {
    toast('Skipped');
    render();
  } else if (t.dataset.logout !== undefined) {
    await api('/auth/sign-out', { method: 'POST', body: {} });
    renderLogin();
  }
});

app.addEventListener('input', (e) => {
  const form = e.target.closest('form');
  if (form && (form.dataset.form === 'add' || form.dataset.form === 'check') && e.target.name === 'price') updateTaxLine(form);
});

app.addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  const kind = form.dataset.form;
  if (kind === 'add' || kind === 'check') return savePurchase(form);
  if (kind === 'quick') return saveQuick(form);
  try {
    if (kind === 'signin') {
      const username = form.username.value.trim().toLowerCase();
      try {
        await api('/auth/sign-in/username', { method: 'POST', body: { username, password: form.password.value } });
      } catch (err) {
        return renderLogin(err.message);
      }
      state.tab = 'home';
      state.months = {};
      await start();
    } else if (kind === 'config') {
      const from = (row) => row.dataset.from || null;
      const config = await api('/admin/config', {
        method: 'PUT',
        body: {
          categories: [...form.querySelectorAll('[data-cat]')].map((r) => ({
            name: r.querySelector('[name=catName]').value, rule: r.querySelector('[name=catRule]').value,
            from: from(r),
          })),
          cards: [...form.querySelectorAll('[data-card]')].map((r) => ({ name: r.querySelector('[name=cardName]').value, from: from(r) })),
          taxRates: { nyc: form.nyc.value, tx: form.tx.value },
        },
      });
      setConfig(config);
      // Renames change past purchases and limits, so reload what's on screen.
      state.months = {};
      [state.settings] = await Promise.all([api('/settings'), loadMonth(thisMonth())]);
      toast('Saved');
      render();
    } else if (kind === 'create-user') {
      const name = form.newUsername.value.trim().toLowerCase();
      await api('/auth/admin/create-user', {
        method: 'POST',
        body: { name, email: `${name}@users.my-money.invalid`, password: form.tempPassword.value, data: { username: name, displayUsername: name } },
      });
      form.reset();
      toast(`Added ${name}`);
      loadPeople();
    } else if (kind === 'password') {
      await api('/auth/change-password', {
        method: 'POST',
        body: { currentPassword: form.currentPassword.value, newPassword: form.newPassword.value, revokeOtherSessions: true },
      });
      form.reset();
      toast('Password changed');
    } else if (kind === 'income') {
      const amountCents = toCents(form.amount.value);
      if (!form.source.value.trim() || !amountCents) return toast('Enter a source and an amount.');
      const ym = form.dataset.month;
      const date = ym === thisMonth() ? today() : `${ym}-${pad(daysInMonth(ym))}`;
      const row = await api('/income', { method: 'POST', body: { source: form.source.value, amountCents, date } });
      state.months[ym].income.unshift(row);
      render();
    } else if (kind === 'settings') {
      const categoryLimitsCents = {};
      for (const c of CATEGORIES) {
        const v = toCents(form[`limit:${c.id}`].value);
        if (v > 0) categoryLimitsCents[c.id] = v;
      }
      state.settings = await api('/settings', {
        method: 'PUT',
        body: { month: thisMonth(), monthlyBudgetCents: toCents(form.budget.value), categoryLimitsCents },
      });
      if (state.months[thisMonth()]) {
        state.months[thisMonth()].budgetCents = state.settings.monthlyBudgetCents;
        state.months[thisMonth()].limitsCents = state.settings.categoryLimitsCents;
      }
      toast('Settings saved');
      render();
    }
  } catch (err) {
    if (err.message !== 'Signed out') toast(err.message);
  }
});

function setConfig(config) {
  state.config = config;
  applyConfig(config);
}

async function start() {
  const session = await api('/auth/get-session');
  if (!session) return renderLogin();
  state.user = session.user;
  let config;
  [state.settings, config] = await Promise.all([api('/settings'), api('/config'), loadMonth(thisMonth())]);
  setConfig(config);
  render();
}

// Coming back to the app on a new day or month should show fresh numbers.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.settings && !app.querySelector('form :focus')) {
    // Also picks up category or card changes the admin made since.
    Promise.all([api('/config'), loadMonth(thisMonth())]).then(([config]) => {
      setConfig(config);
      if (state.tab !== 'check' && state.tab !== 'settings') render();
    }, () => {});
  }
});

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js');
start().catch((e) => {
  app.innerHTML = `<p class="loading">Couldn't load the app.<br><small>${esc(e.message)}</small></p>`;
});
