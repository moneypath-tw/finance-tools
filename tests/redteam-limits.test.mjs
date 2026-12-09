// 紅隊剩餘三項：金額量級與筆數上限、工時反推與未列管設定欄位的載入驗證、微小負數顯示「-0元」。
// Usage: node --test tests/redteam-limits.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = (files, extra = {}) => {
  const ctx = { console, structuredClone, ...extra };
  vm.createContext(ctx);
  for (const rel of files) vm.runInContext(fs.readFileSync(path.join(root, rel), 'utf8'), ctx, { filename: rel });
  return ctx;
};
const core = () => load(['shared/reference-data.js', 'shared/config.js', 'shared/validation.js']);
const entry = (i, amountCents) => ({ id: `e${i}`, type: 'expense', date: '2026-12-01', amountCents, account: 'a' });
const codes = (result) => result.errors.map(e => e.code);

// (4) 金額量級：超過上限的單筆金額多半是多打了零，加總時也可能超出安全整數
test('單筆金額超過上限要拒絕，上限內可通過', () => {
  const V = vm.runInContext('Validation', core());
  const max = V.LIMITS.maxAbsAmountCents;
  assert.ok(V.validateLedger({ entries: [entry(1, max), entry(2, -max)] }).valid);
  assert.ok(codes(V.validateLedger({ entries: [entry(1, max + 1)] })).includes('AMOUNT_TOO_LARGE'));
  assert.ok(codes(V.validateLedger({ entries: [entry(1, -(max + 1))] })).includes('AMOUNT_TOO_LARGE'));
  assert.ok(codes(V.validateLedger({ entries: [{ ...entry(1, 100), feeCents: max + 1 }] })).includes('AMOUNT_TOO_LARGE'));
  const flow = { id: 'f', type: 'expense', amountCents: max + 1, dayOfMonth: 1, accountId: 'a' };
  assert.ok(codes(V.validateRecurringFlows([flow])).includes('AMOUNT_TOO_LARGE'));
  assert.ok(codes(V.validateScenario({ scenarioId: 's', items: [{ label: 'x', amountCents: max + 1 }] })).includes('AMOUNT_TOO_LARGE'));
});

test('筆數上限：最大筆數×最大金額仍在安全整數內；超過筆數要拒絕', () => {
  const V = vm.runInContext('Validation', core());
  const L = V.LIMITS;
  assert.ok(L.maxLedgerEntries * L.maxAbsAmountCents <= Number.MAX_SAFE_INTEGER);
  const entries = Array.from({ length: L.maxLedgerEntries + 1 }, (_, i) => entry(i, 100));
  assert.ok(codes(V.validateLedger({ entries })).includes('TOO_MANY_ENTRIES'));
  assert.ok(!codes(V.validateLedger({ entries: entries.slice(1) })).includes('TOO_MANY_ENTRIES'));
  const flows = Array.from({ length: L.maxRecurringFlows + 1 }, (_, i) => ({ id: `f${i}`, type: 'expense', amountCents: 1, dayOfMonth: 1, accountId: 'a' }));
  assert.ok(codes(V.validateRecurringFlows(flows)).includes('TOO_MANY_ITEMS'));
});

test('匯入檔放進瀏覽器會超過 localStorage 容量時要拒絕，不覆蓋現有資料', async () => {
  const store = { 'finance-tools.workspace.v1': 'x'.repeat(100), other: 'y'.repeat(4_900_000) };
  const fakeStorage = { get length() { return Object.keys(store).length; }, key: (i) => Object.keys(store)[i] ?? null, getItem: (k) => store[k] ?? null };
  const text = JSON.stringify({ schemaVersion: 1, pad: 'z'.repeat(200_000) });
  class FakeReader { readAsText() { this.result = text; this.onload(); } }
  const ctx = load(['shared/io.js'], { FileReader: FakeReader, document: { addEventListener() {} }, window: { addEventListener() {} }, navigator: {}, localStorage: fakeStorage });
  const IO = vm.runInContext('IO', ctx);
  await assert.rejects(IO.importJsonFile({ size: text.length }, { expectedSchemaVersion: 1 }), /瀏覽器.*容量/);
  delete store.other;
  const ok = await IO.importJsonFile({ size: text.length }, { expectedSchemaVersion: 1 });
  assert.equal(ok.schemaVersion, 1);
});

