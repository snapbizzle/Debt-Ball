// Debt payoff engine. Pure functions, no DOM: runs in the browser and in Node (tests).

export const PERIODS = { weekly: 52, biweekly: 26, semimonthly: 24, monthly: 12, quarterly: 4, annually: 1 };

export const STRATEGIES = {
  avalanche: 'Avalanche (highest APR first)',
  snowball: 'Snowball (smallest balance first)',
  custom: 'Custom order',
};

const EPS = 0.005;

export function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

export function num(v, fallback = 0) {
  const n = typeof v === 'string' ? parseFloat(v.replace(/[$,\s]/g, '')) : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** Convert an amount paid `freq` times per year to a monthly amount. */
export function toMonthly(amount, freq = 'monthly') {
  return (num(amount) * (PERIODS[freq] ?? 12)) / 12;
}

export function pad2(n) {
  return String(n).padStart(2, '0');
}

export function isoDate(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** Parse YYYY-MM-DD as a local date (avoids UTC shift). */
export function parseISO(s) {
  if (!s || typeof s !== 'string') return null;
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

/** APR in effect on a given ISO date, honoring an optional promo rate that ends on promoEnd. */
export function effectiveApr(debt, iso) {
  const hasPromo = debt.promoApr !== '' && debt.promoApr != null && Number.isFinite(num(debt.promoApr, NaN));
  if (hasPromo && debt.promoEnd && iso < debt.promoEnd) return num(debt.promoApr);
  return num(debt.apr);
}

export function activeDebts(debts) {
  return (debts || []).filter((d) => num(d.balance) > EPS);
}

/** Debts in the payoff plan (others, like a low-rate car loan, are just paid on schedule). `inSnowball` is the stored field name. */
export function planDebts(debts) {
  return (debts || []).filter((d) => d.inSnowball !== false);
}

export function fixedLoans(debts) {
  return (debts || []).filter((d) => d.inSnowball === false);
}

/** Convert a per-period amount to another period (e.g. weekly budget -> per paycheck). */
export function convertPeriod(amount, fromFreq, toFreq) {
  return (num(amount) * (PERIODS[fromFreq] ?? 12)) / (PERIODS[toFreq] ?? 12);
}

export function promoActive(debt, iso) {
  return debt.promoApr !== '' && debt.promoApr != null && Number.isFinite(num(debt.promoApr, NaN)) && !!debt.promoEnd && iso < debt.promoEnd;
}

/**
 * APR used to rank debts for the avalanche. A deferred-interest promo is ranked at its regular
 * APR: if it isn't paid off by the end date, interest is charged back at that rate, so its true
 * cost is the regular rate, not the promo rate.
 */
export function rankingApr(debt, iso) {
  if (debt.deferredInterest && promoActive(debt, iso)) return num(debt.apr);
  return effectiveApr(debt, iso);
}

/** Order debts for receiving extra payments. Ties break by the other key so results are stable. */
export function orderDebts(debts, strategy = 'avalanche', iso = isoDate(new Date()), balKey = 'balance') {
  const list = [...debts];
  const bal = (d) => num(d[balKey]);
  const idx = new Map(debts.map((d, i) => [d, i]));
  const byIdx = (a, b) => idx.get(a) - idx.get(b);
  if (strategy === 'avalanche') {
    // Highest rate first; equal rates go to the smaller balance (frees a minimum sooner).
    list.sort((a, b) => rankingApr(b, iso) - rankingApr(a, iso) || bal(a) - bal(b) || byIdx(a, b));
  } else if (strategy === 'custom') {
    const ord = (d) => (Number.isFinite(num(d.order, NaN)) ? num(d.order) : Infinity);
    list.sort((a, b) => ord(a) - ord(b) || bal(a) - bal(b) || byIdx(a, b));
  } else {
    list.sort((a, b) => bal(a) - bal(b) || effectiveApr(b, iso) - effectiveApr(a, iso) || byIdx(a, b));
  }
  return list;
}

/**
 * Month-by-month payoff simulation.
 * Each month: interest accrues on the balance, minimums are paid, then everything left in the
 * monthly budget goes to the debts in strategy order (cascading when a debt is paid off).
 * Because the budget stays fixed, minimums freed by paid-off debts roll into the next target.
 * Deferred-interest promos: interest builds at the regular APR during the promo and is charged in
 * full if any balance is left when the promo ends.
 */
export function simulate(debts, { strategy = 'avalanche', monthlyBudget = 0, startDate, maxMonths = 600 } = {}) {
  const ds = activeDebts(debts).map((d) => ({ ...d, bal: round2(num(d.balance)) }));
  const start = parseISO(startDate) || new Date();
  let y = start.getFullYear();
  let m = start.getMonth();
  const budget = num(monthlyBudget);
  const minTotal = round2(ds.reduce((s, d) => s + num(d.minPayment), 0));

  const months = [];
  const payoff = {};
  let totalInterest = 0;
  let totalFees = 0;
  let totalPaid = 0;
  let stalled = false;
  let bestTotal = Infinity;
  let monthsWithoutProgress = 0;

  for (let i = 0; i < maxMonths && ds.some((d) => d.bal > EPS); i++) {
    const label = `${y}-${pad2(m + 1)}`;
    const iso = `${label}-01`;
    const row = { month: label, interest: 0, fees: 0, paid: 0, balance: 0, debts: {} };

    for (const d of ds) {
      if (d.bal <= EPS) continue;
      const fee = num(d.annualFee) > 0 && Math.trunc(num(d.annualFeeMonth)) === m + 1 ? round2(num(d.annualFee)) : 0;
      let interest = round2((d.bal * effectiveApr(d, iso)) / 100 / 12);
      if (d.deferredInterest && d.promoEnd) {
        if (promoActive(d, iso)) {
          // Interest builds up quietly at the regular APR while the promo runs.
          d.deferredAccrued = round2((d.deferredAccrued || 0) + (d.bal * num(d.apr)) / 100 / 12);
        } else if (!d.deferredSettled) {
          // Promo has ended with a balance left: the deferred interest is charged.
          interest = round2(interest + (d.deferredAccrued || 0));
          d.deferredCharged = d.deferredAccrued || 0;
          d.deferredSettled = true;
        }
      }
      d.bal = round2(d.bal + interest + fee);
      row.debts[d.id] = { interest, fee, payment: 0, balance: d.bal };
      row.interest += interest;
      row.fees += fee;
    }

    let avail = budget;
    const pay = (d, amt) => {
      amt = round2(Math.min(amt, d.bal, avail));
      if (amt <= 0) return;
      d.bal = round2(d.bal - amt);
      avail = round2(avail - amt);
      row.debts[d.id].payment = round2(row.debts[d.id].payment + amt);
      row.paid += amt;
    };

    for (const d of ds) if (d.bal > EPS) pay(d, num(d.minPayment));
    for (const d of orderDebts(ds.filter((x) => x.bal > EPS), strategy, iso, 'bal')) {
      if (avail <= EPS) break;
      pay(d, avail);
    }

    for (const d of ds) {
      if (!row.debts[d.id]) continue;
      row.debts[d.id].balance = d.bal;
      if (d.bal <= EPS && !payoff[d.id]) payoff[d.id] = { month: label, index: i + 1 };
    }
    row.interest = round2(row.interest);
    row.fees = round2(row.fees);
    row.paid = round2(row.paid);
    row.balance = round2(ds.reduce((s, d) => s + Math.max(0, d.bal), 0));
    row.unused = round2(avail);
    totalInterest += row.interest;
    totalFees += row.fees;
    totalPaid += row.paid;
    months.push(row);

    if (row.balance < bestTotal - EPS) {
      bestTotal = row.balance;
      monthsWithoutProgress = 0;
    } else if (++monthsWithoutProgress >= 12) {
      stalled = true;
      break;
    }

    m += 1;
    if (m > 11) {
      m = 0;
      y += 1;
    }
  }

  const done = !ds.some((d) => d.bal > EPS);
  const deferredCharges = Object.fromEntries(ds.filter((d) => d.deferredCharged > 0).map((d) => [d.id, round2(d.deferredCharged)]));
  return {
    deferredCharges,
    strategy,
    monthlyBudget: round2(budget),
    minTotal,
    shortfall: budget + EPS < minTotal,
    months,
    payoff,
    totalInterest: round2(totalInterest),
    totalFees: round2(totalFees),
    totalPaid: round2(totalPaid),
    debtFree: done && months.length ? months[months.length - 1].month : null,
    monthsToDebtFree: done ? months.length : null,
    stalled: stalled || (!done && months.length >= maxMonths),
  };
}

/** Next due date for a day-of-month on or after `today`. Day 31 clamps to short months. */
export function nextDueDate(dueDay, today = new Date()) {
  const day = Math.trunc(num(dueDay, 0));
  if (day < 1 || day > 31) return null;
  const t = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const clamp = (yy, mm) => new Date(yy, mm, Math.min(day, new Date(yy, mm + 1, 0).getDate()));
  let d = clamp(t.getFullYear(), t.getMonth());
  if (d < t) d = clamp(t.getFullYear(), t.getMonth() + 1);
  return d;
}

/**
 * What to pay in the current budget period (week, two weeks, month...).
 * Set-aside = each debt's monthly minimum spread across periods (min x 12 / periods-per-year).
 * Extra = budget - total set-aside, sent to the first debt in strategy order and cascading.
 * One-time extra (e.g. a reimbursement) goes to the chosen debt, or the target if none is chosen,
 * then cascades in strategy order.
 * Pay now = extra + the minimum for non-autopay debts due within this period, capped at balance.
 */
export function periodPlan(debts, {
  strategy = 'avalanche', budgetAmount = 0, budgetPeriod = 'weekly', today = new Date(),
  oneTimeAmount = 0, oneTimeDebtId = '',
} = {}) {
  const ppy = PERIODS[budgetPeriod] ?? 52;
  const windowDays = Math.max(7, Math.round(365 / ppy));
  const iso = isoDate(today);
  const t0 = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const active = activeDebts(debts);
  const rows = new Map();

  for (const d of active) {
    const due = nextDueDate(d.dueDay, today);
    const daysUntil = due ? Math.round((due - t0) / 86400000) : null;
    rows.set(d.id, {
      id: d.id,
      name: d.name,
      balance: round2(num(d.balance)),
      apr: effectiveApr(d, iso),
      autopay: !!d.autopay,
      minPayment: num(d.minPayment),
      dueDate: due ? isoDate(due) : null,
      daysUntil,
      dueThisPeriod: daysUntil != null && daysUntil < windowDays,
      setAside: round2((num(d.minPayment) * 12) / ppy),
      extra: 0,
      oneTime: 0,
      payNow: 0,
    });
  }

  const setAsideTotal = round2([...rows.values()].reduce((s, r) => s + r.setAside, 0));
  let extra = round2(num(budgetAmount) - setAsideTotal);
  const shortfall = extra < -EPS;
  const shortfallAmount = shortfall ? round2(-extra) : 0;
  if (extra < 0) extra = 0;

  const order = orderDebts(active, strategy, iso);
  // Room left on each debt so extra + one-time never exceed the balance.
  const room = (r) => round2(r.balance - r.extra - r.oneTime);

  for (const d of order) {
    if (extra <= EPS) break;
    const r = rows.get(d.id);
    const amt = round2(Math.min(extra, room(r)));
    r.extra = round2(r.extra + amt);
    extra = round2(extra - amt);
  }

  let oneTime = round2(Math.max(0, num(oneTimeAmount)));
  const chosen = rows.get(oneTimeDebtId);
  const oneTimeOrder = chosen ? [chosen, ...order.map((d) => rows.get(d.id)).filter((r) => r !== chosen)] : order.map((d) => rows.get(d.id));
  for (const r of oneTimeOrder) {
    if (oneTime <= EPS) break;
    const amt = round2(Math.min(oneTime, room(r)));
    r.oneTime = round2(r.oneTime + amt);
    oneTime = round2(oneTime - amt);
  }

  for (const r of rows.values()) {
    const minDue = !r.autopay && r.dueThisPeriod ? r.minPayment : 0;
    r.minDueNow = round2(Math.min(minDue, r.balance));
    r.payNow = round2(Math.min(r.balance, r.extra + r.oneTime + minDue));
    r.autopayCovers = r.autopay && r.dueThisPeriod ? round2(Math.min(r.minPayment, r.balance)) : 0;
  }

  const list = order.map((d) => rows.get(d.id));
  return {
    rows: list,
    target: list.find((r) => r.extra > 0) || list[0] || null,
    setAsideTotal,
    extraTotal: round2(list.reduce((s, r) => s + r.extra, 0)),
    oneTimeTotal: round2(list.reduce((s, r) => s + r.oneTime, 0)),
    payNowTotal: round2(list.reduce((s, r) => s + r.payNow, 0)),
    autopayTotal: round2(list.reduce((s, r) => s + r.autopayCovers, 0)),
    unusedExtra: round2(extra + oneTime),
    shortfall,
    shortfallAmount,
    windowDays,
  };
}

/** Monthly income, expenses, fixed loan payments, and what is left for the payoff plan. */
export function budgetSummary(state) {
  const debts = state?.debts || [];
  const income = toMonthly(state?.income?.amount, state?.income?.frequency || 'biweekly');
  const expenses = (state?.expenses || []).reduce((s, e) => s + toMonthly(e.amount, e.frequency || 'monthly'), 0);
  const loans = activeDebts(fixedLoans(debts)).reduce((s, d) => s + toMonthly(d.minPayment, d.paymentFrequency || 'monthly'), 0);
  const minimums = activeDebts(planDebts(debts)).reduce((s, d) => s + num(d.minPayment), 0);
  const period = state?.settings?.budgetPeriod || 'weekly';
  const debtBudgetMonthly = toMonthly(state?.settings?.budgetAmount, period);
  const available = income - expenses - loans;
  return {
    income: round2(income),
    expenses: round2(expenses),
    loans: round2(loans),
    available: round2(available),
    maxPerPeriod: round2(convertPeriod(available, 'monthly', period)),
    minimums: round2(minimums),
    minimumsPerPeriod: round2(convertPeriod(minimums, 'monthly', period)),
    debtBudgetMonthly: round2(debtBudgetMonthly),
    leftover: round2(available - debtBudgetMonthly),
    overBudget: income > 0 && debtBudgetMonthly > available + EPS,
  };
}

/** Plain-language warnings worth showing on the dashboard. */
export function alerts(state, today = new Date()) {
  const out = [];
  const iso = isoDate(today);
  const t0 = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const debts = activeDebts(state?.debts);
  for (const d of debts) {
    const name = d.name || 'Unnamed debt';
    if (d.promoEnd && d.promoApr !== '' && d.promoApr != null) {
      const end = parseISO(d.promoEnd);
      const days = end ? Math.round((end - t0) / 86400000) : null;
      if (days != null && days >= 0 && days <= 60) {
        out.push({
          level: days <= 14 ? 'danger' : 'warn',
          text: `${name}: promo rate ends ${d.promoEnd} (${days} day${days === 1 ? '' : 's'}). Rate goes to ${num(d.apr)}%.${d.deferredInterest ? ' Deferred interest: pay the promo balance in full before then.' : ''}`,
        });
      }
    }
    if (d.inSnowball !== false && !(num(d.minPayment) > 0)) out.push({ level: 'warn', text: `${name}: no minimum payment entered. Add it from the statement.` });
    if (!(num(d.dueDay) >= 1)) out.push({ level: 'warn', text: `${name}: no due day entered.` });
  }
  const s = state?.settings || {};
  const plan = periodPlan(planDebts(debts), { ...s, today });
  if (debts.length && !(num(s.budgetAmount) > 0)) out.push({ level: 'warn', text: 'Set your debt budget in Settings to get a plan.' });
  else if (plan.shortfall) out.push({ level: 'danger', text: `Your budget is ${plan.shortfallAmount.toFixed(2)} short of the minimum payments this period.` });
  const b = budgetSummary(state);
  if (b.overBudget) out.push({ level: 'warn', text: 'Your debt budget is more than the Budget tab says you can afford.' });
  return out.sort((a, b2) => (a.level === 'danger' ? -1 : 0) - (b2.level === 'danger' ? -1 : 0));
}
