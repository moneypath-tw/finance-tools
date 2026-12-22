// 金額語意固定測資（使用者 2026-11-17 起連續指出同類邏輯錯誤：「押金不應與第一次繳交的租金合計…犯錯太多次了」）。
// 這裡只放「使用者定義的語意」與固定數字，改動任何金額公式前後都要全過；其他細節測試留在 core.test.mjs。
// 規則來源：C:\Users\User\.claude\projects\C--Users-User\memory\user_domain_profile_20261119.md「五、個人財務與中控台」。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ctx = { console, structuredClone };
vm.createContext(ctx);
for (const rel of ['shared/reference-data.js', 'shared/config.js', 'shared/validation.js', 'shared/planning.js', 'shared/money.js']) {
  vm.runInContext(fs.readFileSync(path.join(root, rel), 'utf8'), ctx, { filename: rel });
}
const { Money, Planning } = vm.runInContext('({Money,Planning})', ctx);

// 半年繳、月租 10,000、押金 20,000、租約 2026-01-15～2026-11-20（最後一期不足半年）
const lease = { rentCents: 1000000, payCycleMonths: 6, contractStart: '2026-01-15', contractEnd: '2026-11-20', occupants: 1, fees: [], depositCents: 2000000 };

test('押金不與首次租金合計：首次繳 6 個月租金 60,000，押金另列 20,000 到退租日退回', () => {
  const r = Money.calcHousing(lease);
  assert.equal(r.paymentOn('2026-01-15').cents, 6000000);
  assert.deepEqual({ ...r.deposit }, { cents: 2000000, paidOn: '2026-01-15', refundOn: '2026-11-20' });
  assert.equal(r.monthlyCents, 1000000);
  assert.equal(Money.housingDueInMonth(lease, '2026-01').totalCents, 6000000);
});

test('半年租約：繳租日離到期不足半年，最後一期只收到期為止的月數（07-15 → 11-20 約 4 個月＝40,000）', () => {
  const r = Money.calcHousing(lease);
  assert.equal(r.paymentOn('2026-07-15').cents, 4000000);
  assert.equal(Money.housingDueInMonth(lease, '2026-07').totalCents, 4000000);
  assert.equal(Money.housingDueInMonth(lease, '2026-03').totalCents, 0);  // 兩次繳租日之間沒有應繳款
});

// 生活費＝一般支出；特別花費(floating)、固定項目產生的(recurringFlowId)、預測(projected)、其他帳戶、收入都不算
test('生活費扣除項：特別花費、固定項目、預測、其他帳戶、收入都不計入', () => {
  const e = (extra) => ({ type: 'expense', date: '2026-11-05', amountCents: 10000, currency: 'TWD', account: 'live', ...extra });
  const entries = [
    e({ id: 'a' }),                                  // 算：10,000
    e({ id: 'b', amountCents: 5000 }),               // 算：5,000
    e({ id: 'c', floating: true }),                  // 特別花費：不算
    e({ id: 'd', recurringFlowId: 'rent' }),         // 固定項目帶出的：不算
    e({ id: 'e', status: 'projected' }),             // 預測：不算
    e({ id: 'f', account: 'invest' }),               // 專用帳戶：不算
    { ...e({ id: 'g' }), type: 'income' },           // 收入：不算
    e({ id: 'h', date: '2026-12-01' }),              // 區間外：不算
  ];
  assert.equal(Planning.livingSpendCents(entries, new Set(['live']), '2026-11-01', '2026-12-01'), 15000);
});

// 一次性目標：貸款是固定名目金額，只有總花費隨通膨膨脹（總 100,000、貸 60,000、年通膨 10%、24 個月 → 差額 61,000）
test('通膨下貸款不跟著膨脹：缺口＝總額×通膨倍數－貸款', () => {
  const cfg = { inflationRates: { x: 0.1 } };
  const sc = { calcType: 'items', items: [{ kind: 'expense', amountCents: 10000000 }], applyInflation: true, inflationKey: 'x', loanAmountCents: 6000000, currentSavedCents: 0 };
  assert.equal(Money.calcScenario(sc, cfg, { horizonMonths: 24 }).gap, 6100000);
});

// FIRE 求解：目標是依「整數退休年齡」算的，所以解出的年齡必須是整數（不可回 44.5 這種少算半年的值）
test('FIRE 求解的退休年齡為整數', () => {
  const cfg = { inflationRates: {}, insuranceRates: { laborInsuranceRate: 0.12, laborInsurancePersonalShare: 0.2, healthInsuranceRate: 0.0517, healthInsurancePersonalShare: 0.3 } };
  const sc = { scenarioId: 't', calcType: 'fire', startAge: 30, retireAge: 50, deathAge: 90, currentMonthlySalaryCents: 8000000, salaryType: 'net', insuredSalaryCents: 4000000, assumedSalaryGrowthRate: 0.03, preRetirementAnnualReturnRate: 0.05, currentMonthlyExpenseCents: 3000000, retirementMonthlyExpenseCents: 3000000, postRetirementAnnualReturnRate: 0.04, retirementInflationAnnualRate: 0.02, totalSavedCents: 50000000, otherGoalsCents: 0, emergencyFundCents: 0, emergencyFundMonths: 6, retirementFundingModel: 'perpetuity', retireAgeSolveMode: 'given_growth_rate' };
  const age = Money.calcScenario(sc, cfg).solvedRetireAge;
  assert.ok(Number.isInteger(age), 'solvedRetireAge=' + age);
});

