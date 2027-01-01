'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync(require('node:path').join(__dirname, '..', 'index.html'), 'utf8');
const match = html.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(match, 'Homeflow inline script must exist');

function boot(seed, failWrites = false) {
  const elements = new Map();
  const storage = new Map();
  if (seed) storage.set('lknzmzd.homeflow.v1', JSON.stringify(seed));
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, { innerHTML: '', textContent: '', onclick: null, onchange: null });
      return elements.get(id);
    },
    addEventListener() {},
  };
  const sandbox = {
    document,
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => { if (failWrites) throw new Error('QuotaExceededError'); storage.set(key, value); } },
    crypto: { randomUUID: () => 'generated-id' },
    alert() {}, confirm: () => true,
    Intl, Date, Number, String, Object, Array, Math, JSON, Map, Set,
  };
  const source = match[1].replace(/;render\(\)\}\)\(\);\s*$/, ';globalThis.__homeflowTest={get data(){return data},validateBackup,monthlyExpenses,payBill,unpayBill,linkedExpense,overview,shiftMonth,monthlyReport,updateExpense,updateUtility,setSelectedMonth:ym=>{selectedMonth=ym},canChangeCurrency,save};render()})();');
  assert.notEqual(source, match[1], 'test hook must be injected');
  vm.runInNewContext(source, sandbox, { timeout: 1000 });
  return sandbox.__homeflowTest;
}
const sample = () => ({
  expenses: [], utilities: [], meters: [], tasks: [], shopping: [],
  settings: { home: 'Test household', currency: 'EUR', budget: 1000 }
});
const expense = (id = 'e1') => ({ id, name: 'Rent', category: 'Rent', date: '2026-12-01', amount: 500, repeat: 'none' });
const bill = (id = 'b1') => ({ id, name: 'Electricity', type: 'Electricity', due: '2026-12-15', amount: 80, paid: false });

test('fresh app boots and renders dashboard', () => {
  const app = boot();
  assert.equal(app.data.expenses.length, 0);
  assert.match(app.overview(), /Monthly spending/);
});
test('recurring expense is counted in later months, not earlier months', () => {
  const d = sample();
  d.expenses.push({ ...expense(), repeat: 'monthly' });
  const app = boot(d);
  assert.equal(app.monthlyExpenses('2026-11').length, 0);
  assert.equal(app.monthlyExpenses('2026-12').length, 1);
  assert.equal(app.monthlyExpenses('2027-01').length, 1);
});
test('utility payment creates exactly one linked expense and reversal removes it', () => {
  const d = sample(); d.utilities.push(bill());
  const app = boot(d); const b = app.data.utilities[0];
  app.payBill(b);
  app.payBill(b);
  assert.equal(app.data.expenses.length, 1);
  assert.equal(app.data.expenses[0].utilityBillId, b.id);
  assert.equal(b.linkedExpenseId, app.data.expenses[0].id);
  assert.equal(app.validateBackup(app.data), true);
  app.unpayBill(b);
  assert.equal(b.paid, false);
  assert.equal(app.data.expenses.length, 0);
  assert.equal(app.validateBackup(app.data), true);
});
test('valid v1 backup without meters remains compatible', () => {
  const d = sample(); delete d.meters;
  assert.equal(boot().validateBackup(d), true);
});
test('rejects duplicate IDs across collections', () => {
  const d = sample(); d.expenses.push(expense('same')); d.utilities.push(bill('same'));
  assert.throws(() => boot().validateBackup(d), /Duplicate/);
});
test('rejects invalid amounts and dates', () => {
  const d = sample(); d.expenses.push({ ...expense(), amount: -1 });
  assert.throws(() => boot().validateBackup(d), /Invalid expense/);
  d.expenses[0] = { ...expense(), date: 'not-a-date' };
  assert.throws(() => boot().validateBackup(d), /Invalid expense/);
});
test('rejects broken utility payment links', () => {
  const d = sample(); d.utilities.push({ ...bill(), paid: true, linkedExpenseId: 'missing' });
  assert.throws(() => boot().validateBackup(d), /Broken utility payment link/);
});
test('rejects invalid meter reading', () => {
  const d = sample(); d.meters.push({ id: 'm1', type: 'Gas', date: '2026-12-10', value: -2 });
  assert.throws(() => boot().validateBackup(d), /Invalid meter reading/);
});

test('currency change is allowed only before monetary records exist', () => {
  const app = boot();
  assert.equal(app.canChangeCurrency('USD'), true);
  app.data.expenses.push(expense());
  assert.equal(app.canChangeCurrency('USD'), false);
  assert.equal(app.canChangeCurrency('EUR'), true);
  app.data.expenses.length = 0;
  app.data.utilities.push(bill());
  assert.equal(app.canChangeCurrency('GBP'), false);
});

test('storage failure rolls back unsaved changes without losing prior records', () => {
  const d = sample(); d.expenses.push(expense());
  const app = boot(d, true);
  app.data.expenses.push({ ...expense('e2'), amount: 25 });
  assert.equal(app.save(), false);
  assert.equal(app.data.expenses.length, 1);
  assert.equal(app.data.expenses[0].id, 'e1');
});

