import { CARDS, CATEGORIES, LOCATIONS, category, computeTax, money, toCents } from './shared.js';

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
    throw new Error(res.status === 429 ? 'too many tries, wait a bit ♡' : err.error || err.message || 'Something went wrong');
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
  const byCat = {};
  const byCard = {};
  for (const p of purchases) {
    byCat[p.category] = (byCat[p.category] || 0) + total(p);
    byCard[p.card] = (byCard[p.card] || 0) + total(p);
  }
  const incomeTotal = sum(income.map((x) => x.amount_cents));
  return {
    purchases,
    income,
    spent,
    budget,
    left: budget - spent,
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
  if (after < 0) return { tone: 'bad', title: 'naur 🙅‍♀️', line: `this puts you ${money(-after)} over this month's budget`, after, s };
  if (limit && catAfter > limit)
    return { tone: 'meh', title: 'hmm… maybe not 🤔', line: `it fits, but puts ${categoryId.toLowerCase()} ${money(catAfter - limit)} over its ${money(limit)} limit`, after, s };
  if (totalCents > s.left * 0.25)
    return { tone: 'meh', title: 'hmm… sleep on it 🤔', line: `that's ${Math.round((totalCents / s.left) * 100)}% of what's left this month`, after, s };
  return { tone: 'good', title: 'go for it ✿', line: `you'll still have ${money(after)} left this month`, after, s };
}

// ---------- shared pieces ----------
const chips = (name, options, selected, cls = '') =>
  `<div class="chips ${cls}" data-name="${name}" role="radiogroup">${options
    .map((o) => `<button type="button" role="radio" aria-checked="${o.value === selected}" class="${o.value === selected ? 'on' : ''}" data-value="${esc(o.value)}">${o.label}</button>`)
    .join('')}</div>`;

const chipValue = (form, name) => form.querySelector(`.chips[data-name="${name}"] .on`)?.dataset.value;

const categoryChips = (selected) =>
  chips('category', CATEGORIES.map((c) => ({ value: c.id, label: `${c.emoji} ${esc(c.id.toLowerCase())}` })), selected, 'wrap');

function purchaseFields(kind) {
  return `
    <label class="field"><span>${kind === 'check' ? 'what do you want?' : "what'd you buy?"}</span>
      <input name="item" autocomplete="off" maxlength="120" placeholder="${kind === 'check' ? 'cute bag from soho' : 'iced coffee'}" required /></label>
    <label class="field money-field"><span>${kind === 'check' ? 'price tag' : 'price'} <small>(before tax)</small></span>
      <div class="money-input"><b>$</b><input name="price" inputmode="decimal" autocomplete="off" placeholder="0.00" required /></div></label>
    <div class="field"><span>category</span>${categoryChips(null)}</div>
    <div class="field"><span>sales tax</span>${chips('location', LOCATIONS.map((l) => ({ value: l.id, label: esc(l.label) })), state.prefs.location)}
      <p class="taxline" data-taxline></p></div>`;
}

const cardAndContent = (kind) => `
  <div class="field"><span>which card?</span>${chips('card', CARDS.map((c) => ({ value: c, label: c })), state.prefs.card)}</div>
  <label class="toggle"><input type="checkbox" name="content" /> <span>🎬 content expense <small>(business, for the CPA)</small></span></label>
  ${kind === 'add' ? `<label class="field inline"><span>date</span><input type="date" name="date" value="${today()}" max="${today()}" /></label>` : ''}`;

function readPurchase(form) {
  const priceCents = toCents(form.price.value);
  const categoryId = chipValue(form, 'category');
  const location = chipValue(form, 'location');
  const tax = categoryId && priceCents > 0 ? computeTax(priceCents, categoryId, location, state.settings.taxRates) : null;
  return {
    item: form.item.value.trim(),
    priceCents,
    category: categoryId,
    location,
    card: chipValue(form, 'card'),
    content: form.content?.checked,
    date: form.date?.value || today(),
    tax,
    totalCents: tax ? priceCents + tax.taxCents : NaN,
  };
}

function updateTaxLine(form) {
  const p = readPurchase(form);
  const el = form.querySelector('[data-taxline]');
  if (!p.tax) el.innerHTML = p.location === 'none' ? 'type the total you paid' : '&nbsp;';
  else if (p.tax.taxCents) el.innerHTML = `+ ${money(p.tax.taxCents)} tax (${p.tax.rate}%) → <b>${money(p.totalCents)}</b>`;
  else el.innerHTML = p.tax.note ? `${esc(p.tax.note)} → <b>${money(p.totalCents)}</b>` : `<b>${money(p.totalCents)}</b>`;
  if (form.dataset.form === 'check') renderVerdict(form, p);
}

