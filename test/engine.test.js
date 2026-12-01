import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  round2, simulate, orderDebts, effectiveApr, periodPlan, nextDueDate, toMonthly, budgetSummary, isoDate, planDebts, alerts, rankingApr,
} from '../public/engine.js';

const debts = [
  { id: 'a', name: 'Card A', balance: 500, apr: 20, minPayment: 25, dueDay: 5 },
  { id: 'b', name: 'Card B', balance: 3000, apr: 28, minPayment: 90, dueDay: 15, autopay: true },
  { id: 'c', name: 'Loan C', balance: 8000, apr: 9, minPayment: 160, dueDay: 28 },
];

test('snowball orders by smallest balance, avalanche by highest APR', () => {
  assert.deepEqual(orderDebts(debts, 'snowball').map((d) => d.id), ['a', 'b', 'c']);
  assert.deepEqual(orderDebts(debts, 'avalanche').map((d) => d.id), ['b', 'a', 'c']);
  const custom = debts.map((d, i) => ({ ...d, order: [3, 1, 2][i] }));
  assert.deepEqual(orderDebts(custom, 'custom').map((d) => d.id), ['b', 'c', 'a']);
});

test('promo APR applies until its end date', () => {
  const d = { apr: 24, promoApr: 0, promoEnd: '2027-03-01' };
  assert.equal(effectiveApr(d, '2027-02-01'), 0);
  assert.equal(effectiveApr(d, '2027-03-01'), 24);
  assert.equal(effectiveApr({ apr: 18, promoApr: '' }, '2027-01-01'), 18);
});

test('zero-interest debt pays off in ceil(balance / budget) months', () => {
  const r = simulate([{ id: 'x', balance: 1000, apr: 0, minPayment: 50 }], { monthlyBudget: 300, startDate: '2027-01-01' });
  assert.equal(r.monthsToDebtFree, 4);
  assert.equal(r.debtFree, '2027-04');
  assert.equal(r.totalInterest, 0);
  assert.equal(r.totalPaid, 1000);
});

test('total paid equals starting balance plus interest', () => {
  const r = simulate(debts, { strategy: 'snowball', monthlyBudget: 600, startDate: '2027-01-01' });
  const start = debts.reduce((s, d) => s + d.balance, 0);
  assert.ok(r.debtFree);
  assert.ok(Math.abs(r.totalPaid - (start + r.totalInterest)) < 0.05);
  assert.ok(r.payoff.a.index < r.payoff.b.index && r.payoff.b.index <= r.payoff.c.index);
});

test('avalanche never pays more interest than snowball on the same budget', () => {
  const s = simulate(debts, { strategy: 'snowball', monthlyBudget: 600, startDate: '2027-01-01' });
  const a = simulate(debts, { strategy: 'avalanche', monthlyBudget: 600, startDate: '2027-01-01' });
  assert.ok(a.totalInterest <= s.totalInterest + 0.01);
});

test('budget below interest is flagged as stalled / shortfall', () => {
  const r = simulate([{ id: 'x', balance: 10000, apr: 30, minPayment: 300 }], { monthlyBudget: 100 });
  assert.equal(r.shortfall, true);
  assert.equal(r.stalled, true);
  assert.equal(r.debtFree, null);
});

test('one-month check against hand math', () => {
  // 1000 @ 12% => 10.00 interest; pay 100 => 910.00
  const r = simulate([{ id: 'x', balance: 1000, apr: 12, minPayment: 25 }], { monthlyBudget: 100, startDate: '2027-01-01' });
  assert.equal(r.months[0].interest, 10);
  assert.equal(r.months[0].balance, 910);
});

test('nextDueDate rolls to next month and clamps day 31', () => {
  assert.equal(isoDate(nextDueDate(5, new Date(2027, 0, 10))), '2027-02-05');
  assert.equal(isoDate(nextDueDate(10, new Date(2027, 0, 10))), '2027-01-10');
  assert.equal(isoDate(nextDueDate(31, new Date(2027, 1, 3))), '2027-02-28');
  assert.equal(nextDueDate('', new Date()), null);
});

