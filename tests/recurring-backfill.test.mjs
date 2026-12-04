// 固定項目預測帳目補算範圍的防線：存檔標記異常（0001-01、亂碼、未來）或裝置時間曾錯時，不可一次產生數萬筆帳目。
// 紅隊實測：標記 0001-01、5 個固定項目 → 73,740 筆，去重 4 萬筆需 9 秒，序列化遠超 localStorage 配額。
// Usage: node --test tests/recurring-backfill.test.mjs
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
const { Money, PLANNING_RULES } = vm.runInContext('({ Money, PLANNING_RULES })', ctx);
const MAX = PLANNING_RULES.maxBackfillMonths;
const start = (marker) => Money.backfillStartYm(marker, '2026-12', MAX);

test('正常標記：上次的下一個月開始補', () => {
  assert.equal(start('2026-11'), '2026-12');
  assert.equal(start('2026-09'), '2026-10');
  assert.equal(start('2026-12'), '2026-12');
});

test('沒有標記、亂碼標記：只算本月', () => {
  for (const bad of [undefined, null, '', 'abc', '2026-13', '2026-00', '26-12', 202612, {}]) assert.equal(start(bad), '2026-12', String(bad));
});

test('未來標記（裝置時間曾調到未來）：只算本月，不產生未來帳目', () => {
  assert.equal(start('2099-01'), '2026-12');
});

test('太舊的標記：最多回補上限個月，且跨年正確', () => {
  assert.equal(start('0001-01'), '2024-12');
  assert.equal(start('2020-05'), '2024-12');
  assert.equal(Money.backfillStartYm('2000-01', '2026-03', 24), '2024-03');
});

test('異常標記下實際產生的事件數有上限', () => {
  const items = [1, 2, 3, 4, 5].map(i => ({ id: `f${i}`, type: 'expense', grossCents: 100000, accountId: 'x', dayOfMonth: i }));
  const events = Money.flowEvents(items, `${start('0001-01')}-01`, '2026-12-05');
  assert.ok(events.length <= 5 * (MAX + 1), `事件數 ${events.length}`);
});