async function savePurchase(form) {
  const p = readPurchase(form);
  if (!p.item) return toast('type what you bought ♡');
  if (!(p.priceCents > 0)) return toast('add a price ♡');
  if (!p.category) return toast('pick a category ♡');
  if (!p.card) return toast('pick a card ♡');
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
    toast(`saved ${money(total(row))} ✿`);
    state.tab = 'home';
    render();
  } catch (e) {
    toast(e.message);
    btn.disabled = false;
  }
}

const purchaseRow = (p) => `
  <li class="row">
    <span class="emoji">${category(p.category)?.emoji ?? '✨'}</span>
    <span class="grow"><b>${esc(p.item)}</b><small>${esc(p.category.toLowerCase())} · ${esc(p.card)}${p.tax_cents ? ` · incl. ${money(p.tax_cents)} tax` : ''}${p.content ? ' · 🎬' : ''}</small></span>
    <span class="amt">${money(total(p))}</span>
    ${viewOnly() ? '' : `<button class="x" data-del-purchase="${p.id}" aria-label="Delete ${esc(p.item)}">×</button>`}
  </li>`;

function hero(s) {
  const pct = s.budget > 0 ? Math.min(100, Math.max(0, (s.spent / s.budget) * 100)) : 100;
  const perDay = s.daysLeft > 0 ? Math.max(0, s.left) / s.daysLeft : 0;
  return `
    <section class="card hero ${s.left < 0 ? 'over' : ''}">
      <p class="label">budget left for ${esc(monthLabel(thisMonth()).split(' ')[0].toLowerCase())}</p>
      <p class="big">${money(s.left)}</p>
      <div class="bar"><i style="width:${pct}%"></i></div>
      <p class="sub">${money(s.spent)} of ${money(s.budget)} spent${s.daysLeft ? ` · <b>${money(Math.floor(perDay))}/day</b> for ${s.daysLeft} day${s.daysLeft === 1 ? '' : 's'}` : ''}</p>
    </section>`;
}

// ---------- screens ----------
function renderHome() {
  const s = summary(thisMonth());
  return `
    <header class="top"><h1>✿ my money ✿</h1></header>
    ${hero(s)}
    ${viewOnly() ? '<p class="banner">👀 view only: you can see her budget but not change it</p>' : `
    <form class="card" data-form="add">
      <h2>add a purchase</h2>
      ${purchaseFields('add')}
      ${cardAndContent('add')}
      <button type="submit" class="primary">add it ✿</button>
    </form>`}
    <section class="card">
      <h2>recent</h2>
      ${s.purchases.length ? `<ul class="list">${s.purchases.slice(0, 8).map(purchaseRow).join('')}</ul>` : '<p class="empty">nothing yet this month ♡</p>'}
    </section>`;
}

function renderCheck() {
  return `
    <header class="top"><h1>should i buy it?</h1><p class="lede">good purchase or naur — tax included</p></header>
    <form class="card" data-form="check">
      ${purchaseFields('check')}
      <div data-verdict></div>
      <div data-buy hidden>
        ${cardAndContent('check')}
        <div class="two">
          <button type="button" class="ghost" data-skip>naur, skip it</button>
          <button type="submit" class="primary">bought it — log it</button>
        </div>
      </div>
    </form>`;
}

