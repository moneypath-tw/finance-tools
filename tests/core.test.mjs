import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ctx = { console, structuredClone };
vm.createContext(ctx);
for (const rel of ['shared/reference-data.js','shared/config.js','shared/validation.js','shared/planning.js','shared/money.js']) {
  vm.runInContext(fs.readFileSync(path.join(root, rel), 'utf8'), ctx, { filename: rel });
}
const api = vm.runInContext('({REFERENCE_DATA,DEFAULT_CONFIG,SCENARIO_FIRE,PLANNING_RULES,Validation,Planning,Money,DEFAULT_LEDGER,DEFAULT_SCENARIOS,ALLOCATION_PURPOSES})', ctx);

// 分配用途的畫面名稱：saving 這一列的錢在「錢在哪裡」叫緩衝預備金，兩處用同一個名稱（使用者 2026-11-25）
test('分配用途 saving 的名稱是緩衝預備金，鍵不變', () => {
  const row = api.ALLOCATION_PURPOSES.find(p => p.key === 'saving');
  assert.equal(row.label, '緩衝預備金');
  assert.equal(row.field, 'savingAccountId');
});

// 外部數字只能來自官方機關網域，且要記錄取得日期，過期時才知道該重查
const OFFICIAL_HOSTS = /^https:\/\/(www\.)?(cbc\.gov\.tw|boj\.or\.jp|ecb\.europa\.eu|bli\.gov\.tw|nhi\.gov\.tw|law\.moj\.gov\.tw|edu\.law\.moe\.gov\.tw|bot\.com\.tw|mol\.gov\.tw|ey\.gov\.tw|ws\.dgbas\.gov\.tw)\//;
test('外部參考數字皆有官方來源網址與取得日期', () => {
  const entries = [...Object.entries(api.REFERENCE_DATA.inflation).map(([k, v]) => [`inflation.${k}`, v]),
    ...Object.entries(api.REFERENCE_DATA).filter(([k]) => k !== 'inflation')];
  assert.ok(entries.length >= 7);
  for (const [key, ref] of entries) {
    assert.match(ref.sourceUrl, OFFICIAL_HOSTS, key);
    assert.match(ref.retrievedAt, /^\d{4}-\d{2}-\d{2}$/, key);
    if (ref.lawUrl) assert.match(ref.lawUrl, OFFICIAL_HOSTS, key);
  }
  for (const [key, ref] of Object.entries(api.REFERENCE_DATA.inflation)) {
    assert.ok(Number.isFinite(ref.annualRate) && ref.annualRate > -0.05 && ref.annualRate < 0.2, key);
    assert.equal(api.DEFAULT_CONFIG.inflationRates[key], ref.annualRate, key);
  }
});

test('預設勞保費率含就業保險，且直接取自參考資料', () => {
  const ref = api.REFERENCE_DATA.twLaborInsurance;
  assert.equal(api.DEFAULT_CONFIG.insuranceRates.laborInsuranceRate, ref.ordinaryRate + ref.employmentRate);
  assert.equal(api.DEFAULT_CONFIG.insuranceRates.healthInsuranceRate, api.REFERENCE_DATA.twHealthInsurance.rate);
});

test('成本試算通膨依目標月數複利換算，與健檢同一公式', () => {
  const c = structuredClone(api.DEFAULT_CONFIG);
  c.inflationRates.JP = 0.02;
  const s = { schemaVersion: 2, scenarioId: 'trip', calcType: 'items', applyInflation: true, inflationKey: 'JP', currentSavedCents: 0, items: [{ label: '機票', kind: 'cost', amountCents: 1000000 }] };
  assert.equal(api.Money.calcScenario(s, c, { horizonMonths: 0 }).inflated, 1000000);
  assert.equal(api.Money.calcScenario(s, c, { horizonMonths: 24 }).inflated, 1040400);
  assert.equal(api.Money.calcScenario(s, c, { horizonMonths: 12 }).inflated, api.Planning.futureValue(1000000, 0.02, 12));
});

test('今日金額以複利換算未來名目金額', () => {
  assert.equal(api.Planning.futureValue(10000, 0.02, 12), 10200);
  assert.ok(Math.abs(api.Planning.realRate(0.05, 0.02) - 0.0294117647) < 1e-9);
});

test('快速健檢可用少量資料產生三情境', () => {
  const p = structuredClone(api.DEFAULT_CONFIG.quickPlan);
  const r = api.Planning.assess(p, new Date('2026-08-07T00:00:00Z'));
  assert.equal(r.ok, true);
  assert.equal(r.scenarios.length, 3);
  assert.equal(r.monthlySurplus, 800000);
  assert.ok(r.futureGoal >= p.goalAmountTodayCents);
});

// 壓力情境收斂到 PLANNING_RULES.stressCases 前後輸出必須逐位相同（2026-12-12 釘住重構前的值）
test('三情境輸出與收斂前相同，含通膨夾限兩端', () => {
  const run = (patch) => {
    const r = api.Planning.assess({ ...structuredClone(api.DEFAULT_CONFIG.quickPlan), ...patch }, new Date('2026-08-07T00:00:00Z'));
    return { s: JSON.parse(JSON.stringify(r.scenarios)).map(s => [s.key, s.label, s.inflation, s.incomeFactor, s.returnRate, s.futureGoalCents, s.monthlySurplusCents, s.monthlyCapacityCents, s.monthlyRequiredCents, s.feasible]), stressText: r.risks.find(x => x.code === 'INCOME_STRESS')?.text };
  };
  const def = run({});
  assert.deepEqual(def.s, [['favorable', '有利', 0.0133, 1, 0.07, 30939267, 800000, 316666, 1022928, false], ['base', '基準', 0.0183, 1, 0.05, 31296660, 800000, 316666, 1057470, false], ['stress', '壓力', 0.033299999999999996, 0.8, 0, 32382939, 140000, 0, 1156534, false]]);
  assert.equal(def.stressText, '收入下降 20% 且零報酬時，目標無法如期完成');
  assert.deepEqual(run({ inflationAnnualRate: 0.19 }).s.map(s => s[2]), [0.185, 0.19, 0.2]);
  assert.deepEqual(run({ inflationAnnualRate: -0.987 }).s.map(s => s[2]), [-0.99, -0.987, -0.972]);
});

test('壓力情境數字只從 PLANNING_RULES.stressCases 取', () => {
  assert.deepEqual([...api.PLANNING_RULES.stressCases.loanRateShocks], [0.01, 0.02]);
  const rules = api.PLANNING_RULES.stressCases.goal.find(c => c.key === 'stress');
  const saved = rules.incomeFactor;
  try {
    rules.incomeFactor = 0.5;
    const r = api.Planning.assess(structuredClone(api.DEFAULT_CONFIG.quickPlan), new Date('2026-08-07T00:00:00Z'));
    assert.equal(r.scenarios.find(s => s.key === 'stress').incomeFactor, 0.5);
    assert.equal(r.risks.find(x => x.code === 'INCOME_STRESS').text, '收入下降 50% 且零報酬時，目標無法如期完成');
  } finally { rules.incomeFactor = saved; }
  const app = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  assert.ok(!/annualRate \+ 0\.0\d/.test(app), 'app.js 不可再寫死升息幅度');
});

test('目標期限採完整月份無條件進位', () => {
  const p = structuredClone(api.DEFAULT_CONFIG.quickPlan);
  p.goalAmountTodayCents = 1001;
  p.liquidAssetsCents = 0;
  p.goalTargetMonth = '2026-10';
  p.inflationAnnualRate = 0;
  p.nominalReturnAnnualRate = 0;
  const r = api.Planning.assess(p, new Date('2026-08-07T00:00:00Z'));
  assert.equal(r.monthsToGoal, 2);
  assert.equal(r.monthlyGoalContribution, 501);
});

test('緊急預備金不重複當作目標本金', () => {
  const p = structuredClone(api.DEFAULT_CONFIG.quickPlan);
  p.monthlyEssentialExpenseCents = 1000;
  p.liquidAssetsCents = 6000;
  p.goalAmountTodayCents = 12000;
  p.goalTargetMonth = '2027-08';
  p.inflationAnnualRate = 0;
  p.nominalReturnAnnualRate = 0;
  const r = api.Planning.assess(p, new Date('2026-08-07T00:00:00Z'));
  assert.equal(r.goalStartingAssets, 0);
  assert.equal(r.monthlyGoalContribution, 1000);
});

test("指定預備金帳戶與總流動資產採分離口徑", () => {
  const p = structuredClone(api.DEFAULT_CONFIG.quickPlan);
  p.emergencyTargetMonths = 6;
  p.monthlyEssentialExpenseCents = 1000;
  p.liquidAssetsCents = 100000;
  p.emergencyReserveCents = 0;
  const r = api.Planning.assess(p, new Date("2026-08-07T00:00:00Z"));
  assert.equal(r.emergencyMonths, 0);
  assert.equal(r.emergencyGap, 6000);
  assert.equal(r.goalStartingAssets, 94000);
});

test("自訂緊急預備金月數會影響目標與風險", () => {
  const p = structuredClone(api.DEFAULT_CONFIG.quickPlan);
  p.emergencyTargetMonths = 12;
  p.monthlyEssentialExpenseCents = 1000;
  p.liquidAssetsCents = 6000;
  const r = api.Planning.assess(p, new Date("2026-08-07T00:00:00Z"));
  assert.equal(r.emergencyTarget, 12000);
  assert.equal(r.emergencyGap, 6000);
  assert.ok(r.risks.some(x => x.code === "EMERGENCY_BELOW_TARGET"));
});

test("工作區拒絕不存在的首頁帳戶", () => {
  const workspace = { config: structuredClone(api.DEFAULT_CONFIG), ledger: structuredClone(api.DEFAULT_LEDGER), scenarios: structuredClone(api.DEFAULT_SCENARIOS) };
  workspace.config.dashboard.emergencyAccountId = "missing-account";
  const r = api.Validation.validateWorkspace(workspace);
  assert.equal(r.valid, false);
  assert.ok(r.errors.some(e => e.code === "MISSING_ACCOUNT"));
});

test('無效快速設定被拒絕，不產生 Infinity', () => {
  const p = structuredClone(api.DEFAULT_CONFIG.quickPlan);
  p.inflationAnnualRate = Infinity;
  const r = api.Planning.assess(p);
  assert.equal(r.ok, false);
});

test('帳本拒絕重複 ID、錯誤日期與無效匯率', () => {
  const d = { schemaVersion: 2, entries: [
    { id:'x', date:'2026-02-30', type:'expense', amountCents:-100, currency:'USD', rateToTWD:0 },
    { id:'x', date:'2026-02-01', type:'expense', amountCents:-100, currency:'TWD', rateToTWD:1 }
  ]};
  const r = api.Validation.validateLedger(d);
  assert.equal(r.valid, false);
  assert.ok(r.errors.some(e => e.code === 'DUPLICATE_ID'));
  assert.ok(r.errors.some(e => e.code === 'INVALID_DATE'));
  assert.ok(r.errors.some(e => e.code === 'INVALID_RATE'));
});

test('外幣匯率必須大於零', () => {
  assert.throws(() => api.Money.toTWDCents(100, 'USD', 0));
  assert.equal(api.Money.toTWDCents(100, 'USD', 32), 3200);
});

test('工時設定拒絕零時薪', () => {
  const s = { schemaVersion:1, targetAmountCents:100, baseRateCentsPerHour:0, currency:'TWD', rateToTWD:1, conversionChain:[] };
  assert.equal(api.Validation.validateWage(s).valid, false);
});

test('月總工資可一次回算時薪、勞健保與實領', () => {
  const rates = api.DEFAULT_CONFIG.insuranceRates;
  const result = api.Money.calcPayroll(3300000, 160, 3300000, rates);
  assert.equal(result.hourlyRateCents, 20600); // 33,000 ÷ 160 = 206.25 → 四捨五入 206 元
  assert.equal(result.laborFee % 100, 0);
  assert.equal(result.healthFee % 100, 0);
  assert.equal(result.net, result.gross - result.laborFee - result.healthFee);
  assert.ok(result.laborFee > 0);
  assert.ok(result.healthFee > 0);
});

test('薪資回算拒絕零工時', () => {
  assert.throws(() => api.Money.calcPayroll(3300000, 0, 3300000, api.DEFAULT_CONFIG.insuranceRates), /月工時/);
});

test('帳戶轉帳必須指定兩個不同帳戶', () => {
  const ledger = { schemaVersion: 2, entries: [{ id: 't1', date: '2026-08-07', type: 'transfer', amountCents: 10000, currency: 'TWD', rateToTWD: 1, account: 'a', fromAccount: 'a', toAccount: 'a' }] };
  assert.equal(api.Validation.validateLedger(ledger).valid, false);
  ledger.entries[0].toAccount = 'b';
  assert.equal(api.Validation.validateLedger(ledger).valid, true);
});

test('正職、兼職與接案可分別決定是否扣勞健保', () => {
  const flows = [
    { id: 'job', name: '正職', type: 'income', kind: 'salary', amountCents: 4000000, monthlyWorkHours: 160, applyInsurance: true, insuredSalaryFollowsGross: true, dayOfMonth: 5, accountId: 'bank' },
    { id: 'side', name: '接案', type: 'income', kind: 'freelance', amountCents: 1000000, monthlyWorkHours: 20, applyInsurance: false, dayOfMonth: 15, accountId: 'bank' },
    { id: 'rent', name: '房租', type: 'expense', kind: 'fixed_expense', amountCents: 1200000, essential: true, dayOfMonth: 1, accountId: 'bank' }
  ];
  const result = api.Money.calcRecurringMonthly(flows, api.DEFAULT_CONFIG.insuranceRates);
  assert.equal(result.items[1].netCents, 1000000);
  assert.ok(result.items[0].netCents < 4000000);
  assert.equal(result.essentialExpenseCents, 1200000);
  assert.equal(result.essentialExpenseGrossCents, 1200000);
  assert.equal(api.Validation.validateRecurringFlows(flows).valid, true);
});

test('工時反推可直接沿用固定收入的工資、工時與保險設定', () => {
  const linked = api.Money.wageSettingsFromIncome({ type: 'income', amountCents: 4800000, monthlyWorkHours: 120, applyInsurance: false, insuredSalaryFollowsGross: true });
  assert.equal(linked.grossMonthlySalaryCents, 4800000);
  assert.equal(linked.baseRateCentsPerHour, 40000);
  assert.equal(linked.applyInsurance, false);
  assert.equal(linked.insuredSalaryCents, 4800000);
});

test('時薪兼職：月總收入 = 時薪 × 工時，勞健保依固定投保級距', () => {
  const rates = api.DEFAULT_CONFIG.insuranceRates;
  const flow = { id: 'pt', type: 'income', payBasis: 'hourly', hourlyRateCents: 19600, monthlyWorkHours: 80, amountCents: 1568000, applyInsurance: true, insuredSalaryFollowsGross: false, insuredSalaryCents: 1110000, dayOfMonth: 5, accountId: 'bank' };
  const income = api.Money.deriveIncome(flow);
  assert.equal(income.grossCents, 1568000);
  assert.equal(income.hourlyRateCents, 19600);
  const item = api.Money.calcRecurringMonthly([flow], rates).items[0];
  const fees = api.Money.grossToNet(1568000, 1110000, rates);
  assert.equal(item.netCents, fees.net);
  // 工時加倍，保費不變（級距固定）
  const doubled = api.Money.calcRecurringMonthly([{ ...flow, monthlyWorkHours: 160 }], rates).items[0];
  assert.equal(doubled.payroll.laborFee, item.payroll.laborFee);
  assert.equal(doubled.grossCents, 3136000);
  assert.equal(api.Validation.validateRecurringFlows([flow]).valid, true);
  assert.equal(api.Validation.validateRecurringFlows([{ ...flow, monthlyWorkHours: 0 }]).valid, true);
});

test('接案：月總收入 = 案件數 × 每件報酬，可按案件時薪或固定每件價', () => {
  const byHour = { id: 'fl', type: 'income', payBasis: 'per_case', caseCount: 4, hoursPerCase: 3, caseFeeMode: 'hourly', hourlyRateCents: 100000, monthlyWorkHours: 0, amountCents: 0, applyInsurance: false, dayOfMonth: 15, accountId: 'bank' };
  const a = api.Money.deriveIncome(byHour);
  assert.equal(a.caseFeeCents, 300000);
  assert.equal(a.grossCents, 1200000);
  assert.equal(a.monthlyWorkHours, 12);
  const fixed = { ...byHour, caseFeeMode: 'fixed', caseFeeCents: 500000, hourlyRateCents: undefined };
  const b = api.Money.deriveIncome(fixed);
  assert.equal(b.grossCents, 2000000);
  assert.equal(b.hourlyRateCents, 166700); // 5,000 ÷ 3 = 1,666.67 → 1,667 元
  assert.equal(api.Money.calcRecurringMonthly([fixed], api.DEFAULT_CONFIG.insuranceRates).incomeCents, 2000000);
  assert.equal(api.Validation.validateRecurringFlows([byHour]).valid, true);
  assert.equal(api.Validation.validateRecurringFlows([fixed]).valid, true);
  assert.equal(api.Validation.validateRecurringFlows([{ ...byHour, hoursPerCase: 0 }]).valid, false);
  // 當月沒接案時工時反推仍有正工時與時薪
  const wage = api.Money.wageSettingsFromIncome({ ...byHour, caseCount: 0 });
  assert.equal(wage.baseRateCentsPerHour, 100000);
  assert.ok(wage.monthlyWorkHours > 0 && wage.grossMonthlySalaryCents > 0);
});

test('未設定計薪方式的舊資料仍視為固定月薪', () => {
  const legacy = { type: 'income', amountCents: 4800000, monthlyWorkHours: 120 };
  assert.deepEqual({ ...api.Money.deriveIncome(legacy) }, { payBasis: 'monthly', grossCents: 4800000, monthlyWorkHours: 120, hourlyRateCents: 40000 });
  assert.equal(api.Validation.validateRecurringFlows([{ ...legacy, id: 'x', dayOfMonth: 5, accountId: 'bank', monthlyWorkHours: 0 }]).valid, false);
});

const sampleHousing = () => ({
  rentCents: 800000, payCycleMonths: 6, contractStart: '2026-01-31', contractEnd: '2027-08-01', occupants: 2,
  fees: [{ name: '管理費', amountCents: 50000, perPerson: false }, { name: '網路費', amountCents: 20000, perPerson: true }],
  electricity: { enabled: true, rateCentsPerKwh: 500, lastReading: 1000, lastReadingDate: '2026-09-01', currentReading: 1150, currentReadingDate: '2026-10-01' }
});
const PER_PAYMENT = (800000 + 50000 + 40000) * 6; // 網路費每人一份 × 2 人
const BILL_TO_JAN = 5 * 152 * 500; // 每天 5 度，2026-09-01 → 2027-01-31 共 152 天

test('租屋：半年繳房租、按人數費用與電表推估合成每月平均', () => {
  const r = api.Money.calcHousing(sampleHousing());
  assert.equal(r.feesCents, 90000);
  assert.equal(r.electricity.days, 30);
  assert.equal(r.electricity.usedKwh, 150);
  assert.equal(r.electricity.usedSoFarCents, 75000);
  // 電費跟房租同一天結清：上次抄表後的第一個繳租日
  assert.equal(r.electricity.nextSettleDate, '2027-01-31');
  assert.equal(r.electricity.projectedBillCents, BILL_TO_JAN);
  assert.equal(r.electricity.monthlyCents, Math.round(5 * 365 / 12 * 5) * 100); // 760.42 元 → 760 元
  assert.equal(r.monthlyCents, 800000 + 90000 + r.electricity.monthlyCents);
});

test('租屋：房租、費用、電費同一天繳；簽約日推出繳款日（月底夾日、到期日後停止）', () => {
  const h = sampleHousing();
  const elecMonthly = api.Money.calcHousing(h).electricity.monthlyCents;
  const schedule = api.Money.housingPaymentSchedule(h, '2026-02-01', 6);
  assert.deepEqual(Array.from(schedule, p => p.date), ['2026-07-31', '2027-01-31', '2027-07-31']);
  assert.deepEqual(Array.from(schedule, p => p.cents), [PER_PAYMENT + elecMonthly * 6, PER_PAYMENT + BILL_TO_JAN, PER_PAYMENT / 6 + elecMonthly]); // 最後一期離到期日 2027-08-01 只剩 1 天，只收 1 個月
  assert.deepEqual(Array.from(api.Money.housingPaymentSchedule({ ...h, payCycleMonths: 1 }, '2026-02-01', 2), p => p.date), ['2026-02-28', '2026-03-31']);
  const due = (ym) => api.Money.housingDueInMonth(h, ym).totalCents;
  assert.equal(due('2025-12'), 0);
  assert.equal(due('2026-07'), PER_PAYMENT + elecMonthly * 6);
  assert.equal(due('2026-08'), 0); // 非繳款月什麼都不用付
  assert.equal(due('2027-01'), PER_PAYMENT + BILL_TO_JAN);
  assert.equal(due('2028-01'), 0); // 租約到期
  const flows = [{ id: 'home', name: '租屋', type: 'expense', kind: 'rent', amountCents: 0, dayOfMonth: 31, accountId: 'bank', housing: h }];
  assert.equal(api.Validation.validateRecurringFlows(flows).valid, true);
  assert.equal(api.Money.calcRecurringMonthly(flows, api.DEFAULT_CONFIG.insuranceRates).essentialExpenseCents, api.Money.calcHousing(h).monthlyCents);
  assert.equal(api.Validation.validateRecurringFlows([{ ...flows[0], housing: { ...h, payCycleMonths: 4 } }]).valid, false);
});

test('租屋補助：核定期間內每月撥款，每月平均扣掉補助，不影響繳租金額', () => {
  const h = { ...sampleHousing(), subsidy: { enabled: true, amountCents: 300000, startMonth: '2026-03', endMonth: '2027-02', dayOfMonth: 10 } };
  const r = api.Money.calcHousing(h, '2026-10');
  assert.equal(r.subsidyCents, 300000);
  assert.equal(r.monthlyCents, r.grossMonthlyCents - 300000);
  assert.equal(api.Money.calcHousing(h, '2027-03').subsidyCents, 0); // 核定期滿
  assert.equal(api.Money.calcHousing(h, '2026-02').monthlyCents, r.grossMonthlyCents);
  assert.equal(api.Money.housingSubsidyInMonth(h, '2026-03'), 300000);
  assert.equal(api.Money.housingSubsidyInMonth(h, '2027-03'), 0);
  assert.equal(api.Money.housingSubsidyInMonth({ ...h, subsidy: { ...h.subsidy, enabled: false } }, '2026-10'), 0);
  assert.equal(api.Money.housingDueInMonth(h, '2026-07').totalCents, api.Money.housingDueInMonth(sampleHousing(), '2026-07').totalCents);
  const flow = { id: 'home', name: '租屋', type: 'expense', kind: 'rent', amountCents: 0, dayOfMonth: 31, accountId: 'bank', housing: h };
  assert.equal(api.Validation.validateRecurringFlows([flow]).valid, true);
  assert.equal(api.Validation.validateRecurringFlows([{ ...flow, housing: { ...h, subsidy: { ...h.subsidy, endMonth: '2026-01' } } }]).valid, false);
});

test('台幣金額一律四捨五入到整數元顯示，外幣保留小數', () => {
  assert.equal(api.Money.formatTWD(3172917), '31,729元');
  assert.equal(api.Money.formatTWD(3172950), '31,730元');
  assert.ok(api.Money.formatMoney(1250, 'EUR').includes('12.5'));
});

test('租屋補助可保留資料但不納入計算', () => {
  const h = { ...sampleHousing(), subsidy: { enabled: true, includeInCalc: false, amountCents: 300000, startMonth: '2026-01' } };
  assert.equal(api.Money.housingSubsidyInMonth(h, '2026-10'), 0);
  assert.equal(api.Money.calcHousing(h, '2026-10').monthlyCents, api.Money.calcHousing(sampleHousing(), '2026-10').monthlyCents);
});

test('多帳戶分配先付固定支出，再滿足生活與緊急預備金', () => {
  const result = api.Planning.allocateMonthly({
    incomeCents: 5000000, livingCents: 1800000, fixedExpenseCents: 1200000, emergencyMonthlyCents: 100000,
    savingCents: 300000, livingAccountId: 'living', fixedExpenseAccountId: 'fixed', emergencyAccountId: 'emergency', savingsAccountId: 'saving',
    goals: [{ key: 'trip', label: '旅行', gapCents: 2400000, months: 12, accountId: 'trip' }]
  });
  assert.deepEqual(Array.from(result.rows, r => r.accountId), ['fixed', 'living', 'emergency', 'trip', 'saving']);
  assert.deepEqual(Array.from(result.rows, r => r.allocatedCents), [1200000, 1800000, 100000, 200000, 300000]);
  assert.equal(result.unallocatedCents, 1400000);
});

test('收入不足時可選成本目標不會排擠必備分配', () => {
  const result = api.Planning.allocateMonthly({ incomeCents: 2000000, livingCents: 1500000, fixedExpenseCents: 1000000, emergencyMonthlyCents: 100000, goals: [{ key: 'goal', label: '目標', gapCents: 1200000, months: 12 }] });
  assert.equal(result.rows[0].key, 'fixed');
  assert.equal(result.rows[0].allocatedCents, 1000000); // 已約定的固定支出先付足
  assert.equal(result.rows[1].allocatedCents, 1000000);
  assert.equal(result.rows[3].allocatedCents, 0);
});

test('成本目標已存金額：同帳戶先保留緊急預備金，再依期限分給各目標，不重複計算', () => {
  const goals = [
    { key: 'late', label: '晚', accountId: 'bank', months: 24, targetCents: 5000000 },
    { key: 'soon', label: '早', accountId: 'bank', months: 6, targetCents: 3000000 },
    { key: 'other', label: '別帳戶', accountId: 'trip', months: 12, targetCents: 1200000 },
    { key: 'bad', label: '錯誤', accountId: 'trip', months: 12, targetCents: 999, invalid: true }
  ];
  const pooled = Object.fromEntries(Array.from(api.Planning.poolGoalSavings(goals, { bank: 10000000, trip: 0 }, { bank: 6000000 }), g => [g.key, g]));
  assert.equal(pooled.soon.savedCents, 3000000); // 1,000 萬－緊急預備金 600 萬＝400 萬可用，先給期限近的
  assert.equal(pooled.late.savedCents, 1000000);
  assert.equal(pooled.late.gapCents, 4000000);
  assert.equal(pooled.late.monthlyRequiredCents, Math.ceil(4000000 / 24));
  assert.equal(pooled.other.monthlyRequiredCents, 100000);
  assert.equal(pooled.bad.monthlyRequiredCents, 0);
});

test('本期儲蓄評估用呼叫端給的應儲蓄，問題點與每日生活費跟摘要卡一致', () => {
  const base = { incomeCents: 4000000, fixedExpenseCents: 1500000, fixedSavingCents: 0, actualIncomeCents: 4000000, actualExpenseCents: 3000000, daysInMonth: 30 };
  const planned = api.Planning.assessMonthlySavings({ ...base, recommendedSavingCents: 2000000 });
  assert.equal(planned.recommendedSavingCents, 2000000);
  assert.equal(planned.dailyLivingCents, Math.floor((4000000 - 1500000 - 2000000) / 30));
  assert.ok(planned.issues.includes('本期儲蓄尚未達成建議金額')); // 實存 1 萬 < 應存 2 萬
  assert.equal(api.Planning.assessMonthlySavings(base).recommendedSavingCents, 800000); // 沒給時仍是收入 20%
});

test('固定儲蓄不列為支出並驗證不同轉出入帳戶', () => {
  const flows = [{ id: 'save', name: '儲蓄', type: 'saving', amountCents: 500000, dayOfMonth: 6, fromAccountId: 'checking', accountId: 'saving' }];
  const result = api.Money.calcRecurringMonthly(flows, api.DEFAULT_CONFIG.insuranceRates);
  assert.equal(result.fixedSavingCents, 500000);
  assert.equal(result.essentialExpenseCents + result.otherExpenseCents, 0);
  assert.equal(api.Validation.validateRecurringFlows(flows).valid, true);
  flows[0].accountId = 'checking';
  assert.equal(api.Validation.validateRecurringFlows(flows).valid, false);
});

test('每月儲蓄健康度、每日生活費與達成率可自動計算', () => {
  const result = api.Planning.assessMonthlySavings({ incomeCents: 4000000, fixedExpenseCents: 1500000, fixedSavingCents: 500000, actualIncomeCents: 4000000, actualExpenseCents: 3000000, daysInMonth: 31 });
  assert.equal(result.recommendedSavingCents, 800000);
  assert.equal(result.actualSavingsCents, 1000000);
  assert.equal(result.actualSavingsRate, 0.25);
  assert.equal(result.attainmentRate, 1.25);
  assert.equal(result.health.label, '健康');
  assert.equal(result.dailyLivingCents, Math.floor(1700000 / 31));
  assert.ok(result.strengths.some(text => text.includes('已達 20%')));
  assert.ok(result.strengths.some(text => text.includes('已達成建議金額')));
  assert.ok(result.strengths.some(text => text.includes('固定儲蓄')));
});

test('分類花費可計算跨月平均與占比，包含中間空白月份', () => {
  const entries = [
    { type: 'expense', date: '2026-01-05', category: '食', amountCents: -30000, currency: 'TWD', rateToTWD: 1 },
    { type: 'expense', date: '2026-03-08', category: '食', amountCents: -60000, currency: 'TWD', rateToTWD: 1 },
    { type: 'expense', date: '2026-03-09', category: '行', amountCents: -10000, currency: 'TWD', rateToTWD: 1 }
  ];
  const result = api.Money.calcExpenseAverages(entries);
  assert.equal(result.monthCount, 3);
  assert.equal(result.totalCents, 100000);
  assert.equal(result.rows.find(r => r.label === '食').monthlyAverageCents, 30000);
  assert.equal(result.rows.find(r => r.label === '食').share, 0.9);
});

test('學貸依現行年金法估算月繳、年限與年齡啟用狀態', () => {
  const repayment = { graduationAge: 22, graceYears: 2, annualRate: 0.00775, termPlan: 'standard' };
  const waiting = api.Money.calcStudentLoanRepayment(10000000, 8, repayment, 23);
  assert.equal(waiting.termMonths, 96);
  assert.equal(waiting.termYears, 8);
  assert.equal(waiting.repaymentStartAge, 24);
  assert.equal(waiting.status, 'waiting');
  assert.ok(waiting.monthlyPaymentCents > Math.ceil(10000000 / 96));
  assert.equal(api.Money.calcStudentLoanRepayment(10000000, 8, repayment, 25).status, 'repaying');
  assert.equal(api.Money.calcStudentLoanRepayment(10000000, 8, { ...repayment, termPlan: 'low_income' }, 25).termYears, 16);
});

test('學貸休學時間軸：期限前通知不扣款；錯過期限或休學滿 2 年先被扣款，辦妥異動後畢業再合併攤還', () => {
  const T = 3000000;
  const sem = () => ({ total: T });
  const gap = (extra = {}) => ({ kind: 'leave', isLeaveOfAbsence: true, total: 0, ...extra });
  const M = api.Money;
  const base = { graceYears: 2, annualRate: 0.00775, termPlan: 'standard' };
  const kinds = (plan) => plan.timeline.map(t => t.kind).join(',');
  // No leave: identical to the single-loan formula.
  const eight = Array.from({ length: 8 }, sem);
  const none = M.calcStudentLoanPlan(eight, { ...base, graduationAge: 22 }, 23);
  const single = M.calcStudentLoanRepayment(8 * T, 8, { ...base, graduationAge: 22 }, 23);
  assert.equal(kinds(none), 'final');
  assert.equal(none.monthlyPaymentCents, single.monthlyPaymentCents);
  assert.equal(none.totalRepaymentCents, single.totalRepaymentCents);
  assert.equal(none.repaymentStartAge, 24);
  assert.equal(none.status, 'waiting');
  // 大一升大二暑假休學兩年再復學續讀大二（畢業 24 歲）：19 歲休學、21 歲復學，休學滿 2 年當天就到期，
  // 來不及在期限前通知 → 21 歲起被扣 1 個月，辦妥異動後（選「自己付」比較）自付利息到畢業後寬限期滿，26 歲合併攤還。
  const twoYears = [sem(), sem(), gap(), gap(), gap(), gap(), sem(), sem(), sem(), sem(), sem(), sem()];
  const plan = M.calcStudentLoanPlan(twoYears, { ...base, graduationAge: 24, interestAfterNotice: 'student' }, 25);
  assert.equal(plan.runs.length, 1);
  assert.deepEqual([plan.runs[0].startAge, plan.runs[0].returnAge, plan.runs[0].deadlineAge, plan.runs[0].canNotifyInTime], [19, 21, 21, false]);
  assert.equal(kinds(plan), 'collecting,interest_only,final');
  assert.equal(plan.timeline[0].fromAge, 21);
  assert.equal(plan.timeline[0].monthlyPaymentCents, M.calcStudentLoanRepayment(2 * T, 2, base, 0).monthlyPaymentCents);
  assert.equal(plan.timeline[2].fromAge, 26);
  assert.equal(plan.termMonths, 95, 'confirmed: merged term deducts the month already collected');
  assert.equal(plan.borrowedSemesters, 8);
  assert.equal(plan.status, 'repaying', 'at 25 the student pays interest after the 異動');
  const lenient = M.calcStudentLoanPlan(twoYears, { ...base, graduationAge: 24, interestAfterNotice: 'government', mergedTerm: 'full_term' }, 25);
  assert.equal(kinds(lenient), 'collecting,final');
  assert.equal(lenient.termMonths, 96);
  assert.ok(lenient.totalRepaymentCents < plan.totalRepaymentCents, 'paying interest yourself costs more');
  // Default (unset and config default): government pays in-school interest after the 異動 (user, 2026-11-03).
  assert.equal(kinds(M.calcStudentLoanPlan(twoYears, { ...base, graduationAge: 24 }, 25)), 'collecting,final');
  assert.equal(api.DEFAULT_SCENARIOS.find(s => s.scenarioId === 'student_loan').repayment.interestAfterNotice, 'government');
  // One-semester leave, notified in time: nothing until graduation; the plan prices a missed deadline.
  const short = [sem(), gap(), sem()];
  const onTime = M.calcStudentLoanPlan(short, { ...base, graduationAge: 22 }, 21);
  assert.equal(kinds(onTime), 'final');
  assert.equal(onTime.runs[0].deadlineAge, 23);
  assert.equal(onTime.missedNotice.length, 1);
  assert.ok(onTime.missedNotice[0].monthlyPaymentCents > 0);
  // Government-paid interest after the 異動: missing the deadline moves payments earlier but adds no interest.
  assert.ok(onTime.missedNotice[0].extraCents >= 0);
  assert.ok(M.calcStudentLoanPlan(short, { ...base, graduationAge: 22, interestAfterNotice: 'student' }, 21).missedNotice[0].extraCents > 0);
  // Missed by 3 months: the bank collects 23 → 23.25, then interest only until 24.
  const late = M.calcStudentLoanPlan([sem(), gap({ bankNotice: 'late', lateNoticeMonths: 3 }), sem()], { ...base, graduationAge: 22, interestAfterNotice: 'student' }, 21);
  assert.equal(kinds(late), 'collecting,interest_only,final');
  assert.deepEqual([late.timeline[0].fromAge, late.timeline[0].toAge], [23, 23.25]);
  assert.equal(late.missedNotice.length, 0);
  // 服義務役 counts from the end of service: leave 21 → 21.5, deadline 23.5.
  assert.equal(M.calcStudentLoanPlan([sem(), gap({ leaveReason: 'military' }), sem()], { ...base, graduationAge: 22 }, 21).runs[0].deadlineAge, 23.5);
  // Leave with no 復學: entries start at 20.5; the leave starts at 21.5, repayment at 23.5.
  const trailing = M.calcStudentLoanPlan([sem(), sem(), gap()], { ...base, graduationAge: 22 }, 25);
  assert.equal(kinds(trailing), 'final');
  assert.equal(trailing.repaymentStartAge, 23.5);
  assert.equal(trailing.termMonths, 24);
  assert.equal(trailing.status, 'repaying');
  // Old save format: 大二上 itself ticked as 休學. It becomes a gap before 大二上, and 大二上 is a semester again.
  const old = structuredClone(api.DEFAULT_SCENARIOS.find(x => x.scenarioId === 'student_loan').periods);
  old[2].isLeaveOfAbsence = true;
  assert.equal(M.migrateLeaveMarks(old), 1);
  assert.deepEqual(JSON.parse(JSON.stringify(old.map(p => [p.label, !!p.isLeaveOfAbsence]))).slice(1, 4),
    [['大一下', false], ['休學一學期', true], ['大二上', false]]);
  assert.equal(M.migrateLeaveMarks(old), 0, 'running twice changes nothing');
});

