import { startAuthentication, startRegistration, browserSupportsWebAuthn } from '/vendor/simplewebauthn/index.js';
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

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch('/api' + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && !path.startsWith('/passkey/')) {
    renderLogin(true);
    throw new Error('Signed out');
  }
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Something went wrong');
  return res.status === 204 ? null : res.json();
}

async function loadMonth(ym) {
  state.months[ym] = await api('/month/' + ym);
  return state.months[ym];
}

function summary(ym) {
  const { purchases = [], income = [] } = state.months[ym] || {};
  const spent = sum(purchases.map(total));
  const budget = state.settings.monthlyBudgetCents;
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
    <button class="x" data-del-purchase="${p.id}" aria-label="Delete ${esc(p.item)}">×</button>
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
    <form class="card" data-form="add">
      <h2>add a purchase</h2>
      ${purchaseFields('add')}
      ${cardAndContent('add')}
      <button type="submit" class="primary">add it ✿</button>
    </form>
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

function renderMonth() {
  const ym = state.viewMonth;
  const data = state.months[ym];
  if (!data) {
    loadMonth(ym).then(render, (e) => toast(e.message));
    return `<header class="top"><h1>${esc(monthLabel(ym).toLowerCase())}</h1></header><p class="loading">✿</p>`;
  }
  const s = summary(ym);
  const limits = state.settings.categoryLimitsCents;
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
        <li class="row"><span class="grow"><b>${esc(x.source)}</b><small>${dayLabel(x.date)}</small></span><span class="amt ${x.amount_cents < 0 ? 'neg' : ''}">${money(x.amount_cents)}</span><button class="x" data-del-income="${x.id}" aria-label="Delete ${esc(x.source)}">×</button></li>`).join('')}</ul>` : ''}
      <form data-form="income" class="income-form">
        <input name="source" placeholder="twitch, patreon, kofi…" maxlength="120" autocomplete="off" />
        <div class="money-input"><b>$</b><input name="amount" inputmode="decimal" placeholder="0.00" autocomplete="off" /></div>
        <button type="submit" class="primary small">add</button>
      </form>
      <p class="hint">savings like a roth contribution can go in as a negative amount</p>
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
    </form>
    <section class="card">
      <h2>for the CPA 🧾</h2>
      <p class="hint">an excel file with a monthly summary, spending by category, content (business) expenses, every purchase, and income.</p>
      <div class="two">
        <a class="button ghost" href="/api/export/${year - 1}.xlsx" download>${year - 1} excel</a>
        <a class="button primary" href="/api/export/${year}.xlsx" download>${year} excel</a>
      </div>
    </section>
    <section class="card">
      <h2>face id / passkeys 🔐</h2>
      <ul class="list" data-passkeys><li class="hint">loading…</li></ul>
      <div class="two">
        <button class="ghost" data-add-passkey>add this device</button>
        <button class="ghost" data-sign-out-others>sign out other devices</button>
      </div>
    </section>
    <section class="card"><button class="ghost" data-logout>sign out</button></section>`;
}

function renderLogin(hasPasskeys = true, error = '') {
  tabs.hidden = true;
  const setup = !hasPasskeys || state.showSetup;
  app.innerHTML = `
    <section class="card login">
      <h1>✿ my money ✿</h1>
      ${!browserSupportsWebAuthn() ? '<p class="hint">this browser can\'t use passkeys — open it in Safari ♡</p>' : setup ? `
        <form data-form="setup">
          <p class="hint">set up face id for this phone. you only need the setup code once.</p>
          <label class="field"><span>setup code</span><input name="setupCode" type="password" autocomplete="off" autocapitalize="off" required /></label>
          <button type="submit" class="primary">set up face id ✿</button>
        </form>
        ${hasPasskeys ? '<button class="ghost link" data-show-setup="0">back to sign in</button>' : ''}` : `
        <button class="primary" data-passkey-login>sign in with face id ♡</button>
        <button class="ghost link" data-show-setup="1">new phone? set it up</button>`}
      ${error ? `<p class="error">${esc(error)}</p>` : ''}
    </section>`;
}

async function passkeyLogin() {
  const { flowId, options } = await api('/passkey/login/options', { method: 'POST', body: {} });
  const response = await startAuthentication({ optionsJSON: options });
  await api('/passkey/login/verify', { method: 'POST', body: { flowId, response } });
}

async function passkeyRegister(setupCode) {
  const { flowId, options } = await api('/passkey/register/options', { method: 'POST', body: { setupCode } });
  const response = await startRegistration({ optionsJSON: options });
  await api('/passkey/register/verify', { method: 'POST', body: { flowId, response } });
}

// Face ID prompts throw NotAllowedError when cancelled; say that kindly instead of the raw message.
const authError = (e) => (e.name === 'NotAllowedError' ? 'cancelled — try again ♡' : e.message);

function render() {
  tabs.hidden = false;
  for (const b of tabs.querySelectorAll('button')) b.classList.toggle('on', b.dataset.tab === state.tab);
  app.innerHTML = { home: renderHome, check: renderCheck, month: renderMonth, settings: renderSettings }[state.tab]();
  if (state.tab === 'settings') loadPasskeys();
  for (const f of app.querySelectorAll('[data-form=add],[data-form=check]')) updateTaxLine(f);
}

async function loadPasskeys() {
  const list = app.querySelector('[data-passkeys]');
  try {
    const keys = await api('/passkeys');
    list.innerHTML = keys.map((k) => `
      <li class="row"><span class="emoji">🔑</span>
        <span class="grow"><b>${esc(k.name)}${k.current ? ' <small class="pill">this one</small>' : ''}</b>
          <small>${k.last_used_at ? `last used ${dayLabel(new Date(k.last_used_at).toISOString().slice(0, 10))}` : 'not used to sign in yet'}</small></span>
        ${keys.length > 1 ? `<button class="x" data-del-passkey="${esc(k.id)}" aria-label="Remove ${esc(k.name)}">×</button>` : ''}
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
  if (t.dataset.passkeyLogin !== undefined) {
    t.disabled = true;
    try {
      await passkeyLogin();
      await start();
    } catch (err) {
      renderLogin(true, authError(err));
    }
  } else if (t.dataset.showSetup) {
    state.showSetup = t.dataset.showSetup === '1';
    renderLogin(true);
  } else if (t.dataset.addPasskey !== undefined) {
    try {
      await passkeyRegister();
      toast('added ✿');
      loadPasskeys();
    } catch (err) {
      toast(authError(err));
    }
  } else if (t.dataset.delPasskey) {
    if (!confirm('remove this passkey? that device will be signed out.')) return;
    try {
      await api('/passkeys/' + encodeURIComponent(t.dataset.delPasskey), { method: 'DELETE' });
      loadPasskeys();
    } catch (err) {
      toast(err.message);
    }
  } else if (t.dataset.signOutOthers !== undefined) {
    await api('/sessions/sign-out-others', { method: 'POST' });
    toast('other devices signed out ✿');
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
    await api('/logout', { method: 'POST' });
    renderLogin(true);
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
    if (kind === 'setup') {
      try {
        await passkeyRegister(form.setupCode.value);
      } catch (err) {
        return renderLogin(false, authError(err));
      }
      state.showSetup = false;
      await start();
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
        body: { monthlyBudgetCents: toCents(form.budget.value), taxRates: { nyc: +form.nyc.value, tx: +form.tx.value }, categoryLimitsCents },
      });
      toast('saved ✿');
      render();
    }
  } catch (err) {
    if (err.message !== 'Signed out') toast(err.message);
  }
});

async function start() {
  const { signedIn, hasPasskeys } = await api('/session');
  if (!signedIn) return renderLogin(hasPasskeys);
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