function renderVerdict(form, p) {
  const box = form.querySelector('[data-verdict]');
  const buy = form.querySelector('[data-buy]');
  if (!p.tax) {
    box.innerHTML = '<p class="hint">add a price and pick a category to see if it fits ♡</p>';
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
        <dt>price</dt><dd>${money(p.priceCents)}</dd>
        <dt>sales tax</dt><dd>${money(p.tax.taxCents)}</dd>
        <dt>you'd pay</dt><dd><b>${money(p.totalCents)}</b></dd>
        <dt>left now</dt><dd>${money(v.s.left)}</dd>
        <dt>left after</dt><dd><b>${money(v.after)}</b></dd>
        ${v.s.daysLeft ? `<dt>per day after</dt><dd>${money(Math.floor(perDay))} × ${v.s.daysLeft} days</dd>` : ''}
      </dl>
    </div>`;
  buy.hidden = false;
}

// Whole dollars keep the history rows on one line; the month view has the exact amounts.
const dollars = (c) => '$' + Math.round(c / 100).toLocaleString('en-US');

const catLabel = (id) => `${category(id)?.emoji ?? '✨'} ${esc(id.toLowerCase())}`;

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
    return `<p class="takeaway over">most often over its limit: <b>${catLabel(worst)}</b>, ${count} of ${months.length} month${months.length === 1 ? '' : 's'}</p>`;
  }
  const [biggest, total] = Object.entries(totals).sort((a, b) => b[1] - a[1])[0] ?? [];
  if (!biggest) return '';
  return `<p class="takeaway">biggest spending: <b>${catLabel(biggest)}</b>, ${dollars(total)} in these months${Object.keys(state.settings.categoryLimitsCents).length ? '' : '. set category limits to see what goes over'}</p>`;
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
  if (!Array.isArray(state.history)) return '<section class="card"><h2>history</h2><p class="hint">loading…</p></section>';
  const first = state.history.findLastIndex((m) => m.purchases || m.incomeCents);
  const months = first < 0 ? state.history.slice(0, 1) : state.history.slice(0, first + 1);
  return `
    <section class="card">
      <h2>history <small>(last ${months.length} month${months.length === 1 ? '' : 's'})</small></h2>
      ${historyTakeaway(months)}
      <ul class="history">${months.map((m) => {
        const left = m.budgetCents - m.spentCents;
        const pct = m.budgetCents > 0 ? Math.min(100, (m.spentCents / m.budgetCents) * 100) : 100;
        const name = new Date(+m.month.slice(0, 4), +m.month.slice(5, 7) - 1, 1).toLocaleDateString('en-US', { month: 'short', year: '2-digit' }).toLowerCase();
        return `
        <li><button class="hrow ${m.month === viewing ? 'on' : ''}" data-goto-month="${m.month}">
          <span class="hname">${esc(name)}</span>
          <span class="hmid"><span class="hamts">${dollars(m.spentCents)} <small>of ${dollars(m.budgetCents)}</small></span><span class="bar"><i class="${left < 0 ? 'over' : ''}" style="width:${pct}%"></i></span></span>
          <span class="hleft ${left < 0 ? 'neg' : 'pos'}">${dollars(Math.abs(left))}<small>${left < 0 ? 'over' : 'under'}</small></span>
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
    return `<header class="top"><h1>${esc(monthLabel(ym).toLowerCase())}</h1></header><p class="loading">✿</p>`;
  }
  const s = summary(ym);
  const limits = data.limitsCents ?? state.settings.categoryLimitsCents;
  const cats = CATEGORIES.filter((c) => s.byCat[c.id] || limits[c.id]);
  const byDay = {};
  for (const p of s.purchases) (byDay[p.date] ||= []).push(p);
  return `
    <header class="top month-nav">
      <button class="ghost round" data-month="-1" aria-label="Previous month">‹</button>
      <h1>${esc(monthLabel(ym).toLowerCase())}</h1>
      <button class="ghost round" data-month="1" aria-label="Next month" ${ym >= thisMonth() ? 'disabled' : ''}>›</button>
    </header>
    <section class="card stats">
      <div><small>total income 💖</small><b>${money(s.incomeTotal)}</b></div>
      <div><small>total expenses 🧾</small><b>${money(s.spent)}</b></div>
      <div><small>leftover ✨</small><b class="${s.leftover < 0 ? 'neg' : 'pos'}">${money(s.leftover)}</b></div>
      <p class="cheer">${s.leftover >= 0 ? 'yay ur in the green ✿' : 'oops overspent this month, its ok tho ♡'}</p>
      <p class="sub">budget ${money(s.budget)} · ${s.left >= 0 ? `${money(s.left)} under` : `${money(-s.left)} over`} · personal ${money(s.spent - s.content)} · content ${money(s.content)}</p>
    </section>
    ${historyCard(ym)}
    <section class="card">
      <h2>by category</h2>
      ${cats.length ? `<ul class="bars">${cats.map((c) => {
        const spent = s.byCat[c.id] || 0;
        const lim = limits[c.id];
        const w = lim ? Math.min(100, (spent / lim) * 100) : Math.min(100, (spent / Math.max(1, s.spent)) * 100);
        return `<li><span>${c.emoji} ${esc(c.id.toLowerCase())}</span><span class="amt ${lim && spent > lim ? 'neg' : ''}">${money(spent)}${lim ? ` <small>/ ${money(lim)}</small>` : ''}</span><div class="bar"><i class="${lim && spent > lim ? 'over' : ''}" style="width:${w}%"></i></div></li>`;
      }).join('')}</ul>` : '<p class="empty">no spending yet ♡</p>'}
      <p class="sub cards">${CARDS.map((c) => `${c} ${money(s.byCard[c] || 0)}`).join(' · ')}</p>
    </section>
    <section class="card">
      <h2>income 💖</h2>
      ${s.income.length ? `<ul class="list">${s.income.map((x) => `
        <li class="row"><span class="grow"><b>${esc(x.source)}</b><small>${dayLabel(x.date)}</small></span><span class="amt ${x.amount_cents < 0 ? 'neg' : ''}">${money(x.amount_cents)}</span>${viewOnly() ? '' : `<button class="x" data-del-income="${x.id}" aria-label="Delete ${esc(x.source)}">×</button>`}</li>`).join('')}</ul>` : ''}
      ${viewOnly() ? '' : `
      <form data-form="income" class="income-form">
        <input name="source" placeholder="twitch, patreon, kofi…" maxlength="120" autocomplete="off" />
        <div class="money-input"><b>$</b><input name="amount" inputmode="decimal" placeholder="0.00" autocomplete="off" /></div>
        <button type="submit" class="primary small">add</button>
      </form>
      <p class="hint">savings like a roth contribution can go in as a negative amount</p>`}
    </section>
    <section class="card">
      <h2>purchases</h2>
      ${Object.keys(byDay).length ? Object.entries(byDay).map(([day, ps]) => `<h3>${dayLabel(day)}</h3><ul class="list">${ps.map(purchaseRow).join('')}</ul>`).join('') : '<p class="empty">nothing logged ♡</p>'}
    </section>`;
}

function renderSettings() {
  const st = state.settings;
  const year = new Date().getFullYear();
  return `
    <header class="top"><h1>settings</h1></header>
${viewOnly() ? `
    <section class="card">
      <h2>her budget <small>(view only)</small></h2>
      <dl class="readonly">
        <dt>monthly budget</dt><dd>${money(st.monthlyBudgetCents)}</dd>
        <dt>NYC tax</dt><dd>${st.taxRates.nyc}%</dd>
        <dt>Texas tax</dt><dd>${st.taxRates.tx}%</dd>
        ${CATEGORIES.filter((c) => st.categoryLimitsCents[c.id]).map((c) => `<dt>${c.emoji} ${esc(c.id.toLowerCase())} limit</dt><dd>${money(st.categoryLimitsCents[c.id])}</dd>`).join('')}
      </dl>
    </section>
    <section class="card">
      <h2>people 👥</h2>
      <ul class="list" data-people><li class="hint">loading…</li></ul>
      <form data-form="create-user" class="people-form">
        <h3>add an account</h3>
        <label class="field"><span>username</span><input name="newUsername" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" minlength="3" maxlength="30" required /></label>
        <label class="field"><span>temporary password <small>(10+ characters, she can change it)</small></span><input name="tempPassword" type="text" autocomplete="off" minlength="10" required /></label>
        <button type="submit" class="primary">add account</button>
      </form>
    </section>` : `
    <form class="card" data-form="settings">
      <label class="field"><span>monthly budget</span><div class="money-input"><b>$</b><input name="budget" inputmode="decimal" value="${(st.monthlyBudgetCents / 100).toFixed(2)}" /></div></label>
      <div class="two">
        <label class="field"><span>NYC tax %</span><input name="nyc" inputmode="decimal" value="${st.taxRates.nyc}" /></label>
        <label class="field"><span>Texas tax %</span><input name="tx" inputmode="decimal" value="${st.taxRates.tx}" /></label>
      </div>
      <h2>category limits <small>(optional, per month)</small></h2>
      <div class="limits">${CATEGORIES.map((c) => `
        <label><span>${c.emoji} ${esc(c.id.toLowerCase())}</span><div class="money-input"><b>$</b><input name="limit:${esc(c.id)}" inputmode="decimal" placeholder="—" value="${st.categoryLimitsCents[c.id] ? (st.categoryLimitsCents[c.id] / 100).toFixed(2) : ''}" /></div></label>`).join('')}
      </div>
      <button type="submit" class="primary">save settings</button>
    </form>`}
    <section class="card">
      <h2>for the CPA 🧾</h2>
      <p class="hint">an excel file with a monthly summary, spending by category, content (business) expenses, every purchase, and income.</p>
      <div class="two">
        <a class="button ghost" href="/api/export/${year - 1}.xlsx" download>${year - 1} excel</a>
        <a class="button primary" href="/api/export/${year}.xlsx" download>${year} excel</a>
      </div>
    </section>
    <form class="card" data-form="password">
      <h2>account 🔐</h2>
      <p class="hint signed-in">signed in as <b>${esc(state.user?.username ?? '')}</b></p>
      <input type="text" name="username" autocomplete="username" value="${esc(state.user?.username ?? '')}" hidden />
      <label class="field"><span>current password</span><input name="currentPassword" type="password" autocomplete="current-password" required /></label>
      <label class="field"><span>new password <small>(10+ characters)</small></span><input name="newPassword" type="password" autocomplete="new-password" minlength="10" required /></label>
      <button type="submit" class="primary">change password</button>
      <p class="hint">changing it signs out every other device</p>
    </form>
    <section class="card"><button class="ghost" data-sign-out-others>sign out other devices</button></section>
    <section class="card"><button class="ghost" data-logout>sign out</button></section>`;
}

function renderLogin(error = '') {
  tabs.hidden = true;
  const signup = state.showSignup;
  app.innerHTML = `
    <section class="card login">
      <h1>✿ my money ✿</h1>
      <form data-form="${signup ? 'signup' : 'signin'}">
        ${signup ? '<p class="hint">this first account is the admin: it can add people and view the budget, but not edit it.</p>' : ''}
        <label class="field"><span>username</span><input name="username" autocomplete="username" autocapitalize="off" autocorrect="off" spellcheck="false" minlength="3" maxlength="30" required /></label>
        <label class="field"><span>password${signup ? ' <small>(10+ characters)</small>' : ''}</span><input name="password" type="password" autocomplete="${signup ? 'new-password' : 'current-password'}" minlength="${signup ? 10 : 1}" required /></label>
        ${signup ? '<label class="field"><span>setup code</span><input name="setupCode" type="password" autocomplete="off" autocapitalize="off" required /></label>' : ''}
        <button type="submit" class="primary">${signup ? 'create account ✿' : 'sign in ♡'}</button>
      </form>
      ${state.signupOpen ? `<button class="ghost link" data-show-signup="${signup ? '0' : '1'}">${signup ? 'back to sign in' : 'first time? make the admin account'}</button>` : ''}
      ${error ? `<p class="error">${esc(error)}</p>` : ''}
    </section>`;
}

function render() {
  tabs.hidden = false;
  tabs.querySelector('[data-tab=check]').hidden = viewOnly();
  tabs.style.gridTemplateColumns = `repeat(${viewOnly() ? 3 : 4}, 1fr)`;
  for (const b of tabs.querySelectorAll('button')) b.classList.toggle('on', b.dataset.tab === state.tab);
  app.innerHTML = { home: renderHome, check: renderCheck, month: renderMonth, settings: renderSettings }[state.tab]();
  for (const f of app.querySelectorAll('[data-form=add],[data-form=check]')) updateTaxLine(f);
  if (state.tab === 'settings' && viewOnly()) loadPeople();
}

async function loadPeople() {
  const list = app.querySelector('[data-people]');
  try {
    const { users } = await api('/auth/admin/list-users?limit=50&sortBy=createdAt');
    list.innerHTML = users.map((u) => `
      <li class="row person">
        <span class="grow"><b>${esc(u.username ?? u.name)}${u.role === 'admin' ? ' <small class="pill">admin</small>' : ''}</b>
          <small>joined ${dayLabel(u.createdAt.slice(0, 10))}</small></span>
        ${u.role === 'admin' ? '' : `
        <span class="person-actions">
          <button class="ghost small" data-reset-user="${esc(u.id)}" data-name="${esc(u.username)}">reset password</button>
          <button class="ghost small" data-signout-user="${esc(u.id)}" data-name="${esc(u.username)}">sign out</button>
          <button class="ghost small danger" data-remove-user="${esc(u.id)}" data-name="${esc(u.username)}">remove</button>
        </span>`}
      </li>`).join('');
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
    if (group.dataset.name === 'category' && form.content) form.content.checked = !!category(chip.dataset.value)?.content;
    if (form.dataset.form === 'add' || form.dataset.form === 'check') updateTaxLine(form);
    return;
  }
  const t = e.target.closest('button, a');
  if (!t) return;
  if (t.dataset.showSignup) {
    state.showSignup = t.dataset.showSignup === '1';
    renderLogin();
  } else if (t.dataset.resetUser) {
    const pw = prompt(`new password for ${t.dataset.name} (10+ characters). this also signs them out everywhere.`);
    if (!pw) return;
    try {
      await api('/auth/admin/set-user-password', { method: 'POST', body: { userId: t.dataset.resetUser, newPassword: pw } });
      await api('/auth/admin/revoke-user-sessions', { method: 'POST', body: { userId: t.dataset.resetUser } });
      toast(`password reset for ${t.dataset.name} ✿`);
    } catch (err) {
      toast(err.message);
    }
  } else if (t.dataset.signoutUser) {
    try {
      await api('/auth/admin/revoke-user-sessions', { method: 'POST', body: { userId: t.dataset.signoutUser } });
      toast(`${t.dataset.name} signed out everywhere`);
    } catch (err) {
      toast(err.message);
    }
  } else if (t.dataset.removeUser) {
    if (!confirm(`remove ${t.dataset.name}'s account? her budget data stays.`)) return;
    try {
      await api('/auth/admin/remove-user', { method: 'POST', body: { userId: t.dataset.removeUser } });
      loadPeople();
    } catch (err) {
      toast(err.message);
    }
  } else if (t.dataset.signOutOthers !== undefined) {
    await api('/auth/revoke-other-sessions', { method: 'POST', body: {} });
    toast('other devices signed out ✿');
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
    if (!confirm(isP ? 'delete this purchase?' : 'delete this income?')) return;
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
  } else if (t.dataset.skip) {
    toast('proud of u ♡');
    render();
  } else if (t.dataset.logout !== undefined) {
    await api('/auth/sign-out', { method: 'POST', body: {} });
    state.signupOpen = false;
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
  try {
    if (kind === 'signin' || kind === 'signup') {
      const username = form.username.value.trim().toLowerCase();
      try {
        if (kind === 'signup') {
          await api('/auth/sign-up/email', {
            method: 'POST',
            headers: { 'x-setup-code': form.setupCode.value.trim() },
            // Better Auth needs an email; she never sees or uses this one.
            body: { username, name: username, email: `${username}@users.my-money.invalid`, password: form.password.value },
          });
        } else {
          await api('/auth/sign-in/username', { method: 'POST', body: { username, password: form.password.value } });
        }
      } catch (err) {
        return renderLogin(err.message);
      }
      state.showSignup = false;
      state.tab = 'home';
      state.months = {};
      await start();
    } else if (kind === 'create-user') {
      const name = form.newUsername.value.trim().toLowerCase();
      await api('/auth/admin/create-user', {
        method: 'POST',
        body: { name, email: `${name}@users.my-money.invalid`, password: form.tempPassword.value, data: { username: name, displayUsername: name } },
      });
      form.reset();
      toast(`added ${name} ✿`);
      loadPeople();
    } else if (kind === 'password') {
      await api('/auth/change-password', {
        method: 'POST',
        body: { currentPassword: form.currentPassword.value, newPassword: form.newPassword.value, revokeOtherSessions: true },
      });
      form.reset();
      toast('password changed ✿');
    } else if (kind === 'income') {
      const amountCents = toCents(form.amount.value);
      if (!form.source.value.trim() || !amountCents) return toast('add a source and amount ♡');
      const ym = state.viewMonth;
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
        body: { month: thisMonth(), monthlyBudgetCents: toCents(form.budget.value), taxRates: { nyc: +form.nyc.value, tx: +form.tx.value }, categoryLimitsCents },
      });
      if (state.months[thisMonth()]) {
        state.months[thisMonth()].budgetCents = state.settings.monthlyBudgetCents;
        state.months[thisMonth()].limitsCents = state.settings.categoryLimitsCents;
      }
      toast('saved ✿');
      render();
    }
  } catch (err) {
    if (err.message !== 'Signed out') toast(err.message);
  }
});

async function start() {
  const session = await api('/auth/get-session');
  if (!session) {
    state.signupOpen = (await api('/signup-open')).open;
    return renderLogin();
  }
  state.user = session.user;
  [state.settings] = await Promise.all([api('/settings'), loadMonth(thisMonth())]);
  render();
}

// Coming back to the app on a new day or month should show fresh numbers.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.settings && !app.querySelector('form :focus')) {
    loadMonth(thisMonth()).then(() => state.tab !== 'check' && render(), () => {});
  }
});

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js');
start().catch((e) => {
  app.innerHTML = `<p class="loading">couldn't load ♡<br><small>${esc(e.message)}</small></p>`;
});
