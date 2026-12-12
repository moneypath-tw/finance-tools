// Visual spec ratchet: docs/視覺設計規格.md lists the same values as SPEC in visual-scan.mjs.
// Off-scale values may only shrink (baseline); contrast and doc sync are hard checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { root, SPEC, scanVisual, baselinePath, contrast, themeVars, readCss } from './visual-scan.mjs';

const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));

test('視覺規格：不在規格內的字級、粗細、圓角、間距、行高、色碼只准減不准增', () => {
  const found = scanVisual();
  const added = Object.entries(found).filter(([k, n]) => n > (baseline[k] ?? 0)).map(([k, n]) => `${n} 處 ${k}（基準 ${baseline[k] ?? 0}）`);
  assert.deepEqual(added, [], '新增違規：改用規格內的值或 CSS 變數；色碼一律寫進 :root 變數');
  const shrunk = Object.keys(baseline).filter((k) => (found[k] ?? 0) < baseline[k]);
  assert.deepEqual(shrunk, [], '已改善：執行 node tests/visual-scan.mjs --write-baseline 更新基準（只會變少）');
});

test('視覺規格：淺色與深色主題的文字對比皆 ≥ 4.5:1', () => {
  const pairs = [['--ink', '--paper'], ['--ink', '--paper-card'], ['--ink-soft', '--paper'], ['--ink-soft', '--paper-card'],
    ['--ink', '--accent-soft'], ['--ink-soft', '--accent-soft'], ['--accent', '--paper-card'], ['--accent-strong', '--accent-soft'],
    ['--negative', '--paper-card'], ['--over-limit', '--paper-card']];
  const { light, dark } = themeVars();
  const low = [];
  for (const [mode, v] of [['淺色', light], ['深色', dark]]) {
    for (const [a, b] of pairs) { const c = contrast(v[a], v[b]); if (c < 4.5) low.push(`${mode} ${a} 在 ${b} 上 ${c.toFixed(2)}:1`); }
  }
  assert.deepEqual(low, []);
});

test('視覺規格：主要按鈕的字在強調色上對比 ≥ 4.5:1（淺色白字、深色深字）', () => {
  const { light, dark } = themeVars();
  assert.ok(contrast('#ffffff', light['--accent']) >= 4.5);
  assert.ok(contrast('#0E1A15', dark['--accent']) >= 4.5);
});

test('視覺規格：樣式表處理減少動態設定', () => {
  assert.match(readCss(), /prefers-reduced-motion:\s*reduce/);
});

test('視覺規格文件：列出每個規格值，數字與程式同步', () => {
  const doc = fs.readFileSync(path.join(root, 'docs/視覺設計規格.md'), 'utf8');
  const missing = [];
  for (const [prop, values] of Object.entries(SPEC)) for (const v of values) if (!doc.includes(v.replace(/^var\((.*)\)$/, '$1'))) missing.push(`${prop}:${v}`);
  assert.deepEqual(missing, [], '規格文件缺這些值：改文件，不要只改程式');
});

test('視覺規格：樣式表不載入外部資源或網路字型（離線、快）', () => {
  const css = readCss();
  assert.doesNotMatch(css, /@import|@font-face|url\(\s*['"]?https?:/);
});