// (5) 載入工作區時工時反推與未列管設定欄位也要驗證；壞欄位換回預設，不讓整份工作區被拒
test('validateWage 擋下換算鏈非物件、未知運算、altChain 壞係數與過大目標金額', () => {
  const ctx = core();
  const V = vm.runInContext('Validation', ctx);
  const base = vm.runInContext('structuredClone(WAGE_REVERSE_SCENARIO)', ctx);
  assert.ok(V.validateWage(base).valid);
  assert.doesNotThrow(() => V.validateWage({ ...base, conversionChain: [null] }));
  assert.ok(!V.validateWage({ ...base, conversionChain: [null] }).valid);
  assert.ok(!V.validateWage({ ...base, conversionChain: [{ factor: 2, op: 'eval' }] }).valid);
  assert.ok(!V.validateWage({ ...base, altChain: [{ factor: 0, op: 'divide' }] }).valid);
  assert.ok(!V.validateWage({ ...base, altChain: 'x' }).valid);
  assert.ok(!V.validateWage({ ...base, targetAmountCents: V.LIMITS.maxAbsAmountCents + 1 }).valid);
});

test('repairWorkspace 把壞掉的工時反推欄位與未列管設定欄位換回預設', () => {
  const ctx = core();
  const V = vm.runInContext('Validation', ctx);
  const defaults = vm.runInContext('DEFAULT_CONFIG', ctx);
  const wageDefault = vm.runInContext('WAGE_REVERSE_SCENARIO', ctx);
  const data = {
    config: { ...structuredClone(defaults), insuranceRates: { ...defaults.insuranceRates, healthInsuranceRate: 'x' }, personalBaseline: { ...defaults.personalBaseline, currentAge: -5, monthlySavingsCapacityCents: Infinity }, categories: 'oops', ui: null },
    scenarios: [{ scenarioId: 's' }],
    wageReverseScenario: { ...structuredClone(wageDefault), baseRateCentsPerHour: -1, conversionChain: [null] }
  };
  const repaired = V.repairWorkspace(data, defaults);
  assert.ok(repaired >= 6, `repaired=${repaired}`);
  assert.equal(data.wageReverseScenario.baseRateCentsPerHour, wageDefault.baseRateCentsPerHour);
  assert.equal(JSON.stringify(data.wageReverseScenario.conversionChain), JSON.stringify(wageDefault.conversionChain));
  assert.equal(data.config.insuranceRates.healthInsuranceRate, defaults.insuranceRates.healthInsuranceRate);
  assert.equal(data.config.personalBaseline.currentAge, defaults.personalBaseline.currentAge);
  assert.equal(data.config.personalBaseline.monthlySavingsCapacityCents, defaults.personalBaseline.monthlySavingsCapacityCents);
  assert.ok(Array.isArray(data.config.categories));
  assert.ok(data.config.ui && typeof data.config.ui === 'object');
  assert.ok(V.validateWage(data.wageReverseScenario).valid);
});

test('restoreWorkspace 會把 wageReverseScenario 交給修復與驗證', () => {
  const src = fs.readFileSync(path.join(root, 'shared/app.js'), 'utf8');
  const body = src.slice(src.indexOf('const restoreWorkspace'), src.indexOf('const updateStorageStatus'));
  assert.match(body, /repairWorkspace\(\{[^}]*wageReverseScenario/);
  assert.match(body, /validateWorkspace\(\{[^}]*wageReverseScenario/);
});

// (6) 微小負數四捨五入後是 0，不能顯示「-0元」
test('格式化金額：四捨五入為 0 時不帶負號', () => {
  const Money = vm.runInContext('Money', load(['shared/reference-data.js', 'shared/config.js', 'shared/money.js']));
  for (const c of [-1, -49, -0, 0]) assert.ok(!Money.formatMoney(c, 'TWD').startsWith('-'), `${c} → ${Money.formatMoney(c, 'TWD')}`);
  assert.ok(Money.formatMoney(-50, 'TWD').startsWith('-'));
  assert.equal(Money.formatMoney(-1, 'EUR'), '-€0.01');
  assert.ok(!Money.formatMoney(-0, 'EUR').startsWith('-'));
});
