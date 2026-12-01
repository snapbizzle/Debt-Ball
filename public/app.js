import {
  PERIODS, STRATEGIES, num, round2, isoDate, parseISO, toMonthly, convertPeriod,
  simulate, periodPlan, budgetSummary, alerts, planDebts, fixedLoans, activeDebts,
  effectiveApr, nextDueDate, orderDebts,
} from './engine.js';

// ---------------- state ----------------
const today = () => new Date();
const todayISO = () => isoDate(today());
// Payoff simulations start with next month's payments, using today's balances.
const simStart = () => { const t = today(); return isoDate(new Date(t.getFullYear(), t.getMonth() + 1, 1)); };
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);

function defaultState() {
  return {
    version: 2,
    settings: { strategy: 'avalanche', budgetAmount: 0, budgetPeriod: 'weekly', currency: 'USD', planStart: todayISO() },
    debts: [],
    income: { amount: 0, frequency: 'biweekly' },
    expenses: [],
    oneTime: { amount: 0, debtId: '', note: '' },
    payments: [],
    history: [],
  };
}

function normalize(s) {
  const d = defaultState();
  const out = { ...d, ...(s || {}) };
  out.settings = { ...d.settings, ...(s?.settings || {}) };
  out.income = { ...d.income, ...(s?.income || {}) };
  out.oneTime = { ...d.oneTime, ...(s?.oneTime || {}) };
  for (const k of ['debts', 'expenses', 'payments', 'history']) if (!Array.isArray(out[k])) out[k] = [];
  out.debts = out.debts.map((x) => ({ inSnowball: true, autopay: false, ...x, id: x.id || uid() }));
  // v1 -> v2: the app switched its default from snowball to avalanche.
  if (!(num(s?.version) >= 2)) {
    if (out.settings.strategy === 'snowball') out.settings.strategy = 'avalanche';
    out.version = 2;
  }
  out.expenses = out.expenses.map((x) => ({ frequency: 'monthly', ...x, id: x.id || uid() }));
  return out;
}

let state = defaultState();
let currentTab = 'week';
let username = '';
let whatIfBudget = '';

// ---------------- formatting ----------------
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let moneyFmt;
function money(v, { cents = true } = {}) {
  if (!moneyFmt || moneyFmt.cur !== state.settings.currency) {
    let f;
    try {
      f = new Intl.NumberFormat(undefined, { style: 'currency', currency: state.settings.currency || 'USD' });
    } catch {
      f = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' });
    }
    moneyFmt = { cur: state.settings.currency, f, f0: new Intl.NumberFormat(undefined, { style: 'currency', currency: f.resolvedOptions().currency, maximumFractionDigits: 0 }) };
  }
  return (cents ? moneyFmt.f : moneyFmt.f0).format(num(v));
}
const plain = (v) => (num(v) ? num(v).toFixed(2) : '');
const pct = (v) => `${(+num(v).toFixed(2)).toString()}%`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function monthLabel(ym, long = false) {
  if (!ym) return '—';
  const [y, m] = ym.split('-').map(Number);
  return long ? new Date(y, m - 1, 1).toLocaleString(undefined, { month: 'long', year: 'numeric' }) : `${MONTHS[m - 1]} ${y}`;
}
function dateLabel(iso) {
  const d = parseISO(iso);
  return d ? d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '—';
}
const STRATEGY_SHORT = { avalanche: 'Avalanche', snowball: 'Snowball', custom: 'Custom order' };
const PERIOD_NAMES = { weekly: 'week', biweekly: '2 weeks', semimonthly: 'half-month', monthly: 'month' };
const PERIOD_TITLES = { weekly: 'This Week', biweekly: 'This Paycheck', semimonthly: 'This Paycheck', monthly: 'This Month' };
const FREQ_OPTIONS = [['weekly', 'Weekly'], ['biweekly', 'Every 2 weeks'], ['semimonthly', 'Twice a month'], ['monthly', 'Monthly'], ['quarterly', 'Quarterly'], ['annually', 'Yearly']];
const freqSelect = (id, value, opts = FREQ_OPTIONS, attrs = '') =>
  `<select id="${id}" ${attrs}>${opts.map(([v, l]) => `<option value="${v}"${v === value ? ' selected' : ''}>${l}</option>`).join('')}</select>`;

// ---------------- API ----------------
async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  let data = {};
  try {
    data = await res.json();
  } catch { /* empty */ }
  if (res.status === 401 && !path.startsWith('/api/login')) {
    showAuth(false);
    throw new Error('Signed out');
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

let saveTimer;
let saving = Promise.resolve();
function setStatus(text, cls = '') {
  const el = document.getElementById('saveStatus');
  el.textContent = text;
  el.className = `save-status ${cls}`;
}
function save() {
  setStatus('Saving…');
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saving = saving
      .then(() => api('/api/state', { method: 'PUT', body: { state } }))
      .then(() => setStatus('Saved', 'ok'))
      .catch((e) => setStatus(`Not saved: ${e.message}`, 'bad'));
  }, 350);
}
window.addEventListener('beforeunload', (e) => {
  if (document.getElementById('saveStatus').textContent === 'Saving…') e.preventDefault();
});

function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 2600);
}

// Record a snapshot of the payoff-plan total once per day for the progress chart.
function snapshot() {
  const total = round2(activeDebts(planDebts(state.debts)).reduce((s, d) => s + num(d.balance), 0));
  const date = todayISO();
  const last = state.history[state.history.length - 1];
  if (last && last.date === date) last.total = total;
  else state.history.push({ date, total });
  if (state.history.length > 2000) state.history = state.history.slice(-2000);
}

function commit({ rerender = true, snap = false } = {}) {
  if (snap) snapshot();
  save();
  if (rerender) render();
}

// ---------------- auth screens ----------------
function showAuth(setupRequired) {
  document.getElementById('app').hidden = true;
  document.getElementById('auth').hidden = false;
  document.getElementById('loginForm').hidden = setupRequired;
  document.getElementById('setupForm').hidden = !setupRequired;
  const f = document.getElementById(setupRequired ? 'setupForm' : 'loginForm');
  f.querySelector('input').focus();
}

async function startApp() {
  const { state: saved } = await api('/api/state');
  state = normalize(saved);
  if (saved && saved.version !== state.version) save(); // persist a data migration right away
  document.getElementById('auth').hidden = true;
  document.getElementById('app').hidden = false;
  setStatus(saved?.savedAt ? 'Saved' : '', 'ok');
  if (!state.debts.length) currentTab = 'week';
  render();
}

