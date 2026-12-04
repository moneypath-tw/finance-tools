// 輸入邊界防線：日期／月份年份限 1990–2100；匯入檔最外層必須是物件。
// 紅隊實測：日期 0001-01-01 通過驗證，會讓固定項目與帳務跨度失控；匯入 `null` 會在讀欄位時丟 TypeError。
// Usage: node --test tests/input-boundaries.test.mjs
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

const ledgerWith = (date) => ({ entries: [{ id: 'e1', type: 'expense', date, amountCents: 100, accountId: 'a', category: 'x' }] });
const dateErrors = (date) => {
  const ctx = load(['shared/reference-data.js', 'shared/config.js', 'shared/validation.js']);
  const V = vm.runInContext('Validation', ctx);
  return V.validateLedger(ledgerWith(date)).errors.filter(e => e.code === 'INVALID_DATE');
};

test('日期年份在 1990–2100 內可通過', () => {
  for (const d of ['1990-01-01', '2026-12-05', '2100-12-31']) assert.equal(dateErrors(d).length, 0, d);
});

test('日期年份超出 1990–2100 一律拒絕', () => {
  for (const d of ['0001-01-01', '0099-06-15', '1989-12-31', '2101-01-01', '9999-12-31']) assert.equal(dateErrors(d).length, 1, d);
});

test('匯入檔最外層不是物件（null、陣列、數字）要拒絕並說明', async () => {
  for (const text of ['null', '[]', '123', '"x"']) {
    class FakeReader { readAsText() { this.result = text; this.onload(); } }
    const ctx = load(['shared/io.js'], { FileReader: FakeReader, document: { addEventListener() {} }, window: { addEventListener() {} }, navigator: {}, localStorage: {} });
    const IO = vm.runInContext('IO', ctx);
    await assert.rejects(IO.importJsonFile({ size: text.length }, { expectedSchemaVersion: 1 }), /最外層必須是物件/, text);
  }
});