test('period plan: set-asides, extra to target, non-autopay minimum due', () => {
  const p = periodPlan(debts, { strategy: 'snowball', budgetAmount: 200, budgetPeriod: 'weekly', today: new Date(2027, 0, 1) });
  // set-aside = (25+90+160) * 12/52 = 63.46
  assert.equal(p.setAsideTotal, 63.46);
  assert.equal(p.target.id, 'a');
  const a = p.rows.find((r) => r.id === 'a');
  assert.equal(a.extra, 136.54);
  assert.equal(a.dueThisPeriod, true); // due on the 5th
  assert.equal(a.payNow, 161.54); // extra + $25 min (no autopay)
  const b = p.rows.find((r) => r.id === 'b');
  assert.equal(b.payNow, 0);
});

test('extra cascades when it exceeds the target balance', () => {
  const p = periodPlan([{ id: 's', balance: 50, apr: 10, minPayment: 0 }, { id: 't', balance: 500, apr: 10, minPayment: 0 }], {
    budgetAmount: 200, budgetPeriod: 'weekly', today: new Date(2027, 0, 1),
  });
  assert.equal(p.rows[0].extra, 50);
  assert.equal(p.rows[1].extra, 150);
});

test('budget summary converts frequencies to monthly', () => {
  assert.equal(Math.round(toMonthly(1200, 'biweekly') * 100) / 100, 2600);
  const s = budgetSummary({
    income: { amount: 1200, frequency: 'biweekly' },
    expenses: [{ amount: 1000, frequency: 'monthly' }, { amount: 50, frequency: 'weekly' }],
    debts,
    settings: { budgetAmount: 150, budgetPeriod: 'weekly' },
  });
  assert.equal(s.income, 2600);
  assert.equal(s.expenses, 1216.67);
  assert.equal(s.minimums, 275);
  assert.equal(s.debtBudgetMonthly, 650);
});

test('one-time extra goes to the chosen debt and cascades past its balance', () => {
  const p = periodPlan([
    { id: 's', balance: 100, apr: 10, minPayment: 0 },
    { id: 't', balance: 500, apr: 10, minPayment: 0 },
    { id: 'u', balance: 900, apr: 10, minPayment: 0 },
  ], { budgetAmount: 50, budgetPeriod: 'weekly', today: new Date(2027, 0, 1), oneTimeAmount: 1000, oneTimeDebtId: 'u' });
  const by = Object.fromEntries(p.rows.map((r) => [r.id, r]));
  assert.equal(by.s.extra, 50);
  assert.equal(by.u.oneTime, 900);
  assert.equal(by.s.oneTime, 50); // 100 balance - 50 extra
  assert.equal(by.t.oneTime, 50);
  assert.equal(p.unusedExtra, 0);
  assert.ok(p.rows.every((r) => r.payNow <= r.balance));
});

test('fixed loans are excluded from the snowball and counted in the budget', () => {
  const state = {
    debts: [...debts, { id: 'car', balance: 20000, apr: 6, minPayment: 300, paymentFrequency: 'biweekly', inSnowball: false }],
    income: { amount: 2000, frequency: 'biweekly' },
    expenses: [{ amount: 1000, frequency: 'monthly' }],
    settings: { budgetAmount: 300, budgetPeriod: 'weekly' },
  };
  const b = budgetSummary(state);
  assert.equal(b.loans, 650);
  assert.equal(b.available, 4333.33 - 1000 - 650 + 0.0); // 2683.33
  assert.equal(b.minimums, 275); // car loan not included
  assert.equal(planDebts(state.debts).length, 3);
});

test('annual fee is added in its month', () => {
  const r = simulate([{ id: 'x', balance: 1000, apr: 0, minPayment: 0, annualFee: 95, annualFeeMonth: 2 }], { monthlyBudget: 100, startDate: '2027-01-01' });
  assert.equal(r.months[1].fees, 95);
  assert.equal(r.totalFees, 95);
  assert.equal(r.totalPaid, 1095);
});

test('alerts flag promos ending soon, missing minimums and budget shortfall', () => {
  const a = alerts({
    debts: [{ id: 'p', name: 'Promo', balance: 300, apr: 26, promoApr: 0, promoEnd: '2027-01-20', deferredInterest: true, minPayment: 0, dueDay: 3 }],
    settings: { budgetAmount: 10, budgetPeriod: 'weekly' },
  }, new Date(2027, 0, 1));
  const text = a.map((x) => x.text).join('\n');
  assert.match(text, /promo rate ends 2027-01-20 \(19 days\)/);
  assert.match(text, /Deferred interest/);
  assert.match(text, /no minimum payment/);
});

// ---------- avalanche ----------