document.getElementById('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const err = f.querySelector('.form-error');
  err.textContent = '';
  try {
    const r = await api('/api/login', { method: 'POST', body: { username: f.username.value.trim(), password: f.password.value } });
    username = r.username;
    f.reset();
    await startApp();
  } catch (x) {
    err.textContent = x.message;
  }
});

document.getElementById('setupForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const err = f.querySelector('.form-error');
  err.textContent = '';
  if (f.password.value !== f.confirm.value) {
    err.textContent = 'Passwords do not match.';
    return;
  }
  try {
    const r = await api('/api/setup', { method: 'POST', body: { username: f.username.value.trim(), password: f.password.value, code: f.code.value } });
    username = r.username;
    f.reset();
    await startApp();
  } catch (x) {
    err.textContent = x.message;
  }
});

// ---------------- derived data ----------------
function derive() {
  const s = state.settings;
  const snow = planDebts(state.debts);
  const monthlyBudget = toMonthly(s.budgetAmount, s.budgetPeriod);
  const plan = periodPlan(snow, {
    strategy: s.strategy, budgetAmount: s.budgetAmount, budgetPeriod: s.budgetPeriod, today: today(),
    oneTimeAmount: state.oneTime.amount, oneTimeDebtId: state.oneTime.debtId,
  });
  const sim = simulate(snow, { strategy: s.strategy, monthlyBudget, startDate: simStart() });
  const budget = budgetSummary(state);
  const startTotal = snow.reduce((t, d) => t + num(d.startBalance ?? d.balance), 0);
  const currentTotal = activeDebts(snow).reduce((t, d) => t + num(d.balance), 0);
  return { s, snow, monthlyBudget, plan, sim, budget, startTotal: round2(startTotal), currentTotal: round2(currentTotal) };
}

// ---------------- rendering ----------------
const views = { week: renderWeek, debts: renderDebts, plan: renderPlan, budget: renderBudget, settings: renderSettings };

function render() {
  const active = document.activeElement;
  const focusId = active && active.id && document.getElementById('view').contains(active) ? active.id : null;
  document.getElementById('weekTabLabel').textContent = PERIOD_TITLES[state.settings.budgetPeriod] || 'This Week';
  for (const b of document.querySelectorAll('#tabs button')) b.classList.toggle('active', b.dataset.tab === currentTab);
  document.getElementById('view').innerHTML = views[currentTab]();
  afterRender();
  if (focusId) document.getElementById(focusId)?.focus();
}

function afterRender() {
  // Values that CSP-friendly markup can't set inline.
  for (const el of document.querySelectorAll('[data-width]')) el.style.width = `${Math.max(0, Math.min(100, Number(el.dataset.width)))}%`;
}

function emptyState() {
  return `
  <section class="card welcome">
    <h2>Welcome</h2>
    <p>Add each debt with its balance, APR, minimum payment and due day. Then set how much you can put toward debt each week (or paycheck, or month).</p>
    <ol class="steps">
      <li><strong>Debts:</strong> add your cards and loans.</li>
      <li><strong>Budget:</strong> enter take-home pay and monthly costs to see what you can afford.</li>
      <li><strong>Settings:</strong> set your debt budget and strategy.</li>
      <li><strong>${esc(PERIOD_TITLES[state.settings.budgetPeriod])}:</strong> each payday, update balances and pay the green amounts.</li>
    </ol>
    <div class="row gap">
      <button class="btn primary" data-action="add-debt">Add your first debt</button>
      <button class="btn ghost" data-action="load-sample">Try sample data</button>
    </div>
  </section>`;
}

function alertList() {
  const list = alerts(state, today());
  if (!list.length) return '';
  return `<ul class="alerts">${list.map((a) => `<li class="alert ${a.level}">${esc(a.text)}</li>`).join('')}</ul>`;
}

// A deferred-interest promo is ranked at its regular APR, so explain why a 0% card is near the top.
function deferredNote(id) {
  const d = state.debts.find((x) => x.id === id);
  if (!d || !d.deferredInterest || !d.promoEnd || todayISO() >= d.promoEnd) return '';
  return ` (deferred interest: ranked at ${pct(d.apr)} until ${dateLabel(d.promoEnd)})`;
}