test('房貸可計算寬限期、正常月繳、總利息與升息壓力', () => {
  const mortgage = { purchaseAge: 30, annualRate: 0.03, termYears: 30, graceYears: 2 };
  const plan = api.Money.calcMortgageRepayment(1000000000, mortgage, 30);
  assert.equal(plan.status, 'grace');
  assert.equal(plan.graceMonths, 24);
  assert.equal(plan.termMonths, 360);
  assert.equal(plan.currentPaymentCents, plan.interestOnlyPaymentCents);
  assert.ok(plan.monthlyPaymentCents > plan.interestOnlyPaymentCents);
  assert.ok(plan.totalInterestCents > 0);
  const stressed = api.Money.calcMortgageRepayment(1000000000, { ...mortgage, annualRate: 0.05 }, 32);
  assert.ok(stressed.monthlyPaymentCents > plan.monthlyPaymentCents);
});

test('FIRE反推納入其他目標：提高其他目標不得提早退休', () => {
  const c = structuredClone(api.DEFAULT_CONFIG);
  const base = structuredClone(api.SCENARIO_FIRE);
  base.retireAgeSolveMode = 'given_growth_rate';
  base.assumedSalaryGrowthRate = 0.03;
  const age1 = api.Money.calcScenario(base, c).solvedRetireAge;
  const larger = structuredClone(base);
  larger.otherGoalsCents = 300000000;
  const age2 = api.Money.calcScenario(larger, c).solvedRetireAge;
  assert.ok(age2 === null || age1 === null || age2 >= age1);
});

test('FIRE總需求＝退休資產＋其他目標＋緊急預備金；連動帶入的緊急預備金優先於月數', () => {
  const c = structuredClone(api.DEFAULT_CONFIG);
  const s = structuredClone(api.SCENARIO_FIRE);
  s.otherGoalsCents = 500000;
  const manual = api.Money.calcScenario(s, c);
  assert.equal(manual.totalNeededBeforeRetire, manual.retirementAssetTarget + 500000 + s.currentMonthlyExpenseCents * s.emergencyFundMonths);
  s.emergencyFundCents = 123400;
  const linked = api.Money.calcScenario(s, c);
  assert.equal(linked.totalNeededBeforeRetire, linked.retirementAssetTarget + 500000 + 123400);
  // 舊存檔沒有 otherGoalsCents 時沿用買房＋留學
  const legacy = structuredClone(api.SCENARIO_FIRE);
  delete legacy.otherGoalsCents;
  legacy.buyHouseGoalCents = 100; legacy.studyAbroadFundCents = 200;
  const r = api.Money.calcScenario(legacy, c);
  assert.equal(r.totalNeededBeforeRetire, r.retirementAssetTarget + 300 + legacy.currentMonthlyExpenseCents * legacy.emergencyFundMonths);
});

test('FIRE拒絕零除與錯誤年齡順序', () => {
  const c = structuredClone(api.DEFAULT_CONFIG);
  const s = structuredClone(api.SCENARIO_FIRE);
  s.retireAge = s.startAge;
  assert.throws(() => api.Money.calcScenario(s, c), /年齡/);
});

test("FIRE 拒絕負數財務欄位", () => {
  const c = structuredClone(api.DEFAULT_CONFIG);
  for (const key of ['retirementMonthlyExpenseCents', 'otherGoalsCents', 'emergencyFundCents']) {
    const s = structuredClone(api.SCENARIO_FIRE);
    s[key] = -1;
    assert.throws(() => api.Money.calcScenario(s, c), /非負有限金額/, key);
  }
});

test('緊急預備金以未扣補助的必要支出計算，缺口文字以元顯示', () => {
  const flows = [{ id: 'rent', name: '房租', type: 'expense', kind: 'fixed_expense', amountCents: 1200000, essential: true, dayOfMonth: 1, accountId: 'bank',
    housing: { ...sampleHousing(), subsidy: { enabled: true, amountCents: 300000, dayOfMonth: 10 } } }];
  const monthly = api.Money.calcRecurringMonthly(flows, api.DEFAULT_CONFIG.insuranceRates);
  // 補助只降低每月實付，不降低緊急預備金基數
  assert.equal(monthly.essentialExpenseGrossCents - monthly.essentialExpenseCents, 300000);
  const fund = api.Planning.emergencyFund({ baseMonthlyCents: 2000000, months: 6, balanceCents: 5000000 });
  assert.deepEqual([fund.targetCents, fund.gapCents, fund.monthlyCents], [12000000, 7000000, Math.ceil(7000000 / api.PLANNING_RULES.emergencyFillMonths)]);
  assert.equal(api.Planning.emergencyFund({ baseMonthlyCents: 100, months: 99, balanceCents: 0 }).targetMonths, api.PLANNING_RULES.emergencyMonths.max);
  const p = structuredClone(api.DEFAULT_CONFIG.quickPlan);
  Object.assign(p, { monthlyEssentialExpenseCents: 1000000, emergencyBaseCents: 2000000, emergencyReserveCents: 9000000, emergencyTargetMonths: 6 });
  const r = api.Planning.assess(p, new Date('2026-08-07T00:00:00Z'));
  assert.equal(r.emergencyGap, 3000000);
  const risk = r.risks.find(x => x.code === 'EMERGENCY_BELOW_TARGET');
  assert.ok(risk && risk.text.includes('30,000元') && !risk.text.includes('分'), risk?.text);
});

test('FIRE零報酬率在永續模型中被拒絕，有限模型可計算', () => {
  const c = structuredClone(api.DEFAULT_CONFIG);
  const s = structuredClone(api.SCENARIO_FIRE);
  s.postRetirementAnnualReturnRate = 0;
  s.retirementInflationAnnualRate = 0;
  assert.throws(() => api.Money.calcScenario(s, c), /永續模型要求/);
  s.retirementFundingModel = 'finite';
  const r = api.Money.calcScenario(s, c);
  assert.ok(Number.isFinite(r.retirementAssetTarget));
  assert.equal(r.retirementAssetTarget, s.retirementMonthlyExpenseCents * 12 * (s.deathAge - s.retireAge));
});

test('省略退休後通膨率（等同於0）在永續模型中仍須被拒絕，不能只在明確填0才檔', () => {
  // 2026-09-11全倉庫稽核發現：validation.js原本只在retirementInflationAnnualRate
  // 「有明確填值」時才做永續可行性檢查，但money.js一律用 ?? 0 補完再計算——
  // 單純省略此欄位（前端表單未觸碰過的預設狀態）就會繞過這條防呆，得到一個
  // 數學上不可能永續、卻沒有任何錯誤訊息的結果。
  const c = structuredClone(api.DEFAULT_CONFIG);
  const s = structuredClone(api.SCENARIO_FIRE);
  s.postRetirementAnnualReturnRate = 0;
  delete s.retirementInflationAnnualRate;
  assert.equal(api.Validation.validateScenario(s).valid, false);
  assert.throws(() => api.Money.calcScenario(s, c), /永續模型要求/);
});
test("自訂情境以折扣類型扣除成本", () => {
  const c = structuredClone(api.DEFAULT_CONFIG);
  const s = { schemaVersion: 2, scenarioId: "custom-discount", calcType: "items", currency: "TWD", rateToTWD: 1, applyInflation: false, items: [
    { label: "裝修", kind: "cost", amountCents: 100000 },
    { label: "補助", kind: "discount", amountCents: 20000 }
  ] };
  const r = api.Money.calcScenario(s, c);
  assert.equal(r.total, 80000);
  assert.equal(api.Validation.validateScenario(s).valid, true);
});
test("舊格式減免會正規化為折扣並保留期別類型", () => {
  const c = structuredClone(api.DEFAULT_CONFIG);
  const s = { schemaVersion: 1, scenarioId: "legacy-period", calcType: "periods", itemTemplate: [
    { label: "學費", amountCents: 100000 },
    { label: "減免", amountCents: -20000 }
  ], periods: [{ label: "第一期", overrides: { "學費": 100000, "減免": -20000 } }] };
  const normalized = api.Validation.normalizeScenario(s);
  assert.equal(normalized.itemTemplate[1].kind, "discount");
  assert.equal(normalized.itemTemplate[1].amountCents, 20000);
  const result = api.Money.calcScenario(normalized, c);
  assert.equal(result.periods[0].items[1].kind, "discount");
  assert.equal(result.periods[0].total, 80000);
});

test("折扣超過成本時總額不會變成負數", () => {
  assert.equal(api.Money.sumItems([
    { label: "成本", kind: "cost", amountCents: 1000 },
    { label: "減免", kind: "discount", amountCents: 1500 }
  ]), 0);
});
test("情境摘要統一提供首頁所需的總額與缺口", () => {
  const c = structuredClone(api.DEFAULT_CONFIG);
  const s = { schemaVersion: 2, scenarioId: "summary-items", calcType: "items", applyInflation: false, currentSavedCents: 20000, items: [
    { label: "成本", kind: "cost", amountCents: 100000 }
  ] };
  const result = api.Money.calcScenario(s, c);
  const summary = api.Money.toScenarioSummary(s, result);
  assert.equal(summary.type, "items");
  assert.equal(summary.totalCents, 100000);
  assert.equal(summary.targetCents, 80000);
  assert.equal(summary.gapCents, 80000);
  assert.equal(summary.status, "planned");
});

test("情境類型可從舊格式期別資料正確推導", () => {
  assert.equal(api.Money.getScenarioType({ periods: [] }), "periods");
  assert.equal(api.Money.getScenarioType({ calcType: "fire", periods: [] }), "fire");
});
test("情境摘要保留已超額資金，不把錯誤混同為零", () => {
  const c = structuredClone(api.DEFAULT_CONFIG);
  const s = { schemaVersion: 2, scenarioId: "surplus-items", calcType: "items", applyInflation: false, currentSavedCents: 120000, items: [
    { label: "成本", kind: "cost", amountCents: 100000 }
  ] };
  const summary = api.Money.toScenarioSummary(s, api.Money.calcScenario(s, c));
  assert.equal(summary.rawGapCents, -20000);
  assert.equal(summary.gapCents, 0);
  assert.equal(summary.surplusCents, 20000);
  assert.equal(summary.status, "funded");
});

test("工作區拒絕不同 ID 的重複自動固定支出來源", () => {
  const config = structuredClone(api.DEFAULT_CONFIG);
  const ledger = structuredClone(api.DEFAULT_LEDGER);
  const scenarios = structuredClone(api.DEFAULT_SCENARIOS);
  const accountId = config.accountProfiles[0].id;
  config.recurringCashFlows = [
    { id: "system-student-loan-repayment", type: "expense", kind: "fixed_expense", amountCents: 1, dayOfMonth: 1, accountId, source: "scenario:student_loan" },
    { id: "legacy-student-loan-copy", type: "expense", kind: "fixed_expense", amountCents: 1, dayOfMonth: 1, accountId, source: "scenario:student_loan" }
  ];
  const result = api.Validation.validateWorkspace({ config, ledger, scenarios });
  assert.equal(result.valid, false);
  assert.ok(result.errors.some(e => e.code === "DUPLICATE_SOURCE"));
});
// ---------- 帳戶核對模式（shared/snapshots.js） ----------
vm.runInContext(fs.readFileSync(path.join(root, 'shared/snapshots.js'), 'utf8'), ctx, { filename: 'shared/snapshots.js' });
const Snap = vm.runInContext('Snapshots', ctx);

test('核對：期間內每月入帳日只算 (起, 迄] 的次數，月底較短算當月最後一天', () => {
  assert.equal(Snap.occurrences(1, '2026-01-01', '2026-02-01'), 1);
  assert.equal(Snap.occurrences(1, '2026-01-02', '2026-03-15'), 2);
  assert.equal(Snap.occurrences(31, '2026-02-01', '2026-02-28'), 1);
  assert.equal(Snap.occurrences(5, '2026-03-06', '2026-03-31'), 0);
});

test('核對：推算流出 = 期初 + 應存入 − 期末；互轉不記錄時總額仍正確', () => {
  const flows = [
    { type: 'income', accountId: 'main', netCents: 5000000, dayOfMonth: 1 },
    { type: 'saving', fromAccountId: 'main', accountId: 'save', grossCents: 1000000, dayOfMonth: 1 },
    { type: 'expense', accountId: 'main', grossCents: 800000, dayOfMonth: 5 }
  ];
  const snaps = [
    { id: 'a', date: '2026-01-01', balances: { main: 100000, save: 2000000 } },
    { id: 'b', date: '2026-02-01', balances: { main: 2900000, save: 3000000 }, note: '月初' }
  ];
  const [p] = Snap.periods(snaps, flows);
  assert.equal(p.days, 31);
  const main = p.accounts.find(a => a.id === 'main'), save = p.accounts.find(a => a.id === 'save');
  assert.equal(main.inCents, 5000000);           // 收入只算收入
  assert.equal(main.savingCents, -1000000);      // 轉出儲蓄另列，不沖減收入
  assert.equal(main.outflowCents, 100000 + 4000000 - 2900000);
  assert.equal(save.outflowCents, 0);
  assert.equal(p.total.fixedOutCents, 800000);
  assert.equal(p.total.livingCents, p.total.outflowCents - 800000);
  // 沒記錄的互轉 5,000：main 看起來多花、save 看起來多存，加總不變
  const moved = [snaps[0], { ...snaps[1], balances: { main: 2400000, save: 3500000 } }];
  assert.equal(Snap.periods(moved, flows)[0].total.outflowCents, p.total.outflowCents);
});

test('核對：固定支出沒手記也由排程計入；手記同金額只算一次；沒填帳戶的固定支出不得被丟掉', () => {
  const flows = [{ type: 'expense', accountId: 'main', grossCents: 800000, dayOfMonth: 5 }];
  const snaps = [{ id: 'a', date: '2026-01-01', balances: { main: 1000000 } }, { id: 'b', date: '2026-02-01', balances: { main: 200000 } }];
  const none = Snap.periods(snaps, flows, [])[0].total;
  assert.equal(none.fixedOutCents, 800000, '沒手記：排程照算');
  assert.equal(none.unrecordedCents, 0);
  const manual = [{ id: 'm1', date: '2026-01-05', type: 'expense', account: 'main', amountCents: -800000, currency: 'TWD', rateToTWD: 1, status: 'posted' }];
  const both = Snap.periods(snaps, flows, manual)[0].total;
  assert.equal(both.fixedOutCents, 800000, '有手記同金額：不重複');
  assert.equal(both.livingCents, 0);
  assert.equal(both.unrecordedCents, 0);
  const noAcct = Snap.periods(snaps, [{ type: 'expense', grossCents: 800000, dayOfMonth: 5 }], [])[0].total;
  assert.equal(noAcct.fixedOutCents, 800000, '沒指定帳戶也要計入固定支出');
  assert.equal(noAcct.livingCents, 0, '並從生活花費扣掉，不重複算');
  const codes = (flows2, snaps2) => Snap.periods(snaps2, flows2, [])[0].total.issues.map(i => i.code);
  assert.ok(codes([{ type: 'expense', grossCents: 800000, dayOfMonth: 5 }], snaps).includes('unassignedFixed'), '沒指定帳戶的固定支出要提示');
  assert.ok(codes([{ type: 'income', netCents: 500000, dayOfMonth: 5 }], snaps).includes('unassignedIncome'), '沒指定帳戶的收入要提示');
  const offSnap = [{ id: 'a', date: '2026-01-01', balances: { main: 1000000 } }, { id: 'b', date: '2026-02-01', balances: { main: 200000 } }];
  const fn = Snap.periods(offSnap, [{ type: 'expense', accountId: 'card', grossCents: 300000, dayOfMonth: 5 }], [])[0].total.issues.find(i => i.code === 'fixedNotCounted');
  assert.equal(fn.accountId, 'card', '固定支出掛在沒填餘額的帳戶要提示');
  assert.equal(Snap.explainIssue({ code: 'unassignedFixed', cents: -1 }, String, id => id).who, '—');
});

test('核對：新帳戶沒填期初就整期不計入並提示，不當 0', () => {
  const snaps = [
    { id: 'a', date: '2026-01-01', balances: { x: 1000000 } },
    { id: 'b', date: '2026-01-31', balances: { x: 900000, y: 5000000 } },
    { id: 'c', date: '2026-03-02', balances: { x: 900000, y: 4000000 } }
  ];
  const [second, first] = Snap.periods(snaps, [], []);
  assert.deepEqual([...first.accounts.map(a => a.id)], ['x']);
  assert.equal(first.total.spentCents, 100000, '沒填期初的帳戶不得讓總額變成多出');
  assert.equal(first.total.issues.find(i => i.code === 'newAccount').accountId, 'y');
  assert.equal(second.total.spentCents, 1000000, '下一期起照常計入');
});

test('核對：某次漏填的帳戶用上次已知餘額銜接，中間的金流不丟掉並標示', () => {
  const snaps = [
    { id: 'a', date: '2026-01-01', balances: { x: 1000000, y: 2000000 } },
    { id: 'b', date: '2026-02-01', balances: { x: 700000 } },
    { id: 'c', date: '2026-03-01', balances: { x: 700000, y: 2100000 } }
  ];
  const flows = [{ id: 'pay', type: 'income', accountId: 'y', netCents: 500000, dayOfMonth: 10 }];
  const entries = [{ id: 't', date: '2026-01-15', type: 'transfer', fromAccount: 'x', toAccount: 'y', amountCents: 300000, currency: 'TWD', rateToTWD: 1, status: 'posted' }];
  const [second, first] = Snap.periods(snaps, flows, entries);
  assert.equal(first.total.spentCents, 0, '轉給漏填帳戶不是支出');
  assert.equal(first.total.issues.find(i => i.code === 'skippedAccount').accountId, 'y');
  assert.equal(first.total.issues.find(i => i.code === 'incomeNotCounted').cents, 500000);
  const y = second.accounts.find(a => a.id === 'y');
  assert.equal(y.startCents, 2000000);
  assert.equal(y.incomeCents, 1000000, '漏掉那期的收入併到這期');
  assert.equal(y.transferCents, 300000);
  assert.equal(y.spentCents, 1200000);
  assert.equal(second.total.issues.find(i => i.code === 'bridged').since, '2026-01-01');
  assert.equal(first.total.spentCents + second.total.spentCents, 3000000 + 1000000 - 2800000, '各期加總＝整段期初＋收入－期末');
});

test('核對：儲蓄是帳戶間轉帳不是收入；缺一邊帳戶就不推算並提示', () => {
  const snaps = [
    { id: 'a', date: '2026-01-01', balances: { main: 100000, save: 0 } },
    { id: 'b', date: '2026-02-01', balances: { main: 4100000, save: 1000000 } }
  ];
  const pay = { type: 'income', accountId: 'main', netCents: 5000000, dayOfMonth: 1 };
  const both = Snap.periods(snaps, [pay, { type: 'saving', fromAccountId: 'main', accountId: 'save', grossCents: 1000000, dayOfMonth: 5 }], [], new Set(['main']))[0].total;
  assert.equal(both.incomeCents, 5000000, '存到不計入的帳戶不能讓收入變少');
  assert.equal(both.transferCents, -1000000);
  assert.equal(both.spentCents, 0);
  const oneSide = Snap.periods(snaps, [pay, { type: 'saving', fromAccountId: 'main', grossCents: 1000000, dayOfMonth: 5 }], [])[0].total;
  assert.equal(oneSide.incomeCents, 5000000, '沒指定轉入帳戶的儲蓄不影響收入');
  assert.equal(oneSide.spentCents, 0);
  assert.equal(oneSide.issues.find(i => i.code === 'savingOneSide').cents, 1000000);
});

test('核對：最新期間在前，負值代表多出，每 30 天換算', () => {
  const snaps = [
    { id: 'a', date: '2026-01-01', balances: { x: 0 } },
    { id: 'b', date: '2026-01-16', balances: { x: 50000 } },
    { id: 'c', date: '2026-01-31', balances: { x: 20000 } }
  ];
  const ps = Snap.periods(snaps, []);
  assert.deepEqual([...ps.map(p => p.to)], ['2026-01-31', '2026-01-16']);
  assert.equal(ps[1].total.outflowCents, -50000);
  assert.equal(ps[0].total.outflowPer30Cents, 60000);
});

test('核對：沒期初的新帳戶下一期才計入，漏填的帳戶下次銜接；格式檢查擋下重複日期與非整數', () => {
  const ps = Snap.periods([
    { id: 'a', date: '2026-01-01', balances: { x: 5000000 } },
    { id: 'b', date: '2026-01-02', balances: { x: 2000000, y: 3000000 } },
    { id: 'c', date: '2026-01-03', balances: { y: 3000000 } },
    { id: 'd', date: '2026-01-04', balances: { x: 2000000, y: 3000000 } }
  ], []);
  const first = ps[2];
  assert.deepEqual([...first.accounts.map(a => a.id)], ['x']);
  assert.equal(first.total.outflowCents, 3000000);
  // x 在 c 漏填：b→c 不含 x，c→d 用 b 的餘額銜接
  assert.deepEqual([...ps[1].accounts.map(a => a.id)], ['y']);
  assert.deepEqual([...ps[0].accounts.map(a => [a.id, a.bridged, a.startCents])], [['x', true, 2000000], ['y', false, 3000000]]);
  assert.equal(Snap.validate(undefined).length, 0);
  assert.ok(Snap.validate([{ id: 'a', date: '2026-01-01', balances: { x: 1.5 } }]).length);
  assert.ok(Snap.validate([{ id: 'a', date: '2026-01-01', balances: {} }, { id: 'b', date: '2026-01-01', balances: {} }]).length);
});

test('自訂情境編輯到一半仍可在重新載入時保留，不會讓整份工作區退回預設模板', () => {
  const V = api.Validation;
  const config = structuredClone(api.DEFAULT_CONFIG);
  const custom = { schemaVersion: 2, scenarioId: 'custom-1', label: '留學基金', custom: true, calcType: 'items', currentSavedCents: 0, loanAmountCents: 0, items: [{ label: '  ', kind: 'cost', amountCents: 100 }] };
  const retire = structuredClone(api.DEFAULT_SCENARIOS.find(s => s.calcType === 'retirement_fund'));
  Object.assign(retire, { scenarioId: 'custom-2', custom: true, retireAge: 1 });
  config.dashboard.scenarioSelections = { 'custom-1': true, 'deleted-x': true };
  config.dashboard.scenarioTargetMonths = { 'custom-1': '', 'deleted-x': '2030-01' };
  config.quickPlan.goalTargetMonth = '';
  const scenarios = [...structuredClone(api.DEFAULT_SCENARIOS), custom, retire].map(V.normalizeScenario);
  const workspace = { config, ledger: structuredClone(api.DEFAULT_LEDGER), scenarios };
  assert.equal(V.validateWorkspace(workspace).valid, false);
  V.repairWorkspace(workspace, api.DEFAULT_CONFIG);
  assert.equal(V.validateWorkspace(workspace, { scenarioContentChecks: false }).valid, true);
  assert.equal(scenarios.find(s => s.scenarioId === 'custom-1').items[0].label, '未命名項目');
  assert.equal(scenarios.find(s => s.scenarioId === 'custom-2').retireAge, 1);
  assert.deepEqual(Object.keys(config.dashboard.scenarioSelections), ['custom-1']);
  assert.deepEqual(Object.keys(config.dashboard.scenarioTargetMonths), []);
  assert.equal(config.quickPlan.goalTargetMonth, api.DEFAULT_CONFIG.quickPlan.goalTargetMonth);
  // 結構錯誤仍要擋：ID 重複的情境不可載入
  scenarios.push({ ...custom });
  assert.equal(V.validateWorkspace(workspace, { scenarioContentChecks: false }).valid, false);
});

test('首頁指定帳戶被刪除時載入會改回第一個帳戶，不讓整份工作區被拒絕', () => {
  const V = api.Validation;
  const config = structuredClone(api.DEFAULT_CONFIG);
  config.accountProfiles = [{ id: 'a1', name: '活存', nature: 'checking', initialBalanceCents: 0 }];
  config.dashboard.livingAccountId = 'deleted';
  const workspace = { config, ledger: structuredClone(api.DEFAULT_LEDGER), scenarios: structuredClone(api.DEFAULT_SCENARIOS) };
  assert.equal(V.validateWorkspace(workspace).valid, false);
  V.repairWorkspace(workspace, api.DEFAULT_CONFIG);
  assert.equal(config.dashboard.livingAccountId, 'a1');
  assert.equal(V.validateWorkspace(workspace).valid, true);
});

// 一切更新可溯及既往（使用者 2026-12-12）：git 905633c／acac3fe 形狀的舊存檔（帳戶名稱陣列、帳目以名稱指定帳戶）
// Values built inside the app's vm realm fail deepStrictEqual's prototype check; compare plain copies
const plain = (v) => JSON.parse(JSON.stringify(v));
const legacyWorkspace = () => {
  const config = structuredClone(api.DEFAULT_CONFIG);
  config.accounts = ['華南', '合作', '現金'];
  config.accountProfiles = [{ id: 'cash', name: '現金', nature: 'cash', initialBalanceCents: 0 }, { id: 'bank', name: '主要銀行' }];
  delete config.dashboard.summaryCards;
  delete config.dashboard.livingSpendAccountIds;
  const ledger = { schemaVersion: 2, entries: [
    { id: 'e1', date: '2026-08-01', type: 'income', category: null, account: '華南', amountCents: 3000000, incomeSource: 'salary', essential: null, reimbursable: null },
    { id: 'e2', date: '2026-08-02', type: 'transfer', fromAccount: '華南', toAccount: '主要銀行', amountCents: 500000 },
    { id: 'f1', date: '2026-11-03', type: 'income', floating: true, nature: '接案', category: null, account: '現金', currency: 'TWD', rateToTWD: 1, amountCents: 120000, incomeSource: null, essential: false, reimbursable: false, status: 'realized', note: '' }
  ] };
  return { config, ledger, scenarios: structuredClone(api.DEFAULT_SCENARIOS) };
};

test('舊存檔以帳戶名稱記帳：正規化後補成帳戶並換成 ID，整份可載入且資料不少', () => {
  const V = api.Validation;
  const ws = legacyWorkspace();
  assert.equal(V.validateWorkspace(ws).valid, false, '舊名稱「華南」不在帳戶設定裡，未正規化時會被拒');
  assert.ok(V.normalizeWorkspace(ws, api.DEFAULT_CONFIG) > 0);
  assert.equal(V.validateWorkspace(ws).valid, true);
  assert.equal('accounts' in ws.config, false);
  const hua = ws.config.accountProfiles.find(a => a.name === '華南');
  assert.deepEqual(plain(hua), { id: 'legacy-1', name: '華南', nature: 'checking', initialBalanceCents: 0 });
  // 沒被引用的舊名稱（合作）不硬塞成帳戶；已存在的名稱（現金）不重建
  assert.equal(ws.config.accountProfiles.some(a => a.name === '合作'), false);
  assert.equal(ws.config.accountProfiles.filter(a => a.name === '現金').length, 1);
  const [e1, e2, f1] = ws.ledger.entries;
  assert.equal(e1.account, 'legacy-1');
  assert.equal(e2.fromAccount, 'legacy-1');
  assert.equal(e2.toAccount, 'bank');
  assert.equal(f1.account, 'cash');
  // 帳目缺的欄位補成讀取時本來就採用的意義，金額不動
  assert.deepEqual([e1.currency, e1.rateToTWD, e1.status, e1.note, e1.amountCents], ['TWD', 1, 'realized', '', 3000000]);
  // 帳戶缺欄位補預設，但活存利率不補（沒填＝沒資料）
  const bank = ws.config.accountProfiles.find(a => a.id === 'bank');
  assert.deepEqual([bank.nature, bank.initialBalanceCents, 'ratePct' in bank, 'rateAbovePct' in bank], ['checking', 0, false, false]);
  // 首頁設定與摘要卡補回目前格式
  assert.deepEqual(plain(ws.config.dashboard.summaryCards.map(c => c.id)), plain(api.DEFAULT_CONFIG.dashboard.summaryCards.map(c => c.id)));
  assert.deepEqual(plain(ws.config.dashboard.livingSpendAccountIds), []);
  // 冪等：再跑一次不再改任何東西
  const snapshot = JSON.stringify(ws);
  assert.equal(V.normalizeWorkspace(ws, api.DEFAULT_CONFIG), 0);
  assert.equal(JSON.stringify(ws), snapshot);
});

test('舊存檔補堡壘規劃新欄位：只補預設、數字不變、再跑一次不再改', () => {
  const V = api.Validation;
  const ws = legacyWorkspace();
  ws.config.recurringCashFlows = [
    { id: 'loan', type: 'expense', source: 'scenario:student_loan', amountCents: 500000, active: true },
    { id: 'rent', type: 'expense', amountCents: 1000000, active: true },
    { id: 'pay', type: 'income', amountCents: 5000000, active: true, payBasis: 'monthly', monthlyWorkHours: 160 }
  ];
  ws.ledger.entries.push({ id: 'f2', date: '2026-11-05', type: 'expense', floating: true, nature: '醫療', category: null, account: 'cash', amountCents: -80000 });
  V.normalizeWorkspace(ws, api.DEFAULT_CONFIG);
  const byId = Object.fromEntries(ws.config.recurringCashFlows.map(f => [f.id, f]));
  assert.deepEqual([byId.loan.debt, byId.rent.debt, 'debt' in byId.pay], [true, false, false]);
  assert.deepEqual([ws.config.savingMode, ws.config.savingModeNoticePending, plain(ws.config.stressCases)], ['derived', true, {}]);
  // 空工作區：不顯示差異提示（沒有舊算法的數字可比）
  const blank = { config: structuredClone(api.DEFAULT_CONFIG), ledger: { schemaVersion: 2, entries: [] } };
  blank.config.recurringCashFlows = [];
  V.normalizeWorkspace(blank, api.DEFAULT_CONFIG);
  assert.equal(blank.config.savingMode, 'derived');
  assert.equal(blank.config.savingModeNoticePending, undefined);
  // 使用者已選舊算法：不被改回
  const kept = legacyWorkspace(); kept.config.savingMode = 'legacy';
  V.normalizeWorkspace(kept, api.DEFAULT_CONFIG);
  assert.equal(kept.config.savingMode, 'legacy');
  assert.equal(kept.config.savingModeNoticePending, undefined);
  // FIRE：月數等於預設的跟隨首頁，改過的維持獨立
  const fire = (m) => V.normalizeScenario({ scenarioId: 'f', calcType: 'fire', emergencyFundMonths: m }).followHome;
  assert.deepEqual([fire(api.PLANNING_RULES.emergencyMonths.default), fire(9)], [true, false]);
  const snapshot = JSON.stringify(ws);
  assert.equal(V.normalizeWorkspace(ws, api.DEFAULT_CONFIG), 0);
  assert.equal(JSON.stringify(ws), snapshot);
});