test('avalanche is the default: extra goes to the highest APR', () => {
  const p = periodPlan(debts, { budgetAmount: 200, budgetPeriod: 'weekly', today: new Date(2027, 0, 1) });
  assert.equal(p.target.id, 'b'); // 28% beats 20% and 9%
  assert.equal(p.rows.find((r) => r.id === 'b').extra, 136.54);
  assert.equal(p.rows.find((r) => r.id === 'a').extra, 0);
  const r = simulate(debts, { monthlyBudget: 600, startDate: '2027-01-01' });
  assert.equal(r.strategy, 'avalanche');
  assert.ok(r.payoff.b.index <= r.payoff.a.index);
});

test('avalanche ties on APR go to the smaller balance', () => {
  const o = orderDebts([{ id: 'big', balance: 900, apr: 20 }, { id: 'small', balance: 100, apr: 20 }], 'avalanche', '2027-01-01');
  assert.deepEqual(o.map((d) => d.id), ['small', 'big']);
});

test('promo debt moves up the avalanche when its promo ends', () => {
  const ds = [
    { id: 'bt', balance: 3000, apr: 27, promoApr: 2.99, promoEnd: '2027-03-15', minPayment: 60 },
    { id: 'card', balance: 3000, apr: 22, minPayment: 60 },
  ];
  assert.deepEqual(orderDebts(ds, 'avalanche', '2027-03-01').map((d) => d.id), ['card', 'bt']);
  assert.deepEqual(orderDebts(ds, 'avalanche', '2027-04-01').map((d) => d.id), ['bt', 'card']);
  const r = simulate(ds, { monthlyBudget: 400, startDate: '2027-01-01' });
  // Jan-Mar extra goes to the 22% card, from April to the now-27% balance transfer.
  assert.ok(r.months[0].debts.card.payment > 60 && r.months[0].debts.bt.payment === 60);
  assert.ok(r.months[3].debts.bt.payment > 60);
});

test('deferred-interest promo ranks at its regular APR', () => {
  const store = { id: 's', balance: 400, apr: 29.99, promoApr: 0, promoEnd: '2027-06-01', deferredInterest: true };
  const zeroBT = { id: 'z', balance: 400, apr: 29.99, promoApr: 0, promoEnd: '2027-06-01' };
  assert.equal(rankingApr(store, '2027-01-01'), 29.99);
  assert.equal(rankingApr(zeroBT, '2027-01-01'), 0);
  const o = orderDebts([zeroBT, { id: 'c', balance: 5000, apr: 21 }, store], 'avalanche', '2027-01-01');
  assert.deepEqual(o.map((d) => d.id), ['s', 'c', 'z']);
});

test('deferred interest is charged when the promo ends unpaid, forgiven when paid', () => {
  const store = { id: 's', balance: 1200, apr: 24, promoApr: 0, promoEnd: '2027-04-01', deferredInterest: true, minPayment: 100 };
  // $100/month cannot clear $1,200 by April: Jan-Mar back interest = 24.00 + 22.00 + 20.00 = 66.00
  const unpaid = simulate([store], { monthlyBudget: 100, startDate: '2027-01-01' });
  assert.equal(unpaid.months[0].interest, 0);
  assert.equal(unpaid.deferredCharges.s, 66);
  assert.equal(unpaid.months[3].interest, round2(66 + 900 * 0.02));
  // $500/month pays it off in March: no back interest.
  const paid = simulate([store], { monthlyBudget: 500, startDate: '2027-01-01' });
  assert.equal(paid.totalInterest, 0);
  assert.deepEqual(paid.deferredCharges, {});
});

test('avalanche pays no more interest than any fixed payoff order', () => {
  const ds = [
    { id: 'a', balance: 2500, apr: 15, minPayment: 50 },
    { id: 'b', balance: 6000, apr: 26, minPayment: 150 },
    { id: 'c', balance: 900, apr: 9, minPayment: 30 },
    { id: 'd', balance: 4000, apr: 21, minPayment: 100 },
  ];
  const perms = (xs) => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => perms([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])));
  const av = simulate(ds, { strategy: 'avalanche', monthlyBudget: 700, startDate: '2027-01-01' });
  for (const order of perms(ds.map((d) => d.id))) {
    const custom = ds.map((d) => ({ ...d, order: order.indexOf(d.id) }));
    const r = simulate(custom, { strategy: 'custom', monthlyBudget: 700, startDate: '2027-01-01' });
    assert.ok(av.totalInterest <= r.totalInterest + 0.01, `order ${order.join('')} beat avalanche`);
  }
});