function renderWeek() {
  if (!state.debts.length) return emptyState();
  const { s, plan, sim, budget, startTotal, currentTotal } = derive();
  const periodName = PERIOD_NAMES[s.budgetPeriod] || 'period';
  const paidDown = round2(startTotal - currentTotal);
  const progress = startTotal > 0 ? (paidDown / startTotal) * 100 : 0;
  const perPaycheck = num(state.income.amount) > 0 ? convertPeriod(s.budgetAmount, s.budgetPeriod, state.income.frequency) : null;
  const target = plan.target;
  const snowActive = plan.rows;
  const paidOff = planDebts(state.debts).filter((d) => num(d.balance) <= 0.005);
  const loans = activeDebts(fixedLoans(state.debts));

  const debtFree = !(num(s.budgetAmount) > 0)
    ? '<span class="muted">Set a budget</span>'
    : sim.shortfall || sim.stalled ? '<span class="bad">Not reachable at this budget</span>' : esc(monthLabel(sim.debtFree, true));

  const rowsHtml = snowActive.map((r) => {
    const parts = [];
    if (r.extra) parts.push(`${money(r.extra)} extra`);
    if (r.oneTime) parts.push(`${money(r.oneTime)} one-time`);
    if (r.minDueNow) parts.push(`${money(r.minDueNow)} minimum (no autopay)`);
    const due = r.dueDate ? `Due ${dateLabel(r.dueDate)}${r.daysUntil === 0 ? ' (today)' : r.daysUntil != null ? ` · ${r.daysUntil}d` : ''}` : 'No due day';
    const auto = r.autopay ? (r.autopayCovers ? `Autopay takes ${money(r.autopayCovers)} on ${dateLabel(r.dueDate)}` : 'Autopay on') : 'No autopay';
    return `
    <article class="debt-row ${r.payNow > 0 ? 'has-pay' : ''} ${target && target.id === r.id ? 'is-target' : ''}">
      <div class="debt-main">
        <div class="debt-name">${esc(r.name)} ${target && target.id === r.id ? '<span class="pill">Target</span>' : ''}</div>
        <div class="debt-meta">${pct(r.apr)} APR${deferredNote(r.id)} · ${esc(due)} · ${esc(auto)}</div>
      </div>
      <label class="bal-input">Balance
        <input id="bal-${esc(r.id)}" data-debt="${esc(r.id)}" data-field="balance" inputmode="decimal" value="${plain(r.balance)}">
      </label>
      <div class="pay-now">
        <div class="pay-label">Pay now</div>
        <div class="pay-amt">${money(r.payNow)}</div>
        <div class="pay-parts">${esc(parts.join(' + ') || (r.autopay ? 'Nothing extra' : '—'))}</div>
      </div>
      <div class="row-actions">
        ${r.payNow > 0 ? `<button class="btn small primary" data-action="mark-paid" data-id="${esc(r.id)}" data-amount="${r.payNow}">Mark paid</button>` : ''}
        <button class="btn small ghost" data-action="pay" data-id="${esc(r.id)}">Payment…</button>
      </div>
    </article>`;
  }).join('');

  const debtOptions = [['', 'Target debt (auto)'], ...snowActive.map((r) => [r.id, r.name])];

  return `
  ${alertList()}
  <section class="stats">
    <div class="stat big"><div class="stat-label">Pay ${periodName === 'month' ? 'this month' : `this ${periodName}`}</div><div class="stat-value good">${money(plan.payNowTotal)}</div>
      <div class="stat-sub">${plan.autopayTotal ? `+ ${money(plan.autopayTotal)} taken by autopay` : 'Autopay minimums come out on their own'}</div></div>
    <div class="stat"><div class="stat-label">Target</div><div class="stat-value">${target ? esc(target.name) : '—'}</div>
      <div class="stat-sub">${target ? `${money(target.balance)} left` : ''}</div></div>
    <div class="stat"><div class="stat-label">Debt-free</div><div class="stat-value">${debtFree}</div>
      <div class="stat-sub">${sim.debtFree ? `${money(sim.totalInterest, { cents: false })} interest to go` : ''}</div></div>
    <div class="stat"><div class="stat-label">Paid down since ${esc(dateLabel(s.planStart))}</div><div class="stat-value">${money(paidDown)}</div>
      <div class="bar"><span data-width="${progress.toFixed(1)}"></span></div>
      <div class="stat-sub">${progress.toFixed(1)}% of ${money(startTotal, { cents: false })} · ${money(currentTotal)} left</div></div>
  </section>

  <section class="card">
    <div class="budget-line">
      <label>Debt budget per ${periodName}
        <input id="wk-budget" data-bind="settings.budgetAmount" data-type="money" inputmode="decimal" value="${plain(s.budgetAmount)}" placeholder="0.00"></label>
      <div class="kv"><span>Minimums set aside</span><strong>${money(plan.setAsideTotal)}</strong></div>
      <div class="kv"><span>Extra to target</span><strong>${money(plan.extraTotal)}</strong></div>
      ${perPaycheck != null ? `<div class="kv"><span>Set aside per paycheck</span><strong>${money(perPaycheck)}</strong></div>` : ''}
      ${budget.income > 0 ? `<div class="kv"><span>Max you can afford</span><strong class="${budget.overBudget ? 'bad' : ''}">${money(budget.maxPerPeriod)}</strong></div>` : ''}
    </div>
    ${plan.shortfall ? `<p class="alert danger">Budget is ${money(plan.shortfallAmount)} below the minimums for this ${periodName}. Pay the minimums first.</p>` : ''}
  </section>

  <section class="card">
    <h3>One-time extra <small class="muted">(reimbursement, bonus, tax refund)</small></h3>
    <div class="row gap wrap">
      <label class="grow">Amount <input id="ot-amount" data-bind="oneTime.amount" data-type="money" inputmode="decimal" value="${plain(state.oneTime.amount)}" placeholder="0.00"></label>
      <label class="grow">Apply to ${freqSelect('ot-debt', state.oneTime.debtId, debtOptions, 'data-bind="oneTime.debtId"')}</label>
      ${num(state.oneTime.amount) ? '<button class="btn ghost small self-end" data-action="clear-onetime">Clear</button>' : ''}
    </div>
    <p class="muted small">Added to "Pay now" below. After you pay it, tap Mark paid, then Clear.</p>
  </section>

  <section>
    <div class="section-head"><h3>Payoff plan · ${esc(STRATEGY_SHORT[s.strategy] || '')}</h3><span class="muted small">Update balances from your apps, then pay the green amounts.</span></div>
    <div class="debt-list">${rowsHtml || '<p class="muted">All debts in the plan are paid off. 🎉</p>'}</div>
    ${plan.unusedExtra > 0 ? `<p class="muted small">${money(plan.unusedExtra)} of extra isn't needed. Every debt in the plan is covered.</p>` : ''}
  </section>

  ${paidOff.length ? `<section class="card"><h3>Paid off</h3><p>${paidOff.map((d) => `<span class="pill good">${esc(d.name)}</span>`).join(' ')}</p>
    <p class="muted small">Check each card's app so no autopay is still scheduled.</p></section>` : ''}

  ${loans.length ? `<section class="card"><h3>Paid on schedule (not in payoff plan)</h3>
    <div class="table-wrap"><table><thead><tr><th>Loan</th><th class="num">Balance</th><th class="num">Payment</th><th>Next due</th></tr></thead><tbody>
    ${loans.map((d) => {
      const nd = nextDueDate(d.dueDay, today());
      return `<tr><td>${esc(d.name)}</td><td class="num"><input id="bal-${esc(d.id)}" class="cell-input" data-debt="${esc(d.id)}" data-field="balance" inputmode="decimal" value="${plain(d.balance)}"></td>
      <td class="num">${money(d.minPayment)} <small class="muted">${esc((FREQ_OPTIONS.find((f) => f[0] === (d.paymentFrequency || 'monthly')) || [])[1] || '')}</small></td>
      <td>${nd ? esc(dateLabel(isoDate(nd))) : '—'}${d.autopay ? ' · autopay' : ''}</td></tr>`;
    }).join('')}
    </tbody></table></div></section>` : ''}
  `;
}

function renderDebts() {
  const custom = state.settings.strategy === 'custom';
  const iso = todayISO();
  const snow = orderDebts(planDebts(state.debts).filter((d) => num(d.balance) > 0.005), state.settings.strategy, iso);
  const rest = state.debts.filter((d) => !snow.includes(d));
  const row = (d, i) => {
    const nd = nextDueDate(d.dueDay, today());
    const promo = d.promoEnd && d.promoApr !== '' && d.promoApr != null && iso < d.promoEnd
      ? `<div class="muted small">${pct(d.promoApr)} until ${esc(dateLabel(d.promoEnd))}${d.deferredInterest ? ' (deferred)' : ''}</div>` : '';
    return `<tr class="${num(d.balance) <= 0.005 ? 'paid' : ''}">
      <td>${custom && i != null ? `<span class="order-btns"><button class="icon-btn" data-action="move" data-id="${esc(d.id)}" data-dir="-1" aria-label="Move up">▲</button><button class="icon-btn" data-action="move" data-id="${esc(d.id)}" data-dir="1" aria-label="Move down">▼</button></span>` : ''}
        <button class="link" data-action="edit-debt" data-id="${esc(d.id)}">${esc(d.name)}</button>
        ${d.inSnowball === false ? '<span class="pill">Not in plan</span>' : ''}${num(d.balance) <= 0.005 ? '<span class="pill good">Paid off</span>' : ''}</td>
      <td class="num">${money(d.balance)}</td>
      <td class="num">${pct(effectiveApr(d, iso))}${promo}</td>
      <td class="num">${money(d.minPayment)}</td>
      <td>${nd ? esc(dateLabel(isoDate(nd))) : '—'}</td>
      <td>${d.autopay ? 'Yes' : 'No'}</td>
    </tr>`;
  };
  const totals = activeDebts(state.debts);
  const pays = [...state.payments].sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 50);
  return `
  <div class="section-head"><h2>Debts</h2><button class="btn primary" data-action="add-debt">+ Add debt</button></div>
  ${state.debts.length ? `
  <p class="muted small">Listed in payoff order for <strong>${esc(STRATEGIES[state.settings.strategy])}</strong>. Tap a name to edit.${custom ? ' Use the arrows to set your order.' : ''}</p>
  <div class="table-wrap"><table class="debts-table">
    <thead><tr><th>Debt</th><th class="num">Balance</th><th class="num">APR</th><th class="num">Min</th><th>Next due</th><th>Autopay</th></tr></thead>
    <tbody>${snow.map((d, i) => row(d, i)).join('')}${rest.map((d) => row(d, null)).join('')}</tbody>
    <tfoot><tr><th>Total owed</th><th class="num">${money(totals.reduce((t, d) => t + num(d.balance), 0))}</th><th></th>
      <th class="num">${money(totals.filter((d) => d.inSnowball !== false).reduce((t, d) => t + num(d.minPayment), 0))}</th><th colspan="2"></th></tr></tfoot>
  </table></div>` : emptyState()}

  <section class="card">
    <h3>Payment history</h3>
    ${pays.length ? `<div class="table-wrap"><table><thead><tr><th>Date</th><th>Debt</th><th class="num">Amount</th><th>Note</th><th></th></tr></thead><tbody>
      ${pays.map((p) => `<tr><td>${esc(dateLabel(p.date))}</td><td>${esc(p.name)}</td><td class="num">${money(p.amount)}</td><td>${esc(p.note || '')}</td>
      <td><button class="icon-btn" data-action="undo-payment" data-id="${esc(p.id)}" aria-label="Undo payment" title="Undo (adds the amount back to the balance)">↺</button></td></tr>`).join('')}
    </tbody></table></div>` : '<p class="muted">Payments you record show up here.</p>'}
  </section>`;
}

function strategySummary(strategy, monthlyBudget) {
  const r = simulate(planDebts(state.debts), { strategy, monthlyBudget, startDate: simStart() });
  return r;
}

function chartSvg(sim) {
  const pts = sim.months.map((m) => m.balance);
  const start = activeDebts(planDebts(state.debts)).reduce((t, d) => t + num(d.balance), 0);
  const data = [start, ...pts];
  if (data.length < 2) return '';
  const W = 640;
  const H = 200;
  const P = 8;
  const max = Math.max(...data) || 1;
  const x = (i) => P + (i / (data.length - 1)) * (W - 2 * P);
  const y = (v) => H - P - (v / max) * (H - 2 * P - 14);
  const line = data.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const area = `${line} L${x(data.length - 1).toFixed(1)},${H - P} L${x(0).toFixed(1)},${H - P} Z`;
  const marks = Object.values(sim.payoff).map((p) => `<circle cx="${x(p.index).toFixed(1)}" cy="${y(data[p.index]).toFixed(1)}" r="3.5" class="chart-dot"/>`).join('');
  return `<svg viewBox="0 0 ${W} ${H}" class="chart" role="img" aria-label="Total balance over time">
    <path d="${area}" class="chart-area"/><path d="${line}" class="chart-line"/>${marks}
    <text x="${P}" y="14" class="chart-text">${esc(money(max, { cents: false }))}</text>
  </svg>
  <div class="chart-axis"><span>Now</span><span>${esc(monthLabel(sim.months[sim.months.length - 1]?.month))}</span></div>`;
}

function renderPlan() {
  if (!planDebts(state.debts).length) return emptyState();
  const s = state.settings;
  const monthly = toMonthly(s.budgetAmount, s.budgetPeriod);
  const whatIfMonthly = whatIfBudget !== '' ? toMonthly(whatIfBudget, s.budgetPeriod) : null;
  const main = strategySummary(s.strategy, monthly);
  const names = Object.fromEntries(state.debts.map((d) => [d.id, d.name]));
  const periodName = PERIOD_NAMES[s.budgetPeriod] || 'period';

  const cmp = Object.keys(STRATEGIES).map((k) => {
    const r = k === s.strategy ? main : strategySummary(k, monthly);
    const w = whatIfMonthly != null ? strategySummary(k, whatIfMonthly) : null;
    const res = (x) => (x.debtFree ? `${monthLabel(x.debtFree)} · ${money(x.totalInterest, { cents: false })} interest` : '<span class="bad">Not reachable</span>');
    return `<tr class="${k === s.strategy ? 'current' : ''}"><td>${esc(STRATEGIES[k])}${k === s.strategy ? ' <span class="pill">Current</span>' : ` <button class="btn small ghost" data-action="set-strategy" data-value="${k}">Use</button>`}</td>
      <td>${res(r)}</td>${w ? `<td>${res(w)}</td>` : ''}</tr>`;
  }).join('');

  let body;
  if (!(monthly > 0)) body = '<p class="alert warn">Set your debt budget to see a payoff plan.</p>';
  else if (main.shortfall) body = `<p class="alert danger">Your budget (${money(monthly)}/month) is below the minimum payments (${money(main.minTotal)}/month), so there's no payoff date. Raise the budget or lower the minimums.</p>`;
  else if (main.stalled) body = '<p class="alert danger">At this budget the balances stop going down (interest and fees eat the payments). Raise the budget.</p>';
  else {
    const order = Object.entries(main.payoff).sort((a, b) => a[1].index - b[1].index);
    const interestBy = {};
    const paidBy = {};
    for (const m of main.months) for (const [id, v] of Object.entries(m.debts)) {
      interestBy[id] = (interestBy[id] || 0) + v.interest;
      paidBy[id] = (paidBy[id] || 0) + v.payment;
    }
    const ids = order.map(([id]) => id);
    body = `
    <section class="stats">
      <div class="stat big"><div class="stat-label">Debt-free</div><div class="stat-value good">${esc(monthLabel(main.debtFree, true))}</div><div class="stat-sub">${main.monthsToDebtFree} months</div></div>
      <div class="stat"><div class="stat-label">Total interest</div><div class="stat-value">${money(main.totalInterest)}</div>${main.totalFees ? `<div class="stat-sub">+ ${money(main.totalFees)} fees</div>` : ''}</div>
      <div class="stat"><div class="stat-label">Total paid</div><div class="stat-value">${money(main.totalPaid)}</div></div>
    </section>
    ${Object.entries(main.deferredCharges || {}).map(([id, amt]) => `<p class="alert danger">${esc(names[id])} won't be paid off before its promo ends. About ${money(amt)} of deferred interest will be charged. Pay it off by ${esc(dateLabel(state.debts.find((d) => d.id === id)?.promoEnd))} to avoid it.</p>`).join('')}
    <section class="card">${chartSvg(main)}</section>
    <section class="card"><h3>Payoff order</h3>
      <div class="table-wrap"><table><thead><tr><th>#</th><th>Debt</th><th>Paid off</th><th class="num">Interest</th><th class="num">Total paid</th></tr></thead><tbody>
      ${order.map(([id, p], i) => `<tr><td>${i + 1}</td><td>${esc(names[id])}</td><td>${esc(monthLabel(p.month))} <small class="muted">(${p.index} mo)</small></td><td class="num">${money(interestBy[id])}</td><td class="num">${money(paidBy[id])}</td></tr>`).join('')}
      </tbody></table></div></section>
    <details class="card"><summary><strong>Month-by-month schedule</strong></summary>
      <div class="table-wrap schedule"><table><thead><tr><th>Month</th>${ids.map((id) => `<th class="num">${esc(names[id])}</th>`).join('')}<th class="num">Paid</th><th class="num">Interest</th><th class="num">Left</th></tr></thead><tbody>
      ${main.months.map((m) => `<tr><td>${esc(monthLabel(m.month))}</td>${ids.map((id) => {
        const v = m.debts[id];
        return `<td class="num">${v ? `${money(v.payment, { cents: false })}<br><small class="muted">${v.balance > 0 ? money(v.balance, { cents: false }) : 'Paid off'}</small>` : ''}</td>`;
      }).join('')}<td class="num">${money(m.paid, { cents: false })}</td><td class="num">${money(m.interest, { cents: false })}</td><td class="num">${money(m.balance, { cents: false })}</td></tr>`).join('')}
      </tbody></table></div></details>`;
  }

  return `
  <h2>Payoff Plan</h2>
  <p class="muted small">Monthly simulation starting next month from today's balances: interest is added, minimums are paid, and the rest of the budget (${money(monthly)}/month) goes to the target (${esc(STRATEGIES[s.strategy])}). The order is checked every month, so a debt moves up when its promo rate ends. Paid-off minimums roll into the next target. Annual fees post in their month; deferred interest is charged if a promo balance is left at the end date.</p>
  ${body}
  <section class="card"><h3>Compare strategies</h3>
    <label class="inline">What if I paid <input id="whatif" data-whatif inputmode="decimal" value="${esc(whatIfBudget)}" placeholder="${plain(s.budgetAmount) || '0.00'}"> per ${periodName}?</label>
    <div class="table-wrap"><table><thead><tr><th>Strategy</th><th>${money(s.budgetAmount)}/${periodName}</th>${whatIfMonthly != null ? `<th>${money(whatIfBudget)}/${periodName}</th>` : ''}</tr></thead><tbody>${cmp}</tbody></table></div>
    <p class="muted small">Avalanche pays the least interest. Snowball pays off small balances sooner, which some people find motivating, but usually costs more.</p>
  </section>`;
}

function renderBudget() {
  const b = budgetSummary(state);
  const s = state.settings;
  const periodName = PERIOD_NAMES[s.budgetPeriod] || 'period';
  const loans = activeDebts(fixedLoans(state.debts));
  const expRows = state.expenses.map((e) => `
    <tr>
      <td><input id="exn-${esc(e.id)}" class="cell-input wide" data-exp="${esc(e.id)}" data-field="name" value="${esc(e.name)}" placeholder="Expense"></td>
      <td class="num"><input id="exa-${esc(e.id)}" class="cell-input" data-exp="${esc(e.id)}" data-field="amount" inputmode="decimal" value="${plain(e.amount)}" placeholder="0.00"></td>
      <td>${freqSelect(`exf-${e.id}`, e.frequency || 'monthly', FREQ_OPTIONS, `data-exp="${esc(e.id)}" data-field="frequency" class="cell-input"`)}</td>
      <td class="num muted">${money(toMonthly(e.amount, e.frequency))}</td>
      <td><button class="icon-btn" data-action="del-exp" data-id="${esc(e.id)}" aria-label="Remove">✕</button></td>
    </tr>`).join('');
  return `
  <h2>Budget</h2>
  <section class="card">
    <h3>Take-home pay</h3>
    <div class="row gap wrap">
      <label class="grow">Per paycheck (after tax) <input id="inc-amt" data-bind="income.amount" data-type="money" inputmode="decimal" value="${plain(state.income.amount)}" placeholder="0.00"></label>
      <label class="grow">Paid ${freqSelect('inc-freq', state.income.frequency, FREQ_OPTIONS.slice(0, 4), 'data-bind="income.frequency"')}</label>
    </div>
  </section>
  <section class="card">
    <div class="section-head"><h3>Monthly costs</h3><button class="btn small" data-action="add-exp">+ Add</button></div>
    <p class="muted small">Rent, utilities, food, insurance, phone, gas, subscriptions… anything that isn't a debt in your payoff plan.</p>
    <div class="table-wrap"><table class="exp-table"><thead><tr><th>Expense</th><th class="num">Amount</th><th>How often</th><th class="num">Per month</th><th></th></tr></thead>
    <tbody>${expRows || '<tr><td colspan="5" class="muted">No expenses yet.</td></tr>'}
    ${loans.map((d) => `<tr class="muted"><td>${esc(d.name)} <span class="pill">Loan</span></td><td class="num">${money(d.minPayment)}</td><td>${esc((FREQ_OPTIONS.find((f) => f[0] === (d.paymentFrequency || 'monthly')) || [])[1])}</td><td class="num">${money(toMonthly(d.minPayment, d.paymentFrequency || 'monthly'))}</td><td></td></tr>`).join('')}
    </tbody></table></div>
  </section>
  <section class="card">
    <h3>What's left for paying down debt</h3>
    <div class="kv"><span>Monthly take-home</span><strong>${money(b.income)}</strong></div>
    <div class="kv"><span>Monthly costs</span><strong>− ${money(b.expenses)}</strong></div>
    ${b.loans ? `<div class="kv"><span>Loans paid on schedule</span><strong>− ${money(b.loans)}</strong></div>` : ''}
    <div class="kv total"><span>Available for debt per month</span><strong>${money(b.available)}</strong></div>
    <div class="kv total"><span>Max debt budget per ${periodName}</span><strong class="good">${money(b.maxPerPeriod)}</strong></div>
    <div class="kv"><span>Minimums per ${periodName} (debts in plan)</span><strong>${money(b.minimumsPerPeriod)}</strong></div>
    <div class="kv"><span>Your debt budget per ${periodName}</span><strong>${money(s.budgetAmount)}</strong></div>
    ${b.income <= 0 ? '<p class="alert warn">Enter your take-home pay to see what you can afford.</p>'
      : b.overBudget ? `<p class="alert danger">Your debt budget is ${money(b.debtBudgetMonthly - b.available)}/month more than you have available.</p>`
      : `<p class="alert ok">Within budget. ${money(b.leftover)}/month left over after the debt budget.</p>`}
    ${b.income > 0 && b.maxPerPeriod > 0 ? `<button class="btn" data-action="use-max">Set debt budget to ${money(b.maxPerPeriod)} per ${periodName}</button>` : ''}
  </section>`;
}

function renderSettings() {
  const s = state.settings;
  return `
  <h2>Settings</h2>
  <section class="card">
    <h3>Plan</h3>
    <label>Strategy ${freqSelect('set-strategy', s.strategy, Object.entries(STRATEGIES), 'data-bind="settings.strategy"')}</label>
    <div class="row gap wrap">
      <label class="grow">Debt budget <input id="set-budget" data-bind="settings.budgetAmount" data-type="money" inputmode="decimal" value="${plain(s.budgetAmount)}" placeholder="0.00"></label>
      <label class="grow">Per ${freqSelect('set-period', s.budgetPeriod, [['weekly', 'Week'], ['biweekly', '2 weeks'], ['semimonthly', 'Half-month'], ['monthly', 'Month']], 'data-bind="settings.budgetPeriod"')}</label>
    </div>
    <p class="muted small">The budget covers minimums plus extra. Match the period to how often you pay, e.g. weekly or each paycheck.</p>
    <div class="row gap wrap">
      <label class="grow">Currency <input id="set-cur" data-bind="settings.currency" value="${esc(s.currency)}" maxlength="3" placeholder="USD"></label>
      <label class="grow">Progress start date <input id="set-start" type="date" data-bind="settings.planStart" value="${esc(s.planStart)}"></label>
    </div>
    <button class="btn small ghost" data-action="reset-baseline">Restart progress from today's balances</button>
  </section>
  <section class="card">
    <h3>Data</h3>
    <p class="muted small">Your data is saved on this server. Export a backup now and then.</p>
    <div class="row gap wrap">
      <button class="btn" data-action="export">Export backup (.json)</button>
      <label class="btn file-btn">Import backup<input type="file" id="importFile" accept="application/json,.json" hidden></label>
      ${!state.debts.length ? '<button class="btn ghost" data-action="load-sample">Load sample data</button>' : ''}
      <button class="btn danger ghost" data-action="erase">Erase all data</button>
    </div>
  </section>
  <section class="card">
    <h3>Account</h3>
    <p>Signed in as <strong>${esc(username)}</strong>.</p>
    <form id="accountForm" class="stack">
      <label>Current password <input name="currentPassword" type="password" autocomplete="current-password" required></label>
      <div class="row gap wrap">
        <label class="grow">New username <input name="newUsername" autocomplete="username" placeholder="${esc(username)}"></label>
        <label class="grow">New password <input name="newPassword" type="password" autocomplete="new-password" minlength="8" placeholder="Leave blank to keep"></label>
      </div>
      <p class="form-error" role="alert"></p>
      <div class="row gap"><button class="btn" type="submit">Update account</button><button class="btn ghost" type="button" data-action="logout">Sign out</button></div>
    </form>
  </section>
  <p class="muted small center">Debt-Ball · Planning tool, not financial advice. Check figures against your statements.</p>`;
}

// ---------------- debt dialog ----------------
const debtDialog = document.getElementById('debtDialog');
const debtForm = document.getElementById('debtForm');

function syncFixedOnly() {
  debtForm.querySelector('.fixed-only').hidden = debtForm.inSnowball.checked;
}
debtForm.inSnowball.addEventListener('change', syncFixedOnly);

function openDebt(id) {
  const d = state.debts.find((x) => x.id === id);
  debtForm.reset();
  debtForm.querySelector('.form-error').textContent = '';
  document.getElementById('debtDialogTitle').textContent = d ? 'Edit debt' : 'Add debt';
  document.getElementById('deleteDebtBtn').hidden = !d;
  const v = d || { inSnowball: true };
  for (const k of ['id', 'name', 'notes', 'promoEnd', 'paymentFrequency', 'annualFeeMonth']) debtForm[k].value = v[k] ?? (k === 'paymentFrequency' ? 'monthly' : '');
  for (const k of ['balance', 'minPayment', 'annualFee']) debtForm[k].value = v[k] != null && v[k] !== '' ? plain(v[k]) || '0.00' : '';
  for (const k of ['apr', 'promoApr', 'dueDay']) debtForm[k].value = v[k] ?? '';
  debtForm.autopay.checked = !!v.autopay;
  debtForm.inSnowball.checked = v.inSnowball !== false;
  debtForm.deferredInterest.checked = !!v.deferredInterest;
  debtForm.querySelector('details.more').open = !!(v.promoApr !== undefined && v.promoApr !== '' || v.annualFee || v.notes);
  syncFixedOnly();
  debtDialog.showModal();
  if (!d) debtForm.name.focus();
}

debtForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const f = debtForm;
  const err = f.querySelector('.form-error');
  const balance = num(f.balance.value, NaN);
  const apr = f.apr.value.trim() === '' ? 0 : num(f.apr.value, NaN);
  const dueDay = f.dueDay.value.trim() === '' ? '' : Math.trunc(num(f.dueDay.value, NaN));
  const promoApr = f.promoApr.value.trim() === '' ? '' : num(f.promoApr.value, NaN);
  if (!f.name.value.trim()) return void (err.textContent = 'Name is required.');
  if (!Number.isFinite(balance) || balance < 0) return void (err.textContent = 'Balance must be a number, 0 or more.');
  if (!Number.isFinite(apr) || apr < 0 || apr > 100) return void (err.textContent = 'APR must be between 0 and 100.');
  if (dueDay !== '' && (!Number.isFinite(dueDay) || dueDay < 1 || dueDay > 31)) return void (err.textContent = 'Due day must be 1-31.');
  if (promoApr !== '' && (!Number.isFinite(promoApr) || promoApr < 0 || promoApr > 100)) return void (err.textContent = 'Promo APR must be between 0 and 100.');
  if (promoApr !== '' && !f.promoEnd.value) return void (err.textContent = 'Add the date the promo rate ends.');

  const existing = state.debts.find((x) => x.id === f.id.value);
  const debt = {
    ...(existing || {}),
    id: existing?.id || uid(),
    name: f.name.value.trim(),
    balance: round2(balance),
    apr,
    minPayment: round2(num(f.minPayment.value)),
    dueDay,
    autopay: f.autopay.checked,
    inSnowball: f.inSnowball.checked,
    paymentFrequency: f.paymentFrequency.value,
    promoApr,
    promoEnd: promoApr === '' ? '' : f.promoEnd.value,
    deferredInterest: f.deferredInterest.checked,
    annualFee: round2(num(f.annualFee.value)),
    annualFeeMonth: f.annualFeeMonth.value,
    notes: f.notes.value.trim(),
    updatedAt: new Date().toISOString(),
  };
  if (existing) {
    Object.assign(existing, debt);
  } else {
    debt.startBalance = debt.balance;
    debt.order = state.debts.length + 1;
    state.debts.push(debt);
  }
  debtDialog.close();
  commit({ snap: true });
  toast(existing ? 'Debt updated' : 'Debt added');
});

document.getElementById('deleteDebtBtn').addEventListener('click', () => {
  const id = debtForm.id.value;
  const d = state.debts.find((x) => x.id === id);
  if (!d || !confirm(`Delete "${d.name}"? Its payment history stays.`)) return;
  state.debts = state.debts.filter((x) => x.id !== id);
  if (state.oneTime.debtId === id) state.oneTime.debtId = '';
  debtDialog.close();
  commit({ snap: true });
});

// ---------------- payment dialog ----------------
const payDialog = document.getElementById('payDialog');
const payForm = document.getElementById('payForm');
function openPay(id, amount) {
  const d = state.debts.find((x) => x.id === id);
  if (!d) return;
  payForm.reset();
  payForm.querySelector('.form-error').textContent = '';
  payForm.debtId.value = id;
  payForm.amount.value = amount ? plain(amount) : '';
  payForm.date.value = todayISO();
  document.getElementById('payDebtName').textContent = `${d.name} · balance ${money(d.balance)}`;
  payDialog.showModal();
  payForm.amount.focus();
}
function recordPayment(id, amount, date = todayISO(), note = '') {
  const d = state.debts.find((x) => x.id === id);
  amount = round2(amount);
  if (!d || !(amount > 0)) return false;
  d.balance = round2(Math.max(0, num(d.balance) - amount));
  d.updatedAt = new Date().toISOString();
  state.payments.push({ id: uid(), date, debtId: id, name: d.name, amount, note });
  return true;
}
payForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const amount = num(payForm.amount.value, NaN);
  if (!(amount > 0)) {
    payForm.querySelector('.form-error').textContent = 'Enter an amount above 0.';
    return;
  }
  recordPayment(payForm.debtId.value, amount, payForm.date.value || todayISO(), payForm.note.value.trim());
  payDialog.close();
  commit({ snap: true });
  toast('Payment recorded');
});

for (const dlg of [debtDialog, payDialog]) {
  dlg.addEventListener('click', (e) => {
    if (e.target.matches('[data-close]') || e.target === dlg) dlg.close();
  });
}

// ---------------- sample data ----------------
function sampleState() {
  const s = defaultState();
  const d = new Date();
  const plus = (days) => isoDate(new Date(d.getFullYear(), d.getMonth(), d.getDate() + days));
  s.settings.budgetAmount = 375;
  s.settings.strategy = 'avalanche';
  s.income = { amount: 2100, frequency: 'biweekly' };
  s.expenses = [
    { id: uid(), name: 'Rent', amount: 1250, frequency: 'monthly' },
    { id: uid(), name: 'Utilities & phone', amount: 260, frequency: 'monthly' },
    { id: uid(), name: 'Groceries', amount: 110, frequency: 'weekly' },
    { id: uid(), name: 'Insurance', amount: 180, frequency: 'monthly' },
    { id: uid(), name: 'Gas', amount: 45, frequency: 'weekly' },
  ];
  const mk = (o) => ({ id: uid(), autopay: false, inSnowball: true, promoApr: '', promoEnd: '', annualFee: 0, annualFeeMonth: '', notes: '', ...o, startBalance: o.balance });
  s.debts = [
    mk({ name: 'Store card (sample)', balance: 420, apr: 29.99, promoApr: 0, promoEnd: plus(45), deferredInterest: true, minPayment: 35, dueDay: 12 }),
    mk({ name: 'Rewards Visa (sample)', balance: 2850, apr: 21.49, minPayment: 85, dueDay: 3, autopay: true }),
    mk({ name: 'Travel card (sample)', balance: 6400, apr: 24.99, minPayment: 190, dueDay: 19, autopay: true, annualFee: 95, annualFeeMonth: String(((d.getMonth() + 5) % 12) + 1) }),
    mk({ name: 'Balance transfer (sample)', balance: 5200, apr: 19.99, promoApr: 2.99, promoEnd: plus(120), minPayment: 110, dueDay: 25 }),
    mk({ name: 'Car loan (sample)', balance: 14500, apr: 6.5, minPayment: 240, paymentFrequency: 'biweekly', dueDay: 8, autopay: true, inSnowball: false }),
  ];
  s.debts.forEach((x, i) => { x.order = i + 1; });
  return s;
}

// ---------------- events ----------------
document.getElementById('tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tab]');
  if (!b) return;
  currentTab = b.dataset.tab;
  render();
  window.scrollTo({ top: 0 });
});

function setPath(path, value) {
  const keys = path.split('.');
  let o = state;
  for (const k of keys.slice(0, -1)) o = o[k];
  o[keys[keys.length - 1]] = value;
}

const view = document.getElementById('view');

view.addEventListener('change', (e) => {
  const el = e.target;
  if (el.id === 'importFile') return importFile(el.files[0]);
  if (el.dataset.bind) {
    let v = el.value;
    if (el.dataset.type === 'money') v = round2(Math.max(0, num(v)));
    if (el.dataset.bind === 'settings.currency') {
      v = v.trim().toUpperCase() || 'USD';
      try { new Intl.NumberFormat(undefined, { style: 'currency', currency: v }); } catch { v = 'USD'; toast('Unknown currency code, using USD'); }
    }
    setPath(el.dataset.bind, v);
    return commit();
  }
  if (el.dataset.debt) {
    const d = state.debts.find((x) => x.id === el.dataset.debt);
    if (!d) return;
    const v = num(el.value, NaN);
    if (!Number.isFinite(v) || v < 0) {
      el.value = plain(d.balance);
      return toast('Enter a number');
    }
    d[el.dataset.field] = round2(v);
    d.updatedAt = new Date().toISOString();
    return commit({ snap: true });
  }
  if (el.dataset.exp) {
    const x = state.expenses.find((i) => i.id === el.dataset.exp);
    if (!x) return;
    x[el.dataset.field] = el.dataset.field === 'amount' ? round2(Math.max(0, num(el.value))) : el.value;
    return commit();
  }
  if (el.dataset.whatif !== undefined) {
    whatIfBudget = el.value.trim() === '' ? '' : String(round2(Math.max(0, num(el.value))));
    return render();
  }
});

view.addEventListener('keydown', (e) => {
  // Enter in a field commits it (mobile keyboards often lack Tab).
  if (e.key === 'Enter' && e.target.matches('input:not([type=file])') && !e.target.form) e.target.blur();
});

view.addEventListener('submit', async (e) => {
  if (e.target.id !== 'accountForm') return;
  e.preventDefault();
  const f = e.target;
  const err = f.querySelector('.form-error');
  err.textContent = '';
  try {
    const r = await api('/api/account', {
      method: 'POST',
      body: { currentPassword: f.currentPassword.value, newUsername: f.newUsername.value.trim() || undefined, newPassword: f.newPassword.value || undefined },
    });
    username = r.username;
    toast('Account updated. Other devices are signed out.');
    render();
  } catch (x) {
    err.textContent = x.message;
  }
});

view.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-action]');
  if (!b) return;
  const { action, id } = b.dataset;
  switch (action) {
    case 'add-debt': return openDebt(null);
    case 'edit-debt': return openDebt(id);
    case 'pay': return openPay(id);
    case 'mark-paid': {
      const amt = num(b.dataset.amount);
      const d = state.debts.find((x) => x.id === id);
      if (!d || !confirm(`Record a ${money(amt)} payment to ${d.name}?`)) return;
      recordPayment(id, amt);
      commit({ snap: true });
      return toast(`${money(amt)} recorded`);
    }
    case 'undo-payment': {
      const p = state.payments.find((x) => x.id === id);
      if (!p || !confirm(`Undo ${money(p.amount)} to ${p.name}? The amount is added back to its balance.`)) return;
      const d = state.debts.find((x) => x.id === p.debtId);
      if (d) d.balance = round2(num(d.balance) + num(p.amount));
      state.payments = state.payments.filter((x) => x.id !== id);
      return commit({ snap: true });
    }
    case 'clear-onetime':
      state.oneTime = { amount: 0, debtId: '', note: '' };
      return commit();
    case 'move': {
      const list = orderDebts(planDebts(state.debts).filter((d) => num(d.balance) > 0.005), 'custom');
      const i = list.findIndex((d) => d.id === id);
      const j = i + Number(b.dataset.dir);
      if (i < 0 || j < 0 || j >= list.length) return;
      [list[i], list[j]] = [list[j], list[i]];
      list.forEach((d, k) => { d.order = k + 1; });
      return commit();
    }
    case 'set-strategy':
      state.settings.strategy = b.dataset.value;
      return commit();
    case 'add-exp':
      state.expenses.push({ id: uid(), name: '', amount: 0, frequency: 'monthly' });
      commit();
      return document.getElementById(`exn-${state.expenses[state.expenses.length - 1].id}`)?.focus();
    case 'del-exp':
      state.expenses = state.expenses.filter((x) => x.id !== id);
      return commit();
    case 'use-max': {
      const b2 = budgetSummary(state);
      state.settings.budgetAmount = Math.floor(b2.maxPerPeriod * 100) / 100;
      commit();
      return toast('Debt budget updated');
    }
    case 'reset-baseline':
      if (!confirm("Restart progress tracking from today's balances?")) return;
      for (const d of state.debts) d.startBalance = round2(num(d.balance));
      state.settings.planStart = todayISO();
      return commit({ snap: true });
    case 'load-sample':
      if (state.debts.length && !confirm('Replace your data with sample data?')) return;
      state = sampleState();
      commit({ snap: true });
      return toast('Sample data loaded. Erase it in Settings when you are ready.');
    case 'export': {
      const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `debt-ball-backup-${todayISO()}.json`;
      a.click();
      return setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    }
    case 'erase':
      if (!confirm('Erase all debts, budget and history? Export a backup first if you might need it.')) return;
      if (prompt('Type ERASE to confirm') !== 'ERASE') return;
      state = defaultState();
      whatIfBudget = '';
      return commit();
    case 'logout':
      await api('/api/logout', { method: 'POST', body: {} }).catch(() => {});
      state = defaultState();
      return showAuth(false);
    default:
  }
});

async function importFile(file) {
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (!data || typeof data !== 'object' || !Array.isArray(data.debts)) throw new Error('Not a Debt-Ball backup');
    if (!confirm(`Replace current data with this backup (${data.debts.length} debts)?`)) return;
    state = normalize(data);
    commit();
    toast('Backup imported');
  } catch (x) {
    toast(`Import failed: ${x.message}`);
  }
}

// ---------------- boot ----------------
(async function boot() {
  try {
    const s = await (await fetch('/api/session', { credentials: 'same-origin' })).json();
    if (s.authenticated) {
      username = s.username;
      await startApp();
    } else {
      showAuth(s.setupRequired);
    }
  } catch {
    document.body.innerHTML = '<p class="boot-error">Can\'t reach the Debt-Ball server.</p>';
  }
}());