test('最早的存檔只有帳戶名稱陣列：全部轉成帳戶，現金為現金性質', () => {
  const V = api.Validation;
  const config = { accounts: ['現金', '郵局'] };
  const ledger = { entries: [{ id: 'x', date: '2026-07-01', type: 'expense', account: null, amountCents: -100 }] };
  V.normalizeWorkspace({ config, ledger }, api.DEFAULT_CONFIG);
  assert.deepEqual(plain(config.accountProfiles.map(a => [a.id, a.name, a.nature])),[['legacy-1', '現金', 'cash'], ['legacy-2', '郵局', 'checking']]);
  assert.equal(ledger.entries[0].account, null, '沒指定帳戶的舊帳目維持原樣，不亂綁');
  assert.equal(config.dashboard.livingAccountId, 'legacy-1');
});

test('預設情境全部通過內容驗證（首頁摘要會把不合法情境標為無法計算）', () => {
  for (const s of api.DEFAULT_SCENARIOS) assert.equal(api.Validation.validateScenario(s).errors.length, 0, s.scenarioId);
});

test('趨勢圖 SVG 會跳脫月份字串', () => {
  const svg = api.Money.buildTrendChartSVG({ '2026-<img>': 100 }, {});
  assert.ok(!svg.includes('<img>'));
  assert.ok(svg.includes('&lt;img&gt;'));
});

test('線上版離線快取清單與 index.html 載入的檔案一致', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const sw = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
  const loaded = [...html.matchAll(/(?:src|href)="(shared\/[^"]+)"/g)].map((m) => `./${m[1]}`).sort();
  const precached = [...sw.matchAll(/'(\.\/shared\/[^']+)'/g)].map((m) => m[1]).sort();
  assert.deepEqual(precached, loaded);
  for (const rel of loaded) assert.ok(fs.existsSync(path.join(root, rel)), rel);
});

test('防嵌入保護是 <head> 第一支腳本，CSP 禁止對外連線', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const head = html.slice(0, html.indexOf('</head>'));
  assert.equal([...head.matchAll(/<script src="([^"]+)"/g)][0]?.[1], 'shared/frame-guard.js');
  assert.match(head, /connect-src 'none'/);
});

// ---- 攻擊者視角的回歸測試（線上版上線前逐項檢討後機械化；新增攻擊面時在這裡補） ----

const loadIoWithStubs = () => {
  const listeners = {};
  const store = new Map();
  const localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  const doc = { visibilityState: 'visible', addEventListener: (t, f) => { (listeners[t] ||= []).push(f); } };
  const win = { addEventListener: (t, f) => { (listeners[t] ||= []).push(f); } };
  const reloads = [];
  const ioCtx = { console, structuredClone, setTimeout: () => 0, clearTimeout: () => {}, localStorage, document: doc, window: win, location: { reload: () => reloads.push(1) }, Blob, URL };
  vm.createContext(ioCtx);
  vm.runInContext(fs.readFileSync(path.join(root, 'shared/io.js'), 'utf8') + '\n;globalThis.IO = IO;', ioCtx, { filename: 'shared/io.js' });
  const fire = (t, e = {}) => (listeners[t] || []).forEach((f) => f({ preventDefault() {}, ...e }));
  return { IO: ioCtx.IO, store, doc, fire, reloads, localStorage };
};

test('其他分頁更新資料後，這個分頁不再保存，避免舊資料覆蓋新資料', () => {
  const { IO, store, fire, localStorage } = loadIoWithStubs();
  IO.configurePersistence(() => ({ ledger: { entries: ['this-tab'] } }));
  IO.markDirty();
  store.set('finance-tools.workspace.v1', '{"ledger":{"entries":["other-tab"]}}');
  fire('storage', { key: 'finance-tools.workspace.v1', newValue: 'x', storageArea: localStorage });
  IO.markDirty();
  fire('pagehide');
  assert.match(store.get('finance-tools.workspace.v1'), /other-tab/);
});

test('背景分頁收到其他分頁的更新會直接重新載入；切換分頁本身不寫入（不觸發對方失效）', () => {
  const { IO, store, doc, fire, reloads, localStorage } = loadIoWithStubs();
  IO.configurePersistence(() => ({ ledger: { entries: [] } }));
  IO.markDirty();
  const before = store.get('finance-tools.workspace.v1');
  doc.visibilityState = 'hidden';
  fire('visibilitychange');
  assert.equal(store.get('finance-tools.workspace.v1'), before);
  fire('storage', { key: 'finance-tools.workspace.v1', newValue: 'x', storageArea: localStorage });
  assert.equal(reloads.length, 1);
});

test('超過大小上限的匯入檔被拒絕，且不讀取內容', async () => {
  const { IO } = loadIoWithStubs();
  await assert.rejects(IO.importJsonFile({ size: 6 * 1024 * 1024 }), /未匯入/);
});