// FIRE 統一口徑：缺口、反推年齡、所需成長率用同一套現金流，三者不可互相矛盾
test('FIRE 缺口與反推年齡一致：解出年齡時缺口≤0，早一歲缺口>0，所需成長率代回去缺口≈0', () => {
  const cfg = { inflationRates: {}, insuranceRates: { laborInsuranceRate: 0.12, laborInsurancePersonalShare: 0.2, healthInsuranceRate: 0.0517, healthInsurancePersonalShare: 0.3 } };
  const base = { scenarioId: 't', calcType: 'fire', startAge: 30, retireAge: 50, deathAge: 90, currentMonthlySalaryCents: 8000000, salaryType: 'net', insuredSalaryCents: 4000000, assumedSalaryGrowthRate: 0.03, preRetirementAnnualReturnRate: 0.05, currentMonthlyExpenseCents: 3000000, retirementMonthlyExpenseCents: 3000000, postRetirementAnnualReturnRate: 0.04, retirementInflationAnnualRate: 0.02, totalSavedCents: 50000000, otherGoalsCents: 0, emergencyFundCents: 0, emergencyFundMonths: 6, retirementFundingModel: 'perpetuity', retireAgeSolveMode: 'given_growth_rate' };
  const solved = Money.calcScenario(base, cfg).solvedRetireAge;
  const at = (retireAge, extra) => Money.calcScenario({ ...base, retireAge, ...extra }, cfg);
  assert.ok(at(solved).totalFundingGap <= 0);
  assert.ok(at(solved - 1).totalFundingGap > 0);
  const short = at(solved - 1);
  const back = at(solved - 1, { assumedSalaryGrowthRate: short.impliedCAGR });
  assert.ok(Math.abs(back.totalFundingGap) < 100000, 'gap at implied CAGR=' + back.totalFundingGap);
});

test('roundYuan 正負對稱：±50 分都進位到 ±100 分，且不產生 -0', () => {
  const { roundYuan } = Money;
  assert.equal(roundYuan(50), 100);
  assert.equal(roundYuan(-50), -100);
  assert.equal(roundYuan(-49), 0);
  assert.ok(Object.is(roundYuan(-49), 0));
});

test('租屋首次繳款挪到入住日時，現金流事件日期同步（不早於入住日）', () => {
  const h = { rentCents: 2000000, payCycleMonths: 1, contractStart: '2026-01-15', contractEnd: '', occupants: 1, fees: [], payDay: 5 };
  const s = Money.calcRecurringMonthly([{ id: 'r', name: '租屋', type: 'expense', kind: 'rent', dayOfMonth: 15, active: true, accountId: 'a', housing: h }]);
  const dates = Money.flowEvents(s.items, '2026-01-01', '2026-03-31').map((e) => e.date);
  assert.equal(dates.join(), '2026-01-15,2026-02-05,2026-03-05');
});

test('固定儲蓄＝每月預測轉帳：轉帳可對應排程、手記同額轉帳視為同一筆（已確認入帳者列為重複）', () => {
  const s = Money.calcRecurringMonthly([{ id: 'sv', name: '定存', type: 'saving', dayOfMonth: 10, active: true, amountCents: 500000, fromAccountId: 'main', accountId: 'save' }]);
  const range = { from: '2026-10-01', to: '2026-10-31' };
  const opts = Planning.linkableFlowEvents({ entries: [], items: s.items, type: 'transfer', ...range });
  assert.equal(opts.length, 1);
  assert.equal(opts[0].id, 'recurring-sv-2026-10');
  assert.equal(Planning.linkableFlowEvents({ entries: [], items: s.items, type: 'expense', ...range }).length, 0);
  const manual = { id: 'm1', type: 'transfer', date: '2026-10-10', fromAccount: 'main', toAccount: 'save', account: 'main', amountCents: 500000, currency: 'TWD', rateToTWD: 1, status: 'realized' };
  const real = { ...manual, id: 'recurring-sv-2026-10', recurringFlowId: 'sv' };
  assert.equal(Planning.fixedEntryMatch({ entries: [manual], items: s.items, from: '2026-10-01', to: '2026-11-01' }).matched.has('m1'), true);
  assert.equal(Planning.fixedEntryMatch({ entries: [manual, real], items: s.items, from: '2026-10-01', to: '2026-11-01' }).duplicates.length, 1);
  assert.equal(Planning.linkableFlowEvents({ entries: [real], items: s.items, type: 'transfer', ...range }).length, 0);
  // 轉出轉入帳戶對調（不同一筆）就不配對
  assert.equal(Planning.fixedEntryMatch({ entries: [{ ...manual, fromAccount: 'save', toAccount: 'main' }], items: s.items, from: '2026-10-01', to: '2026-11-01' }).matched.size, 0);
});