test('month navigation handles year boundaries and leap years', () => {
  const app = boot();
  assert.equal(app.shiftMonth('2026-12', 1), '2027-01');
  assert.equal(app.shiftMonth('2027-01', -1), '2026-12');
  assert.equal(app.shiftMonth('2024-02', 1), '2024-03');
  assert.equal(app.shiftMonth('2024-03', -1), '2024-02');
});
test('historical spending excludes one-time expenses from other months', () => {
  const d = sample();
  d.expenses.push(expense());
  const app = boot(d);
  assert.equal(app.monthlyExpenses('2026-12').length, 1);
  assert.equal(app.monthlyExpenses('2027-01').length, 0);
});

test('historical dashboard excludes live utility, maintenance, and shopping alerts', () => {
  const d = sample();
  d.utilities.push(bill());
  d.tasks.push({ id: 't1', title: 'Replace filter', due: '2026-12-20', priority: 'Normal', done: false });
  d.shopping.push({ id: 's1', name: 'Milk', quantity: '1', done: false });
  const app = boot(d);
  app.setSelectedMonth('2025-01');
  const historical = app.overview();
  assert.match(historical, /Historical views show recorded spending/);
  assert.doesNotMatch(historical, /Replace filter|Milk|Due 2026-12-15/);
  assert.match(historical, /Unpaid utility bills/);
});

test('standalone expense can be edited without changing its ID', () => {
  const d = sample(); d.expenses.push(expense());
  const app = boot(d);
  assert.equal(app.updateExpense('e1', {name:'Updated rent',category:'Rent',date:'2027-01-02',amount:'650',repeat:'monthly'}), true);
  assert.equal(app.data.expenses[0].id, 'e1');
  assert.equal(app.data.expenses[0].amount, 650);
  assert.equal(app.monthlyExpenses('2026-12').length, 0);
  assert.equal(app.monthlyExpenses('2027-02').length, 1);
});
test('editing rejects invalid input without mutating original record', () => {
  const d = sample(); d.expenses.push(expense());
  const app = boot(d);
  assert.equal(app.updateExpense('e1',{name:'',category:'Rent',date:'2026-12-01',amount:50,repeat:'none'}), false);
  assert.equal(app.data.expenses[0].name, 'Rent');
});
test('linked utility expenses cannot be edited independently', () => {
  const d = sample(); d.expenses.push({...expense(),utilityBillId:'b1'});
  const app = boot(d);
  assert.equal(app.updateExpense('e1',{name:'Tampered',category:'Other',date:'2026-12-01',amount:10,repeat:'none'}), false);
  assert.equal(app.data.expenses[0].name, 'Rent');
});

test('editing a paid utility updates linked expense without changing payment date', () => {
  const d = sample(); d.utilities.push(bill());
  const app = boot(d); const b = app.data.utilities[0];
  app.payBill(b);
  const originalExpenseId = b.linkedExpenseId, originalDate = b.paidDate;
  assert.equal(app.updateUtility('b1',{name:'New provider',type:'Internet',due:'2027-01-15',amount:'125.50'}),true);
  assert.equal(b.id,'b1');
  assert.equal(b.linkedExpenseId,originalExpenseId);
  assert.equal(b.paidDate,originalDate);
  assert.equal(app.linkedExpense(b).amount,125.5);
  assert.equal(app.linkedExpense(b).name,'New provider');
  assert.equal(app.linkedExpense(b).category,'Internet');
  assert.equal(app.linkedExpense(b).date,originalDate);
  assert.equal(app.validateBackup(app.data),true);
});
test('editing an unpaid bill does not create an expense', () => {
  const d = sample(); d.utilities.push(bill());
  const app = boot(d);
  assert.equal(app.updateUtility('b1',{name:'Gas',type:'Gas',due:'2027-02-01',amount:40}),true);
  assert.equal(app.data.expenses.length,0);
  assert.equal(app.data.utilities[0].amount,40);
});
test('invalid bill corrections do not mutate paid bills or expenses', () => {
  const d = sample(); d.utilities.push(bill());
  const app = boot(d); app.payBill(app.data.utilities[0]);
  const before = JSON.stringify(app.data);
  assert.equal(app.updateUtility('b1',{name:'Invalid',type:'Gas',due:'invalid',amount:40}),false);
  assert.equal(JSON.stringify(app.data),before);
});

test('monthly report compares recorded and recurring expenses across months', () => {
  const d = sample();
  d.expenses.push({ ...expense('rent'), repeat: 'monthly' });
  d.expenses.push({ ...expense('food'), name: 'Food', category: 'Groceries', date: '2027-01-05', amount: 100 });
  const app = boot(d);
  const report = app.monthlyReport('2027-01');
  assert.equal(report.previousTotal, 500);
  assert.equal(report.total, 600);
  assert.equal(report.difference, 100);
  assert.equal(report.percent, 20);
  assert.equal(report.categories.Rent, 500);
  assert.equal(report.categories.Groceries, 100);
});
test('monthly report avoids division by zero for empty previous month', () => {
  const d = sample();
  d.expenses.push({ ...expense(), date: '2027-01-05' });
  const report = boot(d).monthlyReport('2027-01');
  assert.equal(report.previousTotal, 0);
  assert.equal(report.percent, null);
  assert.equal(report.difference, 500);
});