test('惡意匯入資料：所有字串欄位塞入 HTML 仍不會產生標籤', () => {
  const payload = '"><img src=x onerror=alert(1)><svg onload=alert(1)>';
  const ledger = { schemaVersion: 2, entries: [{ id: payload, date: `2026-${payload}`, type: 'expense', category: payload, account: payload, amountCents: -100, note: payload }] };
  const svg = api.Money.buildTrendChartSVG(Object.fromEntries(Object.entries(api.Money.ledgerTotals(ledger.entries, (e) => e.date.slice(0, 7))).map(([m, r]) => [m, r.expenseCents])), {});
  assert.ok(!/<img|<svg[^>]*onload|onerror=/i.test(svg.replace(/^<svg viewBox="[^"]*"[^>]*>/, '')));
  const bad = { ...ledger, entries: [{ ...ledger.entries[0], amountCents: '1" onload="alert(1)' }] };
  assert.ok(api.Validation.validateLedger(bad).errors.some((e) => e.code === 'INVALID_MONEY' || /amountCents/.test(e.path)));
});

test('innerHTML 只能清空或放入已跳脫的趨勢圖，其餘一律用 textContent／createElement', () => {
  for (const rel of ['shared/app.js', 'shared/io.js', 'shared/money.js', 'shared/planning.js', 'shared/validation.js', 'shared/snapshots.js', 'shared/config.js']) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    for (const m of src.matchAll(/\.(innerHTML|outerHTML)\s*=\s*([^;]+);/g)) assert.ok(["''", 'trendSVG'].includes(m[2].trim()), `${rel}: ${m[0]}`);
    assert.ok(!/insertAdjacentHTML|document\.write|\beval\(|new Function\(/.test(src), `${rel} 含危險 API`);
  }
});

test('CSP 封住資料外流管道；新分頁連結都帶 noopener', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const csp = html.match(/Content-Security-Policy" content="([^"]+)"/)[1];
  for (const d of ["default-src 'self'", "script-src 'self'", "connect-src 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'none'"]) assert.ok(csp.includes(d), d);
  assert.ok(!/script-src[^;]*unsafe/.test(csp));
  const app = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  for (const m of app.matchAll(/target: '_blank'[^}]*/g)) assert.match(m[0], /rel: 'noopener/);
});

test('離線快取只處理本站 GET，不快取跨站或錯誤回應', () => {
  const sw = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
  assert.match(sw, /request\.method !== 'GET' \|\| new URL\(request\.url\)\.origin !== self\.location\.origin/);
  assert.match(sw, /response\.ok && response\.type === 'basic'/);
  // 部署後立即生效：網路請求與預快取都不能拿瀏覽器 HTTP 快取（瀏覽器實測另有實際部署檢查）
  assert.match(sw, /fetch\(request\.url, \{ cache: 'no-cache' \}\)/);
  assert.match(sw, /new Request\(url, \{ cache: 'reload' \}\)/);
  assert.ok(!/localStorage|indexedDB/.test(sw.replace(/^\/\/.*$/gm, '')));
});

test('補預設值不可換掉已綁定在畫面上的物件（改用 fillDefaults 就地補值）', () => {
  // 2026-10-20：ensureMortgageSettings 等每次呼叫都用 { ...預設, ...(舊 || {}) } 換成新物件，
  // 輸入框仍綁著舊物件，修改寫進沒人讀的物件，房貸／學貸欄位改了立刻跳回預設值
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  const offenders = [...src.matchAll(/^\s*((?:scenario|config|settings|s)\.[\w.]+)\s*=\s*\{[\s\S]{0,400}?\.\.\.\(\1 \|\| \{\}\)/gm)].map((m) => m[1]);
  assert.deepEqual(offenders, []);
  const ctx2 = { console };
  vm.createContext(ctx2);
  const fill = vm.runInContext(`(${src.match(/const fillDefaults = (\(target, defaults\) => \{[\s\S]*?\n  \});/)[1]})`, ctx2);
  const bound = { paymentDay: 9 };
  assert.equal(fill(bound, { paymentDay: 5, reserveMonths: 6 }), bound);
  assert.equal(bound.paymentDay, 9);
  assert.equal(bound.reserveMonths, 6);
});

test('commit 前隱私掃描確實會被 git 執行（hook 檔名必須是 pre-commit）', () => {
  // 2026-10-20：hook 原名 check-no-real-data.sh，git 從不執行，只剩 CI 一道防線
  const hook = path.join(root, 'hooks', 'pre-commit');
  assert.ok(fs.existsSync(hook));
  assert.match(fs.readFileSync(hook, 'utf8'), /bash scripts\/check-no-real-data\.sh --staged/);
  assert.deepEqual(fs.readdirSync(path.join(root, 'hooks')), ['pre-commit']);
});

test('固定支出：可跟房租一樣選繳款週期，只在繳款月付每月金額 × 週期', () => {
  const flow = { id: 'ins', name: '保險', type: 'expense', kind: 'fixed_expense', amountCents: 100000, dayOfMonth: 5, accountId: 'bank', payCycleMonths: 3, payStartMonth: '2026-02' };
  const due = (ym, f = flow) => api.Money.flowDueInMonth(f, ym);
  assert.equal(due('2026-01'), 0); // 首次繳款月之前不付
  assert.equal(due('2026-02'), 300000);
  assert.equal(due('2026-03'), 0);
  assert.equal(due('2026-05'), 300000);
  assert.equal(due('2027-02'), 300000);
  assert.equal(due('2026-03', { ...flow, payCycleMonths: undefined }), 100000); // 舊資料沒有週期＝每月繳
  assert.equal(due('2026-03', { ...flow, payStartMonth: undefined }), 0);
  // 每月平均不受週期影響
  assert.equal(api.Money.calcRecurringMonthly([flow], api.DEFAULT_CONFIG.insuranceRates).essentialExpenseCents, 100000);
  assert.equal(api.Validation.validateRecurringFlows([flow]).valid, true);
  assert.equal(api.Validation.validateRecurringFlows([{ ...flow, payCycleMonths: 1, payStartMonth: undefined }]).valid, true);
  assert.equal(api.Validation.validateRecurringFlows([{ ...flow, payCycleMonths: 4 }]).valid, false);
  assert.equal(api.Validation.validateRecurringFlows([{ ...flow, payStartMonth: '' }]).valid, false);
});

test('分配用途集中登記：每個必備用途都有搭配帳戶欄位，帳戶不存在時驗證會擋、修復會改回', () => {
  const P = Array.from(api.ALLOCATION_PURPOSES);
  assert.deepEqual(P.map(p => p.key), ['fixed', 'living', 'emergency', 'saving']);
  assert.equal(new Set(P.map(p => p.field)).size, P.length);
  const result = api.Planning.allocateMonthly({ incomeCents: 9000000, livingCents: 1, fixedExpenseCents: 1, emergencyMonthlyCents: 1, savingCents: 1, savingsAccountId: 'save' });
  for (const row of result.rows.filter(r => r.required)) assert.equal(row.label, P.find(p => p.key === row.key).label);
  assert.equal(result.rows.find(r => r.key === 'saving').accountId, 'save');
  const config = structuredClone(api.DEFAULT_CONFIG);
  config.dashboard.savingAccountId = 'gone';
  const workspace = { config, ledger: structuredClone(api.DEFAULT_LEDGER), scenarios: structuredClone(api.DEFAULT_SCENARIOS) };
  assert.ok(api.Validation.validateWorkspace(workspace).errors.some(e => e.path === 'config.dashboard.savingAccountId'));
  api.Validation.repairWorkspace(workspace, api.DEFAULT_CONFIG);
  assert.equal(workspace.config.dashboard.savingAccountId, config.accountProfiles[0].id);
});

test('發薪週期：從最近一次發薪日起算，跨年與小月月底都正確', () => {
  const c = api.Planning.payCycle(new Date(2026, 9, 21), 5);
  assert.deepEqual([c.start, c.next, c.totalDays, c.elapsedDays, c.daysLeft], ['2026-10-05', '2026-11-05', 31, 17, 15]);
  const early = api.Planning.payCycle(new Date(2026, 0, 3), 5);
  assert.deepEqual([early.start, early.next], ['2025-12-05', '2026-01-05']);
  const payday = api.Planning.payCycle(new Date(2026, 9, 5), 5);
  assert.deepEqual([payday.start, payday.elapsedDays], ['2026-10-05', 1]);
  const eom = api.Planning.payCycle(new Date(2026, 1, 28), 31);
  assert.deepEqual([eom.start, eom.next], ['2026-02-28', '2026-03-31']);
});

// 2026-10-23 使用者：成本試算每個情境都要能用目標年紀／幾年後／年月規劃
test('目標時間：年紀、幾年後、年月換算成同一個年月，反向換算對得回來', () => {
  const now = new Date(2026, 9, 23), P = api.Planning;
  assert.equal(P.targetMonthFrom('age', 35, now, 30), '2031-10');
  assert.equal(P.targetMonthFrom('years', 5, now, 30), '2031-10');
  assert.equal(P.targetMonthFrom('years', 1.5, now, 30), '2028-04');
  assert.equal(P.targetMonthFrom('month', '2030-06', now, 30), '2030-06');
  assert.equal(P.targetMonthFrom('years', 0, now, 30), '2026-11'); // 至少下個月
  assert.equal(P.targetMonthFrom('age', 30, now, 30), '2026-11');
  assert.equal(P.targetMonthFrom('years', 0.25, new Date(2026, 11, 31), 30), '2027-03'); // 跨年、月底
  const d = P.describeTargetMonth('2031-10', now, 30);
  assert.deepEqual([d.years, d.age], [5, 35]);
  for (const age of [31, 40, 65]) assert.equal(Math.round(P.describeTargetMonth(P.targetMonthFrom('age', age, now, 30), now, 30).age), age);
});

test('分配狀態：依已過天數與實際帳務判斷並給建議', () => {
  const cycle = { elapsedDays: 15, totalDays: 30, daysLeft: 16, ratio: 0.5 };
  const row = (key, allocated, shortfall = 0) => ({ key, allocatedCents: allocated, requestedCents: allocated + shortfall, shortfallCents: shortfall });
  const S = (r, f, c = cycle) => api.Planning.allocationStatus(r, c, { accountName: '主要銀行', ...f });
  // 生活費：1 萬預算過半月，花 5,000 正常、6,000 超前、1.2 萬超支
  assert.equal(S(row('living', 1000000), { spentCents: 500000 }).level, 'ok');
  assert.match(S(row('living', 1000000), { spentCents: 500000 }).text, /剩 16 天，每日可花 312元/);
  assert.equal(S(row('living', 1000000), { spentCents: 600000 }).level, 'watch');
  assert.equal(S(row('living', 1000000), { spentCents: 1200000 }).level, 'short');
  assert.equal(S(row('living', 1000000), { spentCents: 100000, balanceCents: 200000 }).level, 'watch'); // 帳戶不夠剩下的生活費
  // 固定支出：還沒扣的要由帳戶餘額撐住
  assert.equal(S(row('fixed', 900000), { dueTotalCents: 900000, paidCents: 300000, balanceCents: 700000 }).level, 'ok');
  assert.match(S(row('fixed', 900000), { dueTotalCents: 900000, paidCents: 300000, balanceCents: 100000 }).text, /餘額不足 5,000元/);
  assert.equal(S(row('fixed', 900000), { dueTotalCents: 900000, paidCents: 900000, balanceCents: 0 }).level, 'ok');
  // 儲蓄類：發薪後 3 天內提醒先轉，過了仍未轉就不足；跟薪資同帳戶分不出來
  assert.equal(S(row('saving', 300000), { movedInCents: 300000 }).level, 'ok');
  assert.equal(S(row('saving', 300000), { movedInCents: 0 }, { ...cycle, elapsedDays: 2 }).level, 'watch');
  assert.match(S(row('saving', 300000), { movedInCents: 100000 }).text, /^先轉 2,000元 到主要銀行；因為第 15 天了，本期還差 2,000元/);
  assert.match(S(row('emergency', 300000), { sharedWithIncome: true }).text, /薪資入帳/);
  assert.match(S(row('saving', 100000, 200000), { movedInCents: 100000 }).lines.at(-1), /^收入只夠分配 1,000元（需要 3,000元）/);
});

test('分配狀態文字：沒有應扣款與只因餘額不足時不出現 0 元的誤導說法', () => {
  const cycle = { elapsedDays: 15, totalDays: 30, daysLeft: 16, ratio: 0.5 };
  const S = (key, f) => api.Planning.allocationStatus({ key, allocatedCents: 1000000, requestedCents: 1000000, shortfallCents: 0 }, cycle, { accountName: '主要銀行', ...f }).text;
  assert.equal(S('fixed', { dueTotalCents: 0, paidCents: 0, balanceCents: 0 }), '本期沒有要扣的固定支出');
  const low = S('living', { spentCents: 0, balanceCents: 0 });
  assert.ok(!low.includes('多花') && low.startsWith('先轉 10,000元 到主要銀行；因為主要銀行只有 0元'), low);
});

// 2026-10-23 使用者回報「第 14／31 天，已花 0元（進度 2,258元）…不夠剩下的生活費」難懂：結論先行、缺多少直接寫
test('分配狀態：生活費帳戶餘額不夠時先講要轉多少，再講每日可花', () => {
  const cycle = { elapsedDays: 14, totalDays: 31, daysLeft: 18, ratio: 14 / 31 };
  const living = { key: 'living', allocatedCents: 500000, requestedCents: 500000, shortfallCents: 0 };
  const s = api.Planning.allocationStatus(living, cycle, { accountName: '台新', spentCents: 0, spareCents: 74200, balanceCents: 100000 });
  assert.deepEqual([...s.lines], ['先轉 4,000元 到台新', '因為台新只有 1,000元，這期生活費還有 5,000元沒花', '轉完後剩 18 天，每日可花 319元（已花 0元，照天數平均到今天約 2,258元）']);
  assert.equal(s.text, s.lines.join('；'));
  assert.equal(s.action, '轉 4,000元 到台新當生活費');
  // 每種狀況第一行都是結論、第二行以「因為」講原因（正常時第二行只是參考數字）
  const L = (f) => api.Planning.allocationStatus(living, cycle, { accountName: '台新', spareCents: 74200, ...f }).lines;
  assert.match(L({ spentCents: 550000 })[0], /^已超出生活費預算 500元；/);
  assert.match(L({ spentCents: 300000 })[0], /^花得比平均快；/);
  assert.match(L({ spentCents: 300000 })[1], /^因為已花 3,000元/);
  assert.match(L({ spentCents: 700000 })[0], /^已超支 /);
  assert.match(L({ spentCents: 300000, balanceCents: 0 })[2], /^另外台新只有 0元.*要轉入 2,000元$/);
  assert.match(L({ spentCents: 100000 })[0], /^生活費正常；/);
});

// 取代 package.json 逐檔 node --check：index.html 載入的每支腳本與 sw.js 都要能編譯
test('index.html 載入的腳本與 sw.js 皆可編譯', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]).concat('sw.js');
  assert.ok(scripts.length >= 10);
  for (const rel of scripts) assert.doesNotThrow(() => new vm.Script(fs.readFileSync(path.join(root, rel), 'utf8'), { filename: rel }), rel);
});

// CSP 已拿掉 style-src 'unsafe-inline'：HTML 字串裡的 style 屬性與 <style> 會被瀏覽器擋下（element.style 不受影響）
test('不使用會被 CSP 擋下的行內樣式', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.match(html, /style-src 'self';/);
  for (const rel of ['index.html', ...fs.readdirSync(path.join(root, 'shared')).filter((f) => f.endsWith('.js')).map((f) => `shared/${f}`)]) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.doesNotMatch(src, /\sstyle=["'\]|<style[\s>]/, rel);
  }
});

// 2026-10-22 首頁審查：同一頁的數字要出自同一套分配，不能把範例值或沒資料的狀態當成使用者的結論
test('分配狀態：沒有任何帳務資料時不判斷進度；固定儲蓄的預測轉帳只提醒確認', () => {
  const cycle = { elapsedDays: 18, totalDays: 31, daysLeft: 14, ratio: 18 / 31 };
  const row = (key, allocated) => ({ key, allocatedCents: allocated, requestedCents: allocated, shortfallCents: 0 });
  const S = (r, f) => api.Planning.allocationStatus(r, cycle, { accountName: '儲蓄帳戶', ...f });
  assert.equal(S(row('emergency', 700000), { noData: true }).level, 'none');
  assert.equal(S(row('living', 1200000), { noData: true, spentCents: 0 }).level, 'none');
  assert.equal(S(row('saving', 500000), { movedInCents: 0, projectedInCents: 500000 }).level, 'watch');
  const partial = S(row('emergency', 700000), { movedInCents: 0, projectedInCents: 500000 });
  assert.equal(partial.level, 'short');
  assert.match(partial.text, /^先轉 7,000元 到儲蓄帳戶；.*還差 7,000元.*預計轉入 5,000元/);
});

test('分配狀態：生活費的每日可花把未分配的錢算進來，超出預算但沒超過可花用只算留意', () => {
  const cycle = { elapsedDays: 18, totalDays: 31, daysLeft: 14, ratio: 18 / 31 };
  const living = { key: 'living', allocatedCents: 1200000, requestedCents: 1200000, shortfallCents: 0 };
  const S = (f) => api.Planning.allocationStatus(living, cycle, { accountName: '薪轉帳戶', ...f });
  assert.match(S({ spentCents: 850000, spareCents: 994300 }).text, /每日可花 960元/); // (12,000+9,943−8,500)/14
  assert.equal(S({ spentCents: 1500000, spareCents: 994300 }).level, 'watch');
  assert.equal(S({ spentCents: 2300000, spareCents: 994300 }).level, 'short');
});

test('每日生活費有給可花用金額時跟分配表同一個數字', () => {
  const r = api.Planning.assessMonthlySavings({ incomeCents: 3300000, fixedExpenseCents: 0, fixedSavingCents: 0, actualIncomeCents: 0, actualExpenseCents: 0, daysInMonth: 31, recommendedSavingCents: 900000, spendableCents: 2500000 });
  assert.equal(r.dailyLivingCents, Math.floor(2500000 / 31));
});

test('健檢沒設主要目標時不出現目標相關風險', () => {
  const plan = { ...structuredClone(api.DEFAULT_CONFIG.quickPlan), goalAmountTodayCents: 0, monthlyNetIncomeCents: 2000000 };
  const codes = api.Planning.assess(plan).risks.map(r => r.code);
  assert.ok(!codes.includes('GOAL_INFEASIBLE') && !codes.includes('INCOME_STRESS') && !codes.includes('GOAL_TIGHT'), codes.join());
  assert.ok(codes.includes('NEGATIVE_CASHFLOW'));
  assert.equal(api.DEFAULT_CONFIG.quickPlan.goalScenarioId, 'none');
});

test('月薪收入缺月工時時載入前補 160 小時，不讓整份工作區被拒', () => {
  const config = structuredClone(api.DEFAULT_CONFIG);
  config.recurringCashFlows = [{ id: 'sal', name: '薪資', type: 'income', kind: 'salary', amountCents: 4500000, dayOfMonth: 5, accountId: 'bank' }];
  const workspace = { config, ledger: structuredClone(api.DEFAULT_LEDGER), scenarios: structuredClone(api.DEFAULT_SCENARIOS) };
  assert.equal(api.Validation.validateWorkspace(workspace).valid, false);
  api.Validation.repairWorkspace(workspace, api.DEFAULT_CONFIG);
  assert.equal(config.recurringCashFlows[0].monthlyWorkHours, 160);
  assert.equal(api.Validation.validateWorkspace(workspace, { scenarioContentChecks: false }).valid, true);
});

test('分配狀態：收入付完前面用途後沒剩時直接說無法提撥，不出現「本期不需提撥」', () => {
  const cycle = { elapsedDays: 10, totalDays: 30, daysLeft: 21, ratio: 1 / 3 };
  const s = api.Planning.allocationStatus({ key: 'emergency', allocatedCents: 0, requestedCents: 700000, shortfallCents: 700000 }, cycle, { accountName: '儲蓄帳戶' });
  assert.equal(s.level, 'short');
  assert.ok(!s.text.includes('不需提撥') && s.text.includes('無法提撥'), s.text);
});

test('分配狀態：扣款日已過但帳本仍是預測的固定支出 → 留意並提示確認入帳；原因標籤分開「收入不夠」與「尚未轉入」', () => {
  const cycle = { elapsedDays: 10, totalDays: 30, daysLeft: 21, ratio: 1 / 3 };
  const fixed = api.Planning.allocationStatus({ key: 'fixed', allocatedCents: 1200000, shortfallCents: 0 }, cycle, { dueTotalCents: 1200000, paidCents: 0, unconfirmedCents: 1200000, balanceCents: 5000000, accountName: '主要銀行' });
  assert.equal(fixed.level, 'watch');
  assert.equal(fixed.tag, '待確認入帳');
  assert.ok(fixed.text.includes('確認入帳'), fixed.text);
  const notMoved = api.Planning.allocationStatus({ key: 'emergency', allocatedCents: 500000, shortfallCents: 0 }, cycle, { movedInCents: 0, accountName: '儲蓄' });
  assert.deepEqual([notMoved.level, notMoved.tag], ['short', '尚未轉入']);
  const noIncome = api.Planning.allocationStatus({ key: 'emergency', allocatedCents: 0, requestedCents: 500000, shortfallCents: 500000 }, cycle, {});
  assert.deepEqual([noIncome.level, noIncome.tag], ['short', '收入不夠分配']);
  const ok = api.Planning.allocationStatus({ key: 'emergency', allocatedCents: 500000, shortfallCents: 0 }, cycle, { movedInCents: 500000 });
  assert.equal(ok.tag, undefined);
});

test('舊存檔的固定儲蓄轉出、轉入同一帳戶：載入前改成另一個帳戶並暫停，整份工作區不再被拒', () => {
  const config = structuredClone(api.DEFAULT_CONFIG);
  config.recurringCashFlows = [{ id: 's1', type: 'saving', kind: 'saving', name: '存錢', amountCents: 500000, dayOfMonth: 5, accountId: 'bank', fromAccountId: 'bank', active: true }];
  const workspace = { config, ledger: structuredClone(api.DEFAULT_LEDGER), scenarios: structuredClone(api.DEFAULT_SCENARIOS) };
  assert.ok(api.Validation.validateWorkspace(workspace).errors.some(e => e.code === 'INVALID_SAVING_TRANSFER'));
  api.Validation.repairWorkspace(workspace, api.DEFAULT_CONFIG);
  const flow = workspace.config.recurringCashFlows[0];
  assert.notEqual(flow.fromAccountId, flow.accountId);
  assert.equal(flow.active, false);
  assert.ok(flow.repairNote);
  assert.ok(!api.Validation.validateWorkspace(workspace).errors.some(e => e.code === 'INVALID_SAVING_TRANSFER'));
});

test('分配狀態：生活費只是比進度多花時，標籤不能寫成超出預算', () => {
  const cycle = { elapsedDays: 18, totalDays: 31, daysLeft: 14, ratio: 18 / 31 };
  const ahead = api.Planning.allocationStatus({ key: 'living', allocatedCents: 1200000, shortfallCents: 0 }, cycle, { spentCents: 850000, spareCents: 0, balanceCents: 9000000 });
  assert.deepEqual([ahead.level, ahead.tag], ['watch', '花得比進度快']);
  const over = api.Planning.allocationStatus({ key: 'living', allocatedCents: 1200000, shortfallCents: 0 }, cycle, { spentCents: 1300000, spareCents: 500000, balanceCents: 9000000 });
  assert.deepEqual([over.level, over.tag], ['watch', '超出預算']);
});

test('首頁結論：同一份分配算出一句結論、長條與解方；差額不超過生活費時給出生活費要降到多少', () => {
  const emergency = { coverageMonths: 1, targetMonths: 6, gapCents: 0 };
  const verdict = (living, income) => api.Planning.homeVerdict({ emergency, allocation: api.Planning.allocateMonthly({ incomeCents: income, fixedExpenseCents: 1000000, livingCents: living, emergencyMonthlyCents: 300000, savingCents: 300000 }) });
  const ok = verdict(1500000, 3500000);
  assert.equal(ok.level, 'ok');
  assert.equal(ok.headline, '本月可存 6,000元');
  assert.equal(ok.fixes.length, 0);
  assert.deepEqual([...ok.segments.map(s => s.key)], ['fixed', 'living', 'saving', 'spare']);
  assert.equal(ok.segments.reduce((s, x) => s + x.cents, 0), 3500000); // 長條加總就是收入
  const tight = verdict(2000000, 3500000);
  assert.equal(tight.level, 'watch');
  assert.equal(tight.headline, '本月可存 5,000元，離建議還差 1,000元');
  assert.deepEqual([...tight.fixes], ['生活費預算降到 19,000元，就能存滿建議金額']);
  const broke = verdict(2000000, 2500000);
  assert.equal(broke.level, 'short');
  assert.equal(broke.headline, '收入不夠付支出，每月差 5,000元');
  assert.deepEqual([...broke.fixes], ['每月多 11,000元 收入，或減少固定支出']);
});

test('分配狀態：要處理的狀態附一句可直接照做的解方；正常或收入不夠分配時沒有', () => {
  const cycle = { elapsedDays: 20, totalDays: 30, daysLeft: 11, ratio: 2 / 3 };
  const S = (r, f) => api.Planning.allocationStatus({ requestedCents: r.allocatedCents + (r.shortfallCents || 0), shortfallCents: 0, label: '緊急預備金', ...r }, cycle, { accountName: '儲蓄帳戶', ...f });
  assert.equal(S({ key: 'emergency', allocatedCents: 500000 }, { movedInCents: 200000 }).action, '轉 3,000元 到儲蓄帳戶（緊急預備金）');
  assert.equal(S({ key: 'emergency', allocatedCents: 500000 }, { movedInCents: 500000 }).action, undefined);
  assert.equal(S({ key: 'emergency', allocatedCents: 500000, shortfallCents: 100000 }, { movedInCents: 0 }).action, undefined);
  assert.equal(S({ key: 'fixed', allocatedCents: 500000 }, { dueTotalCents: 500000, paidCents: 0, balanceCents: 100000 }).action, '扣款日前轉 4,000元 到儲蓄帳戶');
  assert.equal(S({ key: 'living', allocatedCents: 1000000 }, { spentCents: 1200000 }).action, '生活費已超支 2,000元，剩 11 天只花必要開銷');
});

test('單一權威來源：日期字串、匯率換算、預設月工時、固定項目陣列只在各自的唯一位置處理', () => {
  const src = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
  const others = ['shared/app.js', 'shared/planning.js', 'shared/validation.js'];
  for (const rel of others) {
    // 年月／年月日用 Money.ym／Money.ymd；`${ym}-日` 這種由既有年月接日的組法不算
    assert.doesNotMatch(src(rel), /getMonth\(\) \+ 1\)\.padStart/, `${rel}: 用 Money.ym／Money.ymd`);
    assert.doesNotMatch(src(rel), /try \{[^}]*toTWDCents/, `${rel}: 用 Money.entryTWDCents`);
    assert.doesNotMatch(src(rel), /monthlyWorkHours[^;\n]*\b160\b/, `${rel}: 用 PLANNING_RULES.defaultMonthlyWorkHours`);
  }
  // migrateConfig 載入時已補成陣列，其他地方不再各自防呆
  assert.doesNotMatch(src('shared/app.js'), /recurringCashFlows \|\| \[\]|!Array\.isArray\(config\.recurringCashFlows\)/);
});

test('單一權威來源：外部制度數字只寫在 reference-data.js，預設值與畫面文字都從它讀', () => {
  const src = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
  const leaves = [];
  const walk = (o, k) => { if (o && typeof o === 'object') for (const [a, b] of Object.entries(o)) walk(b, `${k}.${a}`); else if (typeof o === 'number') leaves.push([k, o]); };
  walk(api.REFERENCE_DATA, 'REFERENCE_DATA');
  // Round numbers (0.5, 2, 30) appear everywhere for other reasons; the distinctive ones can only be copies.
  const distinctive = leaves.filter(([, v]) => (!Number.isInteger(v) && String(v).split('.')[1].length >= 3) || Math.abs(v) >= 1000);
  assert.ok(distinctive.length >= 5, 'the check still covers the rates');
  const files = ['index.html', ...fs.readdirSync(path.join(root, 'shared')).filter(f => f.endsWith('.js') && f !== 'reference-data.js').map(f => `shared/${f}`)];
  // 說明文件同樣不得抄數字（會跟 reference-data.js 脫節）；掃描清單取目錄實際內容，新增文件自動納入。
  // progress/ 是帶日期的歷史紀錄，不在範圍內。
  const docs = ['README.md', 'SECURITY.md', ...['docs', 'scripts'].flatMap(d => fs.readdirSync(path.join(root, d)).filter(f => f.endsWith('.md')).map(f => `${d}/${f}`))];
  assert.ok(docs.length >= 4, 'doc scan still finds the docs');
  for (const rel of [...files, ...docs]) {
    const isDoc = rel.endsWith('.md');
    src(rel).split('\n').forEach((line, i) => {
      if (/^\s*\/\//.test(line)) return;
      for (const [key, v] of distinctive) {
        // 文件常寫成 28,590 或 11.5%：多比對千分位與百分比寫法（程式碼不會這樣寫，不套用）
        if (isDoc) {
          const forms = [v.toLocaleString('en-US'), Number.isInteger(v) ? null : `${Number((v * 100).toFixed(3))}%`].filter(Boolean);
          if (forms.some(f => line.includes(f))) assert.fail(`${rel}:${i + 1} 文件抄了 ${key}=${v}，改寫「見 reference-data.js」或刪掉數字`);
        }
        const lit = new RegExp(`(?<![\\w.])${String(v).replace('.', '\\.')}(?![\\w.])`);
        // `=== value` recognises an old save's stored default (a legacy migration), not a second source.
        if (lit.test(line) && !new RegExp(`=== ${String(v).replace('.', '\\.')}\\b`).test(line)) assert.fail(`${rel}:${i + 1} 寫死 ${key}=${v}，改讀 REFERENCE_DATA`);
      }
    });
  }
  // Rule wording with the number typed in (「1.5 倍」「滿 2 年」「還 1 年」) drifts when the rule changes.
  const app = src('shared/app.js');
  for (const re of [/[\s'`（・]\d+(\.\d+)? 倍/, /滿 \d+ 年/, /還 \d+ 年/]) assert.doesNotMatch(app, re, `app.js 的規則文字要用 REFERENCE_DATA 帶入數字：${re}`);
  // New scenarios and old-save filling share one defaults object.
  const loan = api.DEFAULT_SCENARIOS.find(s => s.scenarioId === 'student_loan');
  assert.equal(loan.repayment.annualRate, api.REFERENCE_DATA.twStudentLoan.borrowerAnnualRate);
  assert.equal(loan.repayment.graceYears, api.REFERENCE_DATA.twStudentLoan.standardGraceYears);
  assert.doesNotMatch(app, /fillDefaults\(scenario\.(repayment|mortgage), \{/, '貸款預設值只寫在 config.js 的 *_DEFAULTS');
});

test('生活花費帳戶：自動判斷涵蓋常見帳戶組合，自選優先、無效帳戶忽略', () => {
  const P = api.Planning;
  const acc = (id, nature, liquid) => ({ id, nature, liquid });
  const ids = (r) => [...r.ids].sort().join(',');
  // 專款帳戶（可動用、甚至是固定支出帳戶）的花費只屬於其專案：自動判斷不計入；手動勾選才算
  const earmarked = P.livingSpendAccounts({ accounts: [acc('cash', 'cash', true), acc('trip', 'earmarked', true)], spendIds: ['trip'] });
  assert.equal(ids(earmarked), 'cash', '專款帳戶不計入生活花費');
  assert.equal(ids(P.livingSpendAccounts({ accounts: [acc('cash', 'cash', true), acc('trip', 'earmarked', true)], chosenIds: ['trip'] })), 'trip', '使用者勾選優先');
  // 單一銀行帳戶包辦一切（預設設定）：銀行與現金都算
  const single = P.livingSpendAccounts({ accounts: [acc('cash', 'cash', true), acc('bank', 'checking', true)], spendIds: ['bank', 'bank'], savingIds: ['bank'] });
  assert.equal(ids(single), 'bank,cash');
  assert.equal(single.auto, true);
  // 薪轉＋信用卡＋儲蓄帳戶（緊急預備金、旅遊目標）＋投資：只算薪轉、信用卡、現金
  const split = [acc('salary', 'checking', true), acc('card', 'credit', false), acc('save', 'savings', true), acc('trip', 'earmarked', true), acc('etf', 'investment', false), acc('cash', 'cash', true)];
  assert.equal(ids(P.livingSpendAccounts({ accounts: split, spendIds: ['salary', 'salary', 'salary'], savingIds: ['save', 'save', 'trip'] })), 'card,cash,salary');
  // 生活費帳戶同時是緊急預備金帳戶：仍算（支出用途優先）
  assert.equal(ids(P.livingSpendAccounts({ accounts: split, spendIds: ['save', 'salary'], savingIds: ['save'] })), 'card,cash,salary,save', '專款帳戶 trip 即使可動用也不計入');
  // 自選優先；不存在的帳戶忽略；全部無效＝回到自動
  const chosen = P.livingSpendAccounts({ accounts: split, chosenIds: ['card', 'gone'], spendIds: ['salary'] });
  assert.equal(ids(chosen), 'card');
  assert.equal(chosen.auto, false);
  assert.equal(P.livingSpendAccounts({ accounts: split, chosenIds: ['gone'], spendIds: ['salary'] }).auto, true);
});

test('生活花費：刷卡算、卡費轉帳不重複、固定項目與預測與儲蓄帳戶不算；建議值取完整週期中位數', () => {
  const P = api.Planning;
  const ids = new Set(['salary', 'card']);
  const exp = (date, yuan, account, extra = {}) => ({ type: 'expense', date, amountCents: -yuan * 100, currency: 'TWD', rateToTWD: 1, account, status: 'realized', ...extra });
  const entries = [
    exp('2026-07-20', 999, 'salary'), // 記帳開始在週期中間：07-05 起那期不完整，不算
    exp('2026-08-10', 9000, 'card'), exp('2026-08-20', 1000, 'salary'),
    { type: 'transfer', date: '2026-08-25', amountCents: 9000 * 100, currency: 'TWD', rateToTWD: 1, fromAccount: 'salary', toAccount: 'card', status: 'realized' },
    exp('2026-08-26', 8000, 'salary', { recurringFlowId: 'rent' }), // 固定支出
    exp('2026-09-10', 12000, 'salary'), exp('2026-09-12', 5000, 'save'), // 動用儲蓄帳戶不算
    exp('2026-09-15', 10, undefined, { currency: 'USD', rateToTWD: 32 }), // 沒帳戶的舊帳目算，外幣換台幣
    exp('2026-09-30', 30000, 'card', { status: 'projected' }),
    exp('2026-10-01', 40000, 'card') // 單次大額：中位數不受影響
  ];
  assert.equal(P.livingSpendCents(entries, ids, '2026-08-05', '2026-09-05'), 1000000);
});

test('轉帳指示：依帳戶合併、加總等於已分配收入；同帳戶轉入先算支出、存入的錢不算可用餘額', () => {
  const P = api.Planning;
  const rows = [
    { key: 'fixed', label: '固定支出', allocatedCents: 1000000, accountId: 'salary' },
    { key: 'living', label: '生活費', allocatedCents: 1200000, accountId: 'spend' },
    { key: 'emergency', label: '緊急預備金', allocatedCents: 300000, accountId: 'save' },
    { key: 'saving', label: '緩衝預備金', allocatedCents: 200000, accountId: 'save' },
    { key: 'trip', label: '旅遊', allocatedCents: 0, accountId: 'save' }
  ];
  const plan = P.transferPlan({ rows, stayAccountIds: ['salary'], accounts: { spend: { balanceCents: 200000 }, save: { balanceCents: 900000, movedInCents: 100000, projectedInCents: 150000 } }, spendingNeed: { salary: 600000, spend: 1200000 } });
  const save = plan.transfers.find(t => t.accountId === 'save');
  assert.deepEqual(Array.from(save.purposes), ['緊急預備金', '緩衝預備金']);
  assert.equal(plan.transfers.filter(t => !t.stay).reduce((s, t) => s + t.plannedCents, 0) + plan.stayCents, 2700000);
  // 已轉入 1,000 先給緊急預備金，固定儲蓄預計 1,500 再補：3,000+2,000－1,000－1,500＝2,500
  assert.equal(save.remainingCents, 250000);
  assert.deepEqual({ ...plan.rowFacts.emergency }, { movedInCents: 100000, projectedInCents: 150000 });
  assert.equal(plan.transfers.find(t => t.accountId === 'spend').remainingCents, 1000000);
  // 薪資帳戶餘額不足只回報缺額（stay），不叫你從自己轉給自己
  const short = P.transferPlan({ rows, stayAccountIds: ['salary'], accounts: { salary: { balanceCents: 400000 } }, spendingNeed: { salary: 600000 } }).transfers.find(t => t.accountId === 'salary');
  assert.deepEqual([short.stay, short.remainingCents], [true, 200000]);
  // 生活費與緊急預備金同帳戶：本期轉入 15,000 先抵生活費 12,000，剩 3,000 才算存入；存入的錢不能拿來付生活費
  const shared = rows.map(r => r.key === 'living' ? { ...r, accountId: 'save' } : r);
  const s2 = P.transferPlan({ rows: shared, stayAccountIds: ['salary'], accounts: { save: { balanceCents: 1500000, movedInCents: 1500000 } }, spendingNeed: { save: 1200000 } });
  assert.deepEqual({ ...s2.rowFacts.emergency }, { movedInCents: 300000, projectedInCents: 0 });
  assert.equal(s2.transfers.find(t => t.accountId === 'save').spendLackCents, 0);
  assert.equal(s2.transfers.find(t => t.accountId === 'save').remainingCents, 200000); // 只差緩衝預備金 2,000
  // 主次：同帳戶的生活費缺額（主，先轉）與儲蓄（次）分開，合計仍是 remainingCents；薪資帳戶只有主
  const s3 = P.transferPlan({ rows: shared, stayAccountIds: ['salary'], accounts: { save: { balanceCents: 500000 } }, spendingNeed: { save: 1200000 } }).transfers.find(t => t.accountId === 'save');
  assert.deepEqual([s3.mustCents, [...s3.mustPurposes], s3.saveCents, [...s3.savePurposes]], [700000, ['生活費'], 500000, ['緊急預備金', '緩衝預備金']]);
  assert.equal(s3.mustCents + s3.saveCents, s3.remainingCents);
  assert.deepEqual([short.mustCents, short.saveCents], [200000, 0]);
  // 只放儲蓄的帳戶也有固定扣款：扣款缺額仍是主（先前因為沒有支出列而整筆消失）
  const s4 = P.transferPlan({ rows, stayAccountIds: ['salary'], accounts: { save: { balanceCents: 6000 } }, spendingNeed: { save: 138000 } }).transfers.find(t => t.accountId === 'save');
  assert.deepEqual([s4.mustCents, [...s4.mustPurposes], s4.saveCents], [132000, ['固定支出'], 500000]);
});

test('轉帳指示與分配狀態同一數字：固定支出與生活費同帳戶時，兩列缺額加總＝轉帳指示', () => {
  const P = api.Planning;
  const cycle = P.payCycle(new Date(2026, 9, 22), 5);
  const fixed = { key: 'fixed', label: '固定支出', allocatedCents: 1000000, requestedCents: 1000000, shortfallCents: 0, accountId: 'spend' };
  const living = { key: 'living', label: '生活費', allocatedCents: 1200000, requestedCents: 1200000, shortfallCents: 0, accountId: 'spend' };
  const yuan = (s) => Number(s.match(/轉 ([\d,]+)元/)?.[1].replace(/,/g, '') || 0) * 100;
  for (const balance of [300000, 900000, 1500000]) {
    const need = P.spendingNeedByAccount({ fixedAccountId: 'spend', livingAccountId: 'spend', fixedDueRemainingCents: 800000, livingBudgetCents: 1200000, livingSpentCents: 500000 });
    const plan = P.transferPlan({ rows: [fixed, living], accounts: { spend: { balanceCents: balance } }, spendingNeed: need });
    const f = P.allocationStatus(fixed, cycle, { accountName: 'A', balanceCents: balance, dueTotalCents: 800000, paidCents: 0 });
    const l = P.allocationStatus(living, cycle, { accountName: 'A', balanceCents: balance - 800000, spentCents: 500000 });
    const statusLack = (f.transfer ? yuan(f.action) : 0) + (l.transfer ? yuan(l.action) : 0);
    assert.equal(statusLack, plan.transfers[0].remainingCents, `balance ${balance}`);
  }
});

test('生活費現金：還沒花的生活費先算在現金，現金不夠的才留在生活費帳戶；轉帳指示與狀態同一數字', () => {
  const P = api.Planning;
  const cycle = P.payCycle(new Date(2026, 9, 22), 5);
  const living = { key: 'living', label: '生活費', allocatedCents: 2000000, requestedCents: 2000000, shortfallCents: 0, accountId: 'bank' };
  const base = { livingAccountId: 'bank', livingBudgetCents: 2000000, livingSpentCents: 500000, livingCashAccountId: 'cash' };
  // 還沒花 15,000：現金 5,000 先抵，銀行留 10,000；現金比剩下的多時銀行不用留
  assert.deepEqual({ ...P.spendingNeedByAccount({ ...base, livingCashBalanceCents: 500000 }) }, { cash: 500000, bank: 1000000 });
  assert.deepEqual({ ...P.spendingNeedByAccount({ ...base, livingCashBalanceCents: 2000000 }) }, { cash: 1500000, bank: 0 });
  // 沒設現金帳戶、或跟生活費帳戶相同時跟原本一樣
  assert.deepEqual({ ...P.spendingNeedByAccount({ ...base, livingCashAccountId: '', livingCashBalanceCents: 500000 }) }, { bank: 1500000 });
  assert.deepEqual({ ...P.spendingNeedByAccount({ ...base, livingCashAccountId: 'bank', livingCashBalanceCents: 500000 }) }, { bank: 1500000 });
  const yuan = (s) => Number(s.match(/轉 ([\d,]+)元/)?.[1].replace(/,/g, '') || 0) * 100;
  for (const [bank, cash] of [[300000, 500000], [1200000, 500000], [0, 0]]) {
    const need = P.spendingNeedByAccount({ ...base, livingCashBalanceCents: cash });
    const plan = P.transferPlan({ rows: [living], accounts: { bank: { balanceCents: bank }, cash: { balanceCents: cash } }, spendingNeed: need });
    const l = P.allocationStatus(living, cycle, { accountName: 'A', balanceCents: bank + cash, spentCents: 500000 });
    assert.equal(l.transfer ? yuan(l.action) : 0, plan.transfers[0].remainingCents, `bank ${bank} cash ${cash}`);
  }
});

test('生活費現金帳戶被刪除時載入改回不使用', () => {
  const V = api.Validation;
  const config = structuredClone(api.DEFAULT_CONFIG);
  config.dashboard.livingCashAccountId = 'deleted';
  const workspace = { config, ledger: structuredClone(api.DEFAULT_LEDGER), scenarios: structuredClone(api.DEFAULT_SCENARIOS) };
  assert.equal(V.validateWorkspace(workspace).valid, false);
  V.repairWorkspace(workspace, api.DEFAULT_CONFIG);
  assert.equal(config.dashboard.livingCashAccountId, '');
  assert.equal(V.validateWorkspace(workspace).valid, true);
});

test('每期收支報告：帳戶間轉帳不算收支；轉進儲蓄、轉回動用、從儲蓄帳戶直接付款分開算', () => {
  const P = api.Planning;
  const e = (type, date, yuan, extra) => ({ type, date, amountCents: (type === 'expense' ? -yuan : yuan) * 100, currency: 'TWD', rateToTWD: 1, status: 'realized', ...extra });
  const entries = [
    e('income', '2026-09-05', 40000, { account: 'bank' }),
    e('expense', '2026-09-08', 3000, { account: 'card', category: '食' }),
    e('transfer', '2026-09-06', 10000, { fromAccount: 'bank', toAccount: 'save' }),
    e('transfer', '2026-09-20', 2000, { fromAccount: 'save', toAccount: 'bank' }),
    e('transfer', '2026-09-25', 3000, { fromAccount: 'bank', toAccount: 'card' }), // 卡費：不是儲蓄
    e('expense', '2026-09-22', 1500, { account: 'save', category: '旅遊' }),
    e('expense', '2026-09-26', 8000, { account: 'bank', recurringFlowId: 'rent' })
  ];
  const [r] = P.cycleReports({ entries, cycles: [{ start: '2026-09-05', next: '2026-10-05' }], livingIds: new Set(['bank', 'card']), savingIds: ['save'], openingCents: 500000 });
  assert.equal(r.savedCents, (40000 - 3000 - 1500 - 8000) * 100);
  assert.equal(r.toSavingsCents, 800000);
  assert.equal(r.withdrawnCents, 200000);
  assert.equal(r.spentFromSavingsCents, 150000);
  assert.equal(r.livingCents, 300000);
  assert.equal(r.netWorthEndCents, 500000 + r.savedCents);
});

test('存花習慣：上期多花最多的分類、本期已超過平常、動用存款與存了沒轉進儲蓄都提醒；連續達標期數', () => {
  const P = api.Planning;
  const rep = (food, drink, saved, extra = {}) => ({ byCategory: { 食: food * 100, 飲料: drink * 100 }, savedCents: saved * 100, toSavingsCents: saved * 100, withdrawnCents: 0, spentFromSavingsCents: 0, ...extra });
  const reports = [rep(9000, 1000, 9000, { withdrawnCents: 300000 }), rep(6000, 1000, 9000), rep(6200, 1100, 9000), rep(5800, 900, 5000)];
  const h = P.habitInsights({ reports, current: { byCategory: { 飲料: 150000 } }, recommendedSavingCents: 800000 });
  assert.equal(h.topIncrease.category, '食');
  assert.equal(h.topIncrease.extraCents, 300000);
  assert.equal(h.overNow[0].category, '飲料');
  assert.equal(h.streak, 3);
  assert.ok(h.lines.some(l => l.includes('動用存款 3,000元')));
  // 小波動不提醒（少於 500 元或 20%）
  assert.equal(P.habitInsights({ reports: [rep(6300, 1000, 1), rep(6000, 1000, 1)], recommendedSavingCents: 0 }).topIncrease, null);
  const kept = P.habitInsights({ reports: [rep(6000, 1000, 9000, { toSavingsCents: 200000 })], recommendedSavingCents: 0 });
  assert.ok(kept.lines.some(l => l.includes('只有 2,000元 轉進儲蓄帳戶')));
});

test('達成預測：實際速度依計畫比例分給各項，晚於目標月份要標示', () => {
  const P = api.Planning;
  const f = P.goalForecast({ items: [{ label: '緊急預備金', gapCents: 1200000, plannedMonthlyCents: 200000 }, { label: '旅遊', gapCents: 600000, plannedMonthlyCents: 200000, targetMonth: '2026-12' }, { label: '已達成', gapCents: 0, plannedMonthlyCents: 0 }],
    plannedSavingCents: 400000, actualMonthlyCents: 200000, today: new Date(2026, 9, 22) });
  assert.deepEqual(Array.from(f, i => [i.label, i.paceCents, i.months, i.doneMonth, i.late]), [['緊急預備金', 100000, 12, '2027-10', false], ['旅遊', 100000, 6, '2027-04', true]]);
  assert.equal(P.goalForecast({ items: [{ label: 'x', gapCents: 1, plannedMonthlyCents: 1, targetMonth: '2027-01' }], plannedSavingCents: 1, actualMonthlyCents: -5, today: new Date(2026, 9, 22) })[0].late, true);
});

test('收入目標：建議收入恰好付得起支出加應儲蓄（與分配同一規則）；工時、時薪、上限與基本工資', () => {
  const P = api.Planning;
  const rate = api.PLANNING_RULES.savingsRateTarget;
  for (const [spend, floor] of [[2500000, 300000], [2500000, 1000000], [0, 0]]) {
    const r = P.requiredIncome({ spendCents: spend, savingFloorCents: floor, legacy: true });
    assert.equal(P.requiredIncome({ spendCents: spend, savingFloorCents: floor }).recommendedCents, spend + floor, `derived ${spend}/${floor}`);
    const saving = Math.max(floor, Math.ceil(r.recommendedCents * rate));
    assert.ok(r.recommendedCents - spend >= saving, `${spend}/${floor}`);
    assert.ok(r.recommendedCents - 1 - spend < Math.max(floor, Math.ceil((r.recommendedCents - 1) * rate)), `minimal ${spend}/${floor}`);
  }
  // 時薪 200、淨額為稅前 90%，另有 5,000 其他收入：要淨 23,000 → 這份要淨 18,000 → 稅前 20,000 → 100 小時
  const flow = { netCents: 1440000, grossCents: 1600000, hourlyRateCents: 20000, monthlyWorkHours: 80 };
  const t = P.workTarget({ needNetCents: 2300000, otherNetCents: 500000, flow, maxMonthlyHours: 40 * 52 / 12, minimumHourlyCents: 19600 });
  assert.deepEqual([t.grossNeededCents, t.hoursAtRate, t.wageAtHoursCents, t.overMax, t.belowMinimum], [2000000, 100, 25000, false, false]);
  const over = P.workTarget({ needNetCents: 9000000, flow, maxMonthlyHours: 40 * 52 / 12, minimumHourlyCents: 19600 });
  assert.equal(over.overMax, true);
  assert.equal(over.wageAtMaxCents, Math.ceil(10000000 / (40 * 52 / 12) / 100) * 100);
  assert.equal(P.workTarget({ needNetCents: 1, flow: { ...flow, hourlyRateCents: 19000 }, maxMonthlyHours: 100, minimumHourlyCents: 19600 }).belowMinimum, true);
  // 基本工資依日期取用，下一筆已公告的另外列出
  const w = P.minimumWageOn('2026-10-22');
  assert.deepEqual([w.current.hourlyCents, w.next.hourlyCents, w.next.effectiveFrom], [19600, 20500, '2027-01-01']);
  assert.equal(P.minimumWageOn('2027-01-01').current.hourlyCents, 20500);
});

test('旅費：數量依天數與人數（晚數＝天數－1），預設範例 1 人 10 天總額與改版前相同', () => {
  const trip = { days: 10, people: 3 };
  const q = Object.fromEntries(['trip', 'person', 'day', 'person_day', 'night', 'person_night'].map(b => [b, api.Money.tripQuantity(b, trip)]));
  assert.deepEqual(q, { trip: 1, person: 3, day: 10, person_day: 30, night: 9, person_night: 27 });
  const s = structuredClone(api.DEFAULT_SCENARIOS.find(x => x.scenarioId === 'trip_budget'));
  const legacyTotal = 1000000 + 1800000 + 210000 + 420000 + 2100000;
  assert.equal(api.Money.calcScenario(s, api.DEFAULT_CONFIG).total, legacyTotal);
  s.trip.people = 2;
  // 機票與每人每天加倍，整間房的住宿不變
  assert.equal(api.Money.calcScenario(s, api.DEFAULT_CONFIG).total, 2000000 + 1800000 + 2 * (210000 + 420000 + 2100000));
});

test('旅費：目的地貨幣的項目乘匯率換成台幣，缺匯率時驗證擋下而不是算成 0', () => {
  const s = structuredClone(api.DEFAULT_SCENARIOS.find(x => x.scenarioId === 'trip_budget'));
  s.items = [{ label: '住宿', kind: 'cost', basis: 'night', currency: 'JPY', amountCents: 2000000 }, { label: '折價券', kind: 'discount', basis: 'trip', currency: 'TWD', amountCents: 100000 }];
  assert.equal(api.Validation.validateScenario(s).errors.map(e => e.code).join(), 'INVALID_RATE');
  s.rateToTWD = 0.2;
  assert.equal(api.Validation.validateScenario(s).valid, true);
  const r = api.Money.calcScenario(s, api.DEFAULT_CONFIG);
  assert.equal(r.lines[0].twdCents, 3600000); // ¥20,000 × 9 晚 × 0.2
  assert.equal(r.total, 3500000);
  assert.match(r.formulaText, /住宿：.*× 9 晚/);
  s.items[0].currency = 'EUR';
  s.trip.days = 0;
  assert.deepEqual(Array.from(api.Validation.validateScenario(s).errors, e => e.code).sort(), ['INVALID_CURRENCY', 'INVALID_DAYS']);
});

test('旅費：舊存檔沒改過的內建項目換成新範例、改過的保留為整趟台幣，總額都不變', () => {
  const legacy = { schemaVersion: 2, currency: 'TWD', rateToTWD: 1, calcType: 'items', scenarioId: 'trip_budget', label: '旅費預算試算', applyInflation: true, inflationKey: 'JP',
    items: [['機票', 1000000], ['民宿', 1800000], ['交通費用（10日）', 210000], ['伙食費（10日）', 420000], ['娛樂費（10日）', 2100000]].map(([label, amountCents]) => ({ label, amountCents })) };
  const fresh = api.Validation.normalizeScenario(legacy);
  assert.equal(fresh.trip.days, 10);
  assert.equal(fresh.items[1].basis, 'night');
  assert.equal(api.Money.calcScenario(fresh, api.DEFAULT_CONFIG).total, 5530000);
  const edited = structuredClone(legacy);
  edited.items[0].amountCents = 1500000;
  const kept = api.Validation.normalizeScenario(edited);
  assert.deepEqual([kept.trip.destination, kept.currency, kept.rateToTWD], ['JP', 'JPY', 0]);
  assert.ok(kept.items.every(i => i.basis === 'trip' && i.currency === 'TWD'));
  assert.equal(api.Validation.validateScenario(kept).valid, true);
  assert.equal(api.Money.calcScenario(kept, api.DEFAULT_CONFIG).total, 6030000);
});

// ---------- 固定支出排程單一來源、對帳、扣款帳戶最低餘額（2026-11） ----------
test('排程：flowEvents 非月繳只在繳款月、租屋補助另成一筆，id 與帳本預測帳目相同', () => {
  const M = api.Money;
  const items = M.calcRecurringMonthly([
    { id: 'q', type: 'expense', accountId: 'm', amountCents: 300000, payCycleMonths: 3, payStartMonth: '2026-01', dayOfMonth: 5 },
    { id: 'off', type: 'expense', accountId: 'm', amountCents: 999900, dayOfMonth: 1, active: false }
  ]).items;
  const evs = M.flowEvents(items, '2026-01-01', '2026-04-30');
  assert.deepEqual([...evs.map(e => [e.id, e.date, e.cents])], [['recurring-q-2026-01', '2026-01-05', 900000], ['recurring-q-2026-04', '2026-04-05', 900000]]);
});

test('核對：固定支出用算好的固定項目與同一份排程（季繳只算繳款月），app 不可傳原始設定', () => {
  const items = api.Money.calcRecurringMonthly([{ id: 'q', type: 'expense', accountId: 'm', amountCents: 300000, payCycleMonths: 3, payStartMonth: '2026-01', dayOfMonth: 5 }]).items;
  const [p] = Snap.periods([{ id: 'a', date: '2026-01-01', balances: { m: 2000000 } }, { id: 'b', date: '2026-03-01', balances: { m: 1000000 } }], items);
  assert.equal(p.total.fixedOutCents, 900000);
  assert.equal(p.total.livingCents, 1000000 - 900000);
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  assert.ok(!/Snapshots\.periods\([^)]*config\.recurringCashFlows/.test(src), 'Snapshots.periods 必須收 recurringSummary().items');
});

test('核對：實際生活費每 30 天按天數換算；天數不足或合計非正數不估，負的期間照樣併入', () => {
  const p = (from, to, days, living) => ({ from, to, days, total: { livingCents: living, fixedOutCents: 0 } });
  assert.equal(Snap.livingActual([p('2026-01-01', '2026-03-01', 59, 5900000)]).per30Cents, 3000000);
  assert.equal(Snap.livingActual([]).ready, false);
  assert.equal(Snap.livingActual([p('2026-03-01', '2026-03-08', 7, 700000)]).ready, false);
  const r = Snap.livingActual([p('2026-02-01', '2026-03-01', 28, 2800000), p('2026-01-01', '2026-02-01', 31, -500000)]);
  assert.equal(r.per30Cents, Math.round((2800000 - 500000) / 59 * 30));
  assert.equal(Snap.livingActual([p('2026-01-01', '2026-02-01', 31, -500000), p('2026-02-01', '2026-03-01', 28, 100000)]).ready, false);
});

test('實際生活費只有一個來源：app 讀 Snapshots.livingActual，不再用逐筆明細或「最低生活費」', () => {
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  assert.ok(/Snapshots\.livingActual\(/.test(src));
  assert.ok(!/Planning\.livingSpendHistory/.test(src), '生活費不可再讀逐筆明細加總');
  assert.ok(!src.includes('最低生活費'), '「最低生活費」已刪，只留預算→實際→每日可花');
});

test('核對：生活花費推估用合計天數，總資產曲線標出進步／退步', () => {
  const ps = [{ days: 10, total: { livingCents: 100000, fixedOutCents: 0 } }, { days: 20, total: { livingCents: 500000, fixedOutCents: 50000 } }];
  const s = Snap.assetSeries([
    { date: '2026-01-01', balances: { a: 100000, b: 0 } },
    { date: '2026-01-31', balances: { a: 400000 } },
    { date: '2026-03-02', balances: { a: 500000, b: 0 } }
  ]);
  assert.deepEqual([...s.map(x => [x.totalCents, x.changeCents, x.trend])], [[100000, null, null], [400000, 300000, null], [500000, 100000, 'down']]);
});

test('扣款帳戶最低餘額：年繳每月預存、扣款當期整筆、緩衝 1 個月；只扣款沒搭配用途的帳戶也要補', () => {
  const P = api.Planning;
  const items = api.Money.calcRecurringMonthly([
    { id: 'r', type: 'expense', accountId: 'A', amountCents: 1000000, dayOfMonth: 10 },
    { id: 'i', type: 'expense', accountId: 'A', amountCents: 100000, payCycleMonths: 12, payStartMonth: '2026-12', dayOfMonth: 15 }
  ]).items;
  const [f] = P.accountFloors({ items, todayYmd: '2026-11-02', payday: 5, bufferMonths: 1 });
  // 緩衝 11,000（每月 10,000＋1,000）＋房租整筆 10,000＋保費已預存 11/12 × 12,000
  assert.deepEqual([f.nextDate, f.beforeCents, f.afterCents, f.bufferCents], ['2026-11-10', 3200000, 2200000, 1100000]);
  // 本期（11/5–12/4）結束時：房租在下期扣（0）、保費 12/15 在下期 → 預存 11/12，加緩衝
  const reserve = P.fixedReserve({ items, fromYmd: '2026-12-05', payday: 5, bufferMonths: 1 });
  assert.equal(reserve.A.heldAt(P.cycleIndexOf('2026-11-05', 5)), 1100000 + 1100000);
  const plan = P.transferPlan({ rows: [{ key: 'fixed', label: '固定支出', allocatedCents: 100000, accountId: 'A' }], accounts: { A: { balanceCents: 900000 }, B: { balanceCents: 100000 } }, spendingNeed: { A: 100000, B: 500000 } });
  assert.equal(plan.transfers.find(t => t.accountId === 'B').remainingCents, 400000);
});

test('匯出不清除尚未保存標記、檔名用本機時間；只留完整工作區匯出', () => {
  const io = fs.readFileSync(path.join(root, 'shared/io.js'), 'utf8');
  const body = io.slice(io.indexOf('const exportJson'), io.indexOf('const importJsonFile'));
  assert.ok(!body.includes('clearDirty()') && !body.includes('toISOString'));
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.deepEqual([...html.matchAll(/id="export-([a-z]+)"/g)].map(m => m[1]), ['workspace']);
});

// 2026-11-02 紅隊：手記的固定支出不算生活花費、週期未走完也能推估、及早存、核對自動對帳
test('紅隊：手記房租配對排除、重複記帳提醒、滾動推估、及早存平均份額、核對對帳差額', () => {
  const P = api.Planning, M = api.Money;
  const items = M.calcRecurringMonthly([{ id: 'rent', type: 'expense', label: '房租', amountCents: 1000000, frequency: 'monthly', dayOfMonth: 21, accountId: 'bank', active: true, essential: true }]).items;
  const e = (id, date, cents, extra = {}) => ({ id, date, type: 'expense', account: 'bank', currency: 'TWD', rateToTWD: 1, amountCents: -cents, status: 'realized', ...extra });
  const ids = new Set(['bank']);
  // 手記一筆同金額房租＋兩筆生活花費：房租不算生活花費
  const entries = [e('food1', '2026-10-02', 30000), e('rentManual', '2026-10-21', 1000000), e('food2', '2026-10-25', 50000)];
  assert.equal(P.livingSpendCents(entries, ids, '2026-10-01', '2026-11-01', items), 80000);
  assert.equal(P.livingSpendCents(entries, ids, '2026-10-01', '2026-11-01'), 1080000, '沒給固定項目時維持舊行為');
  // 排程帳目已確認又手記＝重複
  const dup = P.fixedEntryMatch({ entries: [...entries, e('recurring-rent-2026-10', '2026-10-21', 1000000, { recurringFlowId: 'rent' })], items, from: '2026-10-01', to: '2026-11-01' });
  assert.deepEqual([...dup.duplicates.map(d => d.entryId)], ['rentManual']);
  // 及早存：每 3 個月扣 9,000，帳上已有 6,000（已達進度），本期起到扣款所在期共 2 期 → 建議本期存 1,500
  const q = M.calcRecurringMonthly([{ id: 'ins', type: 'expense', label: '保險', amountCents: 300000, payCycleMonths: 3, payStartMonth: '2026-12', dayOfMonth: 20, accountId: 'bank', active: true }]).items;
  const r = P.fixedReserve({ items: q, fromYmd: '2026-11-05', payday: 5, bufferMonths: 0 }).bank;
  const idx = P.cycleIndexOf('2026-11-05', 5);
  assert.ok(r.heldAt(idx) <= 600000, '上期末已達本期進度');
  assert.equal(r.earlyAt(idx, 600000), 150000);
  assert.equal(r.earlyAt(idx, 900000), 0, '已存滿就不建議');
  // 核對對帳：期間內手記房租與生活花費、排程也有房租 → 房租不重複扣，差額＝0
  const snaps = [{ id: 'a', date: '2026-10-01', balances: { bank: 5000000 } }, { id: 'b', date: '2026-10-31', balances: { bank: 5000000 - 1000000 - 80000 } }];
  assert.equal(Snap.periods(snaps, items, entries)[0].total.unrecordedCents, 0);
  assert.equal(Snap.periods(snaps, items, [entries[1]])[0].total.unrecordedCents, -80000, '沒記到的生活花費顯示為支出少記');
  assert.equal(Snap.periods(snaps, items)[0].total.unrecordedCents, undefined, '沒給帳目不對帳');
});

test('綁定檔案：開啟時同步只在本機資料驗證通過時進行，未寫成功不顯示已綁定', () => {
  const app = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  const io = fs.readFileSync(path.join(root, 'shared/io.js'), 'utf8');
  assert.match(app, /IO\.initializeFileBinding\(\{ sync: restored \}\)/);
  assert.match(app, /const restored = !!saved && restoreWorkspace\(saved\)/);
  assert.match(app, /fileStale \? `綁定檔案/);
  assert.match(io, /if \(boundFileHandle && sync\) await saveBoundFile\(\)/);
  assert.match(io, /requestPermission: true/);
});

test('student loan settings: government-paid interest is the first option and a zero extra cost is not shown', () => {
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  const options = [...src.matchAll(/el\('option', \{ value: '(government|student)'/g)].map(m => m[1]);
  assert.deepEqual(options, ['government', 'student'], 'the confirmed rule is listed first');
  assert.ok(!/多付約 \$\{Money\.formatTWD\(Math\.max\(0/.test(src), 'a missed deadline with no extra interest must not read 多付 NT$0');
});

test('學貸帳單：依日期推算已繳／剩餘期數與餘額，115/8/1 降息後重算月繳，與 115/11/06 帳單相符', () => {
  const ref = api.REFERENCE_DATA.twStudentLoan;
  assert.ok(ref.previousBorrowerAnnualRate > ref.borrowerAnnualRate, '降息前後利率都在 REFERENCE_DATA');
  // 112上 49,702＋112下 32,202，24 期，114/9/6 第 1 期（使用者提供的臺銀帳單，2026-11-03）
  const loan = { label: '舊貸', principalCents: 8190400, firstDueDate: '2025-09-06', termMonths: 24, semesters: 2 };
  const r = api.Money.calcBilledStudentLoan(loan, '2026-11-06');
  assert.equal(r.schedule[0].paymentCents, 347700, '降息前月繳 3,477');
  const nov = r.schedule.find(x => x.dueDate === '2026-11-06');
  assert.equal(nov.term, 15);
  assert.equal(nov.interestCents, 2200, '11 月帳單利息 22');
  assert.ok(Math.abs(nov.principalCents - 343500) <= 100, `11 月帳單本金 3,435（容許臺銀進位差 1 元），算出 ${nov.principalCents / 100}`);
  assert.equal(r.paidTerms, 15);
  assert.equal(r.remainingTerms, 9);
  assert.equal(r.lastDueDate, '2027-08-06');
  assert.equal(r.schedule[23].balanceAfterCents, 0);
  assert.equal(r.schedule.reduce((s, x) => s + x.principalCents, 0), loan.principalCents);
  // The day before the due date the term is not yet paid.
  assert.equal(api.Money.calcBilledStudentLoan(loan, '2026-11-05').paidTerms, 14);
  assert.equal(api.Money.calcBilledStudentLoan(loan, '2025-09-05').status, 'waiting');
  assert.equal(api.Money.calcBilledStudentLoan(loan, '2027-08-06').status, 'completed');
  assert.equal(api.Money.calcBilledStudentLoan({ ...loan, firstDueDate: '' }, '2026-11-06'), null);
  // Billed semesters (and the leave gaps before the next borrowed one) leave the age-based estimate.
  const sem = (label) => ({ label, total: 3000000 });
  const gap = api.Money.leaveGap();
  const periods = [sem('大一上'), sem('大一下'), gap, gap, sem('大二上'), sem('大二下')];
  assert.deepEqual(api.Money.unbilledPeriods(periods, [loan]).map(p => p.label), ['大二上', '大二下']);
  assert.equal(api.Money.unbilledPeriods(periods, []), periods);
  assert.equal(api.Money.unbilledPeriods(periods, [{ semesters: 9 }]).length, 0);
  // Import validation accepts the new list and rejects a bad entry.
  const sc = structuredClone(api.DEFAULT_SCENARIOS.find(s => s.scenarioId === 'student_loan'));
  sc.repayment.billedLoans = [loan];
  assert.equal(api.Validation.validateScenario(sc).errors.length, 0);
  sc.repayment.billedLoans = [{ ...loan, firstDueDate: '2025-13-06', termMonths: 0 }];
  assert.deepEqual(api.Validation.validateScenario(sc).errors.map(e => e.code).sort().join(), 'INVALID_DATE,INVALID_TERM');
});

// ---------- 浮動收支（帳目 floating＋nature） ----------
const floatEntry = (id, date, cents, extra = {}) => ({ id, date, type: cents < 0 ? 'expense' : 'income', floating: true, nature: '接案', category: null, account: 'main', currency: 'TWD', rateToTWD: 1, amountCents: cents, status: 'realized', ...extra });

test('浮動收支：驗證要求收入或支出、有性質、不能來自固定項目', () => {
  const ok = { entries: [floatEntry('a', '2026-10-05', 400000), floatEntry('b', '2026-10-06', -120000, { nature: '旅遊' })] };
  assert.equal(api.Validation.validateLedger(ok).valid, true);
  for (const bad of [{ nature: '' }, { type: 'transfer', fromAccount: 'x', toAccount: 'y' }, { recurringFlowId: 'f' }, { account: '' }, { amountCents: 0 }]) {
    const r = api.Validation.validateLedger({ entries: [floatEntry('a', '2026-10-05', 400000, bad)] });
    assert.ok(r.errors.some(e => e.code === 'INVALID_FLOATING'), JSON.stringify(bad));
  }
  const natures = vm.runInContext('FLOATING_NATURES', ctx);
  assert.ok(natures.income.includes('接案') && natures.expense.includes('旅遊'));
});

test('浮動收支：不算生活花費、不被固定收支配對，依性質加總', () => {
  const P = api.Planning;
  const items = [{ id: 'gig', type: 'income', accountId: 'main', netCents: 400000, dayOfMonth: 21 }];
  const entries = [floatEntry('in', '2026-10-21', 400000), floatEntry('trip', '2026-10-10', -300000, { nature: '旅遊' }),
    { id: 'food', date: '2026-10-11', type: 'expense', category: '食', account: 'main', currency: 'TWD', rateToTWD: 1, amountCents: -10000, status: 'realized' }];
  assert.equal(P.fixedEntryMatch({ entries, items, from: '2026-10-01', to: '2026-11-01' }).matched.size, 0);
  assert.equal(P.livingSpendCents(entries, new Set(['main']), '2026-10-01', '2026-11-01', items), 10000);
  const s = P.floatingSummary([...entries, floatEntry('old', '2026-09-30', 100000), floatEntry('proj', '2026-10-25', 50000, { status: 'projected' })], '2026-10-01', '2026-11-01');
  assert.deepEqual([s.inCents, s.outCents, s.netCents], [400000, 300000, 100000]);
  assert.deepEqual([...s.rows].map(r => `${r.type}|${r.nature}|${r.cents}|${r.count}`), ['income|接案|400000|1', 'expense|旅遊|300000|1']);
  assert.equal(api.Money.calcExpenseAverages(entries).rows.find(r => r.label === '浮動｜旅遊').totalCents, 300000);
});

test('核對：浮動收支計入對帳，生活花費扣掉浮動收支的影響', () => {
  const snaps = [{ id: 'a', date: '2026-10-01', balances: { main: 1000000 } }, { id: 'b', date: '2026-10-31', balances: { main: 1000000 + 400000 - 300000 - 50000 } }];
  const entries = [floatEntry('in', '2026-10-21', 400000), floatEntry('trip', '2026-10-10', -300000, { nature: '旅遊' }),
    { id: 'food', date: '2026-10-11', type: 'expense', category: '食', account: 'main', currency: 'TWD', rateToTWD: 1, amountCents: -50000, status: 'realized' }];
  const [p] = Snap.periods(snaps, [], entries);
  assert.equal(p.total.unrecordedCents, 0);
  assert.deepEqual([p.total.floatingInCents, p.total.floatingOutCents], [400000, 300000]);
  assert.equal(p.total.livingCents, 50000);          // 只剩真正的生活花費
  assert.equal(Snap.periods(snaps, [])[0].total.livingCents, -50000); // 不給帳目時維持舊算法
});

test('核對：排程帳目確認入帳時改過金額，以實際金額推算生活花費（不把差額當漏記）', () => {
  const flows = [{ id: 'rent', type: 'expense', accountId: 'main', grossCents: 100000, dayOfMonth: 5 }];
  const snaps = [{ id: 'a', date: '2026-10-01', balances: { main: 1000000 } }, { id: 'b', date: '2026-10-31', balances: { main: 1000000 - 105000 - 50000 } }];
  const food = { id: 'food', date: '2026-10-11', type: 'expense', category: '食', account: 'main', currency: 'TWD', rateToTWD: 1, amountCents: -50000, status: 'realized' };
  const rent = (status) => ({ id: 'recurring-rent-2026-10', recurringFlowId: 'rent', date: '2026-10-05', type: 'expense', account: 'main', currency: 'TWD', rateToTWD: 1, amountCents: -105000, status });
  const [done] = Snap.periods(snaps, flows, [rent('realized'), food]);
  assert.deepEqual([done.total.fixedOutCents, done.total.livingCents, done.total.unrecordedCents], [105000, 50000, 0]);
  // 還沒確認（預測）就仍用排程金額
  const [proj] = Snap.periods(snaps, flows, [rent('projected'), food]);
  assert.equal(proj.total.fixedOutCents, 100000);
});

test('核對：轉到沒核對的帳戶、一般手記收入、範圍外帳戶的市價變動，都不算進生活花費；對不上帳附原因', () => {
  const e = (o) => ({ currency: 'TWD', rateToTWD: 1, status: 'realized', ...o });
  const food = e({ id: 'f', date: '2026-10-11', type: 'expense', account: 'main', amountCents: -50000 });
  const two = (b) => [{ id: 'a', date: '2026-10-01', balances: { main: 1000000, inv: 500000 } }, { id: 'b', date: '2026-10-31', balances: b }];
  // 轉 200,000 到 inv，但這次核對只填了 main（inv 沒填）：轉出是資金移動
  const s1 = [{ id: 'a', date: '2026-10-01', balances: { main: 1000000 } }, { id: 'b', date: '2026-10-31', balances: { main: 750000 } }];
  const tr = e({ id: 't', date: '2026-10-12', type: 'transfer', fromAccount: 'main', toAccount: 'inv', amountCents: 200000 });
  assert.equal(Snap.periods(s1, [], [food, tr])[0].total.livingCents, 50000);
  // 一般手記收入（退款）20,000：加回，不讓生活費變少
  const s2 = [{ id: 'a', date: '2026-10-01', balances: { main: 1000000 } }, { id: 'b', date: '2026-10-31', balances: { main: 970000 } }];
  const refund = e({ id: 'i', date: '2026-10-12', type: 'income', account: 'main', amountCents: 20000 });
  assert.equal(Snap.periods(s2, [], [food, refund])[0].total.livingCents, 50000);
  // 投資帳戶漲 30,000：給範圍只算 main 時生活費不受影響，原因列出「範圍外帳戶」
  const [p3] = Snap.periods(two({ main: 950000, inv: 530000 }), [], [food], new Set(['main']));
  assert.equal(p3.total.livingCents, 50000);
  assert.ok(p3.total.issues.some(i => i.code === 'outOfScope' && i.accountId === 'inv' && i.cents === 30000));
  // 沒記到的花費：指出是哪個帳戶、多少；上次有填這次漏填的帳戶也列出
  const [p4] = Snap.periods([{ id: 'a', date: '2026-10-01', balances: { main: 1000000, card: 100000 } }, { id: 'b', date: '2026-10-31', balances: { main: 900000 } }], [], [food]);
  assert.ok(p4.total.issues.some(i => i.code === 'missingSpend' && i.accountId === 'main' && i.cents === -50000));
  assert.ok(p4.total.issues.some(i => i.code === 'skippedAccount' && i.accountId === 'card'));
  // 每個原因都有白話說明；沒對應的 code 不顯示
  const fmt = (c) => String(c);
  p4.total.issues.forEach(i => assert.ok(Snap.explainIssue(i, fmt, id => id).text));
  assert.equal(Snap.explainIssue({ code: 'x' }, fmt, id => id), null);
  const rowCols = Snap.explainIssue({ code: 'inferredTransfer', fromAccountId: 'A', toAccountId: 'B', cents: -500 }, String, id => id);
  assert.deepEqual([rowCols.label, rowCols.who, rowCols.amt], ['互轉', 'A → B', '500'], '表格欄位：狀況／帳戶／金額');
});

test('核對：兩帳戶餘額一減一增剛好相同＝推算出沒記的轉帳，不報漏記、不算生活花費', () => {
  const e = (o) => ({ currency: 'TWD', rateToTWD: 1, status: 'realized', ...o });
  const food = e({ id: 'f', date: '2026-10-11', type: 'expense', account: 'main', amountCents: -50000 });
  const snaps = [{ id: 'a', date: '2026-10-01', balances: { main: 1000000, sav: 0 } }, { id: 'b', date: '2026-10-31', balances: { main: 750000, sav: 200000 } }];
  const [p] = Snap.periods(snaps, [], [food]);
  assert.equal(JSON.stringify(p.total.inferredTransfers), JSON.stringify([{ fromAccountId: 'main', toAccountId: 'sav', cents: 200000 }]));
  assert.ok(p.total.issues.some(i => i.code === 'inferredTransfer' && i.cents === 200000));
  assert.ok(!p.total.issues.some(i => i.code === 'missingSpend' || i.code === 'missingIncome'));
  assert.equal(p.total.livingCents, 50000);
  // 儲蓄帳戶不計入生活費範圍：轉出的 200,000 不能算成花費
  const [q] = Snap.periods(snaps, [], [food], new Set(['main']));
  assert.equal(q.total.livingCents, 50000);
  assert.ok(Snap.explainIssue(p.total.issues.find(i => i.code === 'inferredTransfer'), String, id => id).text.includes('可能轉了'));
  // 只有「餐飲花費」與「轉帳」不記帳：轉入 190,000 一定是轉帳，轉出多出的 10,000 是沒記的花費或手續費
  const [r] = Snap.periods([snaps[0], { ...snaps[1], balances: { main: 750000, sav: 190000 } }], [], [food]);
  assert.equal(JSON.stringify(r.total.inferredTransfers), JSON.stringify([{ fromAccountId: 'main', toAccountId: 'sav', cents: 190000 }]));
  assert.ok(r.total.issues.some(i => i.code === 'missingSpend' && i.cents === -10000));
  assert.equal(r.total.shortCents, -10000, '真正差異＝少掉的 10,000');
  assert.equal(r.total.spentCents, 60000, '總支出＝記帳 50,000＋沒記的 10,000，與帳戶總餘額變化一致');
  // 轉入比轉出還多不到一成（匯差）：轉帳照轉出記，多的列為轉帳差額
  const [r1] = Snap.periods([snaps[0], { ...snaps[1], balances: { main: 750000, sav: 205000 } }], [], [food]);
  assert.equal(r1.total.inferredTransfers[0].cents, 200000);
  assert.ok(r1.total.issues.some(i => i.code === 'transferDiff' && i.cents === -5000));
  assert.ok(Snap.explainIssue(r1.total.issues.find(i => i.code === 'transferDiff'), String, id => id).text.includes('多'));
  // 轉出比轉入多一成以上：轉入照樣是轉帳，多出的轉出維持漏記提示
  const [r2] = Snap.periods([snaps[0], { ...snaps[1], balances: { main: 750000, sav: 150000 } }], [], [food]);
  assert.equal(r2.total.inferredTransfers[0].cents, 150000);
  assert.ok(r2.total.issues.some(i => i.code === 'missingSpend'));
});

test('核對：一筆轉帳由兩個帳戶分攤、餐飲花費均分到不同帳戶', () => {
  const snaps = [{ id: 'a', date: '2026-01-01', balances: { x: 500000, y: 500000, z: 0, w: 100000 } }];
  // 轉入 z 600,000＝x 轉 350,000＋y 轉 250,000（兩邊各多花 20,000 餐飲）
  const [p] = Snap.periods([snaps[0], { id: 'b', date: '2026-02-01', balances: { x: 130000, y: 230000, z: 600000, w: 100000 } }], [], []);
  const t = p.total.inferredTransfers;
  assert.equal(t.reduce((s, x) => s + x.cents, 0), 600000);
  assert.ok(t.every(x => x.toAccountId === 'z' && !x.diffCents));
  assert.equal(p.total.shortCents, -40000);
  // 沒有轉入：餐飲花費分在兩個帳戶，各自提示少記，不當成轉帳
  const [q] = Snap.periods([snaps[0], { id: 'b', date: '2026-02-01', balances: { x: 480000, y: 480000, z: 0, w: 100000 } }], [], []);
  assert.equal(q.total.inferredTransfers.length, 0);
  assert.equal(q.total.issues.filter(i => i.code === 'missingSpend').length, 2);
});

test('核對：推算轉帳預設寫進帳本、過往一併補、重算不重複、改了就更新、刪除後不再補', () => {
  const e = (o) => ({ currency: 'TWD', rateToTWD: 1, status: 'realized', ...o });
  const food = e({ id: 'f', date: '2026-10-11', type: 'expense', account: 'main', amountCents: -50000 });
  const snaps = [
    { id: 's1', date: '2026-09-01', balances: { main: 1000000, sav: 0, inv: 0 } },
    { id: 's2', date: '2026-10-01', balances: { main: 700000, sav: 200000, inv: 100000 } },   // 過往：一邊少 300,000＝兩邊各多 200,000、100,000
    { id: 's3', date: '2026-11-01', balances: { main: 650000, sav: 200000, inv: 100000 } },   // 只有花費 50,000（有記）
  ];
  const sync = (entries, extra = {}) => Snap.syncInferred({ snapshots: snaps, flows: [], entries, ...extra });
  const r1 = sync([food]);
  assert.equal(r1.changed, true);
  const inf = r1.entries.filter(x => x.inferredFromSnapshot);
  assert.equal(inf.length, 2);                                    // 一對多拆成兩筆
  assert.ok(inf.every(x => x.type === 'transfer' && x.fromAccount === 'main' && x.status === 'realized' && x.date === '2026-10-01'));
  assert.equal(inf.map(x => x.amountCents).sort((a, b) => a - b).join(), '100000,200000');
  // 各帳戶「推算用掉」已扣掉記進帳本的轉帳：main 少 300,000 全是轉出，不是花費；加總不變
  const per = Snap.periods(snaps, [], r1.entries).find(x => x.to === '2026-10-01');
  assert.equal(per.accounts.find(a => a.id === 'main').spentCents, 0);
  assert.equal(per.accounts.find(a => a.id === 'sav').spentCents, 0);
  assert.equal(per.total.outflowCents, 0);
  // 冪等：再跑一次沒有變動、id 不重複
  const r2 = sync(r1.entries);
  assert.equal(r2.changed, false);
  assert.equal(new Set(r2.entries.map(x => x.id)).size, r2.entries.length);
  // 記入帳本後：兩期都對得上、沒有漏記、生活費只有真正的花費；提示改成「已自動記入」
  const ps = Snap.periods(snaps, [], r2.entries);
  const old = ps.find(p => p.to === '2026-10-01');
  assert.equal(old.total.unrecordedCents, 0);
  assert.ok(!old.total.issues.some(i => i.code === 'missingSpend' || i.code === 'missingIncome'));
  assert.equal(old.total.issues.filter(i => i.code === 'inferredTransfer' && i.recorded).length, 2);
  assert.equal(old.total.inferredTransfers.length, 0);
  // 核對改掉（不再有轉入）→ 推算帳目自動移除，不留垃圾
  const edited = snaps.map(s => s.id === 's2' ? { ...s, balances: { main: 1000000, sav: 0, inv: 0 } } : s.id === 's3' ? { ...s, balances: { main: 950000, sav: 0, inv: 0 } } : s);
  const r3 = Snap.syncInferred({ snapshots: edited, flows: [], entries: r2.entries });
  assert.equal(r3.entries.filter(x => x.inferredFromSnapshot).length, 0);
  // 使用者刪掉其中一筆＝不同意，之後不再補回
  const gone = inf.find(x => x.amountCents === 100000).id;
  const r4 = sync(r2.entries.filter(x => x.id !== gone), { dismissed: [gone] });
  assert.equal(r4.entries.filter(x => x.inferredFromSnapshot).length, 1);
  // 計入範圍只有 main：轉到範圍外帳戶是資金移動，生活費不受影響
  const scoped = Snap.periods(snaps, [], r2.entries, new Set(['main'])).find(p => p.to === '2026-10-01');
  assert.equal(scoped.total.livingCents, 0);
  // 沒有任何核對：什麼都不動
  assert.equal(Snap.syncInferred({ snapshots: [], flows: [], entries: [food] }).changed, false);
});

test('轉入後展望：說明用途、離目標還差多少、再幾個月達成；轉帳指示與分配狀態同一句', () => {
  const P = api.Planning;
  const o = (extra) => P.transferOutlook({ label: '緊急預備金', targetCents: 6000000, monthlyCents: 500000, ...extra });
  // 缺口 30,000，轉入 5,000：還差 25,000，每月 5,000 再 5 個月
  assert.equal(o({ gapCents: 3000000, inflowCents: 500000 }), '緊急預備金（目標 60,000元）：轉入後離目標還差 25,000元，照每月 5,000元 再 5 個月達成');
  // 轉入後補滿缺口＝達成
  assert.match(o({ gapCents: 500000, inflowCents: 500000 }), /轉入後達成目標/);
  // 目標期限：含本期共 6 期、期限 12 個月內趕得上；期限 4 個月來不及
  assert.match(o({ gapCents: 3000000, inflowCents: 500000, deadlineMonths: 12 }), /趕得上期限/);
  assert.match(o({ gapCents: 3000000, inflowCents: 500000, deadlineMonths: 4 }), /比期限（4 個月內）晚/);
  // 沒分配額不能除以 0；緩衝預備金沒有目標金額
  assert.match(o({ gapCents: 3000000, inflowCents: 0, monthlyCents: 0 }), /無法估算/);
  assert.match(P.transferOutlook({ label: '緩衝預備金', gapCents: null, inflowCents: 100 }), /沒有目標金額/);
  // transferPlan 帶出每個儲蓄用途的轉入額，狀態列用同一份數字（待轉入時附展望一行）
  const rows = [{ key: 'emergency', label: '緊急預備金', allocatedCents: 500000, requestedCents: 500000, shortfallCents: 0, accountId: 'save' }];
  const t = P.transferPlan({ rows, stayAccountIds: ['salary'], accounts: { save: { balanceCents: 0 } }, spendingNeed: { save: 100000 } }).transfers[0];
  assert.deepEqual([t.saveRows[0].transferCents, t.needCents], [500000, 100000]);
  const cycle = P.payCycle(new Date(2026, 9, 6), 5);
  const status = P.allocationStatus(rows[0], cycle, { accountName: '儲蓄', movedInCents: 0, projectedInCents: 0, outlookOf: (inflow) => o({ gapCents: 3000000, inflowCents: inflow }) });
  assert.match(status.text, /轉入後離目標還差 25,000元/);
});

test('繳租日：可獨立於起租日設定，沒填沿用起租日；排程與固定項目扣款日都用同一個號數', () => {
  const M = api.Money;
  const base = { rentCents: 1000000, payCycleMonths: 3, contractStart: '2026-01-15', contractEnd: '', occupants: 1, fees: [] };
  const dates = (h) => [...M.housingPaymentSchedule(h, '2026-01-01', 3).map(p => p.date)]; // 載入的模組在別的 realm，轉成本地陣列才能 deepEqual
  assert.deepEqual(dates(base), ['2026-01-15', '2026-04-15', '2026-07-15']); // 舊存檔不變
  assert.deepEqual(dates({ ...base, payDay: 5 }), ['2026-01-15', '2026-04-05', '2026-07-05']); // 預繳：第一次在入住日繳，不早於入住
  assert.deepEqual(dates({ ...base, payDay: 31 }), ['2026-01-31', '2026-04-30', '2026-07-31']); // 小月夾到月底
  assert.equal(M.housingDueInMonth({ ...base, payDay: 5 }, '2026-04').date, '2026-04-05');
  assert.equal(M.calcHousing({ ...base, payDay: 5 }).payDay, 5);
  assert.equal(M.calcHousing(base).payDay, 15);
  // 固定項目的扣款日以繳租日為準，即使存檔裡的 dayOfMonth 是舊的
  const summary = M.calcRecurringMonthly([{ id: 'r', name: '租屋', type: 'expense', kind: 'rent', dayOfMonth: 15, active: true, accountId: 'a', housing: { ...base, payDay: 5 } }]);
  assert.equal(M.flowEvents(summary.items, '2026-04-01', '2026-04-30')[0].date, '2026-04-05');
});

test('繳租日超出 1–31 會被驗證擋下，空白或合法號數通過', () => {
  const V = api.Validation;
  const flow = (payDay) => ({ id: 'r', name: '租屋', type: 'expense', kind: 'rent', amountCents: 0, dayOfMonth: 1, accountId: api.DEFAULT_CONFIG.accountProfiles[0].id, active: true, housing: { rentCents: 1000000, payCycleMonths: 1, contractStart: '2026-01-15', contractEnd: '', occupants: 1, fees: [], ...(payDay === undefined ? {} : { payDay }) } });
  const codes = (payDay) => {
    const config = structuredClone(api.DEFAULT_CONFIG);
    config.recurringCashFlows = [flow(payDay)];
    return [...V.validateWorkspace({ config, ledger: structuredClone(api.DEFAULT_LEDGER), scenarios: structuredClone(api.DEFAULT_SCENARIOS) }).errors.map(e => e.code)];
  };
  assert.ok(codes(32).includes('INVALID_PAY_DAY'));
  assert.ok(codes(0).includes('INVALID_PAY_DAY'));
  assert.ok(!codes(5).includes('INVALID_PAY_DAY'));
  assert.ok(!codes(undefined).includes('INVALID_PAY_DAY'));
});

test('繳租日要出現在各租屋區塊：卡片欄位、扣款日同步、首頁本期轉帳、帳本預測備註、最低餘額表都讀同一個 payDay', () => {
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  assert.match(src, /繳租日（每月幾號/); // 租屋卡片欄位
  assert.match(src, /Money\.calcHousing\(flow\.housing\)\.payDay/); // 扣款日同步不再只看起租日
  assert.match(src, /facts\.rentDue\.filter|savingsHealth\.facts\.rentDue/); // 首頁本期轉帳
  assert.match(src, / 號：\$\{housingDue/); // 帳本預測備註
  assert.match(src, /f\.rents\.map/); // 最低餘額表
});

test('上次繳租日：有記錄用記錄，沒記錄依排程推估；租約開始前為空；日期格式錯會被驗證擋下', () => {
  const base = { rentCents: 1000000, payCycleMonths: 3, contractStart: '2020-01-15', contractEnd: '', occupants: 1, fees: [] };
  const r = api.Money.calcHousing(base);
  assert.equal(r.lastPaid.estimated, true);
  const today = new Date();
  const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  assert.ok(r.lastPaid.date <= todayStr);
  assert.match(r.lastPaid.date, /^\d{4}-(01|04|07|10)-15$/);
  const rec = api.Money.calcHousing({ ...base, lastPaidDate: '2026-02-03' });
  assert.deepEqual({ ...rec.lastPaid }, { date: '2026-02-03', estimated: false });
  assert.equal(api.Money.calcHousing({ ...base, contractStart: '2999-01-15' }).lastPaid, null);
  assert.equal(api.Money.calcHousing({ ...base, contractEnd: '2020-02-01' }).lastPaid, null);
  const config = structuredClone(api.DEFAULT_CONFIG);
  config.recurringCashFlows = [{ id: 'r', name: '租屋', type: 'expense', kind: 'rent', amountCents: 0, dayOfMonth: 1, accountId: config.accountProfiles[0].id, active: true, housing: { ...base, lastPaidDate: '2026-13-99' } }];
  const codes = [...api.Validation.validateWorkspace({ config, ledger: structuredClone(api.DEFAULT_LEDGER), scenarios: structuredClone(api.DEFAULT_SCENARIOS) }).errors.map(e => e.code)];
  assert.ok(codes.includes('INVALID_DATE'));
});

test('租屋卡片顯示上次繳租日欄位與推估標示', () => {
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  assert.match(src, /上次實際繳租日/);
  assert.match(src, /r\.lastPaid\.estimated/);
});

test('最後一期不足一個週期：繳租日在到期日前仍要繳，只收到期為止的月數', () => {
  const h = { rentCents: 1000000, payCycleMonths: 6, contractStart: '2026-01-15', contractEnd: '2026-11-20', occupants: 1, fees: [] };
  const r = api.Money.calcHousing(h);
  assert.equal(r.paymentOn('2026-01-15').cents, 6000000);
  assert.equal(r.paymentOn('2026-07-15').cents, 4000000);
  assert.deepEqual([...api.Money.housingPaymentSchedule(h, '2026-01-01', 6).map(p => p.date)], ['2026-01-15', '2026-07-15']);
  // 沒填到期日：每次都收滿一個週期
  assert.equal(api.Money.calcHousing({ ...h, contractEnd: '' }).paymentOn('2026-07-15').cents, 6000000);
});

test('租屋卡片說明最後一期不足週期的收費規則', () => {
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  assert.match(src, /最後一期不足 \$\{r\.cycle\} 個月，只收到到期為止的月數/);
});

test('押金是會退回的暫付款：另列一項，絕不併入租金、每月平均、固定項目或帳本預測；負數會被驗證擋下', () => {
  const h = { rentCents: 1000000, payCycleMonths: 6, contractStart: '2026-01-15', contractEnd: '2027-01-15', occupants: 1, fees: [], depositCents: 2000000 };
  const without = { ...h, depositCents: 0 };
  const r = api.Money.calcHousing(h), r0 = api.Money.calcHousing(without);
  assert.deepEqual({ ...r.deposit }, { cents: 2000000, paidOn: '2026-01-15', refundOn: '2027-01-15' });
  assert.equal(r0.deposit, null);
  // 有沒有押金，下面每一項都必須完全相同
  for (const date of ['2026-01-15', '2026-07-15']) assert.deepEqual(JSON.parse(JSON.stringify(r.paymentOn(date))), JSON.parse(JSON.stringify(r0.paymentOn(date))));
  assert.equal(r.paymentOn('2026-01-15').cents, 6000000);
  assert.equal(r.monthlyCents, r0.monthlyCents);
  assert.equal(api.Money.housingDueInMonth(h, '2026-01').totalCents, api.Money.housingDueInMonth(without, '2026-01').totalCents);
  assert.deepEqual(JSON.parse(JSON.stringify(api.Money.housingPaymentSchedule(h, '2025-12-01', 4))), JSON.parse(JSON.stringify(api.Money.housingPaymentSchedule(without, '2025-12-01', 4))));
  const flows = (housing) => [{ id: 'r', name: '租屋', type: 'expense', kind: 'rent', amountCents: 0, dayOfMonth: 15, active: true, accountId: 'a', housing }];
  const money = (housing) => { const s = api.Money.calcRecurringMonthly(flows(housing)); return [s.essentialExpenseCents, ...s.items.map(i => i.monthlyCents)]; };
  assert.deepEqual([...money(h)], [...money(without)]);
  const config = structuredClone(api.DEFAULT_CONFIG);
  config.recurringCashFlows = [{ id: 'r', name: '租屋', type: 'expense', kind: 'rent', amountCents: 0, dayOfMonth: 1, accountId: config.accountProfiles[0].id, active: true, housing: { ...h, depositCents: -1 } }];
  const codes = [...api.Validation.validateWorkspace({ config, ledger: structuredClone(api.DEFAULT_LEDGER), scenarios: structuredClone(api.DEFAULT_SCENARIOS) }).errors.map(e => e.code)];
  assert.ok(codes.includes('INVALID_MONEY'));
});

test('租屋卡片有押金欄位並說明是暫付款', () => {
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  assert.match(src, /押金（元，退租時退回，不算支出）/);
  assert.match(src, /是暫付款，不算租金也不算支出/);
});

test('上次實際繳租日是繳款錨點：那天一次繳「起租至該日的電費＋之後一個週期的房租」，之後每個週期一次', () => {
  const M = api.Money;
  const h = { rentCents: 1000000, payCycleMonths: 6, contractStart: '2026-05-20', contractEnd: '2027-11-20', occupants: 1, fees: [], lastPaidDate: '2026-11-16',
    electricity: { enabled: true, rateCentsPerKwh: 500, fallbackMonthlyKwh: 100 } };
  const r = M.calcHousing(h);
  const days = Math.round((Date.UTC(2026, 10, 16) - Date.UTC(2026, 4, 20)) / 86400000); // 起租到繳租日
  const bill = Math.round(((100 * 12 / 365) * days * 500) / 100) * 100;
  const first = r.paymentOn('2026-11-16');
  assert.equal(first.parts.find(p => p.label === '房租 6 個月').cents, 6000000);
  assert.equal(first.parts.find(p => /電費/.test(p.label)).cents, bill);
  // 排程：錨點當天就是第一筆，之後每 6 個月
  assert.deepEqual([...M.housingPaymentSchedule(h, '2026-11-16', 3).map(p => p.date)], ['2026-11-16', '2027-05-16', '2027-11-16']); // 最後一次離到期只剩 4 天，只收 1 個月
  assert.equal(M.housingDueInMonth(h, '2026-11').date, '2026-11-16');
  assert.equal(M.housingDueInMonth(h, '2026-11').totalCents, first.cents);
  assert.equal(M.housingDueInMonth(h, '2026-12').totalCents, 0);
  assert.equal(M.housingDueInMonth(h, '2027-05').date, '2027-05-16');
  // 沒填錨點：仍從起租日排起，舊結果不變
  assert.equal(M.calcHousing({ ...h, lastPaidDate: '' }).paymentDateAt(0), '2026-05-20');
});

test('首頁本期轉帳依來源帳戶分組，一列一個目的地，標出繳租日、不再逐筆說明', () => {
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'shared/style.css'), 'utf8');
  assert.match(src, /class: 'xfer-group'/);
  assert.match(src, /class: 'xfer-to', text: r\.to/);
  assert.match(src, /繳租`/);
  assert.doesNotMatch(src, /flow-row|flow-detail/);
  assert.match(css, /\.xfer-group/);
});

test('FIRE 薪資成長預設貼近現實，押金超過 2 個月租金有提醒', () => {
  assert.ok(api.SCENARIO_FIRE.assumedSalaryGrowthRate <= 0.05);
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  assert.match(src, /r\.deposit\.cents > h\.rentCents \* 2/);
});

test('生活花費計入帳戶：每個帳戶都帶判斷原因（計入與不計入）', () => {
  const P = api.Planning;
  const acc = (id, nature, liquid) => ({ id, nature, liquid });
  const accounts = [acc('salary', 'checking', true), acc('save', 'savings', true), acc('inv', 'investment', false), acc('card', 'credit', false)];
  const r = P.livingSpendAccounts({ accounts, spendIds: ['salary'], savingIds: ['save'] });
  assert.equal(r.ids.has('save'), false);
  for (const a of accounts) assert.ok(r.reasons[a.id] && r.reasons[a.id].length > 3, a.id);
  assert.match(r.reasons.card, /信用卡/);
  const chosen = P.livingSpendAccounts({ accounts, chosenIds: ['card'] });
  assert.equal(chosen.reasons.card, '你勾選計入');
  assert.equal(chosen.reasons.salary, '你沒勾選');
});

test('帳本頁順序：核對→新增→明細→摘要，浮動收支與個人設定收進折疊', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const at = (s) => html.indexOf(s);
  assert.ok(at('id="ledger-view"') < at('id="ledger-form"') && at('id="ledger-form"') < at('id="ledger-summary"'));
  assert.ok(at('id="ledger-summary"') < at('data-collapse-id="ledger-floating"') && at('data-collapse-id="ledger-floating"') < at('data-collapse-id="ledger-personal"'));
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  assert.ok(/personal\?\.closest\('details'\)/.test(src), '設定我的收支要先展開折疊');
});

test('視覺：個人設定折疊仍帶 edit-card（簡易模式隱藏）、計入帳戶原因用次要色且不靠顏色傳達', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.match(html, /<details class="[^"]*edit-card[^"]*"[^>]*data-collapse-id="ledger-personal"/);
  const css = fs.readFileSync(path.join(root, 'shared/style.css'), 'utf8');
  assert.match(css, /\.living-spend-accounts \.spend-reason \{[^}]*var\(--ink-soft\)/);
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  assert.ok(src.includes("'計入' : '不計入'"), '計入與否要用文字標示，不只靠顏色');
});

test('固定扣款帳戶：沒有分配用途也算進必要轉入，缺額與「夠」都由 transferPlan 同一份數字檢核', () => {
  const P = api.Planning;
  const living = { key: 'living', label: '生活費', allocatedCents: 100000, accountId: 'salary' };
  // loan 帳戶只有固定扣款（無分配列）：餘額差 2 萬 → 必要轉入 2 萬；rent 帳戶餘額足夠 → 缺額 0 但仍列需留金額
  const plan = P.transferPlan({ rows: [living], stayAccountIds: ['salary'], accounts: { salary: { balanceCents: 500000 }, loan: { balanceCents: 30000 }, rent: { balanceCents: 900000 } }, spendingNeed: { loan: 50000, rent: 800000 } });
  const loan = plan.transfers.find(t => t.accountId === 'loan');
  assert.equal(loan.mustCents, 20000);
  assert.equal(loan.needCents, 50000);
  assert.equal(plan.transfers.find(t => t.accountId === 'rent'), undefined, '餘額夠就不產生轉帳');
  const rentCheck = plan.checks.find(c => c.accountId === 'rent');
  assert.deepEqual([rentCheck.needCents, rentCheck.lackCents], [800000, 0], '但檢核表仍列出，顯示「夠」');
  assert.equal(plan.checks.find(c => c.accountId === 'loan').lackCents, 20000);
});

test('首頁有扣款帳戶檢核表（只提醒不擋），帳戶核對頁有「扣款前一天至少」欄且低於時標紅不擋儲存', () => {
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  assert.match(src, /home-debit-check/);
  assert.match(src, /`扣款前一天至少 \$\{Money\.formatTWD\(floor\.beforeCents\)\}`/);
  assert.match(src, /classList\.toggle\('neg'/);
  // 單一來源：下限只經 fixedFloorsNow 取得，頁面不得各自呼叫 accountFloors
  assert.equal((src.match(/Planning\.accountFloors\(/g) || []).length, 1);
  assert.match(src, /progress\.transfers\.checks/);
});

test('首頁分配圖是依比例分段的單一長條，每段標占比與金額，固定支出納入', () => {
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'shared/style.css'), 'utf8');
  assert.match(src, /class: 'stack-bar'/);
  assert.match(src, /class: 'stack-pct'/);
  assert.match(src, /flexGrow = String\(s\.cents\)/);
  assert.doesNotMatch(src, /home-alloc|home-legend/);
  assert.match(css, /\.stack-seg/);
  const planning = fs.readFileSync(path.join(root, 'shared/planning.js'), 'utf8');
  assert.match(planning, /\{ key: 'fixed', label: fixed\.label, cents: fixed\.allocatedCents \}/);
});

test('帳戶性質與浮動收支性質含市面常見項目，且流動／非流動分類固定', () => {
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  for (const id of ['foreign', 'ewallet', 'timeDeposit', 'insurance', 'retirement', 'property']) assert.ok(src.includes(`['${id}',`), id);
  assert.match(src, /\['timeDeposit', '定存', false\]/);
  assert.match(src, /\['ewallet', '電子支付／儲值卡', true\]/);
  assert.match(src, /BUILTIN_LIQUID_NATURES = BUILTIN_NATURES\.filter/);
  const natures = vm.runInContext('FLOATING_NATURES', ctx);
  for (const n of ['租金收入', '兼職零工']) assert.ok(natures.income.includes(n), n);
  for (const n of ['聚餐外食', '交通修車', '保險稅款']) assert.ok(natures.expense.includes(n), n);
  assert.equal(natures.income.at(-1), '其他');
  assert.equal(natures.expense.at(-1), '其他');
});

test("多行 append 一律走 put()：條件式 null 不會被印成 null 文字", () => {
  const src = fs.readFileSync(path.join(root, "shared/app.js"), "utf8");
  assert.match(src, /const put = \(parent, \.\.\.kids\) => parent\.append\(\.\.\.kids\.filter\(Boolean\)\)/);
  assert.doesNotMatch(src, /\w+\.append\(\s*$/m);
});

test("摺疊卡片的 summary 標題不在卡片內容裡再放同名 h3（浮動收支曾標題重複）", () => {
  const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
  const src = fs.readFileSync(path.join(root, "shared/app.js"), "utf8");
  const titles = [...html.matchAll(/<details class="card[^"]*"[^>]*>\s*<summary>([^<]+)<\/summary>/g)].map((m) => m[1].trim());
  assert.ok(titles.length >= 2, "找不到摺疊卡片，測試的正規式失效");
  for (const t of titles) assert.ok(!src.includes(`el('h3', { text: '${t}' })`), `「${t}」摺疊卡片內又有同名 h3`);
});

test('目標可行性先扣緊急預備金補足額（同一筆月結餘不能同時補預備金又付目標）', () => {
  const now = new Date('2026-08-07T00:00:00Z');
  const mk = (emergencyBaseCents) => {
    const p = structuredClone(api.DEFAULT_CONFIG.quickPlan);
    Object.assign(p, { liquidAssetsCents: 0, emergencyReserveCents: 0, emergencyTargetMonths: 6, emergencyBaseCents, goalAmountTodayCents: 20000000 });
    return api.Planning.assess(p, now);
  };
  const free = mk(0);
  assert.ok(free.ok && free.monthlyGoalContribution > 0 && free.monthlySurplus > free.monthlyGoalContribution, '前提：沒有預備金缺口時月結餘付得起目標');
  assert.equal(free.monthlyGoalCapacity, free.monthlySurplus);
  assert.ok(!free.risks.some(x => x.code === 'GOAL_INFEASIBLE'));
  // 缺口每月補足額剛好吃掉目標所需之外的所有餘裕再多 1 元 → 付不起目標
  const base = 2 * (free.monthlySurplus - free.monthlyGoalContribution + 1);
  const r = mk(base);
  assert.equal(r.monthlyGoalCapacity, r.monthlyGoalContribution - 1);
  assert.ok(r.contributionLoad > 1);
  assert.ok(r.risks.some(x => x.code === 'GOAL_INFEASIBLE'));
  assert.equal(r.scenarios.find(s => s.key === 'base').feasible, false);
  assert.ok(r.scenarios.every(s => s.monthlyCapacityCents <= Math.max(0, s.monthlySurplusCents)));
});

test('月結餘全部被緊急預備金補足額吃掉時，目標不可行且不除以零', () => {
  const p = structuredClone(api.DEFAULT_CONFIG.quickPlan);
  Object.assign(p, { liquidAssetsCents: 0, emergencyReserveCents: 0, emergencyTargetMonths: 18, emergencyBaseCents: 50000000 });
  const r = api.Planning.assess(p, new Date('2026-08-07T00:00:00Z'));
  assert.equal(r.monthlyGoalCapacity, 0);
  assert.equal(r.contributionLoad, Infinity);
  assert.equal(r.estimatedMonths, null);
});

test('FIRE算式每行獨立換行，薪資成長率有警示門檻', () => {
  const c = structuredClone(api.DEFAULT_CONFIG);
  const s = structuredClone(api.SCENARIO_FIRE);
  s.salaryType = 'gross';
  const r = api.Money.calcScenario(s, c);
  assert.ok(!/元往後應有平均月薪\(稅前/.test(r.formulaText.replace(/\n/g, '')) || /\n往後應有平均月薪\(稅前/.test(r.formulaText), '淨額行與稅前行之間要換行');
  assert.ok(api.Money.SALARY_GROWTH_WARN_RATE >= api.SCENARIO_FIRE.assumedSalaryGrowthRate && api.Money.SALARY_GROWTH_WARN_RATE < 0.2);
  const app = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  assert.ok(app.includes('SALARY_GROWTH_WARN_RATE') && app.includes('固定支出全停用'), '警示文字要接在畫面上');
});

test('滾動儲蓄率用累計實得（不是各月比率平均），落後時調高、超前時放鬆、有上下限', () => {
  const r = (income, expense) => ({ incomeCents: income, expenseCents: expense, savedCents: income - expense });
  const roll = api.Planning.rollingSavings({ reports: [r(6000000, 4800000), r(3000000, 2700000), r(4500000, 3600000)] });
  assert.equal(roll.ready, true);
  assert.equal(roll.avgIncomeCents, 4500000);
  assert.ok(Math.abs(roll.rollingRate - 2400000 / 13500000) < 1e-9, '累計存下÷累計收入');
  assert.equal(roll.gapCents, 2400000 - 2700000);
  assert.equal(roll.adjustedRate, 0.211);
  const ahead = api.Planning.rollingSavings({ reports: [r(5000000, 1000000), r(5000000, 1000000)] });
  assert.equal(ahead.adjustedRate, api.PLANNING_RULES.savingsRateBands.low, '超前很多也不低於「偏低」線');
  const behind = api.Planning.rollingSavings({ reports: [r(5000000, 6000000), r(5000000, 6000000)] });
  assert.ok(behind.adjustedRate <= api.PLANNING_RULES.savingsRateBands.strong);
  assert.equal(api.Planning.rollingSavings({ reports: [r(5000000, 4000000)] }).ready, false, '不足兩期用基準');
  assert.equal(api.Planning.rollingSavings({ reports: [] }).adjustedRate, api.PLANNING_RULES.savingsRateTarget);
});

test('各期比較滾動平均按天數加權換成每30天，支出＝固定支出＋生活花費', () => {
  const p = (from, to, days, outflow, fixed) => ({ from, to, days, total: { outflowCents: outflow, fixedOutCents: fixed, livingCents: outflow - fixed, unrecordedCents: 0 } });
  const list = [p('2026-02-01', '2026-02-21', 20, 300000, 100000), p('2026-01-22', '2026-02-01', 10, 100000, 50000)];
  const a = Snap.rollingAverage(list, 2, [{ date: '2026-02-21', changeCents: -40000 }, { date: '2026-02-01', changeCents: 10000 }]);
  assert.equal(a.days, 30);
  assert.equal(a.outflowPer30Cents, 400000);
  assert.equal(a.fixedPer30Cents + a.livingPer30Cents, a.outflowPer30Cents);
  assert.equal(a.assetChangePer30Cents, -30000);
  assert.equal(Snap.rollingAverage(list, 1).days, 20, '窗口只取最近一期');
  // 支出＝固定＋浮動＋生活（三項加得起來）；各期少記正負不互相抵銷
  const q = (to, days, unrec) => ({ from: '2026-01-01', to, days, total: { spentCents: 30000, fixedOutCents: 10000, floatingOutCents: 5000, livingCents: 15000, shortCents: Math.min(0, unrec), overCents: Math.max(0, unrec) } });
  const b = Snap.rollingAverage([q('2026-02-10', 15, 500), q('2026-01-26', 15, -500)], 2);
  assert.equal(b.fixedPer30Cents + b.livingPer30Cents + b.floatingPer30Cents, b.outflowPer30Cents);
  assert.equal(b.unrecordedCents, 1000, '+500 與 −500 不可抵成 0');
  assert.equal(Snap.rollingAverage([], 3), null);
});

test('不滿 14 天：卡片、表格、滾動平均、總資產趨勢都不推估每 30 天，只給實際金額', () => {
  const snaps = [{ id: 'a', date: '2026-01-01', balances: { x: 900000 } }, { id: 'b', date: '2026-01-14', balances: { x: 600000 } }];
  const ps = Snap.periods(snaps, []);
  assert.equal(ps[0].days, 13);
  assert.equal(ps[0].total.outflowPer30Cents, null);
  const assets = Snap.assetSeries(snaps);
  assert.equal(assets[1].changePer30Cents, null);
  const r = Snap.rollingAverage(ps, null, assets);
  assert.deepEqual([r.outflowPer30Cents, r.fixedPer30Cents, r.livingPer30Cents, r.floatingPer30Cents, r.assetChangePer30Cents], [null, null, null, null, null]);
  assert.deepEqual([r.spentCents, r.livingCents, r.assetChangeCents], [300000, 300000, -300000]);
  assert.equal(Snap.per30Of(130000, 13), null);
  assert.equal(Snap.per30Of(140000, 14), 300000);
  assert.ok(!/\*\s*30\s*\//.test(fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8')), '每 30 天只由 Snapshots.per30Of 換算');
});

test('月界線照結薪日：25 日發薪時 24 日與 25 日的帳目落在不同週期，首頁實際收支用該週期', () => {
  const entries = [{ date: '2026-03-24', type: 'expense', amountCents: -1000, currency: 'TWD', rateToTWD: 1, status: 'posted' }, { date: '2026-03-25', type: 'expense', amountCents: -2000, currency: 'TWD', rateToTWD: 1, status: 'posted' }];
  const cycles = [api.Planning.payCycle(new Date(2026, 2, 24), 25), api.Planning.payCycle(new Date(2026, 2, 25), 25)];
  assert.equal(cycles[0].start, '2026-02-25');
  assert.equal(cycles[1].start, '2026-03-25');
  const reports = api.Planning.cycleReports({ entries, cycles, livingIds: [], savingIds: [] });
  assert.deepEqual([reports[0].expenseCents, reports[1].expenseCents], [1000, 2000]);
  assert.notEqual(reports[0].expenseCents, reports[1].expenseCents);
  const app = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  const fn = app.slice(app.indexOf('const currentMonthSavingsHealth'), app.indexOf('const recurringSummary'));
  assert.ok(!/startsWith\(ym\)/.test(fn) && fn.includes('facts.cycle.start') && fn.includes('Planning.rollingSavings'), '首頁用發薪週期而非日曆月');
});

test('錢在哪裡：每個帳戶依序保留固定支出、生活費、緊急金、目標，剩下才可自由動用；各部位加總＝餘額', () => {
  const accounts = [
    { id: 'a', name: '薪轉', nature: 'checking', liquid: true }, { id: 'b', name: '證券', nature: 'investment', liquid: false },
    { id: 'c', name: '信用卡', nature: 'credit', liquid: false }, { id: 'd', name: '備用', nature: 'savings', liquid: true }
  ];
  const r = api.Planning.moneyMap({
    accounts, balances: { a: 1000000, b: 500000, c: -30000, d: 20000 },
    fixedNeedByAccount: { a: 300000, d: 50000 }, livingNeedByAccount: { a: 200000 },
    emergencyAccountId: 'a', emergencyTargetCents: 400000, goalSavedByAccount: { a: 50000 }
  });
  const a = r.rows[0];
  assert.deepEqual([a.fixedCents, a.livingCents, a.emergencyCents, a.goalCents, a.freeCents], [300000, 200000, 400000, 50000, 50000]);
  assert.equal(r.rows[1].lockedCents, 500000);
  assert.equal(r.rows[2].debtCents, -30000);
  const d = r.rows[3];
  assert.deepEqual([d.fixedCents, d.fixedLackCents, d.freeCents], [20000, 30000, 0]);
  for (const x of r.rows.filter(x => x.nature !== 'credit')) {
    assert.equal(x.fixedCents + x.livingCents + x.emergencyCents + x.goalCents + x.freeCents + x.lockedCents, Math.max(0, x.balanceCents), '各部位加總必須等於餘額');
  }
});

test('單一權威審核：首頁存款分佈只讀 Planning.moneyMap，生活費殘差只有 Snapshots 一處，不在 app 重算', () => {
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  assert.ok(/Planning\.moneyMap\(/.test(src));
  assert.ok(!/home-money-map[\s\S]{0,200}getAccountBalances/.test(src), '分佈畫面不可另讀餘額');
  assert.equal((src.match(/livingCents\s*=\s*[^;]*outflowCents/g) || []).length, 0, '生活費殘差公式只能在 snapshots.js');
  assert.equal((src.match(/Snapshots\.periods\(/g) || []).length, 1, '核對各期只經 reconcilePeriods 一處呼叫（帶生活花費帳戶範圍）');
  const snap = fs.readFileSync(path.join(root, 'shared/snapshots.js'), 'utf8');
  assert.ok(/total\.livingCents = total\.spentCents - total\.fixedOutCents - floatingOutCents;/.test(snap), '生活費＝支出－固定－浮動');
  assert.equal((snap.match(/total\.livingCents\s*[-+]?=/g) || []).length, 1, '生活費只有一條公式，不在別處加減修正');
  assert.ok(!/usable = [^;]*livingCents >= 0/.test(snap), '不可只留正期（倖存者偏差）');
});

test('單一權威：首頁實際生活費每 30 天＝各期比較的滾動平均（同一批期間）', () => {
  const p = (from, to, days, living) => ({ from, to, days, total: { livingCents: living, fixedOutCents: 0, outflowCents: living } });
  const list = [p('2026-03-01', '2026-03-10', 9, 400000), p('2026-02-01', '2026-03-01', 28, 2000000), p('2026-01-01', '2026-02-01', 31, -300000)];
  const a = Snap.livingActual(list, { payday: 1, today: new Date(2026, 2, 12) });
  assert.equal(a.per30Cents, Snap.rollingAverage(list, null).livingPer30Cents);
});

test('錢在哪裡：生活費缺額與「扣款帳戶錢不夠」同一個數字（現金差 5,988 的對齊）', () => {
  const P = api.Planning;
  const need = { cash: 1000000, bank: 200000 };
  const bal = { cash: 401200, bank: 900000 };
  const map = P.moneyMap({ accounts: [{ id: 'cash', name: '現金', nature: 'cash', liquid: true }, { id: 'bank', name: '銀行', nature: 'checking', liquid: true }],
    balances: bal, fixedNeedByAccount: { bank: 200000 }, livingNeedByAccount: { cash: 1000000 } });
  const living = { key: 'living', label: '生活費', allocatedCents: 1000000, accountId: 'cash' };
  const lack = P.transferPlan({ rows: [living], accounts: { cash: { balanceCents: bal.cash }, bank: { balanceCents: bal.bank } }, spendingNeed: need }).checks.find(c => c.accountId === 'cash').lackCents;
  assert.equal(map.totals.livingLackCents, lack);
  assert.equal(map.rows[0].livingLackCents, 598800);
  assert.equal(map.rows[0].livingCents + map.rows[0].freeCents, 401200, '缺額不改變各部位加總');
  assert.match(fs.readFileSync(new URL('../shared/app.js', import.meta.url), 'utf8'), /生活費還缺（帳戶錢不夠）/);
});

test('錢在哪裡清單用兩欄樣式：沿用四欄格線會把名稱擠成一字一行（2026-11-20 線上跑版）', () => {
  const app = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'shared/style.css'), 'utf8');
  assert.ok(/stack-list money-list/.test(app));
  assert.ok(/\.stack-list\.money-list li \{ grid-template-columns: minmax\(0, 1fr\) auto; \}/.test(css));
});

test('livingGuide：極端期壓到邊界、付不起就要求減少、過低視為漏記', () => {
  const P = api.Planning;
  const mk = (rates) => rates.map(r => ({ days: 30, livingCents: r * 100 }));
  // 一期 100 萬的極端值不會把常態拉走（圍籬壓住），原始平均則被拉高
  const g = P.livingGuide({ periods: mk([20000, 21000, 19000, 20500, 1000000]), incomeCents: 6000000, fixedExpenseCents: 1500000, savingCents: 500000 });
  assert.equal(g.clipped, 1);
  assert.ok(g.rawPer30Cents > 300000 * 100 / 100 && g.typicalPer30Cents < 2500000, JSON.stringify(g));
  assert.equal(g.verdict, 'ok');
  // 付得起的上限低於常態：建議降到上限，並回報要少花多少
  const cut = P.livingGuide({ periods: mk([30000, 31000, 29000, 30500]), incomeCents: 5000000, fixedExpenseCents: 1500000, savingCents: 1000000 });
  assert.equal(cut.verdict, 'cut');
  assert.equal(cut.recommendedCents, 2500000);
  assert.equal(cut.cutCents, cut.typicalPer30Cents - 2500000);
  // 收入連固定支出加儲蓄都不夠：不給建議值
  const bad = P.livingGuide({ periods: mk([20000, 20000, 20000, 20000]), incomeCents: 3000000, fixedExpenseCents: 2000000, savingCents: 1500000 });
  assert.equal(bad.verdict, 'unaffordable');
  assert.equal(bad.recommendedCents, null);
  // 遠低於人均（不含居住）多半漏記：不建議縮減
  const low = P.livingGuide({ periods: mk([2000, 2500, 1500, 2200]), incomeCents: 6000000, fixedExpenseCents: 1500000, savingCents: 500000 });
  assert.equal(low.verdict, 'lowCheck');
  // 收入不明（沒記實收也沒計畫收入）：不判斷付不付得起，不建議縮減，只給歷史常態
  for (const unknown of [null, undefined, NaN]) {
    const u = P.livingGuide({ periods: mk([30000, 31000, 29000, 30500]), incomeCents: unknown, fixedExpenseCents: 1500000, savingCents: 1000000 });
    assert.equal(u.verdict, 'unknownIncome');
    assert.equal(u.affordableCents, null);
    assert.equal(u.recommendedCents, u.typicalPer30Cents);
    assert.equal(u.cutCents, 0);
  }
  // 不足 4 期不套圍籬；沒有期間就未就緒
  assert.equal(P.livingGuide({ periods: mk([20000, 90000]), incomeCents: 9000000 }).clipped, 0);
  assert.equal(P.livingGuide({ periods: [], incomeCents: 1 }).ready, false);
  // 人均對照：34.2 萬／年、扣居住 24.1% → 約 21,632／月
  assert.equal(g.refCents, 2163150);
});

test('生活費建議值只有 Planning.livingGuide 一個來源，首頁經 livingEstimate 取用', () => {
  const app = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  assert.match(app, /Planning\.livingGuide\(/);
  assert.equal((app.match(/Planning\.livingGuide\(/g) || []).length, 1);
  assert.match(app, /livingEstimate\(recurring, spendAccounts\.ids, savingsHealth\)/);
});

test('比例線只有 meterRows 一個建構處，首頁用它取代整句文字', () => {
  const app = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'shared/style.css'), 'utf8');
  assert.equal((app.match(/const meterRows = /g) || []).length, 1);
  assert.ok((app.match(/meterRows\(/g) || []).length >= 3);
  assert.match(css, /\.meter-rows li \{ grid-template-columns: 9em/);
  assert.doesNotMatch(app, /要支應整個計畫，每月淨收入需/);
  assert.doesNotMatch(app, /已繳 \$\{b\.paidTerms\}／\$\{b\.termMonths\} 期・待償還/);
});

test('crossChecks：同一件事的兩種算法相等才算對得上，漂移會被點名', () => {
  const rows = [
    { nature: 'bank', balanceCents: 1000000, lockedCents: 0 },
    { nature: 'credit', balanceCents: 50000 },
    { nature: 'fund', balanceCents: 300000 }
  ];
  const health = {
    recommendedSavingCents: 300000, emergencyMonthlyCents: 100000, savingCents: 120000, goals: [{ monthlyRequiredCents: 80000 }],
    allocation: { totalAllocatedCents: 900000, unallocatedCents: 100000, incomeCents: 1000000 },
    moneyMap: { rows, totals: { fixedCents: 200000, livingCents: 300000, emergencyCents: 300000, goalCents: 100000, freeCents: 100000, lockedCents: 300000, debtCents: 50000 } },
    monthlyFlexCents: 100000, incomeCents: 1000000, fixedExpenseCents: 300000, expenses: { livingCents: 300000 }
  };
  const period = { total: { livingCents: 40000, spentCents: 160000, fixedOutCents: 100000, floatingOutCents: 20000 } };
  const run = (h, periods = [period]) => api.Planning.crossChecks({ health: h, periods });
  assert.ok(run(health).every(c => c.ok), JSON.stringify(run(health)));
  assert.equal(run(health).length, 5);
  // 任一處漂移（建議儲蓄少算 5,000 元）就被點名
  const drift = run({ ...health, recommendedSavingCents: 300000 + 500000 });
  assert.equal(drift.filter(c => !c.ok).map(c => c.id).join(), "saving-sum,flex");
  // 緩衝月額改由提撥決定時，＝提撥＋補缺；漂移會被點名
  const prov = { ...health, bufferBasis: 'provision', savingCents: 120000, fixedSavingOtherCents: 0, provision: { monthlyCents: 90000 }, bufferTopUpCents: 30000 };
  assert.equal(run(prov).filter(c => !c.ok).length, 0);
  assert.equal(run({ ...prov, bufferTopUpCents: 1 }).filter(c => !c.ok).map(c => c.id).join(), 'provision-sum');
  // 存款分佈少算一塊
  const lost = run({ ...health, moneyMap: { rows, totals: { ...health.moneyMap.totals, freeCents: 0 } } });
  assert.equal(lost.filter(c => !c.ok).map(c => c.id).join(), 'money-map-sum');
  // 月度餘裕與實際可存同一基準：有實收時用實收收入與生活費，不用計畫值
  const real = { ...health, savingsBasis: { incomeCents: 800000, livingCents: 250000 }, monthlyFlexCents: 800000 - 300000 - 250000 - 300000 };
  assert.equal(run(real).filter(c => !c.ok).length, 0);
  assert.equal(run({ ...real, monthlyFlexCents: 100000 }).filter(c => !c.ok).map(c => c.id).join(), 'flex');
  // 各期殘差與公式不符
  assert.equal(run(health, [{ total: { ...period.total, livingCents: 99 } }]).filter(c => !c.ok).map(c => c.id).join(), 'period-0');
});

test('數據對帳檢核接在首頁，且設計文件有一致性規範', () => {
  const app = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  assert.match(app, /Planning\.crossChecks\(/);
  assert.equal((app.match(/Planning\.crossChecks\(/g) || []).length, 1);
  const doc = fs.readFileSync(path.join(root, 'docs/設計架構與計算邏輯.md'), 'utf8');
  assert.match(doc, /數據一致性規範/);
});

test('一致性規範表與 crossChecks 的編號逐條相同（文件不得與程式漂移）', () => {
  const doc = fs.readFileSync(path.join(root, 'docs/設計架構與計算邏輯.md'), 'utf8');
  const section = doc.slice(doc.indexOf('## 數據一致性規範'));
  const documented = [...section.matchAll(/^\| `([a-z-]+)(?:-N)?` \|/gm)].map(m => m[1]).sort();
  const health = {
    recommendedSavingCents: 0, emergencyMonthlyCents: 0, savingCents: 0, goals: [],
    allocation: { totalAllocatedCents: 0, unallocatedCents: 0, incomeCents: 0 },
    moneyMap: { rows: [], totals: { fixedCents: 0, livingCents: 0, emergencyCents: 0, goalCents: 0, freeCents: 0, lockedCents: 0, debtCents: 0 } },
    monthlyFlexCents: 0, incomeCents: 0, fixedExpenseCents: 0, expenses: { livingCents: 0 },
    bufferBasis: 'provision', fixedSavingOtherCents: 0, provision: { monthlyCents: 0 }, bufferTopUpCents: 0
  };
  const period = { total: { livingCents: 0, outflowCents: 0, fixedOutCents: 0 } };
  const actual = Array.from(new Set(api.Planning.crossChecks({ health, periods: [period] }).map(c => c.id.replace(/-\d+$/, '')))).sort();
  assert.equal(documented.join(), actual.join());
});

test('錢在哪裡：每個分類都標出所屬帳戶（同源於 moneyMap.rows）', () => {
  const app = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'shared/style.css'), 'utf8');
  assert.match(app, /const mmAccounts = \(key\) => mm\.rows\.filter\(r => r\[key\] > 0\)/);
  assert.equal((app.match(/mmName\(/g) || []).length, 4); // 通用列、固定缺、生活費缺、負債各一處
  assert.doesNotMatch(app, /el\('span', \{ class: 'stack-name', text: label \}\), el\('span', \{ class: 'stack-amt mono', text: Money\.formatTWD\(mm\.totals/);
  assert.match(css, /\.stack-accounts \{ display: block/);
});

test('人均對照可選社會人士／在學中，未知值退回社會人士', () => {
  const P = api.Planning;
  const periods = [{ days: 30, livingCents: 1000000 }];
  const base = { periods, incomeCents: 5000000, fixedExpenseCents: 1000000, savingCents: 500000 };
  const adult = P.livingGuide(base);
  const student = P.livingGuide({ ...base, refGroup: 'student' });
  const unknown = P.livingGuide({ ...base, refGroup: 'nope' });
  assert.equal(adult.refLabel, '社會人士');
  assert.equal(student.refLabel, '在學中');
  assert.equal(student.refCents, Math.round(27007000 * (1 - 0.241) / 12));
  assert.ok(student.refCents < adult.refCents);
  assert.equal(unknown.refCents, adult.refCents);
  const app = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  assert.match(app, /refGroup: config\.ui\.refGroup/);
  assert.match(app, /config\.ui\.refGroup = key; IO\.markDirty\(\)/);
});

test('結論模式只留 5 塊；說明、習慣、收入目標、明細表都在編輯模式', () => {
  const app = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  const a = app.indexOf("const overview = el('div', { class: `home-overview simple-only");
  const b = app.indexOf("const detailExtras = el('div', { class: 'home-extras editor-only' }");
  assert.ok(a > 0 && b > a);
  const overview = app.slice(a, b);
  for (const name of ['habitsView.node', 'incomeView', 'accountsView', 'living.guideLines', 'goalLine', 'home-how']) {
    assert.ok(!overview.includes(name), `${name} 不該在結論模式`);
  }
  const extras = app.slice(b, app.indexOf("root.innerHTML = '';", b));
  for (const name of ['habitsView.node', 'incomeView', 'accountsView', 'living.guideLines', 'goalLine', 'home-how']) {
    assert.ok(extras.includes(name), `${name} 要在編輯模式`);
  }
  assert.match(overview, /debitLine,/);
  assert.match(app, /扣款帳戶錢不夠：/);
  assert.match(app, /t\.purposes\.join\('、'\)/);
  const plan = fs.readFileSync(path.join(root, 'shared/planning.js'), 'utf8');
  assert.match(plan, /lackCents: t \? t\.spendLackCents : 0, purposes: t \? t\.mustPurposes : \[\]/);
});

test('錢在哪裡：緩衝預備金帳戶的剩餘與固定支出緩衝金屬緩衝預備金，不算可自由動用', () => {
  const accounts = [
    { id: 'a', name: '薪轉', nature: 'checking', liquid: true }, { id: 's', name: '儲蓄', nature: 'savings', liquid: true }
  ];
  const r = api.Planning.moneyMap({
    accounts, balances: { a: 900000, s: 700000 },
    fixedNeedByAccount: { a: 300000 }, livingNeedByAccount: {}, emergencyAccountId: 's', emergencyTargetCents: 400000,
    savingAccountId: 's', bufferNeedByAccount: { a: 200000 }
  });
  const [a, s] = r.rows;
  // 薪轉：固定 30 萬、緩衝金 20 萬，其餘 40 萬才可自由動用
  assert.deepEqual([a.fixedCents, a.bufferCents, a.freeCents], [300000, 200000, 400000]);
  // 儲蓄帳戶：緊急 40 萬，剩下 30 萬整筆是緩衝，沒有可自由動用
  assert.deepEqual([s.emergencyCents, s.bufferCents, s.freeCents], [400000, 300000, 0]);
  assert.equal(r.totals.bufferCents, 500000);
  for (const x of r.rows) {
    assert.equal(x.fixedCents + x.livingCents + x.emergencyCents + x.goalCents + x.bufferCents + x.freeCents + x.lockedCents, Math.max(0, x.balanceCents));
  }
  const app = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  assert.match(app, /\['bufferCents', '緩衝預備金'\]/);
  assert.match(app, /savingAccountId: savingsAccountId/);
});

test('首頁編輯模式：扣款檢核、最低餘額、存款明細併成一張「各帳戶」表，原三張表的欄位一欄不少', () => {
  const app = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  for (const h of ['帳戶', '餘額', '本期需留', '檢核', '下次扣款', '扣款前一天至少', '扣款後至少留', '本期建議多存', '固定支出', '生活費', '緊急金', '緩衝', '目標', '可動用', '不可動用']) {
    assert.ok(app.includes(`'${h}'`), `合併表缺欄位 ${h}`);
  }
  assert.equal((app.match(/const accountsView =/g) || []).length, 1);
  assert.doesNotMatch(app, /const (debitCheckView|floorsView|mmDetails) =/, '舊的三張表不可再各自存在');
  assert.match(app, /foldNotes\('home-money-map-how'/);
});

test('「到帳本確認入帳」：只有分配狀態標籤是「待確認入帳」才出現；已確認入帳的合成情境不出現', () => {
  const app = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  assert.match(app, /statusRows\.some\(s => s\.status\.tag === '待確認入帳'\) \? el\('p', \{\}, \[el\('button'[^\n]*到帳本確認入帳/);
  const cycle = { elapsedDays: 10, totalDays: 30, daysLeft: 21, ratio: 1 / 3 };
  const pending = api.Planning.allocationStatus({ key: 'fixed', allocatedCents: 1200000, shortfallCents: 0 }, cycle, { dueTotalCents: 1200000, paidCents: 0, unconfirmedCents: 1200000, balanceCents: 5000000, accountName: '主要銀行' });
  const confirmed = api.Planning.allocationStatus({ key: 'fixed', allocatedCents: 1200000, shortfallCents: 0 }, cycle, { dueTotalCents: 1200000, paidCents: 1200000, unconfirmedCents: 0, balanceCents: 5000000, accountName: '主要銀行' });
  assert.equal(pending.tag, '待確認入帳');
  assert.notEqual(confirmed.tag, '待確認入帳');
});

test('浮動收支說明：旅遊算進帳戶餘額與核對、不算生活花費，且每行不超過一句', () => {
  const app = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  const m = app.match(/foldNotes\('ledger-floating-how', '[^']+', \[([^\]]*)\]/);
  assert.ok(m, '找不到浮動收支說明');
  const lines = [...m[1].matchAll(/'([^']*)'/g)].map((x) => x[1]);
  assert.ok(lines[0].includes('旅遊'));
  assert.ok(lines.some((l) => l.includes('帳戶餘額') && l.includes('帳戶核對')));
  assert.ok(lines.some((l) => l.includes('不算') && l.includes('生活花費')));
  assert.ok(lines.length <= 6 && lines.every((l) => (l.match(/。/g) || []).length <= 1));
});

// ---------- 手續費、對應固定項目、立即保存（2026-12） ----------
const feeEntry = (id, extra = {}) => ({ id, date: '2026-12-05', type: 'expense', category: '餐飲', account: 'main', currency: 'TWD', rateToTWD: 1, amountCents: -100000, status: 'realized', ...extra });

test('手續費：另外加在金額上、從同帳戶一起扣、算生活花費', () => {
  const M = api.Money;
  const e = feeEntry('a', { feeCents: 3000 });
  assert.equal(M.entryTWDCents(e), -103000);
  assert.equal(M.entryTWDCents(feeEntry('b')), -100000);
  assert.equal(M.entryTWDCents({ ...e, type: 'income', amountCents: 100000 }), 100000);
  assert.deepEqual(JSON.parse(JSON.stringify(M.entryDeltas(e))), [['main', -103000]]);
  assert.equal(api.Planning.livingSpendCents([e], new Set(['main']), '2026-12-01', '2027-01-01'), 103000);
});

test('手續費：固定支出的每次手續費算進固定支出與排程到期金額', () => {
  const M = api.Money;
  const items = M.calcRecurringMonthly([
    { id: 'q', type: 'expense', accountId: 'm', amountCents: 300000, feeCents: 3000, payCycleMonths: 3, payStartMonth: '2026-01', dayOfMonth: 5 },
    { id: 'in', type: 'income', accountId: 'm', amountCents: 500000, feeCents: 9999, dayOfMonth: 1 }
  ]).items;
  assert.equal(M.flowEvents(items, '2026-01-01', '2026-01-31').find(e => e.id === 'recurring-q-2026-01').cents, 903000);
  assert.equal(M.flowEvents(items, '2026-01-01', '2026-01-31').find(e => e.id === 'recurring-in-2026-01').cents, 500000);
});

test('手續費驗證：不可為負、不可用在收入或非支出固定項目', () => {
  const V = api.Validation;
  assert.equal(V.validateLedger({ entries: [feeEntry('a', { feeCents: 3000 })] }).valid, true);
  for (const bad of [{ feeCents: -1 }, { feeCents: 1.5 }, { type: 'income', amountCents: 100000, feeCents: 100 }]) {
    assert.ok(V.validateLedger({ entries: [feeEntry('a', bad)] }).errors.some(e => e.code === 'INVALID_FEE'), JSON.stringify(bad));
  }
});

test('對應固定項目：已實現的排程帳目不再列為可對應，且不算生活花費', () => {
  const P = api.Planning, M = api.Money;
  const items = M.calcRecurringMonthly([{ id: 'rent', type: 'expense', accountId: 'main', amountCents: 800000, dayOfMonth: 5 }]).items;
  const args = { items, type: 'expense', from: '2026-12-01', to: '2026-12-31' };
  assert.deepEqual([...P.linkableFlowEvents({ entries: [], ...args }).map(e => e.id)], ['recurring-rent-2026-12']);
  const linked = feeEntry('recurring-rent-2026-12', { recurringFlowId: 'rent', category: '固定支出', amountCents: -800000, feeCents: 3000 });
  assert.equal(P.linkableFlowEvents({ entries: [linked], ...args }).length, 0);
  assert.equal(P.livingSpendCents([linked], new Set(['main']), '2026-12-01', '2027-01-01'), 0);
});

test('收入固定項目記過仍可再記一筆（多個來源）；回修金額按期加總', () => {
  const M = api.Money, P = api.Planning;
  const items = M.calcRecurringMonthly([{ id: 'job', type: 'income', accountId: 'main', amountCents: 3000000, dayOfMonth: 5 }]).items;
  const args = { items, type: 'income', from: '2026-12-01', to: '2026-12-31' };
  const got = entries => P.linkableFlowEvents({ entries, ...args }).map(e => `${e.id}:${e.recorded || 0}`).join();
  const real = (id, cents) => feeEntry(id, { type: 'income', recurringFlowId: 'job', category: null, amountCents: cents, essential: null });
  const first = real('recurring-job-2026-12', 3000000), second = real('recurring-job-extra2-2026-12', 500000);
  assert.equal(got([first]), 'recurring-job-extra2-2026-12:1');
  assert.equal(got([first, second]), 'recurring-job-extra3-2026-12:2');
  const row = P.recurringActuals({ entries: [first, second], items })[0];
  assert.equal(row.count, 1);
  assert.equal(row.avgCents, 3500000);
});

test('立即保存：IO 提供 saveNow、頁尾有按鈕並接上', () => {
  assert.match(fs.readFileSync(path.join(root, 'shared/io.js'), 'utf8'), /saveNow/);
  assert.match(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), /id="save-now"/);
  assert.match(fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8'), /#save-now'\)\.addEventListener\('click', \(\) => IO\.saveNow\(\)\)/);
});

test('核對：新帳戶填了期初餘額就照填的算，沒填就不計入；期初格式被驗證', () => {
  const base = [{ id: 'a', date: '2026-01-01', balances: { x: 5000000 } }];
  // y 本來就有 10 萬、沒動：填期初 10 萬 → 用掉 0；沒填 → 整期不計入
  const withOpening = Snap.periods([...base, { id: 'b', date: '2026-01-31', balances: { x: 5000000, y: 10000000 }, openings: { y: 10000000 } }], []);
  assert.equal(withOpening[0].total.outflowCents, 0);
  assert.equal(withOpening[0].accounts.find(a => a.id === 'y').bridged, false);
  const without = Snap.periods([...base, { id: 'b', date: '2026-01-31', balances: { x: 5000000, y: 10000000 } }], []);
  assert.equal(without[0].total.outflowCents, 0);
  assert.equal(without[0].accounts.find(a => a.id === 'y'), undefined);
  for (const bad of [{ y: 1.5 }, { z: 100 }, null]) {
    assert.ok(Snap.validate([{ id: 'b', date: '2026-01-31', balances: { y: 100 }, openings: bad }]).length, JSON.stringify(bad));
  }
  assert.deepEqual([...Snap.validate([{ id: 'b', date: '2026-01-31', balances: { y: 100 }, openings: { y: 50 } }])], []);
});

test('核對表單：新帳戶的期初欄位存進 openings，只給沒有紀錄的帳戶', () => {
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  assert.match(src, /openingInputs\[a\.id\] = el\('input'/);
  // 只給沒有更早紀錄的帳戶（規則在 Snapshots.formState 的 opens），存檔經 buildRecord
  assert.match(src, /openingBoxes\[a\.id\]\.hidden = !formData\.opens\(a\.id\)/);
  const list = [{ id: 's1', date: '2026-01-01', balances: { a: 1 } }];
  assert.equal(Snap.formState(list, '2026-02-01').opens('a'), false);
  assert.equal(Snap.formState(list, '2026-02-01').opens('b'), true);
  assert.equal(Snap.formState([], '2026-02-01').opens('b'), false);
  const { next } = Snap.buildRecord(undefined, { date: '2026-02-01', balances: { b: 5 }, openings: { b: 3 }, note: '' }, () => 'n');
  assert.equal(next.openings.b, 3);
});

// 更新快取的 cache.put 必須交給 waitUntil：否則 service worker 可能在寫完前被結束，離線快取停在舊版（瀏覽器實測 3b 偶發失敗的根因）
test('sw.js 的 fetch 處理把快取寫入交給 event.waitUntil', () => {
  const sw = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
  assert.match(sw, /event\.waitUntil\(caches\.open\(CACHE\)\.then\(\(cache\) => cache\.put\(request, copy\)\)\)/);
});

test('緊急預備金可選兩個帳戶：目標先放主帳戶、放不下的才算第二個；各部位加總仍等於餘額', () => {
  const accounts = [
    { id: 'a', name: '主', nature: 'savings', liquid: true }, { id: 'b', name: '副', nature: 'savings', liquid: true }
  ];
  const run = (emergencyExtraAccountId) => api.Planning.moneyMap({
    accounts, balances: { a: 300000, b: 200000 }, emergencyAccountId: 'a', emergencyExtraAccountId, emergencyTargetCents: 400000
  });
  const two = run('b');
  assert.deepEqual([two.rows[0].emergencyCents, two.rows[1].emergencyCents], [300000, 100000]);
  assert.equal(two.totals.emergencyCents, 400000);
  assert.deepEqual([two.rows[1].freeCents], [100000]);
  const one = run('');
  assert.deepEqual([one.rows[0].emergencyCents, one.rows[1].emergencyCents], [300000, 0], '不選第二個時與舊行為相同');
});

test('第二個緊急預備金帳戶：不存在或與主帳戶相同會被驗證擋下並可修復', () => {
  const make = (extra) => {
    const w = { config: structuredClone(api.DEFAULT_CONFIG), ledger: structuredClone(api.DEFAULT_LEDGER), scenarios: structuredClone(api.DEFAULT_SCENARIOS) };
    w.config.dashboard.emergencyExtraAccountId = extra; return w;
  };
  assert.equal(api.Validation.validateWorkspace(make('')).valid, true);
  assert.equal(api.Validation.validateWorkspace(make('ghost')).valid, false);
  assert.equal(api.Validation.validateWorkspace(make('bank')).valid, false, '與主帳戶相同');
  const bad = make('ghost');
  api.Validation.repairWorkspace(bad);
  assert.equal(bad.config.dashboard.emergencyExtraAccountId, '');
});

test('核對：主帳戶同期分別轉進兩個緊急預備金帳戶＝兩筆互轉都推算出來並可補記', () => {
  const snaps = [{ id: 'a', date: '2026-10-01', balances: { main: 1000000, em1: 0, em2: 0 } }, { id: 'b', date: '2026-10-31', balances: { main: 700000, em1: 200000, em2: 100000 } }];
  const [p] = Snap.periods(snaps, [], []);
  const pairs = p.total.inferredTransfers.map(t => `${t.fromAccountId}>${t.toAccountId}:${t.cents}`).sort();
  assert.equal(JSON.stringify(pairs), JSON.stringify(['main>em1:200000', 'main>em2:100000']));
  assert.ok(!p.total.issues.some(i => i.code === 'missingSpend' || i.code === 'missingIncome'));
  const r = Snap.syncInferred({ snapshots: snaps, flows: [], entries: [], scopeIds: new Set(['main']), dismissed: [] });
  const t = r.entries.filter(e => e.type === 'transfer');
  assert.equal(t.length, 2);
  assert.equal(t.reduce((s, e) => s + Math.abs(e.amountCents), 0), 300000);
});

test('每月轉入緊急預備金：主帳戶放滿（到上限）才轉第二個帳戶，兩個帳戶各自合併成轉帳指示', () => {
  const P = api.Planning;
  const base = { incomeCents: 1000000, livingCents: 300000, fixedExpenseCents: 200000, emergencyMonthlyCents: 150000, livingAccountId: 'liv', fixedExpenseAccountId: 'fix', emergencyAccountId: 'em1', savingsAccountId: 'sav' };
  const a = P.allocateMonthly({ ...base, emergencyExtraAccountId: 'em2', emergencyMainRoomCents: 100000 });
  const row = a.rows.find(r => r.key === 'emergency');
  assert.equal(JSON.stringify(row.splits), JSON.stringify([{ accountId: 'em1', cents: 100000 }, { accountId: 'em2', cents: 50000 }]));
  assert.equal(row.allocatedCents, 150000);
  const t = P.transferPlan({ rows: a.rows, accounts: {} });
  const into = (id) => t.transfers.find(x => x.accountId === id)?.plannedCents;
  assert.equal(into('em1'), 100000);
  assert.equal(into('em2'), 50000);
  // 主帳戶還放得下：不拆；沒設上限（null）：不拆
  assert.equal(P.allocateMonthly({ ...base, emergencyExtraAccountId: 'em2', emergencyMainRoomCents: 200000 }).rows.find(r => r.key === 'emergency').splits, undefined);
  assert.equal(P.allocateMonthly({ ...base, emergencyExtraAccountId: 'em2' }).rows.find(r => r.key === 'emergency').splits, undefined);
  // 主帳戶已滿（空間 0）：全部轉第二個
  const full = P.allocateMonthly({ ...base, emergencyExtraAccountId: 'em2', emergencyMainRoomCents: 0 });
  assert.equal(P.transferPlan({ rows: full.rows, accounts: {} }).transfers.find(x => x.accountId === 'em2').plannedCents, 150000);
  // 本期已進 em1 的 100000 不再要求轉，em2 還差 50000
  const moved = P.transferPlan({ rows: a.rows, accounts: { em1: { movedInCents: 100000 } } });
  assert.equal(moved.rowFacts.emergency.movedInCents, 100000);
  assert.equal(moved.transfers.find(x => x.accountId === 'em1').remainingCents, 0);
  assert.equal(moved.transfers.find(x => x.accountId === 'em2').remainingCents, 50000);
});

test('app.js 接線：兩個緊急預備金帳戶傳進分配與存款分佈，浮動表單可對應固定項目', () => {
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  assert.ok(/emergencyAccountIds\s*=/.test(src), '缺少 emergencyAccountIds');
  assert.ok(/Planning\.moneyMap\([\s\S]{0,600}emergencyExtraAccountId/.test(src), 'moneyMap 沒帶第二個緊急預備金帳戶');
  assert.ok(/Planning\.allocateMonthly\([\s\S]{0,900}emergencyMainRoomCents/.test(src), 'allocateMonthly 沒帶主帳戶剩餘空間');
  assert.ok(/對應固定項目/.test(src) && /recurringFlowId:\s*linked\.flowId/.test(src), '浮動表單沒有對應固定項目的接線');
  assert.ok(!/periodField\.style\.display/.test(src), '期別與對應固定項目不得整組隱藏');
  assert.ok(!/floating-oneoff/.test(src), '一次性大額勾選已移除');
});

test('預設設定有第二個緊急預備金帳戶與主帳戶上限欄位', () => {
  assert.strictEqual(api.DEFAULT_CONFIG.dashboard.emergencyExtraAccountId, '');
  assert.strictEqual(api.DEFAULT_CONFIG.dashboard.emergencyMainCapCents, 0);
});

test('app.js 版面：分配表不顯示 0 元拆分，主帳戶上限欄位用等寬字', () => {
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  assert.ok(/r\.splits\.filter\(s => s\.cents > 0\)/.test(src), '拆分沒濾掉 0 元');
  assert.ok(/step: '1', class: 'mono', value: String\(config\.dashboard\.emergencyMainCapCents/.test(src), '上限欄位沒有 mono class');
});

test('transferSummary：應轉總額、理想 vs 實際可分配、來源帳戶不夠轉（紅隊情境）', () => {
  const P = api.Planning;
  // 收入不夠：理想 > 實際，差額＝各列 shortfall 合計
  const allocation = P.allocateMonthly({ incomeCents: 3000000, fixedExpenseCents: 1000000, livingCents: 1500000, emergencyMonthlyCents: 500000, savingCents: 300000 });
  const s = P.transferSummary({ allocation, groups: [{ from: '薪轉戶', totalCents: 800000 }], sourceFreeCents: { '薪轉戶': 500000 }, mustCents: 300000, saveCents: 500000 });
  assert.strictEqual(s.totalCents, 800000);
  assert.strictEqual(s.idealCents, 3300000);
  assert.strictEqual(s.actualCents, 3000000);
  assert.strictEqual(s.gapCents, 300000);
  assert.strictEqual(JSON.stringify(s.lacks), JSON.stringify([{ from: '薪轉戶', totalCents: 800000, freeCents: 500000, lackCents: 300000 }]));
  // 收入夠、來源夠：沒有差額、沒有不夠轉；不認得的來源（其他帳戶）不檢查；負的可動用當 0
  const ok = P.transferSummary({ allocation: P.allocateMonthly({ incomeCents: 5000000, fixedExpenseCents: 1000000, livingCents: 1500000, emergencyMonthlyCents: 500000, savingCents: 300000 }),
    groups: [{ from: '薪轉戶', totalCents: 800000 }, { from: '其他帳戶', totalCents: 9 }], sourceFreeCents: { '薪轉戶': 800000 }, saveCents: 800000 });
  assert.strictEqual(ok.gapCents, 0);
  assert.strictEqual(ok.lacks.length, 0);
  assert.strictEqual(P.transferSummary({ allocation, groups: [{ from: 'A', totalCents: 1 }], sourceFreeCents: { A: -50 } }).lacks[0].freeCents, 0);
});

test('app.js 首頁本期轉帳：顯示應轉總額、理想 vs 實際、來源不是目的地本身', () => {
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  assert.ok(/Planning\.transferSummary\(/.test(src), '首頁沒用 transferSummary');
  assert.ok(/本期應轉 \$\{Money\.formatTWD\(xs\.totalCents\)\}/.test(src), '標題沒有應轉總額');
  assert.ok(/理想 \$\{/.test(src) && /實際只能分/.test(src) && /用現有閒錢補到理想/.test(src), '沒有理想 vs 實際');
  assert.ok(/Planning\.assignSources\(/.test(src), '來源帳戶沒用 assignSources（可能等於目的地，或不夠時沒改從其他帳戶）');
});

test('topUpAllocation：收入分不到的用現有閒錢依順序補到理想，不動收入餘裕 (2026-12-11)', () => {
  const P = api.Planning;
  const plain = (x) => JSON.parse(JSON.stringify(x));
  const base = P.allocateMonthly({ incomeCents: 3000000, fixedExpenseCents: 1000000, livingCents: 1500000, emergencyMonthlyCents: 600000, savingCents: 400000,
    fixedExpenseAccountId: 'f', livingAccountId: 'l', emergencyAccountId: 'e', savingsAccountId: 's' });
  assert.strictEqual(base.rows.find(r => r.key === 'emergency').allocatedCents, 500000);
  const t = P.topUpAllocation(base, 300000);
  const em = t.rows.find(r => r.key === 'emergency'), sv = t.rows.find(r => r.key === 'saving');
  assert.deepEqual(plain([em.allocatedCents, em.incomeCents, em.fromSavedCents, em.shortfallCents]), [600000, 500000, 100000, 0]);
  assert.deepEqual(plain([sv.allocatedCents, sv.fromSavedCents, sv.shortfallCents]), [200000, 200000, 200000]);
  assert.deepEqual(plain([t.fromSavedCents, t.spareLeftCents, t.totalAllocatedCents, t.unallocatedCents]), [300000, 0, 3300000, 0]);
  assert.strictEqual(base.rows.find(r => r.key === 'emergency').allocatedCents, 500000, '不可改到原本的分配');
  assert.strictEqual(P.topUpAllocation(base, 9e9).spareLeftCents, 9e9 - 500000);
  assert.strictEqual(P.topUpAllocation(base, -5).fromSavedCents, 0);
  // 兩個緊急預備金帳戶：補進來的錢照主帳戶剩餘空間重新拆
  const two = P.allocateMonthly({ incomeCents: 2700000, fixedExpenseCents: 1000000, livingCents: 1500000, emergencyMonthlyCents: 600000,
    fixedExpenseAccountId: 'f', livingAccountId: 'l', emergencyAccountId: 'e', emergencyExtraAccountId: 'e2', emergencyMainRoomCents: 250000 });
  assert.strictEqual(two.rows.find(r => r.key === 'emergency').splits, undefined);
  assert.deepEqual(plain(P.topUpAllocation(two, 400000).rows.find(r => r.key === 'emergency').splits), [{ accountId: 'e', cents: 250000 }, { accountId: 'e2', cents: 350000 }]);
  const s = P.transferSummary({ allocation: t });
  assert.deepEqual(plain([s.fromSavedCents, s.actualCents, s.gapCents]), [300000, 3300000, 200000]);
});

test('assignSources：先薪轉帳戶，不夠再從其他可動用多的帳戶，不從目的地轉，全不夠記在第一順位 (2026-12-11)', () => {
  const P = api.Planning;
  const plain = (x) => JSON.parse(JSON.stringify(x));
  const out = P.assignSources({ preferredId: 'pay', freeById: { pay: 100, b: 50, c: 300 }, lines: [{ toId: 'e', cents: 250 }, { toId: 'c', cents: 200 }] });
  assert.deepEqual(plain(out.map(l => [l.fromId, l.toId, l.cents])), [['pay', 'e', 100], ['c', 'e', 150], ['b', 'c', 50], ['pay', 'c', 150]]);
  assert.deepEqual(plain(P.assignSources({ freeById: {}, lines: [{ toId: 'e', cents: 5 }] }).map(l => [l.fromId, l.cents])), [['', 5]]);
  assert.deepEqual(plain(P.assignSources({ preferredId: 'e', freeById: { e: 99, x: 10 }, lines: [{ toId: 'e', cents: 5 }] }).map(l => l.fromId)), ['x']);
});

test('app.js：本期分配用現有閒錢補（扣掉還沒轉的），首頁結論仍看收入結構，分配表列理想 (2026-12-11)', () => {
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  assert.ok(/moneyMap\.totals\.freeCents - pendingCents/.test(src), '閒錢沒扣掉本期還沒轉出的錢，會重複計算');
  assert.ok(/const allocation = Planning\.topUpAllocation\(baseAllocation, spareCents\)/.test(src), '本期分配沒有用閒錢補');
  assert.ok(/homeVerdict\(\{ allocation: savingsHealth\.baseAllocation/.test(src), '首頁結論應看只算收入的結構');
  assert.ok(/allocation-ideal/.test(src) && /理想 \$\{Money\.formatTWD\(r\.requestedCents\)\}/.test(src), '分配表沒列理想額');
});

test('floating detail rows are editable in place (2026-12-11)', () => {
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  // edit writes back to the same entry object (same id), never delete + re-add
  assert.match(src, /if \(editing\) \{\s*Object\.assign\(editing, \{/);
  assert.match(src, /text: '編輯', onclick: \(\) => startFloatingEdit\(e\.id\)/);
  assert.match(src, /editing \? '儲存修改' : '新增浮動收支'/);
  // an entry deleted while being edited must drop back to add mode
  assert.match(src, /if \(!editing\) editingFloatingId = null;/);
});

// 活存利率比較（2026-12-11）
const rateRow = (id, o = {}) => ({ id, name: id, fixedCents: 0, livingCents: 0, goalCents: 0, freeCents: 0, bufferCents: 0, emergencyCents: 0, ...o });
test('depositRateAdvice：閒錢先填高利率的優惠額度，超過上限回到利率次高處', () => {
  const r = JSON.parse(JSON.stringify(api.Planning.depositRateAdvice({
    rows: [rateRow('A', { fixedCents: 1000000, freeCents: 20000000 }), rateRow('B'), rateRow('C', { freeCents: 5000000 })],
    rates: { A: { ratePct: 0.5 }, B: { ratePct: 1.5, capCents: 10000000, abovePct: 0.5 } }
  })));
  assert.deepEqual(r.moves, [{ fromId: 'A', fromName: 'A', toId: 'B', toName: 'B', amountCents: 10000000 }]);
  assert.equal(r.nowCents, 105000);
  assert.equal(r.bestCents, 205000);
  assert.equal(r.gainCents, 100000);
  assert.equal(r.show, true);
  assert.equal(r.reserveMovedCents, 0);
  assert.ok(!r.accounts.some(a => a.id === 'C'), '沒填利率的帳戶不參與');
});
test('depositRateAdvice：同利率不搬、固定支出占滿優惠額度時不硬塞、利差太小不顯示', () => {
  const tie = api.Planning.depositRateAdvice({
    rows: [rateRow('A', { freeCents: 5000000 }), rateRow('B', { freeCents: 20000000 })],
    rates: { A: { ratePct: 1, capCents: 10000000, abovePct: 0.2 }, B: { ratePct: 1 } }
  });
  assert.equal(tie.moves.length, 0);
  assert.equal(tie.show, false);
  const full = api.Planning.depositRateAdvice({
    rows: [rateRow('A', { fixedCents: 2000000 }), rateRow('B', { freeCents: 5000000 })],
    rates: { A: { ratePct: 2, capCents: 1000000, abovePct: 0.1 }, B: { ratePct: 1 } }
  });
  assert.equal(full.moves.length, 0);
  const tiny = api.Planning.depositRateAdvice({
    rows: [rateRow('A', { freeCents: 100000 }), rateRow('B')],
    rates: { A: { ratePct: 1 }, B: { ratePct: 2 } }
  });
  assert.equal(tiny.moves.length, 1);
  assert.equal(tiny.show, false, '一年多賺 10 元不值得提醒');
});
test('depositRateAdvice：搬到緊急預備金時另外列出金額', () => {
  const r = api.Planning.depositRateAdvice({
    rows: [rateRow('A', { emergencyCents: 3000000, freeCents: 1000000 }), rateRow('B')],
    rates: { A: { ratePct: 0.1 }, B: { ratePct: 2 } }
  });
  assert.equal(r.moves[0].amountCents, 4000000);
  assert.equal(r.reserveMovedCents, 3000000);
  assert.equal(r.gainCents, 76000);
  assert.equal(r.show, true);
});
test('活存利率：驗證擋超出範圍，沒填不算錯；首頁接 Planning.depositRateAdvice', () => {
  const config = structuredClone(api.DEFAULT_CONFIG);
  const ws = { config, ledger: structuredClone(api.DEFAULT_LEDGER), scenarios: structuredClone(api.DEFAULT_SCENARIOS) };
  assert.ok(!api.Validation.validateWorkspace(ws).errors.some(e => /rate/.test(e.path)));
  config.accountProfiles[0].ratePct = 25;
  config.accountProfiles[0].rateCapCents = -1;
  const paths = api.Validation.validateWorkspace(ws).errors.map(e => e.path);
  assert.ok(paths.includes('config.accountProfiles[0].ratePct'));
  assert.ok(paths.includes('config.accountProfiles[0].rateCapCents'));
  const src = fs.readFileSync(path.join(root, 'shared', 'app.js'), 'utf8');
  assert.ok(/depositAdvice: Planning\.depositRateAdvice\(\{ rows: moneyMap\.rows/.test(src));
  assert.ok(/rateAdviceView\(savingsHealth\.depositAdvice\)/.test(src));
});

test('不規則提撥：滿 3 個月才算；年化均攤、排除收入／預估；目標＝任意 90 天最大支出', () => {
  const P = api.Planning;
  const e = (date, cents, extra = {}) => ({ date, type: 'expense', floating: true, nature: 'medical', amountCents: cents, ...extra });
  const today = '2026-12-12';
  // 只有 2 個月紀錄 → 未就緒、不給數字
  const early = P.irregularProvision({ entries: [e('2026-10-20', 100000)], today });
  assert.deepEqual([early.ready, early.monthlyCents, early.targetCents], [false, 0, 0]);
  // 滿 6 個月：總額 600000 / 6 個月 × 12 = 年化 1200000 → 月 100000
  const entries = [
    e('2026-06-12', 100000), e('2026-07-01', 200000), e('2026-11-30', 300000),
    e('2026-09-01', 999999, { type: 'income' }),
    e('2026-10-01', 999999, { status: 'projected' }),
    e('2026-06-12', 500, { floating: false })
  ];
  const r = P.irregularProvision({ entries, today });
  assert.equal(r.ready, true);
  assert.equal(r.months, 6);
  assert.equal(r.monthlyCents, 100000);
  assert.ok(Number.isInteger(r.monthlyCents) && Number.isInteger(r.targetCents));
  // 7/1 的 200000 與 6/12 的 100000 相距 19 天、同一窗 → 目標至少 300000；11/30 另一窗 300000
  assert.equal(r.targetCents, 300000);
  // 「一次性」勾選已移除：舊帳目殘留的旗標不再有作用（畫面看不到也改不了的旗標不得影響數字）
  assert.deepEqual(plain(P.irregularProvision({ entries: entries.map(x => ({ ...x, oneOff: true })), today })), plain(r));
});

test('堡壘檢查：cashRunway 見底月、survival 月數、stressTest 失業＋醫療衝擊', () => {
  const { Planning, PLANNING_RULES } = api;
  const run = Planning.cashRunway({ startCents: 10000, months: [{ inCents: 0, outCents: 6000 }, { inCents: 0, outCents: 6000 }, { inCents: 5000, outCents: 0 }] });
  assert.equal(JSON.stringify(run.balances), '[4000,-2000,3000]');
  assert.equal(run.depletedAt, 2);
  assert.equal(run.minCents, -2000);
  // 剛好歸零不算見底
  assert.equal(Planning.cashRunway({ startCents: 100, months: [{ inCents: 0, outCents: 100 }] }).depletedAt, null);
  const s = Planning.survival({ moneyMapTotals: { emergencyCents: 300000, bufferCents: 100000, goalCents: 50000, freeCents: 150000, lockedCents: 999999 }, baseMonthlyCents: 100000 });
  assert.equal(s.reserveMonths, 4);
  assert.equal(s.allMonths, 6); // locked（投資等）不算
  assert.equal(Planning.survival({ moneyMapTotals: {}, baseMonthlyCents: 0 }).allMonths, null);
  assert.deepEqual([...PLANNING_RULES.stressCases.jobLoss.months], [0, 3, 6]);
  // 起始 600000、月支出 100000、收入 150000；失業後收入 ×0.8＝120000
  const noShock = Planning.stressTest({ baseCents: 100000, incomeCents: 150000, startCents: 600000 });
  assert.equal(JSON.stringify(noShock.map(r => r.survived)), '[true,true,true]');
  assert.equal(noShock[2].minCents, 0); // 失業 6 個月剛好花光，不算見底
  const shock = Planning.stressTest({ baseCents: 100000, incomeCents: 150000, startCents: 600000, medicalShockCents: 50000 });
  assert.equal(JSON.stringify(shock.map(r => r.survived)), '[true,true,false]');
  assert.equal(shock[2].depletedAt, 6);
  assert.equal(shock[2].gapCents, 50000);
  // 提撥月額每月都要付
  assert.equal(Planning.stressTest({ baseCents: 100000, provisionMonthlyCents: 10000, incomeCents: 150000, startCents: 600000, cases: [6] })[0].depletedAt, 6);
});

test('負債與收入結構：debtLoad 負債比、信用債務倍數；incomeMix 最大來源與浮動占比', () => {
  const { Planning } = api;
  const flows = [
    { type: 'expense', active: true, monthlyCents: 800000, source: 'scenario:mortgage' },
    { type: 'expense', active: true, monthlyCents: 200000, debt: true },
    { type: 'expense', active: true, monthlyCents: 500000 },
    { type: 'expense', active: false, monthlyCents: 900000, debt: true }
  ];
  const d = Planning.debtLoad({ flows, incomeCents: 5000000, creditDebtCents: 10000000, extraPaymentsCents: [500000] });
  assert.equal(d.paymentCents, 1000000);
  assert.equal(d.dti, 0.2);
  assert.equal(d.creditMultiple, 2);
  assert.equal(d.overLimit, false);
  assert.equal(JSON.stringify(d.stressed), JSON.stringify([{ extraCents: 500000, dti: 0.3 }]));
  const zero = Planning.debtLoad({ flows, incomeCents: 0 });
  assert.equal(zero.dti, null);
  assert.equal(zero.creditMultiple, null);
  const m = Planning.incomeMix({ fixedIncomes: [{ label: '薪資', monthlyCents: 3000000 }, { label: '兼職', monthlyCents: 1000000 }], floating12Cents: 12000000 });
  assert.equal(m.topLabel, '薪資');
  assert.equal(Math.round(m.topShare * 100), 60);
  assert.equal(Math.round(m.floatingShare * 100), 20);
  const none = Planning.incomeMix({ fixedIncomes: [], floating12Cents: 0 });
  assert.equal(none.topShare, null);
  assert.equal(none.floatingShare, null);
});

test('口徑一致：固定收入不再算成浮動；提撥含今天、不含去年同一天', () => {
  const { Planning } = api;
  const items = [{ id: 's', type: 'income', name: '薪資', netCents: 3000000, amountCents: 3000000, day: 5, accountId: 'a', active: true }];
  const income = (id, date, cents, extra = {}) => ({ id, date, type: 'income', account: 'a', currency: 'TWD', rateToTWD: 1, amountCents: cents, status: 'realized', ...extra });
  const entries = [income('pay', '2026-03-05', 3000000), income('gift', '2026-03-06', 500000, { floating: true, nature: '禮金' }), income('future', '2027-01-01', 900000)];
  assert.equal(Planning.nonFixedIncomeCents({ entries, items, from: '2026-01-01', to: '2026-12-15' }), 500000);
  const spend = (date, cents) => ({ date, type: 'expense', floating: true, nature: '旅遊', currency: 'TWD', rateToTWD: 1, amountCents: -cents, status: 'realized' });
  const p = Planning.irregularProvision({ entries: [spend('2025-12-14', 700000), spend('2026-03-01', 100000), spend('2026-12-14', 200000)], today: '2026-12-14' });
  assert.equal(p.rows[0].totalCents, 300000);
});

test('超額與補回工時：surplusOf 只在每個用途都滿額時回未分配；makeupHours 缺口÷時薪進位', () => {
  const { Planning } = api;
  const full = { rows: [{ shortfallCents: 0 }, { shortfallCents: 0 }], unallocatedCents: 500000 };
  const short = { rows: [{ shortfallCents: 0 }, { shortfallCents: 100 }], unallocatedCents: 500000 };
  assert.equal(Planning.surplusOf(full), 500000);
  assert.equal(Planning.surplusOf(short), 0);
  assert.equal(Planning.surplusOf({ rows: [], unallocatedCents: -5 }), 0);
  assert.equal(Planning.makeupHours({ gapCents: 100000, hourlyNetCents: 30000 }), 3.4);
  assert.equal(Planning.makeupHours({ gapCents: 0, hourlyNetCents: 30000 }), 0);
  assert.equal(Planning.makeupHours({ gapCents: 100000, hourlyNetCents: 0 }), null);
});

test('assessMonthlySavings: planned savings rate never exceeds 100% when wanted saving is above income', () => {
  const { Planning } = api;
  const r = Planning.assessMonthlySavings({ incomeCents: 3000000, fixedExpenseCents: 1000000, fixedSavingCents: 0, actualIncomeCents: 3000000, actualExpenseCents: 2000000, daysInMonth: 30, recommendedSavingCents: 5000000 });
  assert.equal(r.plannedSavingsRate, 1);
  assert.equal(r.recommendedSavingCents, 5000000);
});

test('savingsRateOf: never above 100%, never below 0, null without income', () => {
  const { Planning } = api;
  assert.equal(Planning.savingsRateOf(5000000, 3000000), 1);
  assert.equal(Planning.savingsRateOf(600000, 3000000), 0.2);
  assert.equal(Planning.savingsRateOf(-100, 3000000), 0);
  assert.equal(Planning.savingsRateOf(100, 0), null);
});

test('allocateMonthly: when income runs short, goals are funded before the buffer saving', () => {
  const { Planning } = api;
  const r = Planning.allocateMonthly({ incomeCents: 1000000, livingCents: 500000, fixedExpenseCents: 300000, emergencyMonthlyCents: 0, savingCents: 500000, livingAccountId: 'living', fixedExpenseAccountId: 'fixed', emergencyAccountId: 'emergency', savingsAccountId: 'saving', goals: [{ key: 'trip', label: '旅行', gapCents: 1800000, months: 12, accountId: 'trip' }] });
  const by = (id) => r.rows.find(x => x.accountId === id).allocatedCents;
  assert.equal(by('trip'), 150000);
  assert.equal(by('saving'), 50000);
});

test('savingsBasis: conservative median of recent cycles, planned values when history is short', () => {
  const { Planning } = api;
  const rep = (i, e) => ({ incomeCents: i, expenseCents: e, savedCents: i - e });
  const none = Planning.savingsBasis({ reports: [], fixedCents: 20, plannedIncomeCents: 90, plannedLivingCents: 30 });
  assert.equal(none.ready, false); assert.equal(none.incomeCents, 90); assert.equal(none.livingCents, 30);
  const one = Planning.savingsBasis({ reports: [rep(100, 50)], fixedCents: 20, plannedIncomeCents: 90, plannedLivingCents: 30 });
  assert.equal(one.ready, true); assert.equal(one.incomeCents, 100); assert.equal(one.livingCents, 30);
  const noSpend = Planning.savingsBasis({ reports: [rep(100, 0)], fixedCents: 20, plannedIncomeCents: 90, plannedLivingCents: 30 });
  assert.equal(noSpend.ready, false); assert.equal(noSpend.incomeReal, true); assert.equal(noSpend.incomeCents, 100); assert.equal(noSpend.livingCents, 30);
  const noIncome = Planning.savingsBasis({ reports: [rep(0, 50)], fixedCents: 20, plannedIncomeCents: 90, plannedLivingCents: 30 });
  assert.equal(noIncome.incomeReal, false); assert.equal(noIncome.incomeCents, 90); assert.equal(noIncome.livingCents, 30);
  const b = Planning.savingsBasis({ reports: [rep(100, 60), rep(100, 70), rep(400, 200)], fixedCents: 20, plannedIncomeCents: 999, plannedLivingCents: 999 });
  assert.equal(b.ready, true); assert.equal(b.incomeCents, 100); assert.equal(b.livingCents, 50);
  assert.equal(Planning.savingsBasis({ reports: [rep(100, 5), rep(100, 5)], fixedCents: 20, plannedIncomeCents: 1, plannedLivingCents: 1 }).livingCents, 0);
});

test('realisticSaving: wanted saving is cut to what income minus fixed and living can fund', () => {
  const { Planning } = api;
  const r = Planning.realisticSaving({ wantedCents: 1940200, incomeCents: 1647000, fixedCents: 500000, livingCents: 600000 });
  assert.equal(r.fundableCents, 547000); assert.equal(r.fundedCents, 547000); assert.equal(r.gapCents, 1393200);
  assert.ok(Math.abs(r.rate - 547000 / 1647000) < 1e-9);
  const ok = Planning.realisticSaving({ wantedCents: 100000, incomeCents: 1000000, fixedCents: 300000, livingCents: 300000 });
  assert.equal(ok.gapCents, 0); assert.equal(ok.rate, 0.1);
  assert.equal(Planning.realisticSaving({ wantedCents: 5, incomeCents: 100, fixedCents: 90, livingCents: 90 }).fundedCents, 0);
  assert.equal(Planning.realisticSaving({ wantedCents: 5, incomeCents: 0, fixedCents: 0, livingCents: 0 }).rate, null);
});

test('backtestSavings: each cycle is compared with a forecast from earlier cycles only', () => {
  const { Planning } = api;
  const rep = (i, e) => ({ incomeCents: i, expenseCents: e, savedCents: i - e });
  const r = Planning.backtestSavings({ reports: [rep(100, 50), rep(100, 60), rep(100, 60)] });
  assert.equal(r.tested, 1); assert.equal(r.hits, 1); assert.equal(r.avgErrorCents, 10);
  const miss = Planning.backtestSavings({ reports: [rep(100, 90), rep(100, 60), rep(100, 60)] });
  assert.equal(miss.hits, 0); assert.equal(miss.avgErrorCents, -30);
  assert.equal(Planning.backtestSavings({ reports: [rep(1, 1)] }).tested, 0);
});

test('生活費建議的「付得起」收入走實收優先的 livingIncomeCents，不直接讀計畫收入', () => {
  const src = fs.readFileSync(new URL('../shared/app.js', import.meta.url), 'utf8');
  assert.match(src, /incomeCents: livingIncomeCents\(health\)/);
  assert.doesNotMatch(src, /livingGuide\(\{[^\n]*incomeCents: health\.incomeCents/);
  assert.match(src, /health\.savingsBasis\?\.incomeCents \?\? health\.incomeCents/);
});

test('核對月收支：手記收入算進收入與支出，收入−支出＋轉帳淨額＝帳戶變動', () => {
  const snaps = [
    { id: 'a', date: '2026-12-01', balances: { main: 1000000 } },
    { id: 'b', date: '2026-12-13', balances: { main: 1200000 } },
    { id: 'c', date: '2026-12-14', balances: { main: 1150000 } }
  ];
  const entries = [{ id: 'e', date: '2026-12-10', type: 'income', account: 'main', amountCents: 500000, currency: 'TWD', status: 'realized' }];
  const list = Snap.periods(snaps, [], entries);
  const early = list[1].total;
  assert.equal(early.incomeCents, 500000);
  assert.equal(early.spentCents, 300000);
  assert.equal(early.incomeCents - early.spentCents + early.transferCents, early.changeCents);
  const m = Snap.monthSummary(list, '2026-12');
  assert.deepEqual([m.incomeCents, m.spentCents, m.netCents, m.from, m.to], [500000, 350000, 150000, '2026-12-01', '2026-12-14']);
  assert.equal(Snap.monthSummary(list, '2026-11'), null);
});

test('核對恆等式：支出＝固定＋浮動＋生活、餘額變化＝收入－支出＋轉帳，全部用同一個帳戶範圍', () => {
  const row = (id, type, cents, extra = {}) => ({ id, date: '2026-10-12', type, account: 'main', currency: 'TWD', rateToTWD: 1, amountCents: cents, status: 'realized', ...extra });
  const flows = [{ id: 'rent', type: 'expense', accountId: 'main', grossCents: 800000, dayOfMonth: 5 }, { id: 'ins', type: 'expense', accountId: 'inv', grossCents: 100000, dayOfMonth: 6 }];
  const snaps = [{ id: 'a', date: '2026-10-01', balances: { main: 3000000, inv: 5000000 } }, { id: 'b', date: '2026-10-31', balances: { main: 2500000, inv: 5900000 } }];
  const entries = [row('s', 'income', 1000000), row('f', 'expense', -200000, { floating: true }), row('n', 'expense', -30000, { floating: true, account: null }),
    row('t', 'transfer', 300000, { account: 'main', fromAccount: 'main', toAccount: 'inv', floating: true })];
  for (const scope of [new Set(['main']), new Set(['inv']), new Set(['main', 'inv']), null]) {
    const { total: t, accounts } = Snap.periods(snaps, flows, entries, scope)[0];
    assert.equal(t.spentCents, t.fixedOutCents + t.floatingOutCents + t.livingCents, '支出＝固定＋浮動＋生活');
    assert.equal(t.changeCents, t.incomeCents - t.spentCents + t.transferCents, '餘額變化＝收入－支出＋轉帳');
    const inScope = accounts.filter(x => !scope || scope.has(x.id));
    for (const key of ['startCents', 'endCents', 'changeCents', 'transferCents']) assert.equal(t[key], inScope.reduce((s, x) => s + x[key], 0), key);
  }
  const main = Snap.periods(snaps, flows, entries, new Set(['main']))[0].total;
  // 期初 30,000＋收入 10,000－轉出 3,000－期末 25,000＝支出 12,000；不計入帳戶的增值與扣款不混進來
  assert.deepEqual([main.spentCents, main.fixedOutCents, main.floatingOutCents, main.livingCents, main.transferCents], [1200000, 800000, 230000, 170000, -300000]);
  assert.ok(main.issues.some(i => i.code === 'fixedOutOfScope' && i.accountId === 'inv' && i.cents === -100000), '不計入帳戶的固定支出要說明');
  // 還沒寫進帳本的推算互轉，逐帳戶與合計一致
  const moved = [{ id: 'a', date: '2026-10-01', balances: { main: 1000000, sav: 0 } }, { id: 'b', date: '2026-10-31', balances: { main: 800000, sav: 200000 } }];
  const q = Snap.periods(moved, [], [], new Set(['main']))[0];
  assert.deepEqual([q.total.spentCents, q.total.transferCents, q.total.livingCents], [0, -200000, 0]);
  assert.deepEqual(plain(q.accounts.map(x => x.spentCents)), [0, 0]);
});

test('核對頁支出一律顯示 spentCents，並提供月收支', () => {
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  assert.ok(/Snapshots\.monthSummary\(/.test(src), '要有月收支');
  assert.ok(!/outflowText\([^)]*\.outflowCents\)/.test(src), '畫面支出不可用不含手記收入的 outflowCents');
});

test('帳本收支加總只有一套：不漏沒指定帳戶的收入，預計與轉帳不算', () => {
  const row = (id, type, cents, extra = {}) => ({ id, date: '2026-12-10', type, account: 'main', currency: 'TWD', rateToTWD: 1, amountCents: cents, status: 'realized', ...extra });
  const entries = [row('i', 'income', 500000), row('e', 'expense', -200000, { feeCents: 1500 }), row('n', 'income', 70000, { account: null }),
    row('p', 'income', 999, { status: 'projected' }), row('t', 'transfer', 1000, { account: null, fromAccount: 'main', toAccount: 'sav' })];
  assert.deepEqual(plain(api.Money.sumLedger(entries)), { incomeCents: 570000, expenseCents: 201500, netCents: 368500 });
  const snaps = [{ id: 'a', date: '2026-12-01', balances: { main: 1000000 } }, { id: 'b', date: '2026-12-14', balances: { main: 1070000 } }];
  const { total } = Snap.periods(snaps, [], [row('n', 'income', 70000, { account: null })])[0];
  assert.equal(total.incomeCents, 70000);
  assert.equal(total.spentCents, 0);
  assert.equal(total.livingCents, 0);
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8') + fs.readFileSync(path.join(root, 'shared/planning.js'), 'utf8');
  assert.ok(!/groupSum|byAccount = Object\.fromEntries/.test(src), '加總只走 ledgerTotals，帳戶不得用名稱當鍵');
});

test('固定收支實際金額：平均與中位數換回每月金額，算出來的金額不回修', () => {
  const P = api.Planning, M = api.Money;
  const items = M.calcRecurringMonthly([
    { id: 'net', type: 'expense', accountId: 'main', amountCents: 60000, dayOfMonth: 5, payCycleMonths: 2, payStartMonth: 1, feeCents: 1500 },
    { id: 'loan', type: 'expense', accountId: 'main', amountCents: 500000, dayOfMonth: 5, systemManaged: 'mortgage' },
    { id: 'pay', type: 'income', accountId: 'main', amountCents: 3000000, dayOfMonth: 5 },
  ]).items;
  const real = (flow, ym, cents, extra = {}) => ({ id: `recurring-${flow}-${ym}`, recurringFlowId: flow, date: `${ym}-20`, type: flow === 'pay' ? 'income' : 'expense', currency: 'TWD', rateToTWD: 1, amountCents: flow === 'pay' ? cents : -cents, status: 'realized', ...extra });
  const entries = [
    real('net', '2026-07', 121500), real('net', '2026-09', 131500),
    // 1 月才付 11 月那期：期別看 id，不看付款日
    real('net', '2026-11', 201500, { date: '2027-01-03' }),
    real('net', '2027-01', 999900, { status: 'projected' }),
    real('loan', '2026-11', 510000), real('pay', '2026-11', 3100000),
  ];
  const rows = Object.fromEntries(P.recurringActuals({ entries, items }).map(r => [r.item.id, r]));
  assert.equal(rows.net.count, 3);
  assert.equal(rows.net.latest.ym, '2026-11');
  assert.equal(rows.net.avgCents, 151500);
  assert.equal(rows.net.medianCents, 131500);
  assert.equal(rows.net.currentCents, 121500);
  // (151500 − 手續費 1500) ÷ 2 個月＝75000；中位數 (131500 − 1500) ÷ 2＝65000
  assert.equal(rows.net.avgAmountCents, 75000);
  assert.equal(rows.net.medianAmountCents, 65000);
  assert.equal(rows.pay.avgAmountCents, 3100000);
  assert.equal(rows.loan.avgAmountCents, null);
  assert.equal(P.recurringActuals({ entries: [], items }).length, 0);
  assert.equal(P.recurringActuals({ entries, items, limit: 1 }).find(r => r.item.id === 'net').avgCents, 201500);
});
test('app.js 接線：浮動收支可選固定項目期別，實際金額可回修固定項目', () => {
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  assert.ok(/固定項目期別/.test(src) && /periodInput\.addEventListener\('change'/.test(src), '期別欄位沒有接線');
  assert.ok(/Planning\.recurringActuals/.test(src) && /flow\.amountCents = cents/.test(src), '實際金額沒有回修接線');
});

test('每月金額與每次實付只有一套換算，排程與回修互為反向', () => {
  const M = api.Money;
  for (const payCycleMonths of [1, 2, 3, 6]) {
    const flow = { type: 'expense', amountCents: 60000, feeCents: 1500, payCycleMonths, payStartMonth: '2026-01' };
    assert.equal(M.flowPerPaymentCents(flow), 60000 * payCycleMonths + 1500);
    assert.equal(M.flowDueInMonth(flow, '2026-01'), M.flowPerPaymentCents(flow));
    assert.equal(M.flowMonthlyFromPaymentCents(flow, M.flowPerPaymentCents(flow)), 60000);
    assert.equal(M.flowMonthlyFromPaymentCents(flow, 1500), null);
  }
  const src = ['shared/planning.js', 'shared/app.js'].map(f => fs.readFileSync(path.join(root, f), 'utf8')).join('');
  assert.ok(!/monthly \* cycle|amountCents \|\| 0\) \* cycle|amounts\.reduce|incomes\.reduce/.test(src), '換算或平均又另寫了一份');
});

// 核對表單的兩個資料遺失（2026-12-14）：原始紀錄不得被重存或改日期覆蓋
const snapHistory = () => ([
  { id: 's1', date: '2026-01-01', balances: { a: 100000 }, note: '一月' },
  { id: 's2', date: '2026-02-01', balances: { a: 90000, b: 50000 }, openings: { b: 30000 }, note: '二月' },
  { id: 's3', date: '2026-03-01', balances: { a: 70000, b: 60000 }, note: '三月' }
]);
const formOf = (state, ids) => ({
  date: state.existing?.date,
  balances: Object.fromEntries(ids.map((id) => [id, state.balances[id]])),
  openings: Object.fromEntries(ids.filter(state.opens).map((id) => [id, state.openings[id]])),
  note: state.note
});

test('同一天重存：原本填的期初保留，沒改任何欄位就沒有變更', () => {
  const list = snapHistory();
  const state = Snap.formState(list, '2026-02-01');
  assert.equal(state.opens('b'), true);
  const { next, changes } = Snap.buildRecord(state.existing, formOf(state, ['a', 'b']), () => 'new');
  assert.deepEqual(plain(next), list[1]);
  assert.equal(changes.length, 0);
});

test('選舊日期帶入那一筆的餘額與備註，不是最新的；改了才列出覆蓋差異', () => {
  const state = Snap.formState(snapHistory(), '2026-01-01');
  assert.equal(state.existing.id, 's1');
  assert.deepEqual(plain(state.balances), { a: 100000 });
  assert.equal(state.note, '一月');
  const { changes } = Snap.buildRecord(state.existing, { ...formOf(state, ['a', 'b']), balances: { a: 80000, b: undefined } }, () => 'new');
  assert.deepEqual(plain(changes), [{ field: 'balances', id: 'a', from: 100000, to: 80000 }]);
});

test('沒有紀錄的日期只沿用它之前的餘額；表單沒有的帳戶與欄位照舊保留', () => {
  const list = snapHistory();
  const between = Snap.formState(list, '2026-02-15');
  assert.equal(between.existing, undefined);
  assert.deepEqual(plain(between.balances), { a: 90000, b: 50000 });
  assert.equal(between.note, '');
  assert.deepEqual(plain(Snap.formState(list, '2025-12-01').balances), {});
  // 帳戶 b 已從設定移除（表單上沒有欄位）：覆蓋時它的餘額與期初不能消失
  const old = Snap.formState(list, '2026-02-01').existing;
  const { next } = Snap.buildRecord(old, { date: old.date, balances: { a: 1 }, openings: {}, note: '' }, () => 'new');
  assert.equal(next.balances.b, 50000);
  assert.equal(next.openings.b, 30000);
});

test('核對表單只經 Snapshots.formState／buildRecord 讀寫紀錄', () => {
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  assert.match(src, /Snapshots\.formState\(ledger\.snapshots, dateInput\.value\)/);
  assert.match(src, /Snapshots\.buildRecord\(/);
  assert.ok(!/const next = \{ id: same\?\.id/.test(src), '紀錄不得在畫面層自己組');
});

test('核對：固定收支實際入帳沒選帳戶，仍用實際金額（含同一固定項目的額外收入）', () => {
  const snaps = [
    { id: 'a', date: '2026-01-01', balances: { main: 1000000 } },
    { id: 'b', date: '2026-02-01', balances: { main: 1000000 } }
  ];
  const flows = [{ id: 'pay', type: 'income', netCents: 3000000, dayOfMonth: 5 }, { id: 'rent', type: 'expense', grossCents: 800000, dayOfMonth: 5 }];
  const real = (id, flow, type, cents) => ({ id, recurringFlowId: flow, date: '2026-01-07', type, account: '', currency: 'TWD', rateToTWD: 1, amountCents: cents, status: 'realized' });
  const [p] = Snap.periods(snaps, flows, [
    real('recurring-pay-2026-01', 'pay', 'income', 3500000),
    real('recurring-pay-extra1-2026-01', 'pay', 'income', 200000),
    real('recurring-rent-2026-01', 'rent', 'expense', -900000)
  ]);
  assert.equal(p.total.fixedOutCents, 900000);
  assert.equal(p.total.issues.find(i => i.code === 'unassignedIncome').cents, 3700000);
});

test('核對：固定收支實際入帳缺匯率，期間提示缺匯率而不是靜默改用排程金額', () => {
  const snaps = [
    { id: 'a', date: '2026-01-01', balances: { main: 1000000 } },
    { id: 'b', date: '2026-02-01', balances: { main: 200000 } }
  ];
  const flows = [{ id: 'rent', type: 'expense', grossCents: 800000, dayOfMonth: 5, accountId: 'main' }];
  const [p] = Snap.periods(snaps, flows, [{ id: 'recurring-rent-2026-01', recurringFlowId: 'rent', date: '2026-01-05', type: 'expense', account: 'main', currency: 'USD', amountCents: -30000, status: 'realized' }]);
  assert.equal(p.total.issues.find(i => i.code === 'noRate')?.count, 1);
});

test('對帳差額：沒指定帳戶的固定支出、手記收支，與推算出的轉帳，都不再報成少記', () => {
  const snaps = [{ id: 'a', date: '2026-01-01', balances: { x: 1000000, y: 0 } }, { id: 'b', date: '2026-02-01', balances: { x: 900000, y: 0 } }];
  const rent = [{ type: 'expense', grossCents: 100000, dayOfMonth: 5 }];
  assert.equal(Snap.periods(snaps, rent, [])[0].total.unrecordedCents, 0, '沒指定帳戶的固定支出');
  const manual = (type, cents) => ({ id: type, date: '2026-01-10', type, amountCents: cents, currency: 'TWD', rateToTWD: 1, status: 'posted' });
  assert.equal(Snap.periods(snaps, [], [manual('expense', -130000), manual('income', 30000)])[0].total.unrecordedCents, 0, '沒指定帳戶的手記收支');
  const moved = [snaps[0], { ...snaps[1], balances: { x: 900000, y: 100000 } }];
  const p = Snap.periods(moved, [], [], new Set(['x']));
  assert.equal(p[0].total.unrecordedCents, 0, '轉到不計入帳戶的推算轉帳');
  assert.equal(Snap.rollingAverage(p, null).unrecordedCents, 0);
});

test('對帳差額：一邊少記、一邊多出分開列，不互相抵銷', () => {
  const snaps = [{ id: 'a', date: '2026-01-01', balances: { x: 1000000, y: 0, z: 0 } }, { id: 'b', date: '2026-02-01', balances: { x: 700000, y: 100000, z: 0 } }];
  const [p] = Snap.periods(snaps, [], []);
  assert.equal(p.total.unrecordedCents, p.total.shortCents + p.total.overCents);
  const paired = { ...p.total, shortCents: -50000, overCents: 30000 };
  assert.equal(Snap.gapText(paired, String), '支出少記 50000・收入少記 30000');
  assert.equal(Snap.gapText({ shortCents: 0, overCents: 0 }, String), '');
  const manual = { id: 'm', date: '2026-01-10', type: 'expense', account: 'z', amountCents: -40000, currency: 'TWD', rateToTWD: 1, status: 'posted' };
  const [q] = Snap.periods([snaps[0], { ...snaps[1], balances: { x: 950000, y: 0, z: 0 } }], [], [manual]);
  assert.deepEqual([q.total.shortCents, q.total.overCents], [-10000, 0], '多出的 40,000 是轉入，由 x 轉出補上，剩 10,000 才是少記');
});

test('固定儲蓄：確認時改過的轉帳金額要採用，不用排程金額', () => {
  const flows = [{ id: 's', type: 'saving', grossCents: 500000, dayOfMonth: 5, fromAccountId: 'x', accountId: 'y' }];
  const snaps = [{ id: 'a', date: '2026-01-01', balances: { x: 1000000, y: 0 } }, { id: 'b', date: '2026-02-01', balances: { x: 700000, y: 300000 } }];
  const actual = { id: 'recurring-s-2026-01', recurringFlowId: 's', date: '2026-01-05', type: 'transfer', account: 'x', fromAccount: 'x', toAccount: 'y', currency: 'TWD', rateToTWD: 1, amountCents: 300000, status: 'realized' };
  const [p] = Snap.periods(snaps, flows, [actual]);
  assert.equal(p.total.unrecordedCents, 0);
  assert.deepEqual(plain(p.accounts.map(a => a.spentCents)), [0, 0]);
});

test('月總收支列出轉帳：餘額變動＝收入－支出＋轉帳', () => {
  const snaps = [{ id: 'a', date: '2026-01-01', balances: { x: 1000000, y: 0 } }, { id: 'b', date: '2026-02-01', balances: { x: 600000, y: 300000 } }];
  const list = Snap.periods(snaps, [], [], new Set(['x']));
  const m = Snap.monthSummary(list, '2026-02');
  assert.equal(list[0].total.changeCents, m.incomeCents - m.spentCents + m.transferCents);
  assert.equal(m.transferCents, list[0].total.transferCents);
});

test('總資產：沿用上次餘額的帳戶要標出來', () => {
  const series = Snap.assetSeries([{ id: 'a', date: '2026-01-01', balances: { x: 100, y: 200 } }, { id: 'b', date: '2026-02-01', balances: { x: 300 } }]);
  assert.deepEqual(plain(series.map(s => [s.id, s.totalCents, s.carried])), [['a', 300, []], ['b', 500, ['y']]]);
});

test('成本情境：同時有貸款與已存金額時，差額＝貸後金額－已存；達成提示讀情境摘要', () => {
  const c = structuredClone(api.DEFAULT_CONFIG);
  const s = { schemaVersion: 2, scenarioId: 'loan-saved', calcType: 'items', applyInflation: false, loanAmountCents: 700000, currentSavedCents: 100000, items: [{ label: '房價', kind: 'cost', amountCents: 1000000 }] };
  const r = api.Money.calcScenario(s, c);
  assert.equal(r.gap, 200000);
  assert.equal(api.Money.toScenarioSummary(s, r).targetCents, 200000);
  const app = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  assert.match(app, /const targetForHint = result && Money\.toScenarioSummary\(scenario, result\)\.targetCents;/);
});

test('FIRE 算式：資產已足夠的那行有換行，不與下一行黏在一起', () => {
  const c = structuredClone(api.DEFAULT_CONFIG);
  const s = structuredClone(api.SCENARIO_FIRE);
  s.totalSavedCents = 100000000000; s.linkLedger = false;
  assert.match(api.Money.calcScenario(s, c).formulaText, /退休時資產已足夠\n/);
});

test('畫面層不做金額加總與帳戶餘額推算：只呼叫 Planning／Money', () => {
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  const sums = src.split('\n').filter(line => /\.reduce\(/.test(line) && !/levelRank/.test(line));
  assert.deepEqual(sums, [], '加總放 shared/planning.js');
  assert.ok(!/[Cc]ents[^\n=;]*[-+]=/.test(src), '金額累加放 shared/planning.js');
  assert.ok(!/Money\.entryDeltas\(/.test(src), '帳目對餘額的影響只在計算層解讀');
});

test('帳戶餘額：核對值＋核對日之後已入帳的帳目；本期開始餘額把本期轉帳推回去', () => {
  const tx = (date, extra) => ({ date, currency: 'TWD', rateToTWD: 1, status: 'realized', ...extra });
  const profiles = [{ id: 'a', initialBalanceCents: 1000 }, { id: 'b', initialBalanceCents: 50000 }];
  const snapshots = [{ date: '2026-03-10', balances: { a: 90000 } }, { date: '2026-04-30', balances: { a: 1 } }];
  const entries = [
    tx('2026-03-10', { type: 'expense', account: 'a', amountCents: -100 }),
    tx('2026-03-11', { type: 'expense', account: 'a', amountCents: -200 }),
    tx('2026-03-12', { type: 'transfer', fromAccount: 'b', toAccount: 'a', amountCents: 3000 }),
    tx('2026-03-13', { type: 'expense', account: 'a', amountCents: -700, status: 'projected' })
  ];
  const balances = api.Planning.accountBalances({ profiles, entries, snapshots, today: '2026-03-20' });
  assert.deepEqual(plain(balances), { a: 92800, b: 47000 });
  assert.equal(api.Planning.accountBalances({ profiles, entries, snapshots, today: '2026-03-20', includeProjected: true }).a, 92100);
  const cycle = { start: '2026-03-05', today: '2026-03-20', next: '2026-04-05' };
  const at = (accountId, withFlows) => api.Planning.balanceAtCycleStart({ accountId, cycle, balances, entries, snapshots, withFlows });
  assert.equal(at('a', false), 89800);
  assert.equal(at('b', false), 50000);
});

test('試算的貸款與已存金額：負數、非整數分、超過上限都要報錯', () => {
  const base = { schemaVersion: 2, scenarioId: 'amounts', calcType: 'items', items: [] };
  const codes = (extra) => api.Validation.validateScenario({ ...base, ...extra }).errors.map(e => e.code).join();
  assert.equal(codes({ loanAmountCents: 0, currentSavedCents: 0 }), '');
  for (const key of ['loanAmountCents', 'currentSavedCents']) {
    assert.equal(codes({ [key]: -1 }), 'INVALID_AMOUNT', key);
    assert.equal(codes({ [key]: NaN }), 'INVALID_AMOUNT', key);
    assert.equal(codes({ [key]: api.Validation.LIMITS.maxAbsAmountCents + 1 }), 'AMOUNT_TOO_LARGE', key);
  }
});

test('資產增減不把第一次出現帳戶的整筆餘額當成變多', () => {
  const at = (second) => Snap.assetSeries([{ id: '1', date: '2026-01-01', balances: { a: 100000 } }, { id: '2', date: '2026-02-01', ...second }])[1];
  const unknown = at({ balances: { a: 90000, b: 500000 } });
  assert.deepEqual(plain([unknown.totalCents, unknown.changeCents, unknown.added]), [590000, -10000, ['b']]);
  const opened = at({ balances: { a: 90000, b: 500000 }, openings: { b: 480000 } });
  assert.deepEqual(plain([opened.changeCents, opened.added]), [10000, []]);
});

test('生活費建議值：合計不到 14 天不換算', () => {
  const guide = (days) => api.Planning.livingGuide({ periods: [{ days, livingCents: 300000 }], incomeCents: 5000000 });
  assert.equal(guide(13).ready, false);
  assert.equal(guide(14).ready, true);
});

test('電費：抄表間隔太短且有填預估度數時，整月估算用預估度數', () => {
  const monthlyKwh = (currentReadingDate, fallbackMonthlyKwh) => api.Money.calcHousing({ contractStart: '2026-01-01', electricity: { enabled: true, rateCentsPerKwh: 500, lastReadingDate: '2026-03-01', currentReadingDate, lastReading: 0, currentReading: 30, fallbackMonthlyKwh } }).electricity.monthlyKwh;
  assert.equal(Math.round(monthlyKwh('2026-03-03', 120)), 120);
  assert.equal(Math.round(monthlyKwh('2026-03-03', 0)), Math.round(15 * 365 / 12));
  assert.equal(Math.round(monthlyKwh('2026-03-31', 120)), Math.round(365 / 12));
});

test('部分匯入一律經載入驗證（importPart），不直接覆蓋目前資料', () => {
  const app = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  const handler = app.slice(app.indexOf("$('#import-file')"), app.indexOf('const initEnterToCommit'));
  for (const part of ['ledger: data', 'scenarios: data.scenarios', 'wageReverseScenario: data', 'config: data']) assert.ok(handler.includes(`importPart({ ${part} })`), part);
  assert.ok(!/(^|[^.\w])(config|ledger|scenarios|wageReverseScenario) = /m.test(handler));
});

test('帳本表單存檔前套帳本驗證：匯率填負數不會寫進帳本（否則加總當 0、下次載入整份被拒）', () => {
  const entry = { id: 'x', date: '2026-10-01', type: 'expense', amountCents: -1000, currency: 'EUR', rateToTWD: -35 };
  assert.equal(api.Money.entryTWDCents(entry), null);
  assert.deepEqual(Array.from(api.Validation.validateLedger({ entries: [entry] }).errors, e => e.path), ['entries[0].rateToTWD']);
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  const body = src.slice(src.indexOf('const addEntry = () => {'), src.indexOf('const saveEditedEntry'));
  const gate = body.indexOf('Validation.validateLedger({ entries: [entry] })');
  assert.ok(gate > 0, 'addEntry 要先驗證這一筆');
  for (const write of ['ledger.entries =', 'ledger.entries.push(', 'saveEditedEntry(']) assert.ok(body.indexOf(write) > gate, `${write} 要排在驗證之後`);
});
