// 線上版瀏覽器實測（離線、無 npm 套件）：在 localhost 起靜態伺服器，用無頭 Chrome 的 DevTools 協定檢查
// 真實保存資料能還原、離線快取註冊、斷網仍可開啟、被 iframe 嵌入時會跳出；以及多分頁不互蓋、localStorage 滿、
// 綁定檔權限失效、Service Worker 更新（第 6 段，2026-12-05 紅隊）。node --test 測不到這些瀏覽器行為。
// Usage: node scripts/online-browser-check.mjs        （CHROME 環境變數可改 Chrome 路徑）
// Exit 0 全部通過；1 任一項失敗或找不到 Chrome。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.json': 'application/json', '.md': 'text/plain; charset=utf-8' };
// deployed[rel] = text simulates a new deploy of that file without touching the working tree
const deployed = {};
const server = http.createServer((req, res) => {
  const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '') || 'index.html';
  const file = path.resolve(root, rel);
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404).end(); return; }
  // same freshness as GitHub Pages, so a stale HTTP cache after a deploy shows up here too
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'max-age=600' });
  if (deployed[rel] !== undefined) { res.end(deployed[rel]); return; }
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
// localhost（不是 127.0.0.1）：sw-register.js 只在 https 或 localhost 註冊；iframe 測試另用同源頁面
const base = `http://localhost:${server.address().port}`;
const port = 9400 + Math.floor(Math.random() * 500);
const chrome = process.env.CHROME || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => fs.existsSync(p));
if (!chrome) { console.error('找不到 Chrome；請設定 CHROME 環境變數'); process.exit(1); }
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-mp-'));
const proc = spawn(chrome, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ws, seq = 0; const pending = new Map(); const events = [];
// alert()/confirm() blocks every later CDP call; dismiss it and report it as a failure instead of hanging
const dialogs = [];
const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
const evaluate = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; };
const openEstimator = () => evaluate(`document.querySelector('[data-tab=estimator]').click(); true`);
const go = async (url) => { await send('Page.navigate', { url }); await sleep(2500); };
const results = [];
const check =(name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); };
try {
  let target;
  for (let i = 0; i < 50 && !target; i++) { await sleep(200); try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page'); } catch {} }
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  ws.addEventListener('message', (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { const p = pending.get(d.id); pending.delete(d.id); d.error ? p.reject(new Error(d.error.message)) : p.resolve(d.result); } else if (d.method) { events.push(d); if (d.method === 'Page.javascriptDialogOpening') { dialogs.push(d.params.message); send('Page.handleJavaScriptDialog', { accept: true }); } } });
  await send('Runtime.enable'); await send('Page.enable'); await send('Network.enable');

  // 1. real saved state: sample config + ledger put where the app keeps them, then a fresh load
  const sampleLedger = JSON.parse(fs.readFileSync(path.join(root, 'sample-data/ledger.sample.json'), 'utf8'));
  const sampleConfig = JSON.parse(fs.readFileSync(path.join(root, 'sample-data/config.sample.json'), 'utf8'));
  await go(`${base}/README.md`); // same origin, no app: nothing saves over the injected state on unload
  const envelope = { schemaVersion: 1, savedAt: '2026-10-01T00:00:00.000Z', config: sampleConfig, ledger: sampleLedger };
  await evaluate(`localStorage.setItem('finance-tools.workspace.v1', ${JSON.stringify(JSON.stringify(envelope))}); true`);
  events.length = 0;
  await go(`${base}/index.html`);
  const errs = events.filter((e) => e.method === 'Runtime.exceptionThrown').map((e) => e.params.exceptionDetails.exception?.description?.split('\n')[0]);
  check('no page exceptions after restoring saved state', errs.length === 0, errs.join(' | '));
  const rejected = await evaluate(`localStorage.getItem('finance-tools.workspace.rejected')`);
  check('saved sample workspace accepted (not moved to .rejected)', rejected === null);
  const firstId = sampleLedger.entries?.[0]?.id;
  const kept = await evaluate(`JSON.parse(localStorage.getItem('finance-tools.workspace.v1')).ledger.entries.some(e => e.id === ${JSON.stringify(firstId)})`);
  check('sample ledger entries still in storage after load', kept, `first id ${firstId}`);
  check('storage notice no longer says Edge only', !(await evaluate(`document.body.textContent.includes('Edge 本機')`)));

  // 2. service worker + cache
  const sw = await evaluate(`navigator.serviceWorker.ready.then(r => r.active && r.active.state)`);
  check('service worker active', sw === 'activated', sw);
  await go(`${base}/index.html`);
  const cached = await evaluate(`caches.open('moneypath-static-v1').then(c => c.keys()).then(k => k.length)`);
  check('precache holds all static files', cached >= 13, `${cached} entries`);

  // 3. offline reload still renders the app with the saved data
  await send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await go(`${base}/index.html`);
  const offlineOk = await evaluate(`!!document.querySelector('#panel-health') && typeof App === 'object' && document.querySelector('#allocation-dashboard').children.length > 0`);
  check('offline reload renders the app', offlineOk);
  await send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });

  // 3b. a deploy within max-age must reach the next reload (2026-10-21: the page kept old code after #21 went live)
  const probe = `// deploy-probe ${Date.now()}`;
  deployed['shared/sw-register.js'] = fs.readFileSync(path.join(root, 'shared/sw-register.js'), 'utf8') + `\n${probe}\n`;
  // leave for another site first so the renderer's in-memory copy is gone, like reopening the tab later
  await go(base.replace('localhost', '127.0.0.1') + '/README.md');
  await go(`${base}/index.html`);
  // the worker stores the fresh copy after the page has loaded, so poll the cache instead of reading it once
  let servedAfterDeploy = '';
  for (let i = 0; i < 20 && !servedAfterDeploy.includes(probe); i++) { if (i) await sleep(250); servedAfterDeploy = await evaluate(`caches.match('shared/sw-register.js', { ignoreSearch: true }).then(r => r ? r.text() : '')`); }
  check('reload right after a deploy loads the new file, not the HTTP-cached one', servedAfterDeploy.includes(probe));
  delete deployed['shared/sw-register.js'];

  // 4. estimator: type into every number field like a person (real key events), press Enter, reload.
  //    2026-10-20: mortgage / student-loan fields snapped back to defaults because a helper replaced
  //    the settings object the inputs were bound to; a JS-only value change would not have caught it.
  // fields are found by their label: an edit can add or remove other fields and shift positions
  // a field is only focusable when every enclosing <details> is open: the ledger wraps #personal-settings in a
  // collapsed section, so opening only the inner ones left every income input unfocusable
  const openAncestors = `for (let d = x.closest('details'); d; d = d.parentElement?.closest('details')) d.open = true;`;
  const openSettings = `document.querySelectorAll('#panel-ledger details').forEach(d => d.open = true)`;
  const labelOf = `(x) => (x.closest('.field')?.querySelector('label')?.textContent || x.closest('tr')?.querySelector('input[type=text]')?.value || '?').trim()`;
  const fields = `(() => { const seen = {}; return [...document.querySelectorAll('#estimator-body input[type=number]')].map(x => { const l = (${labelOf})(x); seen[l] = (seen[l] || 0) + 1; x.dataset.probeKey = l + '#' + seen[l]; return x; }); })()`;
  const byKey = (k) => `(${fields}).find(x => x.dataset.probeKey === ${JSON.stringify(k)})`;
  const pickScenario = (id) => evaluate(`(() => { const s = document.querySelector('#scenario-select'); s.value = ${JSON.stringify(id)}; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  const typeInto = async (index, text, { enter = true } = {}) => {
    const ok = await evaluate(`(() => { const x = ${typeof index === 'string' ? byKey(index) : `${fields}[${index}]`}; if (!x || x.disabled || x.offsetParent === null) return false; ${openAncestors} x.focus(); x.select(); return document.activeElement === x; })()`);
    if (!ok) return false;
    await send('Input.insertText', { text });
    if (enter) {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    }
    await sleep(60);
    return true;
  };
  // a plausible new value next to the current one, so validation keeps the scenario usable
  const nudge = (v) => { const n = Number(v); if (!Number.isFinite(n)) return '1'; if (n > 0 && n < 1) return String(Math.round((n + 0.001) * 100000) / 100000); return String(Math.trunc(n) + 1); };
  await go(`${base}/index.html`);
  await evaluate(`document.querySelector('[data-tab=estimator]').click(); document.querySelector('[data-view-mode=detailed]')?.click(); true`);
  const scenarioIds = await evaluate(`[...document.querySelector('#scenario-select').options].map(o => o.value)`);
  const expected = [];
  for (const id of scenarioIds) {
    await pickScenario(id); await sleep(80);
    const keys = await evaluate(`${fields}.map(x => x.dataset.probeKey)`);
    for (const i of keys) {
      const before = await evaluate(`${byKey(i)}?.value`);
      const want = nudge(before);
      if (!(await typeInto(i, want))) continue;
      const shown = await evaluate(`${byKey(i)}?.value`);
      expected.push({ id, i, want, shown });
    }
  }
  // the last edit is typed but never confirmed: leaving the page must still keep it
  await pickScenario(scenarioIds[0]); await sleep(80);
  const lastKey = await evaluate(`${fields}[0]?.dataset.probeKey`);
  const lastBefore = await evaluate(`${byKey(lastKey)}?.value`);
  const lastWant = String(Number(lastBefore) + 2);
  await typeInto(lastKey, lastWant, { enter: false });
  await go(`${base}/index.html`);
  await openEstimator();
  const lost = [];
  for (const id of scenarioIds) {
    await pickScenario(id); await sleep(80);
    const values = await evaluate(`Object.fromEntries(${fields}.map(x => [x.dataset.probeKey, x.value]))`);
    for (const e of expected.filter((x) => x.id === id && !(x.id === scenarioIds[0] && x.i === lastKey))) {
      if (e.shown !== e.want || values[e.i] !== e.want) lost.push(`${id}#${e.i} want ${e.want} shown ${e.shown} reload ${values[e.i]}`);
    }
    if (id === scenarioIds[0] && values[lastKey] !== lastWant) lost.push(`${id} ${lastKey} unconfirmed edit: want ${lastWant} reload ${values[lastKey]}`);
  }
  check(`estimator: ${expected.length} typed fields kept after Enter and reload`, expected.length > 20 && lost.length === 0, lost.slice(0, 6).join(' | '));

  // 4b. income cards: a saved monthly flow without payBasis (pre-2026-10-20 data) must keep its amount,
  //     and a new hourly / per-case income typed like a person must derive gross = rate × hours / cases × fee
  await go(`${base}/README.md`);
  const legacyFlow = { id: 'legacy-job', name: '正職', type: 'income', kind: 'salary', amountCents: 3300000, monthlyWorkHours: 160, dayOfMonth: 5, accountId: 'probe-0', applyInsurance: true, insuredSalaryFollowsGross: true, active: true };
  // summary cards saved before the 分配狀態 card existed (2026-10-21): the new built-in card must be appended on load
  const legacyCards = [['income', 'income', '月收入'], ['fixed-expense', 'fixedExpense', '固定支出'], ['recommended-saving', 'recommendedSaving', '應儲蓄'], ['daily-living', 'dailyLiving', '每日生活費'], ['monthly-flex', 'monthlyFlex', '月度餘裕']].map(([id, source, label]) => ({ id, source, label, visible: true, builtIn: true }));
  // config fields saved before 2026-10-21: fixed inflation multipliers, the 11.5% labor rate without employment
  // insurance, and quickPlan.inflationAnnualRate; loading must migrate them, not keep or crash on them
  const legacyConfig = { inflationMultipliers: { TW: 1.58, JP: 1.3, EU: 1.291 }, accounts: ['舊帳戶'], budgetLimitsCents: { 食: 1 },
    insuranceRates: { laborInsuranceRate: 0.115, laborInsurancePersonalShare: 0.2, healthInsuranceRate: 0.0517, healthInsurancePersonalShare: 0.3, note: '佔位' },
    quickPlan: { inflationAnnualRate: 0.025 } };
  const withFlow = { ...envelope, config: { ...sampleConfig, ...legacyConfig, accountProfiles: sampleConfig.accountProfiles.map((a, i) => ({ ...a, id: `probe-${i}`, initialBalanceCents: 20000000 })), recurringCashFlows: [legacyFlow], dashboard: { summaryCards: legacyCards } } };
  await evaluate(`localStorage.setItem('finance-tools.workspace.v1', ${JSON.stringify(JSON.stringify(withFlow))}); true`);
  events.length = 0;
  await go(`${base}/index.html`);
  await evaluate(`document.querySelector('[data-tab=ledger]').click(); document.querySelector('[data-view-mode=detailed]')?.click(); ${openSettings}; true`);
  const savedFlows = () => evaluate(`JSON.parse(localStorage.getItem('finance-tools.workspace.v1')).config.recurringCashFlows`);
  const migrated = await evaluate(`(() => { const c = JSON.parse(localStorage.getItem('finance-tools.workspace.v1')).config; return { multipliers: 'inflationMultipliers' in c, accounts: 'accounts' in c, limits: 'budgetLimitsCents' in c, labor: c.insuranceRates.laborInsuranceRate, note: 'note' in c.insuranceRates, tw: c.inflationRates?.TW, legacyRate: 'inflationAnnualRate' in (c.quickPlan || {}) }; })()`);
  check('legacy config fields migrated on load', migrated && !migrated.multipliers && !migrated.accounts && !migrated.limits && !migrated.note && !migrated.legacyRate && migrated.labor === 0.125 && migrated.tw === 0.025, JSON.stringify(migrated));
  const legacyText = await evaluate(`document.querySelector('#personal-settings .flow-card .income-formula')?.textContent || ''`);
  check('legacy monthly income still shown as monthly salary', legacyText.includes('33,000') && legacyText.includes('160'), legacyText);
  const incomeInput = (card, label) => `[...document.querySelectorAll('#personal-settings .flow-card')][${card}]?.querySelector('.field input[data-probe=${JSON.stringify(label)}]')`;
  const tagInputs = `${openSettings}; document.querySelectorAll('#personal-settings .field').forEach(f => { const i = f.querySelector('input'); if (i) i.dataset.probe = f.querySelector('label').textContent.trim(); })`;
  const typeIncome = async (card, label, text) => {
    const ok = await evaluate(`(() => { ${tagInputs}; const x = ${incomeInput(card, label)}; if (!x) return false; ${openAncestors} x.focus(); x.select(); return document.activeElement === x; })()`);
    if (!ok) return false;
    await send('Input.insertText', { text });
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await evaluate(`document.activeElement?.blur(); true`);
    await sleep(80);
    return true;
  };
  await evaluate(`[...document.querySelectorAll('#personal-settings button')].find(b => b.textContent === '＋時薪兼職').click(); true`);
  const typedHourly = (await typeIncome(1, '時薪', '196')) && (await typeIncome(1, '這個月工作時數', '80'));
  let flows = await savedFlows();
  check('hourly income: 196 × 80 h = 15,680', typedHourly && flows[1]?.payBasis === 'hourly' && flows[1]?.amountCents === 1568000, JSON.stringify(flows[1]));
  check('legacy income untouched by edits to another card', flows[0]?.amountCents === 3300000 && flows[0]?.payBasis === undefined);
  await evaluate(`[...document.querySelectorAll('#personal-settings button')].find(b => b.textContent === '＋接案收入').click(); true`);
  const typedCase = (await typeIncome(2, '這個月接幾件', '4')) && (await typeIncome(2, '每件大約花幾小時', '3')) && (await typeIncome(2, '案件時薪', '1000'));
  flows = await savedFlows();
  check('per-case income: 4 cases × 3 h × 1,000 = 12,000', typedCase && flows[2]?.amountCents === 1200000 && flows[2]?.monthlyWorkHours === 12, JSON.stringify(flows[2]));
  await go(`${base}/index.html`);
  const shownAfterReload = await evaluate(`[...document.querySelectorAll('#personal-settings .income-formula')].map(p => p.textContent)`);
  check('income formulas survive reload', shownAfterReload.length === 3 && shownAfterReload[1].includes('15,680') && shownAfterReload[2].includes('12,000'), shownAfterReload.join(' | '));
  // 堡壘規劃新欄位：舊存檔載入、編輯、儲存、重載後仍在，且舊固定收入金額不被動到
  const fortress = await evaluate(`(() => { const c = JSON.parse(localStorage.getItem('finance-tools.workspace.v1')).config; return { mode: c.savingMode, notice: c.savingModeNoticePending, stress: c.stressCases, debtOnIncome: c.recurringCashFlows.some(f => f.type === 'income' && 'debt' in f) }; })()`);
  check('legacy save gets new fortress defaults and keeps them after edit + reload', fortress.mode === 'derived' && fortress.notice === true && JSON.stringify(fortress.stress) === '{}' && !fortress.debtOnIncome, JSON.stringify(fortress));
  // 舊存檔首次載入：首頁顯示一次新舊算法差異；一鍵切回舊算法後存檔、重載仍是舊算法
  const noticeShown = await evaluate(`[...document.querySelectorAll('.notice button')].some(b => b.textContent === '切回舊算法')`);
  check('legacy save shows the one-time saving-mode notice with a switch-back button', noticeShown === true, String(noticeShown));
  await evaluate(`[...document.querySelectorAll('.notice button')].find(b => b.textContent === '切回舊算法')?.click(); true`);
  await sleep(500);
  await go(`${base}/index.html`);
  const switched = await evaluate(`(() => { const c = JSON.parse(localStorage.getItem('finance-tools.workspace.v1')).config; return { mode: c.savingMode, notice: c.savingModeNoticePending, offer: [...document.querySelectorAll('.notice button')].some(b => b.textContent.startsWith('改用新算法')) }; })()`);
  check('switch back to the old algorithm persists across reload', switched.mode === 'legacy' && switched.notice === false && switched.offer === true, JSON.stringify(switched));
  // 堡壘檢查：舊存檔（沒有任何堡壘欄位）載入後，首頁一行存活月數與壓力測試明細都顯示，重載後數字不變
  const readFortress = `(() => ({ line: document.querySelector('.home-runway')?.textContent || '', rows: [...document.querySelectorAll('.fortress-check li')].map(li => li.textContent) }))()`;
  const fort1 = await evaluate(readFortress);
  check('legacy save shows the runway line and the stress rows (0/3/6 months)', /^收入歸零，預備金可撐 \d+\.\d 個月（全部現金 \d+\.\d 個月）$/.test(fort1.line) && fort1.rows.filter(r => r.includes('失業')).length === 2 && fort1.rows.some(r => r.includes('收入照舊')), JSON.stringify(fort1));
  await evaluate(`document.querySelector('.fortress-check summary')?.click(); true`);
  await sleep(300);
  await go(`${base}/index.html`);
  const fort2 = await evaluate(readFortress);
  check('runway line and stress rows are identical after reload', fort2.line === fort1.line && JSON.stringify(fort2.rows) === JSON.stringify(fort1.rows), JSON.stringify(fort2));
  check('legacy save shows the debt-ratio and income-concentration rows', fort1.rows.some(r => r.startsWith('債務還款占收入')) && fort1.rows.some(r => r.startsWith('收入最大來源') && /\d+%$/.test(r)), JSON.stringify(fort1.rows));
  check('surplus row and make-up hours only appear in a consistent form', fort1.rows.some(r => r.startsWith('超額（可出手）') && /[\d,]+元/.test(r)) && fort1.rows.every(r => !r.includes('小時工時補回') || r.includes('見底')), JSON.stringify(fort1.rows));
  // 房貸升息接進負債比：存檔裡房貸列為固定支出（已在還款），重載後堡壘要多出「升息後」兩列，且升息後比例 ≥ 現況
  const origSave = await evaluate(`localStorage.getItem('finance-tools.workspace.v1')`);
  await evaluate(`(() => { const k = 'finance-tools.workspace.v1', w = JSON.parse(localStorage.getItem(k)); w.scenarios = structuredClone(DEFAULT_SCENARIOS); const h = w.scenarios.find(s => s.scenarioId === 'buy_house'); h.mortgage = { purchaseAge: 20, principalMode: 'manual', manualPrincipalCents: 800000000, includeAsFixedExpense: true }; localStorage.setItem(k, JSON.stringify(w)); return true; })()`);
  await go(`${base}/index.html`);
  const fortM = await evaluate(readFortress);
  const pctOf = (t) => Number((/(\d+(?:\.\d+)?)%/.exec(t) || [])[1]);
  const baseDti = pctOf(fortM.rows.find(r => r.startsWith('債務還款占收入')) || ''), shockRows = fortM.rows.filter(r => r.startsWith('房貸升息後債務還款占收入'));
  check('mortgage in use: two rate-shock debt rows appear and are not below the current ratio', shockRows.length === 2 && shockRows.every(r => pctOf(r) >= baseDti && /多 [\d,]+元/.test(r)), JSON.stringify(fortM.rows));
  await evaluate(`localStorage.setItem('finance-tools.workspace.v1', ${JSON.stringify(origSave)}); true`);
  await go(`${base}/index.html`);
  // rent paid every 6 months: lump sum on the contract date, monthly average shown in the one-line summary
  await evaluate(`[...document.querySelectorAll('#personal-settings button')].find(b => b.textContent.startsWith('＋租屋')).click(); true`);
  const typedRent = await typeIncome(3, '月租（元）', '8000');
  await evaluate(`(() => { const card = [...document.querySelectorAll('#personal-settings .flow-card')][3]; const s = [...card.querySelectorAll('.field')].find(f => f.querySelector('label').textContent === '繳租方式').querySelector('select'); s.value = '6'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await evaluate(`(() => { const card = [...document.querySelectorAll('#personal-settings .flow-card')][3]; const d = [...card.querySelectorAll('.field')].find(f => f.querySelector('label').textContent.startsWith('簽約起租日')).querySelector('input'); d.value = '2026-01-15'; d.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  flows = await savedFlows();
  const rentSummary = await evaluate(`[...document.querySelectorAll('#personal-settings .flow-card')][3]?.querySelector('summary').textContent || ''`);
  check('semiannual rent: monthly 8,000, next payment 48,000 on the 15th', typedRent && flows[3]?.amountCents === 800000 && flows[3]?.dayOfMonth === 15 && rentSummary.includes('每半年繳') && rentSummary.includes('48,000'), rentSummary);
  // 手動固定支出可勾「債務還款」：勾選寫進存檔，取消後恢復（首頁負債比讀這個旗標）
  // 租屋卡沒有這個框；取第一張有框的固定支出卡（卡片順序＝存檔順序）
  await evaluate(`[...document.querySelectorAll('#personal-settings button')].find(b => b.textContent === '＋新增固定支出')?.click(); true`);
  const debtIdx = await evaluate(`[...document.querySelectorAll('#personal-settings .flow-card')].findIndex(c => c.querySelector('input[data-flow-debt]'))`);
  const tickDebt = () => evaluate(`(() => { const card = [...document.querySelectorAll('#personal-settings .flow-card')][${debtIdx}]; const box = card?.querySelector('input[data-flow-debt]'); if (!box) return false; box.checked = !box.checked; box.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  const ticked = await tickDebt();
  const debtOn = (await savedFlows())[debtIdx]?.debt;
  const unticked = await tickDebt();
  const debtOff = (await savedFlows())[debtIdx]?.debt;
  await evaluate(`[...document.querySelectorAll('#personal-settings .flow-card')][${debtIdx}]?.querySelector('button.danger')?.click(); true`);
  check('manual expense flow has a debt checkbox that persists and clears', ticked && unticked && debtOn === true && debtOff === false, JSON.stringify({ ticked, debtOn, debtOff }));
  // rent subsidy: paid into own account monthly, lowers the monthly average, separate income entry in the ledger
  await evaluate(`(() => { [...document.querySelectorAll('#personal-settings details')].forEach(d => d.open = true); const card = [...document.querySelectorAll('#personal-settings .flow-card')][3]; const box = [...card.querySelectorAll('label')].find(l => l.textContent.includes('有領租屋補助')).querySelector('input'); box.click(); return true; })()`);
  const typedSubsidy = await typeIncome(3, '每月補助（元）', '3000');
  const stored = await evaluate(`JSON.parse(localStorage.getItem('finance-tools.workspace.v1'))`);
  const rentFlow = stored.config.recurringCashFlows[3];
  const subsidyEntry = stored.ledger.entries.find(x => x.id.startsWith(`recurring-${rentFlow?.id}-subsidy-`));
  check('rent subsidy 3,000 lowers monthly average and posts income', typedSubsidy && rentFlow?.amountCents === 500000 && subsidyEntry?.amountCents === 300000 && subsidyEntry?.type === 'income', JSON.stringify(subsidyEntry || rentFlow?.housing?.subsidy));
  // any fixed expense can pick a pay cycle like rent: quarterly → 3 × monthly posted only in payment months
  await evaluate(`[...document.querySelectorAll('#personal-settings button')].find(b => b.textContent === '＋新增固定支出').click(); true`);
  const typedFixed = await typeIncome(4, '每月金額（元）', '1000');
  await evaluate(`(() => { ${openSettings}; const card = [...document.querySelectorAll('#personal-settings .flow-card')][4]; const s = [...card.querySelectorAll('.field')].find(f => f.querySelector('label').textContent === '繳款方式').querySelector('select'); s.value = '3'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  const nowYm = await evaluate(`(() => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'); })()`);
  const afterCycle = await evaluate(`JSON.parse(localStorage.getItem('finance-tools.workspace.v1'))`);
  const fixedFlow = afterCycle.config.recurringCashFlows[4];
  const fixedEntry = afterCycle.ledger.entries.find(x => x.id === `recurring-${fixedFlow?.id}-${nowYm}`);
  await go(`${base}/index.html`);
  const fixedSummary = await evaluate(`(() => { ${openSettings}; const card = [...document.querySelectorAll('#personal-settings .flow-card')][4]; return { tag: card?.querySelector('summary').textContent || '', cycle: [...card.querySelectorAll('.field')].find(f => f.querySelector('label').textContent === '繳款方式')?.querySelector('select').value }; })()`);
  check('quarterly fixed expense: monthly 1,000, posts 3,000 this month, survives reload', typedFixed && fixedFlow?.amountCents === 100000 && fixedFlow?.payCycleMonths === 3 && fixedFlow?.payStartMonth === nowYm && fixedEntry?.amountCents === -300000 && fixedSummary.cycle === '3' && fixedSummary.tag.includes('每季扣款') && fixedSummary.tag.includes('3,000'), JSON.stringify({ fixedFlow, fixedEntry, fixedSummary }));
  // home health form takes 必要支出 from fixed expenses marked essential; summary cards add up from one plan
  const home = await evaluate(`(() => {
    const f = [...document.querySelectorAll('#health-form .field')].find(x => x.querySelector('label')?.textContent === '每月必要支出');
    const yuan = (t) => Number(t.replace(/－/g, '-').replace(/[^0-9-]/g, ''));
    const cards = Object.fromEntries([...document.querySelectorAll('#allocation-dashboard .dashboard-mini-card')].map(c => [c.querySelector('h3').textContent, yuan(c.querySelector('.dashboard-mini-value').textContent)]));
    const ws = JSON.parse(localStorage.getItem('finance-tools.workspace.v1'));
    const essential = ws.config.recurringCashFlows.filter(x => x.type === 'expense' && x.essential !== false && x.active !== false).reduce((s, x) => s + x.amountCents, 0) / 100;
    return { shown: f ? yuan(f.querySelector('.readonly-value')?.textContent || '') : null, essential, living: ws.config.quickPlan.monthlyOtherExpenseCents / 100, cards };
  })()`);
  const c = home.cards;
  check('health form: 必要支出 auto-filled from essential fixed expenses', home.shown === home.essential && home.essential > 0, JSON.stringify(home));
  check('summary cards: 月度餘裕 = 月收入 − 固定支出 − 生活開銷 − 應儲蓄', c['月度餘裕'] === c['月收入'] - c['固定支出'] - home.living - c['應儲蓄'], JSON.stringify(home));
  // allocation status follows the pay cycle and real ledger instead of a static 足額; no pinned issue/strength lists
  const statusView = await evaluate(`(() => ({
    cycle: document.querySelector('#allocation-dashboard .allocation-cycle')?.textContent || '',
    statuses: [...document.querySelectorAll('#allocation-dashboard .allocation-status')].map(td => td.className.split(' ').pop() + ':' + td.textContent),
    pinned: !!document.querySelector('#allocation-dashboard .savings-issues, #allocation-dashboard .savings-strengths'),
    daily: document.querySelector('.home-daily')?.textContent || ''
  }))()`);
  // the table shows only each row's first line (the action), so the daily allowance is checked on the homepage line instead
  check('allocation status: pay-cycle line, per-row advice, no pinned issue lists, daily allowance on the homepage', /第 \d+／\d+ 天/.test(statusView.cycle) && statusView.statuses.length >= 3 && statusView.statuses.every(s => /^status-(ok|watch|short):/.test(s) && !s.endsWith(':足額')) && /^每天可花 [\d,]+元$/.test(statusView.daily) && !statusView.pinned, JSON.stringify(statusView));
  // the 分配狀態 summary card shows the worst row of the allocation table and names the rows that need action
  const statusCard = await evaluate(`(() => {
    const card = [...document.querySelectorAll('#allocation-dashboard .dashboard-mini-card')].find(c => c.querySelector('h3').textContent === '分配狀態');
    const rows = [...document.querySelectorAll('#allocation-dashboard .allocation-table tbody tr')].map(tr => ({ label: tr.cells[0].firstChild.textContent, level: tr.querySelector('.allocation-status').className.split(' ').pop().replace('status-', '') }));
    return { value: card?.querySelector('.dashboard-mini-value').textContent, note: card?.querySelector('.notice').textContent, cls: card?.className, rows };
  })()`);
  const rank = { ok: 0, watch: 1, short: 2 };
  const worstRow = statusCard.rows.reduce((w, r) => (rank[r.level] > rank[w] ? r.level : w), 'ok');
  const flaggedRows = statusCard.rows.filter((r) => r.level !== 'ok');
  check('summary card 分配狀態 added to legacy saved cards and matches the worst table row', statusCard.value === { ok: '正常', watch: '留意', short: '不足' }[worstRow] && flaggedRows.every((r) => statusCard.note.includes(r.label)) && (worstRow !== 'short' || statusCard.cls.includes('negative-card')), JSON.stringify(statusCard));
  // every allocation purpose (incl. 緩衝預備金) gets its own account picker under 必備分配帳戶, and the choice is saved
  const pickers = await evaluate(`(() => { const d = [...document.querySelectorAll('#allocation-dashboard details')].find(x => x.querySelector('summary')?.textContent === '必備分配帳戶'); return d ? [...d.querySelectorAll('label')].map(l => l.firstChild.textContent.trim()) : []; })()`);
  await evaluate(`(() => { const d = [...document.querySelectorAll('#allocation-dashboard details')].find(x => x.querySelector('summary')?.textContent === '必備分配帳戶'); const s = [...d.querySelectorAll('label')].find(l => l.firstChild.textContent.trim() === '緩衝預備金').querySelector('select'); s.value = 'probe-1'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  const savingPick = await evaluate(`JSON.parse(localStorage.getItem('finance-tools.workspace.v1')).config.dashboard.savingAccountId`);
  check('必備分配帳戶 lists every purpose incl. 緩衝預備金, and the pick is saved', ['固定支出', '生活費', '緊急預備金', '緩衝預備金'].every(x => pickers.includes(x)) && savingPick === 'probe-1', JSON.stringify({ pickers, savingPick }));
  // turning a fixed item off mid-month removes its projected entry for this month; turning it back on restores it
  const toggleFixed = () => evaluate(`(() => { ${openSettings}; const card = [...document.querySelectorAll('#personal-settings .flow-card')][4]; const box = [...card.querySelectorAll('label')].find(l => l.textContent.trim() === '啟用').querySelector('input'); box.click(); return true; })()`);
  const hasFixedEntry = () => evaluate(`JSON.parse(localStorage.getItem('finance-tools.workspace.v1')).ledger.entries.some(e => e.id === ${JSON.stringify(`recurring-${fixedFlow?.id}-${nowYm}`)})`);
  await toggleFixed();
  const goneWhenOff = !(await hasFixedEntry());
  await toggleFixed();
  check('disabling a fixed item drops only its projected entry this month; re-enabling restores it', goneWhenOff && (await hasFixedEntry()));
  // custom account nature + turning off 連動固定收支 drops every fixed item on that account from the totals
  await evaluate(`[...document.querySelectorAll('#personal-settings button')].find(b => b.textContent === '＋自訂性質').click(); true`);
  const typedNature = await evaluate(`(() => { ${openSettings}; const i = [...document.querySelectorAll('#personal-settings .field')].find(f => f.querySelector('label').textContent === '性質名稱')?.querySelector('input'); if (!i) return false; i.value = '旅遊基金'; i.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  const natureOffered = await evaluate(`[...document.querySelectorAll('#personal-settings .account-row select option')].some(o => o.textContent === '旅遊基金')`);
  check('custom account nature appears in the nature menu', typedNature && natureOffered);
  await evaluate(`(() => { ${openSettings}; const box = [...document.querySelectorAll('#personal-settings .account-row label')].find(l => l.textContent.includes('連動固定收支')).querySelector('input'); box.click(); return true; })()`);
  await sleep(150);
  const unlinked = await evaluate(`({ warn: document.querySelectorAll('#personal-settings .flow-tag.warn').length, income: [...document.querySelectorAll('#personal-settings .summary-block')].find(b => b.textContent.includes('每月固定收入'))?.textContent || '' })`);
  check('unlinked account: its fixed items marked and excluded from totals', unlinked.warn === 5 && unlinked.income.includes('0元') && !unlinked.income.includes('31,'), JSON.stringify(unlinked));
  const incomeErrs = events.filter((e) => e.method === 'Runtime.exceptionThrown').map((e) => e.params.exceptionDetails.exception?.description?.split('\n')[0]);
  check('no page exceptions or dialogs while editing income cards', incomeErrs.length === 0 && dialogs.length === 0, [...incomeErrs, ...dialogs].join(' | '));
  if (process.env.SHOT_DIR) {
    await evaluate(`document.querySelector('[data-tab=ledger]').click(); ${openSettings}; document.querySelectorAll('#personal-settings .income-card')[1]?.scrollIntoView(); true`);
    await send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 2400, deviceScaleFactor: 1, mobile: false });
    const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    fs.writeFileSync(path.join(process.env.SHOT_DIR, 'income-cards.png'), Buffer.from(shot.data, 'base64'));
    await send('Emulation.clearDeviceMetricsOverride');
  }

  // 4b. homepage must not present samples or templates as the user's own situation (2026-10-22 review):
  //     a first visit showed a 300,000 goal, template loans and a red 不足 the user never set up
  // simple mode shows only the verdict block; the old cards stay in the DOM for 編輯 mode, so they are still compared
  const homeText = `(() => { const vis = (sel) => [...document.querySelectorAll(sel)].filter(x => x.offsetParent !== null).map(x => x.innerText).join('\\n'); const yuan = (t) => Number(String(t).replace(/[^0-9-]/g, '')); const cards = Object.fromEntries([...document.querySelectorAll('#allocation-dashboard .dashboard-mini-card')].map(c => [c.querySelector('h3').textContent, c.querySelector('.dashboard-mini-value').textContent])); const most = [...document.querySelectorAll('#health-results .summary-block')].find(b => b.querySelector('h3').textContent === '每月最多可存'); const o = document.querySelector('.home-overview'); return { text: vis('#panel-health'), cards, most: most ? yuan(most.querySelector('.big').textContent) : null, sum: yuan(cards['應儲蓄']) + yuan(cards['月度餘裕']), level: o?.className.match(/level-(\\w+)/)?.[1], headline: o?.querySelector('.home-headline')?.textContent, legendSum: [...(o?.querySelectorAll('.home-stack .stack-list li') || [])].filter(li => !li.classList.contains('seg-short')).reduce((s, li) => s + yuan(li.querySelector('.stack-amt').textContent), 0), income: yuan(document.querySelector('[data-collapse-id=home-how] .notice')?.textContent.match(/收入 ([\\d,]+)元/)?.[1]), slider: o?.querySelector('.home-slider input')?.value, conclusionHidden: document.querySelector('.conclusion-card').offsetParent === null }; })()`;
  await go(`${base}/README.md`);
  await evaluate(`localStorage.clear(); true`);
  await go(`${base}/index.html`);
  await evaluate(`document.querySelector('[data-view-mode=simple]').click(); true`);
  const fresh = await evaluate(homeText);
  check('first visit: sample numbers labelled, no phantom goal, no template loans, status not judged',
    fresh.text.includes('範例數字') && !fresh.text.includes('每月至少準備') && !fresh.text.includes('貸款規劃') && !fresh.text.includes('不足') && fresh.cards['分配狀態'] === '尚無資料',
    JSON.stringify({ cards: fresh.cards, text: fresh.text.slice(0, 300) }));
  check('home verdict: one headline, bar adds up to income, 健檢結論 card folded into it', fresh.headline?.startsWith('本月可存') && fresh.legendSum === fresh.income && fresh.income > 0 && fresh.conclusionHidden, JSON.stringify({ headline: fresh.headline, legendSum: fresh.legendSum, income: fresh.income }));
  // the suggested fix, applied with the slider, closes the gap and survives a reload
  const livingTarget = Number(fresh.text.match(/生活費預算降到 ([\d,]+)元/)?.[1].replace(/,/g, ''));
  await evaluate(`(() => { const s = document.querySelector('.home-slider input'); s.value = '${livingTarget}'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  const slid = await evaluate(homeText);
  await go(`${base}/index.html`);
  const slidReload = await evaluate(homeText);
  check('living slider applies the suggested budget: gap closed, kept after reload', livingTarget > 0 && slid.level === 'ok' && !slid.headline.includes('還差') && slidReload.slider === String(livingTarget) && slidReload.level === 'ok', JSON.stringify({ livingTarget, slid: slid.headline, reload: slidReload.slider }));
  check('health 每月最多可存 = 應儲蓄 + 月度餘裕 on the cards above', fresh.most !== null && fresh.most === fresh.sum, JSON.stringify(fresh));
  // first visit with no accounts: the 健檢 card counted the sample 可動用資產 as emergency reserve while the homepage bar used 0 (2026-10-22)
  const emergencyBoth = await evaluate(`(() => { const block = [...document.querySelectorAll('#health-results .summary-block')].find(b => b.querySelector('h3').textContent === '緊急預備金'); const bar = document.querySelector('.home-progress span'); return { card: block?.querySelector('.big')?.textContent.match(/[\\d.]+/)?.[0], home: bar?.textContent.match(/緊急預備金 ([\\d.]+)／/)?.[1] }; })()`);
  check('first visit: 健檢 card and homepage bar show the same emergency months', !!emergencyBoth.card && emergencyBoth.card === emergencyBoth.home, JSON.stringify(emergencyBoth));
  // a save from before the 不設定 option, still holding the untouched sample goal, opens with no goal
  await go(`${base}/README.md`);
  const legacyGoalConfig = { ...sampleConfig, quickPlan: { ...structuredClone(sampleConfig.quickPlan || {}), goalScenarioId: 'manual', goalAmountTodayCents: 30000000, goalTargetMonth: '2028-12' } };
  await evaluate(`localStorage.setItem('finance-tools.workspace.v1', ${JSON.stringify(JSON.stringify({ ...envelope, config: legacyGoalConfig }))}); true`);
  await go(`${base}/index.html`);
  const legacyGoal = await evaluate(homeText);
  check('legacy untouched sample goal migrated to 不設定', !legacyGoal.text.includes('每月至少準備') && !legacyGoal.text.includes('目標無法如期'), legacyGoal.text.slice(0, 300));

  // 4c. projected ledger entries must be confirmable (2026-10-22: no button existed, so salary never reached the
  //     balance and rent stayed "unpaid" forever); a same-account fixed saving from an old save must not reject
  //     the whole workspace; negative balances and an investment emergency account are called out
  await go(`${base}/README.md`);
  const ym = (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; })();
  const confirmConfig = { ...sampleConfig,
    accountProfiles: [{ id: 'acc-bank', name: '薪轉', nature: 'checking', initialBalanceCents: 0 }, { id: 'acc-inv', name: '證券', nature: 'investment', initialBalanceCents: 10000000 }],
    recurringCashFlows: [
      { id: 'job', name: '正職', type: 'income', kind: 'salary', payBasis: 'monthly', amountCents: 4500000, monthlyWorkHours: 160, dayOfMonth: 1, accountId: 'acc-bank', applyInsurance: false, active: true },
      { id: 'rent', name: '房租', type: 'expense', kind: 'fixed_expense', amountCents: 1200000, dayOfMonth: 1, accountId: 'acc-bank', essential: true, active: true },
      { id: 'sv', name: '存錢', type: 'saving', kind: 'fixed_saving', amountCents: 500000, dayOfMonth: 1, fromAccountId: 'acc-bank', accountId: 'acc-bank', active: true }],
    dashboard: { emergencyAccountId: 'acc-inv', livingAccountId: 'acc-bank', fixedExpenseAccountId: 'acc-bank' } };
  const confirmLedger = { schemaVersion: 1, entries: [{ id: 'spent', date: `${ym}-01`, type: 'expense', category: '食', account: 'acc-bank', currency: 'TWD', rateToTWD: 1, amountCents: -300000, essential: true, reimbursable: false, status: 'realized', note: '' }] };
  await evaluate(`localStorage.setItem('finance-tools.workspace.v1', ${JSON.stringify(JSON.stringify({ ...envelope, config: confirmConfig, ledger: confirmLedger }))}); localStorage.removeItem('finance-tools.workspace.rejected'); true`);
  await go(`${base}/index.html`);
  const statusNote = `[...document.querySelectorAll('.dashboard-summary .summary-block')].find(b => b.querySelector('h3')?.textContent === '分配狀態')?.innerText || ''`;
  const loaded = await evaluate(`({ rejected: localStorage.getItem('finance-tools.workspace.rejected'), text: document.body.innerText, saving: JSON.parse(localStorage.getItem('finance-tools.workspace.v1')).config.recurringCashFlows.find(f => f.id === 'sv') })`);
  check('same-account fixed saving from an old save: loads, paused with a note', !loaded.rejected && loaded.saving?.active === false && loaded.saving?.fromAccountId === 'acc-inv' && !!loaded.saving?.repairNote, JSON.stringify(loaded.saving));
  check('negative balance and investment emergency account are called out', /薪轉餘額是 -?\D?3,000/.test(loaded.text) && loaded.text.includes('不算可動用資金'), loaded.text.slice(0, 400));
  const confirmRow = (id, yuan) => evaluate(`(() => { const tr = document.querySelector('#ledger-table-body tr[data-entry-id=${JSON.stringify(id)}]'); const btn = [...(tr?.querySelectorAll('button') || [])].find(b => b.textContent === '確認入帳'); if (!btn) return false; ${yuan ? `tr.querySelector('.confirm-amount').value = '${yuan}';` : ''} btn.click(); return true; })()`);
  const confirmedSalary = await confirmRow(`recurring-job-${ym}`);
  const afterSalary = await evaluate(statusNote);
  check('confirming salary leaves rent as 待確認入帳, not 餘額不足', confirmedSalary && afterSalary.includes('固定支出待確認入帳'), afterSalary);
  const confirmedRent = await confirmRow(`recurring-rent-${ym}`, '12500');
  await go(`${base}/index.html`);
  const rentAfter = await evaluate(`(() => { const all = JSON.parse(localStorage.getItem('finance-tools.workspace.v1')).ledger.entries.filter(e => e.id === 'recurring-rent-${ym}'); return { n: all.length, status: all[0]?.status, cents: all[0]?.amountCents, note: all[0]?.note, card: ${statusNote} }; })()`);
  check('rent confirmed at the actual 12,500 survives reload once, fixed row no longer flagged', confirmedRent && rentAfter.n === 1 && rentAfter.status === 'realized' && rentAfter.cents === -1250000 && !rentAfter.note.includes('預測') && !rentAfter.card.includes('固定支出'), JSON.stringify(rentAfter));

  // 4d. transfers merged per account, and the living budget suggestion from the chosen accounts' actual spending
  //     (2026-10-22): card spending counts, the card payment (a transfer) and spending from the savings account do not
  const ymBack = (k) => { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - k); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
  const spendConfig = { ...sampleConfig, savingMode: 'legacy',
    ui: { ...sampleConfig.ui, viewMode: 'simple' },
    accountProfiles: [{ id: 'acc-bank', name: '薪轉', nature: 'checking', initialBalanceCents: 0 }, { id: 'acc-card', name: '信用卡', nature: 'credit', initialBalanceCents: 0 }, { id: 'acc-save', name: '儲蓄', nature: 'savings', initialBalanceCents: 5000000 }],
    recurringCashFlows: [
      { id: 'job', name: '正職', type: 'income', kind: 'salary', payBasis: 'monthly', amountCents: 6000000, monthlyWorkHours: 160, dayOfMonth: 1, accountId: 'acc-bank', applyInsurance: false, active: true },
      { id: 'rent', name: '房租', type: 'expense', kind: 'fixed_expense', amountCents: 1000000, dayOfMonth: 28, accountId: 'acc-bank', essential: true, active: true }],
    quickPlan: { ...sampleConfig.quickPlan, monthlyOtherExpenseCents: 1500000 },
    // fixedBufferMonths: 0 — this probe checks merged transfer lines; the fixed-expense buffer (default 1 month) is covered by unit tests
    dashboard: { emergencyAccountId: 'acc-save', savingAccountId: 'acc-save', livingAccountId: 'acc-bank', fixedExpenseAccountId: 'acc-bank', fixedBufferMonths: 0 } };
  const spend = (id, ymd, account, yuan) => ({ id, date: ymd, type: 'expense', category: '食', account, currency: 'TWD', rateToTWD: 1, amountCents: -yuan * 100, essential: false, reimbursable: false, status: 'realized', note: '' });
  const spendLedger = { schemaVersion: 1, entries: [
    { id: 'pay0', date: `${ymBack(0)}-01`, type: 'income', category: '薪資', account: 'acc-bank', currency: 'TWD', rateToTWD: 1, amountCents: 6000000, status: 'realized', note: '' },
    spend('m3', `${ymBack(3)}-01`, 'acc-card', 50000), spend('m2', `${ymBack(2)}-10`, 'acc-card', 20000), spend('m1', `${ymBack(1)}-10`, 'acc-card', 22000),
    spend('fromsave', `${ymBack(2)}-12`, 'acc-save', 30000),
    { id: 'cardbill', date: `${ymBack(1)}-20`, type: 'transfer', fromAccount: 'acc-bank', toAccount: 'acc-card', currency: 'TWD', rateToTWD: 1, amountCents: 2000000, status: 'realized', note: '' }] };
  await go(`${base}/README.md`);
  await evaluate(`localStorage.setItem('finance-tools.workspace.v1', ${JSON.stringify(JSON.stringify({ ...envelope, config: spendConfig, ledger: spendLedger }))}); localStorage.removeItem('finance-tools.workspace.rejected'); true`);
  await go(`${base}/index.html`);
  // transfers are one .home-transfers block: a .xfer-group per source account, a row per destination tagged 付款用 or 儲蓄 (#49, #66)
  const spendView = () => evaluate(`(() => { const o = document.querySelector('.home-overview'); const rows = [...(o?.querySelectorAll('.home-transfers .xfer-group') || [])].flatMap(g => [...g.querySelectorAll('.xfer-rows li')].map(li => ({ from: g.querySelector('.xfer-head span').textContent, to: li.querySelector('.xfer-to').textContent, chips: li.querySelector('.xfer-chips').textContent, amt: li.querySelector('.xfer-amt').textContent }))); return { actions: [...(o?.querySelectorAll('.home-actions li') || [])].map(li => li.textContent), must: rows.filter(r => r.chips.startsWith('付款用')), save: rows.filter(r => r.chips.startsWith('儲蓄')), suggest: o?.querySelector('.home-suggest')?.textContent, button: o?.querySelector('.home-suggest button')?.textContent, slider: o?.querySelector('.home-slider input')?.value, hint: document.querySelector('.home-extras')?.textContent.includes('還不能估實際生活費') }; })()`);
  const sv = await spendView();
  const toSave = sv.save.filter(r => r.to === '儲蓄');
  check('savings purposes sharing an account get one merged transfer line from the salary account', toSave.length === 1 && toSave[0].from === '從薪轉轉出' && toSave[0].chips.includes('緊急預備金・緩衝預備金'), JSON.stringify(sv));
  // primary vs secondary: savings never sit in the must-transfer rows, and transfers do not use up the top-3 action slots
  check('home transfers split payments (must) from savings (save)', !sv.must.some(r => /緊急預備金|緩衝預備金/.test(r.chips)) && !sv.actions.some(a => /^從.*轉 .*到/.test(a)), JSON.stringify(sv));
  // since #53 the living suggestion comes only from reconciled balances (Snapshots.livingActual); this ledger has none,
  // so the homepage must not offer a budget change and must say why (the per-cycle median rules are unit-tested in core.test.mjs)
  check('living suggestion: none without a reconciliation, hint says so', !sv.suggest && !sv.button && sv.hint && sv.slider === '15000', JSON.stringify(sv));
  // habits and income target (2026-10-22): one row per recorded cycle; the 目前 row must give back today's hourly rate
  const habitIncome = await evaluate(`(() => { const rows = (sel) => [...document.querySelectorAll(sel + ' tbody tr')].map(tr => [...tr.cells].map(td => td.textContent)); return { habit: rows('.habit-table'), income: rows('.income-target-table'), verdict: document.querySelector('.income-verdict')?.textContent, wage: document.querySelector('.home-income-target')?.textContent.includes('法定基本工資時薪 196元') }; })()`);
  const recommendedRow = habitIncome.income.find(r => r[0].startsWith('建議'));
  // verdict (#85): enough income → a plain 足夠 line; short → the monthly gap to the 建議 row
  const yuanOf = (t) => Number(String(t).replace(/[^0-9-]/g, ''));
  check('habit table lists the 3 recorded cycles; income target: 目前 row reproduces 375/h, verdict matches 建議 row, minimum wage shown',
    habitIncome.habit.length === 3 && habitIncome.income.find(r => r[0] === '目前')?.[3] === '375元' && !!recommendedRow && habitIncome.verdict === (yuanOf(habitIncome.income.find(r => r[0] === '目前')[1]) >= yuanOf(recommendedRow[1]) ? '目前收入足夠支應計畫' : `每月淨收入差 ${(yuanOf(recommendedRow[1]) - yuanOf(habitIncome.income.find(r => r[0] === '目前')[1])).toLocaleString('en-US')}元`) && habitIncome.wage, JSON.stringify(habitIncome));

  // 4d-2. income short of ideal but 200,000 idle in the salary account (2026-12-11): the actual amount is topped up
  //       from idle money (table shows 理想 and 含閒錢, transfer chip says 含閒錢) instead of the income-only figure
  const idleConfig = { ...spendConfig, ui: { ...spendConfig.ui, viewMode: 'detailed' }, accountProfiles: spendConfig.accountProfiles.map(a => a.id === 'acc-bank' ? { ...a, initialBalanceCents: 20000000 } : a.id === 'acc-save' ? { ...a, initialBalanceCents: 0 } : a),
    recurringCashFlows: spendConfig.recurringCashFlows.map(f => f.id === 'job' ? { ...f, amountCents: 3000000 } : f) };
  const idleLedger = { schemaVersion: 1, entries: [{ ...spendLedger.entries[0], amountCents: 3000000 }] };
  await go(`${base}/README.md`);
  await evaluate(`localStorage.setItem('finance-tools.workspace.v1', ${JSON.stringify(JSON.stringify({ ...envelope, config: idleConfig, ledger: idleLedger }))}); localStorage.removeItem('finance-tools.workspace.rejected'); true`);
  await go(`${base}/index.html`);
  const idle = await evaluate(`(() => { return { ideal: [...document.querySelectorAll('.allocation-table .allocation-ideal')].map(d => d.textContent).join('|'), chips: [...document.querySelectorAll('.home-transfers .xfer-chips')].map(c => c.textContent).join('|'), summary: document.querySelector('.xfer-summary')?.textContent || '' }; })()`);
  check('income short, idle money in salary account: savings topped up, table and transfer say 含閒錢', idle.ideal.includes('理想') && idle.ideal.includes('含閒錢') && idle.chips.includes('含閒錢') && idle.summary.includes('用現有閒錢補到理想'), JSON.stringify(idle));
  // 4d-3. deposit rates (2026-12-11): no rates entered → no advice; salary 0.05% vs savings 1.5% up to 100,000
  //       → advice moves idle money from 薪轉 into the savings account and says how much more interest a year
  const noRateAdvice = await evaluate(`!!document.querySelector('.rate-advice')`);
  const rateConfig = { ...idleConfig, accountProfiles: idleConfig.accountProfiles.map(a => a.id === 'acc-bank' ? { ...a, ratePct: 0.05 } : a.id === 'acc-save' ? { ...a, ratePct: 1.5, rateCapCents: 10000000, rateAbovePct: 0.1 } : a) };
  await go(`${base}/README.md`);
  await evaluate(`localStorage.setItem('finance-tools.workspace.v1', ${JSON.stringify(JSON.stringify({ ...envelope, config: rateConfig, ledger: idleLedger }))}); localStorage.removeItem('finance-tools.workspace.rejected'); true`);
  await go(`${base}/index.html`);
  const rate = await evaluate(`(() => { const box = document.querySelector('.rate-advice'); return { text: box?.textContent || '', rateInputs: [...document.querySelectorAll('#personal-settings label')].filter(l => l.textContent.includes('活存年利率')).length }; })()`);
  check('deposit rates: no advice without rates; with rates, advice moves 薪轉 money into the 1.5% account', !noRateAdvice && rate.text.includes('一年利息多約') && rate.text.includes('薪轉 →') && rate.rateInputs >= 2, JSON.stringify({ noRateAdvice, ...rate }));

  // floating cash flows (2026-11-03): a 30,000 trip on the card inside last cycle is real money but not living spend,
  // so it must not change the living budget or surface a suggestion (exclusion math: core.test.mjs)
  // 0.001 passes "> 0" but rounds to 0 cents: the form must refuse it (the only floating entry saved below is the trip)
  const tinyStatus = await evaluate(`(() => { document.querySelector('[data-tab=ledger]').click(); const box = document.querySelector('#floating-view');
    box.querySelector('input[type=number]').value = '0.001'; [...box.querySelectorAll('button')].find(b => b.textContent === '新增浮動收支').click();
    return box.querySelector('[role=status]')?.textContent || ''; })()`);
  await evaluate(`(() => { document.querySelector('[data-tab=ledger]').click(); const box = document.querySelector('#floating-view'); const [type, nature, acc] = box.querySelectorAll('select'); const set = (x, v) => { x.value = v; x.dispatchEvent(new Event('change', { bubbles: true })); };
    set(type, 'expense'); set(box.querySelector('select[aria-label=性質]'), '旅遊'); set(box.querySelector('select[aria-label=綁定帳戶]'), 'acc-card');
    box.querySelector('input[type=date]').value = '${ymBack(1)}-15'; box.querySelector('input[type=number]').value = '30000'; [...box.querySelectorAll('button')].find(b => b.textContent === '新增浮動收支').click(); return true; })()`);
  await go(`${base}/index.html`);
  const floating = await evaluate(`(() => { const all = JSON.parse(localStorage.getItem('finance-tools.workspace.v1')).ledger.entries.filter(x => x.floating), e = all[0]; return { n: all.length, e: e && [e.type, e.nature, e.account, e.amountCents, e.date].join('|'), view: document.querySelector('#floating-view')?.textContent.includes('支出｜旅遊') }; })()`);
  check('floating form refuses an amount that rounds to 0 cents', tinyStatus.includes('大於 0') && floating.n === 1, JSON.stringify({ tinyStatus, n: floating.n }));
  // editing a submitted floating entry (2026-12-11) writes back to the same id instead of adding a row; edit twice and
  // restore 30,000 so later checks see the same data. Second pass reloads first: the edit state must not survive a reload
  const editFloat = (yuan, note) => evaluate(`(() => { document.querySelector('[data-tab=ledger]').click(); const box = document.querySelector('#floating-view');
    [...box.querySelectorAll('tr[data-entry-id] button')].find(b => b.textContent === '編輯').click();
    const before = box.querySelector('input[type=number]').value, save = [...box.querySelectorAll('button')].find(b => b.textContent === '儲存修改');
    box.querySelector('input[type=number]').value = '${yuan}'; box.querySelector('input[aria-label=備註]').value = '${note}'; save.click();
    const all = JSON.parse(localStorage.getItem('finance-tools.workspace.v1')).ledger.entries.filter(x => x.floating);
    return { before, n: all.length, id: all[0]?.id, cents: all[0]?.amountCents, note: all[0]?.note, nature: all[0]?.nature, addBack: [...box.querySelectorAll('button')].some(b => b.textContent === '新增浮動收支') }; })()`);
  const floatId = await evaluate(`JSON.parse(localStorage.getItem('finance-tools.workspace.v1')).ledger.entries.find(x => x.floating)?.id`);
  const edit1 = await editFloat(28000, '改過');
  await go(`${base}/index.html`);
  const edit2 = await editFloat(30000, '');
  check('floating entry edits in place: same id, new amount and note, form back to add mode', edit1.before === '30000' && edit1.n === 1 && edit1.id === floatId && edit1.cents === -2800000 && edit1.note === '改過' && edit1.nature === '旅遊' && edit1.addBack
    && edit2.before === '28000' && edit2.n === 1 && edit2.id === floatId && edit2.cents === -3000000, JSON.stringify({ edit1, edit2 }));
  // fixed items are picked from dropdowns (2026-12-14): only the registration month is offered, a second pick locks the single amount box
  // two expense items for the month, whatever the sample holds, so the second pick really happens
  const beforePick = await evaluate(`localStorage.getItem('finance-tools.workspace.v1')`);
  await go(`${base}/README.md`);
  await evaluate(`(() => { const ws = JSON.parse(localStorage.getItem('finance-tools.workspace.v1'));
    ws.config.recurringCashFlows.push(...['pick-a', 'pick-b'].map((id, i) => ({ id, name: id, type: 'expense', amountCents: 100000 * (i + 1), dayOfMonth: 8 + i, accountId: 'acc-card', active: true })));
    localStorage.setItem('finance-tools.workspace.v1', JSON.stringify(ws)); return true; })()`);
  await go(`${base}/index.html`);
  const multiPick = await evaluate(`(() => { document.querySelector('[data-tab=ledger]').click(); const box = document.querySelector('#floating-view');
    const set = (x, v) => { x.value = v; x.dispatchEvent(new Event('change', { bubbles: true })); };
    set(box.querySelector('select[aria-label=浮動收支類型]'), 'expense'); set(box.querySelector('input[type=date]'), '${ymBack(1)}-15');
    const picks = () => [...box.querySelectorAll('.flow-picks select')], offered = [...picks()[0].options].slice(1), n = offered.length;
    const onlyMonth = offered.every(o => o.textContent.startsWith('${ymBack(1)}')), start = picks().length;
    if (n) set(picks()[0], offered[0].value);
    const grown = picks().length;
    if (n > 1) set(picks()[1], picks()[1].options[1].value);
    const locked = box.querySelector('input[type=number]').disabled;
    while (picks()[0].value) set(picks()[0], '');
    return { n, onlyMonth, start, grown, locked, free: !box.querySelector('input[type=number]').disabled }; })()`);
  check('fixed items are chosen from dropdowns: date month only, second pick locks the amount, clearing frees it', multiPick.n >= 2 && multiPick.start === 1 && multiPick.grown >= 2 && multiPick.onlyMonth && multiPick.free && multiPick.locked, JSON.stringify(multiPick));
  // an income item stays offered after it was recorded, so a second source adds its own entry
  await go(`${base}/README.md`);
  await evaluate(`(() => { const ws = JSON.parse(localStorage.getItem('finance-tools.workspace.v1'));
    ws.config.recurringCashFlows.push({ id: 'pick-pay', name: 'pick-pay', type: 'income', amountCents: 500000, dayOfMonth: 8, accountId: 'acc-card', active: true });
    localStorage.setItem('finance-tools.workspace.v1', JSON.stringify(ws)); return true; })()`);
  await go(`${base}/index.html`);
  const recordIncome = (yuan) => evaluate(`(() => { document.querySelector('[data-tab=ledger]').click(); const box = document.querySelector('#floating-view');
    const set = (x, v) => { x.value = v; x.dispatchEvent(new Event('change', { bubbles: true })); };
    set(box.querySelector('select[aria-label=浮動收支類型]'), 'income'); set(box.querySelector('input[type=date]'), '${ymBack(1)}-15');
    const sel = box.querySelector('.flow-picks select'), option = [...sel.options].find(o => o.textContent.includes('pick-pay'));
    if (!option) return { offered: false };
    set(sel, option.value);
    const amount = box.querySelector('input[type=number]'), prefilled = amount.value;
    amount.value = '${yuan}';
    [...box.querySelectorAll('button')].find(b => b.textContent === '新增浮動收支').click();
    const saved = JSON.parse(localStorage.getItem('finance-tools.workspace.v1')).ledger.entries.filter(e => e.recurringFlowId === 'pick-pay' && e.status === 'realized');
    return { offered: true, label: option.textContent, prefilled, saved: saved.map(e => e.amountCents).sort() }; })()`);
  const income1 = await recordIncome(5000);
  await go(`${base}/index.html`);
  const income2 = await recordIncome(800);
  check('a recorded income item can be chosen again and adds a second entry', income1.offered && income2.offered && income2.label.includes('已記 1 筆') && income2.prefilled === '' && JSON.stringify(income2.saved) === '[500000,80000]', JSON.stringify({ income1, income2 }));
  await go(`${base}/README.md`);
  await evaluate(`localStorage.setItem('finance-tools.workspace.v1', ${JSON.stringify(beforePick)}); true`);
  await go(`${base}/index.html`);
  const afterFloat = await spendView();
  check('floating expense saved from its own block, listed by nature, and kept out of living spend', floating.e === `expense|旅遊|acc-card|-3000000|${ymBack(1)}-15` && floating.view && afterFloat.slider === '15000' && !afterFloat.button && afterFloat.hint, JSON.stringify({ ...floating, button: afterFloat.button }));

  // trip budget (2026-10-22): days, people and a JPY item × rate drive the total; kept after reload; no stray "null" text
  await go(`${base}/index.html`);
  await evaluate(`document.querySelector('[data-tab=estimator]').click(); document.querySelector('[data-view-mode=detailed]')?.click(); true`);
  await pickScenario('trip_budget'); await sleep(80);
  const setTrip = async (sel, value) => { const ok = await evaluate(`(() => { const x = ${sel}; if (!x) return false; x.value = ${JSON.stringify(value)}; x.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`); await sleep(60); return ok; };
  const tripField = (label) => `[...document.querySelectorAll('#estimator-body .trip-settings .field')].find(f => f.querySelector('label')?.textContent === ${JSON.stringify(label)})?.querySelector('input')`;
  const lodgingRow = `[...document.querySelectorAll('#estimator-body tbody tr')].find(tr => tr.querySelector('input[type=text]')?.value === '住宿')`;
  const tripTyped = await setTrip(tripField('天數'), '5') && await setTrip(tripField('人數'), '2') && await setTrip(`document.querySelector('#trip-rate')`, '0.2')
    && await setTrip(`${lodgingRow}?.querySelector('.trip-currency')`, 'JPY') && await setTrip(`${lodgingRow}?.querySelector('input[type=number]')`, '20000');
  await go(`${base}/index.html`);
  await openEstimator();
  await pickScenario('trip_budget'); await sleep(80);
  const tripView = await evaluate(`({ lodging: ${lodgingRow}?.querySelector('.trip-subtotal')?.textContent, text: document.querySelector('#estimator-body').innerText })`);
  // 5 天 4 晚 2 人：機票 20,000＋住宿 ¥20,000×4×0.2＝16,000＋(210＋420＋2,100)×10＝27,300 → 63,300
  check('trip budget: 5 days × 2 people with a JPY lodging item totals 63,300 and survives reload', tripTyped && tripView.lodging === '16,000元' && tripView.text.includes('總額：63,300元') && !/\bnull\b/.test(tripView.text), JSON.stringify({ tripTyped, lodging: tripView.lodging, text: tripView.text.slice(0, 300) }));

  // target time (2026-10-23): every scenario offers 目標年紀／幾年後／年月; "3 years" is stored as a month and the chosen mode survives reload
  const missingTarget = [];
  for (const id of scenarioIds) { await pickScenario(id); await sleep(60); if (!(await evaluate(`!!document.querySelector('#estimator-body .target-time select')`))) missingTarget.push(id); }
  await pickScenario('buy_house'); await sleep(80);
  const targetSel = `document.querySelector('#estimator-body .target-time select')`, targetInput = `document.querySelector('#estimator-body .target-time input')`;
  const targetTyped = await setTrip(targetSel, 'years') && await setTrip(targetInput, '3');
  await go(`${base}/index.html`);
  await openEstimator();
  await pickScenario('buy_house'); await sleep(80);
  const targetView = await evaluate(`({ mode: ${targetSel}?.value, value: ${targetInput}?.value, note: ${targetSel}?.closest('.field')?.querySelector('small')?.textContent })`);
  const in3 = new Date(); const expectMonth = `${in3.getFullYear() + 3} 年 ${String(in3.getMonth() + 1).padStart(2, '0')} 月`;
  check('target time: every scenario has the age/years/month picker; 3 years ahead kept after reload', missingTarget.length === 0 && targetTyped && targetView.mode === 'years' && targetView.value === '3' && targetView.note?.startsWith(expectMonth), JSON.stringify({ missingTarget, targetTyped, targetView, expectMonth }));

  // legacy save (2026-12-12, every update applies to old data): accounts stored as a name array, entries naming the
  // account instead of its id, no summary cards. Load → edit the old floating entry → save → reload must keep it all
  const oldSaveConfig = structuredClone(sampleConfig);
  oldSaveConfig.accounts = ['華南', '示範帳戶A'];
  delete oldSaveConfig.dashboard?.summaryCards;
  const oldSaveLedger = { ...sampleLedger, entries: [...sampleLedger.entries,
    { id: 'legacy-inc', date: `${ymBack(1)}-05`, type: 'income', category: null, account: '華南', amountCents: 3000000, incomeSource: 'salary', essential: null, reimbursable: null },
    { id: 'legacy-float', date: `${ymBack(1)}-20`, type: 'expense', floating: true, nature: '旅遊', category: null, account: '華南', amountCents: -500000, incomeSource: null, essential: false, reimbursable: false, oneOff: true }] };
  await go(`${base}/README.md`);
  await evaluate(`localStorage.setItem('finance-tools.workspace.v1', ${JSON.stringify(JSON.stringify({ ...envelope, config: oldSaveConfig, ledger: oldSaveLedger }))}); localStorage.removeItem('finance-tools.workspace.rejected'); true`);
  await go(`${base}/index.html`);
  const legacyEdit = await evaluate(`(() => { document.querySelector('[data-tab=ledger]').click(); const box = document.querySelector('#floating-view');
    const row = box.querySelector('tr[data-entry-id="legacy-float"]'); if (!row) return { row: false };
    [...row.querySelectorAll('button')].find(b => b.textContent === '編輯').click();
    const acc = box.querySelector('select[aria-label=綁定帳戶]')?.value;
    box.querySelector('input[type=number]').value = '4500'; [...box.querySelectorAll('button')].find(b => b.textContent === '儲存修改').click();
    return { row: true, acc, oneOffShown: document.body.textContent.includes('一次性大額') }; })()`);
  await go(`${base}/index.html`);
  const legacyAfter = await evaluate(`(() => { const ws = JSON.parse(localStorage.getItem('finance-tools.workspace.v1')); const c = ws.config, by = (id) => ws.ledger.entries.find(e => e.id === id);
    return { rejected: localStorage.getItem('finance-tools.workspace.rejected') !== null, accounts: 'accounts' in c, hua: c.accountProfiles.find(a => a.name === '華南')?.id,
      inc: by('legacy-inc')?.account, float: [by('legacy-float')?.account, by('legacy-float')?.amountCents, by('legacy-float')?.status].join('|'),
      floats: ws.ledger.entries.filter(e => e.id === 'legacy-float').length, cards: (c.dashboard.summaryCards || []).length }; })()`);
  check('legacy save (account names, no summary cards): loads, old floating entry edits and survives reload with account ids',
    legacyEdit.row && legacyEdit.acc === 'legacy-1' && !legacyEdit.oneOffShown && !legacyAfter.rejected && !legacyAfter.accounts && legacyAfter.hua === 'legacy-1' && legacyAfter.inc === 'legacy-1'
    && legacyAfter.float === 'legacy-1|-450000|realized' && legacyAfter.floats === 1 && legacyAfter.cards > 0, JSON.stringify({ legacyEdit, legacyAfter }));

  // edit a general ledger entry: same id, saved back in place; untouched blank fields stay blank
  const editLedger = { ...sampleLedger, entries: [
    { id: 'ed-exp', date: `${ymBack(0)}-01`, type: 'expense', category: '餐飲', account: null, amountCents: -12000, feeCents: 1500, essential: false, reimbursable: false, status: 'realized', note: '舊備註', extra: 'keep' },
    { id: 'ed-tr', date: `${ymBack(1)}-02`, type: 'transfer', category: null, account: 'legacy-1', fromAccount: 'legacy-1', toAccount: 'legacy-2', amountCents: 100000, essential: null, reimbursable: null, status: 'realized', note: '' },
    { id: 'ed-plan', date: `${ymBack(0)}-03`, type: 'expense', category: '固定支出', account: null, amountCents: -5000, essential: true, reimbursable: false, status: 'projected', note: '' }] };
  const editConfig = structuredClone(sampleConfig);
  editConfig.accountProfiles = [{ id: 'legacy-1', name: '甲', nature: 'savings', initialBalanceCents: 0 }, { id: 'legacy-2', name: '乙', nature: 'savings', initialBalanceCents: 0 }];
  await go(`${base}/README.md`);
  await evaluate(`localStorage.setItem('finance-tools.workspace.v1', ${JSON.stringify(JSON.stringify({ ...envelope, config: editConfig, ledger: editLedger }))}); true`);
  await go(`${base}/index.html`);
  const edited = await evaluate(`(() => { document.querySelector('[data-tab=ledger]').click();
    const $ = (s) => document.querySelector(s);
    const btn = (id) => { const row = [...document.querySelectorAll('tr[data-entry-id="' + id + '"]')].find(r => !r.closest('#floating-view'));
      return row && [...row.querySelectorAll('button')].find(b => b.textContent === '編輯'); };
    const press = (text) => [...$('#ledger-form').querySelectorAll('button')].find(b => b.textContent === text).click();
    const planned = !!btn('ed-plan');
    btn('ed-exp').click(); $('#f-amount').value = '999'; press('取消');
    const afterCancel = $('#f-amount').value;
    btn('ed-exp').click(); const filled = [$('#f-amount').value, $('#f-fee').value, $('#f-note').value, $('#f-account').value].join('|');
    $('#f-amount').value = '200'; $('#f-note').value = '新備註'; press('儲存修改');
    btn('ed-tr').click(); $('#f-amount').value = '1500'; press('儲存修改');
    return { planned, afterCancel, filled }; })()`);
  await go(`${base}/index.html`);
  const editedSaved = await evaluate(`(() => { const list = JSON.parse(localStorage.getItem('finance-tools.workspace.v1')).ledger.entries;
    const x = list.find(e => e.id === 'ed-exp'), t = list.find(e => e.id === 'ed-tr');
    return { ids: list.map(e => e.id).filter(id => id.startsWith('ed-')).join(), exp: [x.amountCents, x.feeCents, x.note, x.account, x.essential, x.extra].join('|'), tr: [t.amountCents, t.fromAccount, t.toAccount].join('|') }; })()`);
  // deleting the row being edited must drop back to add mode, or saving would bring it back
  const afterDelete = await evaluate(`(() => { document.querySelector('[data-tab=ledger]').click();
    const press = (text) => [...document.querySelector('tr[data-entry-id="ed-tr"]').querySelectorAll('button')].find(b => b.textContent === text).click();
    press('編輯'); press('刪除');
    return [...document.querySelectorAll('#ledger-form button')].map(b => b.textContent).join(); })()`);
  check('ledger edit: cancel changes nothing; save keeps id, order, fee, blank account; projected rows have no edit button; deleting the edited row leaves add mode',
    !edited.planned && edited.afterCancel === '' && edited.filled === '120|15|舊備註|' && editedSaved.ids === 'ed-exp,ed-tr,ed-plan'
    && editedSaved.exp === '-20000|1500|新備註||false|keep' && editedSaved.tr === '150000|legacy-1|legacy-2' && afterDelete === '新增紀錄', JSON.stringify({ edited, editedSaved, afterDelete }));

  // 4b. a negative rate would be summed as 0 and get the whole workspace rejected on the next load: the form must refuse it
  dialogs.length = 0;
  const storedEntries = `JSON.stringify(JSON.parse(localStorage.getItem('finance-tools.workspace.v1')).ledger.entries)`;
  const beforeBadRate = await evaluate(storedEntries);
  await evaluate(`(() => { document.querySelector('[data-tab=ledger]').click();
    const $ = (s) => document.querySelector(s);
    const set = (s, v) => { $(s).value = v; $(s).dispatchEvent(new Event('change')); };
    const press = (text) => [...$('#ledger-form').querySelectorAll('button')].find(b => b.textContent === text).click();
    const fill = () => { set('#f-currency', 'EUR'); set('#f-rate', '-35'); set('#f-amount', '10'); };
    fill(); press('新增紀錄');
    [...document.querySelector('tr[data-entry-id="ed-exp"]').querySelectorAll('button')].find(b => b.textContent === '編輯').click();
    fill(); press('儲存修改');
    return true; })()`);
  await sleep(1500);
  const rateAlerts = dialogs.splice(0);
  await go(`${base}/index.html`);
  const afterBadRate = await evaluate(storedEntries);
  check('ledger form refuses a negative exchange rate on add and on edit; saved entries stay as they were',
    rateAlerts.length === 2 && rateAlerts.every(m => m.includes('外幣匯率必須大於 0')) && afterBadRate === beforeBadRate, JSON.stringify({ rateAlerts, changed: afterBadRate !== beforeBadRate }));
  dialogs.length = 0;

  // 5. framing: a page that embeds the app gets replaced by the app itself
  await go(`${base}/README.md`);
  await evaluate(`document.body.innerHTML = '<iframe src="index.html" width="400" height="300"></iframe>'; true`);
  await sleep(2500);
  const topUrl = await evaluate('location.href');
  check('embedding page busted to top-level app', topUrl.endsWith('/index.html'), topUrl);
} catch (err) { check('test harness', false, err.message); }
// own try: an earlier section that throws must not hide these results
try {
  // 6. browser-only failure paths from the 2026-12-05 red team (node --test cannot reach them)
  const WS_KEY = 'finance-tools.workspace.v1';
  const storedEnvelope = () => evaluate(`JSON.parse(localStorage.getItem('${WS_KEY}'))`);

  // 6a. two tabs: when another tab saves newer data, this tab must not write its old copy back over it
  //     hidden tab → reloads with the new data; visible tab → stops saving and says why. Round 1 removes an entry in
  //     the other tab, round 2 puts it back, so each round's newer data differs from what this tab holds.
  let movedEntry = null;
  for (const mode of ['hidden', 'visible']) {
    await go(`${base}/index.html`);
    await evaluate('window.__sameDocument = 1; true');
    const tabB = await (await fetch(`http://127.0.0.1:${port}/json/new?${base}/README.md`, { method: 'PUT' })).json();
    const wsB = new WebSocket(tabB.webSocketDebuggerUrl);
    await new Promise((r) => wsB.addEventListener('open', r));
    await sleep(1500);
    if (mode === 'visible') await send('Page.bringToFront');
    // under load tab B may still be on about:blank; wait until it holds the app's storage before editing it
    const visibility = await evaluate('document.visibilityState');
    const evalB = (expr) => new Promise((resolve, reject) => {
      wsB.addEventListener('message', function onMsg(m) { const d = JSON.parse(m.data); if (d.id !== 1) return; wsB.removeEventListener('message', onMsg); d.result?.exceptionDetails ? reject(new Error(d.result.exceptionDetails.text)) : resolve(d.result?.result?.value); });
      wsB.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true } }));
    });
    for (let i = 0; i < 40 && !(await evalB(`location.href.includes('/README.md') && !!localStorage.getItem('${WS_KEY}')`)); i++) await sleep(250);
    const edit = movedEntry ? `env.ledger.entries.unshift(${JSON.stringify(movedEntry)}); const moved = null` : 'const moved = env.ledger.entries.shift()';
    const result = await evalB(`(() => { const env = JSON.parse(localStorage.getItem('${WS_KEY}')); ${edit}; env.savedAt = new Date().toISOString(); localStorage.setItem('${WS_KEY}', JSON.stringify(env)); return { moved, ids: env.ledger.entries.map(e => e.id) }; })()`);
    if (result.moved) movedEntry = result.moved;
    await sleep(1500);
    // a hidden tab reloads when it notices the newer data; give a loaded machine up to 10 s, a visible tab must not reload so it only gets the fixed wait
    for (let i = 0; i < 20 && mode === 'hidden' && !(await evaluate('window.__sameDocument !== 1')); i++) await sleep(500);
    const reloadedA = await evaluate('window.__sameDocument !== 1');
    const savedFromA = await evaluate('Promise.resolve(IO.saveNow()).then(v => !!v)');
    await sleep(500);
    const afterIds = (await storedEnvelope()).ledger.entries.map((e) => e.id);
    const tabNotice = await evaluate(`document.querySelector('#storage-status-text')?.textContent || ''`);
    const expectBranch = mode === 'hidden' ? reloadedA : (!reloadedA && !savedFromA && tabNotice.includes('另一個分頁'));
    check(`two tabs (this tab ${mode}): other tab's newer data is not overwritten`, !!movedEntry && JSON.stringify(afterIds) === JSON.stringify(result.ids) && visibility === mode && expectBranch,
      JSON.stringify({ visibility, reloadedA, savedFromA, tabNotice, afterIds, expected: result.ids }));
    wsB.close();
    await fetch(`http://127.0.0.1:${port}/json/close/${tabB.id}`);
  }

  // 6b. localStorage full: the save failure must show, the leave warning must fire, and freeing space must save again
  await go(`${base}/index.html`);
  const quota = await evaluate(`(() => {
    const keep = localStorage.getItem('${WS_KEY}');
    localStorage.removeItem('${WS_KEY}');
    let i = 0;
    for (let size = 1 << 20; size >= 64;) { try { localStorage.setItem('probe-fill-' + i, 'x'.repeat(size)); i++; } catch { size >>= 1; } }
    IO.markDirty();
    const failText = document.querySelector('#storage-status-text').textContent;
    const savedWhileFull = localStorage.getItem('${WS_KEY}') !== null;
    const leave = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leave);
    for (let k = 0; k < i; k++) localStorage.removeItem('probe-fill-' + k);
    IO.markDirty();
    const restored = JSON.parse(localStorage.getItem('${WS_KEY}') || 'null');
    return { fillers: i, failText, savedWhileFull, warned: leave.defaultPrevented, restoredEntries: restored?.ledger?.entries?.length ?? -1, keptEntries: JSON.parse(keep).ledger.entries.length };
  })()`);
  check('localStorage full: failure shown, leave warning fires, saves again after space frees', quota.fillers > 0 && !quota.savedWhileFull && quota.failText.includes('自動保存失敗') && quota.warned && quota.restoredEntries === quota.keptEntries, JSON.stringify(quota));

  // 6c. bound file loses write permission (Chrome drops it on restart, 2026-11-02 incident). Headless Chrome cannot
  //     show the real save picker or revoke a real grant, so a stand-in handle reports 'prompt' until a real click grants it.
  // after ~10 MB of churn in 6b, Chrome can deliver the last storage event late, into the next page of this tab;
  // that page would then (correctly) refuse to save as if another tab wrote. Let it drain first.
  await sleep(3000);
  await go(`${base}/index.html`);
  const fresh = await evaluate(`document.querySelector('#storage-status-text').textContent`);
  if (fresh.includes('另一個分頁')) throw new Error('6c started on a page already marked stale by a leftover storage event');
  await evaluate(`(() => {
    window.__file = { permission: 'prompt', requested: 0, written: '' };
    const handle = { name: 'probe.json', kind: 'file',
      queryPermission: async () => __file.permission,
      requestPermission: async () => { __file.requested++; __file.permission = 'granted'; return 'granted'; },
      createWritable: async () => { let buf = ''; return { write: async (s) => { buf += s; }, close: async () => { __file.written = buf; } }; } };
    window.showSaveFilePicker = async () => handle;
    return true;
  })()`);
  // storing the stand-in in IndexedDB fails (not cloneable); the handle is already active for this page, which is what is tested
  await evaluate('IO.bindWorkspaceFile().catch(() => null).then(() => true)');
  await evaluate('IO.markDirty(); true');
  await sleep(500);
  const revoked = await evaluate(`({ info: IO.getBindingInfo(), indicator: document.querySelector('#save-indicator-text')?.textContent || '', file: { ...__file } })`);
  // a real mouse click (CDP input = user gesture) is what the browser requires before asking for permission again
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 5, y: 5, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 5, y: 5, button: 'left', clickCount: 1 });
  await sleep(800);
  const regranted = await evaluate(`({ info: IO.getBindingInfo(), file: { requested: __file.requested, hasLedger: !!JSON.parse(__file.written || '{}').ledger } })`);
  check('bound file permission lost: shown as not updated, next click re-asks and writes the data', revoked.info.fileStale && revoked.indicator.includes('未更新') && revoked.file.written === ''
    && regranted.file.requested >= 1 && regranted.file.hasLedger && !regranted.info.fileStale, JSON.stringify({ revoked, regranted }));
  await evaluate('IO.unbindWorkspaceFile().then(() => true)');

  // 6d. service worker update: a deploy that bumps the cache name replaces the old cache and keeps the saved data
  const beforeUpdate = await storedEnvelope();
  deployed['sw.js'] = fs.readFileSync(path.join(root, 'sw.js'), 'utf8').replace(/moneypath-static-v\d+/, 'moneypath-static-vprobe');
  await go(`${base}/index.html`);
  let cacheKeys = [];
  for (let i = 0; i < 20 && !(cacheKeys.length === 1 && cacheKeys[0] === 'moneypath-static-vprobe'); i++) { await sleep(500); cacheKeys = await evaluate('caches.keys()'); }
  await send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await go(`${base}/index.html`);
  const offlineAfterUpdate = await evaluate(`!!document.querySelector('#panel-health') && typeof App === 'object'`);
  await send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  const afterUpdate = await storedEnvelope();
  check('service worker update: old cache removed, offline still works, saved data unchanged', cacheKeys.length === 1 && cacheKeys[0] === 'moneypath-static-vprobe' && offlineAfterUpdate
    && JSON.stringify(afterUpdate.ledger) === JSON.stringify(beforeUpdate.ledger) && JSON.stringify(afterUpdate.config) === JSON.stringify(beforeUpdate.config), JSON.stringify({ cacheKeys, offlineAfterUpdate }));
  delete deployed['sw.js'];
  // 6e. partial import: a ledger that does not match the current settings is refused, so the next load still works
  const importFile = async (data) => {
    dialogs.length = 0;
    await evaluate(`(() => { const t = new DataTransfer(); t.items.add(new File([${JSON.stringify(JSON.stringify(data))}], 'part.json', { type: 'application/json' })); const i = document.querySelector('#import-file'); i.files = t.files; i.dispatchEvent(new Event('change')); return true; })()`);
    await sleep(1500);
    return dialogs.join(' | ');
  };
  await go(`${base}/index.html`);
  const beforeImport = await storedEnvelope();
  const foreignLedger = structuredClone(beforeImport.ledger);
  foreignLedger.entries.push({ ...JSON.parse(fs.readFileSync(path.join(root, 'sample-data/ledger.sample.json'), 'utf8')).entries[0], id: 'other-device-entry', account: 'acc-other-device' });
  const refused = await importFile(foreignLedger);
  await go(`${base}/index.html`);
  const afterRefused = await storedEnvelope();
  check('partial import: ledger pointing at unknown accounts is refused and saved data survives a reload', refused.includes('沒有匯入')
    && JSON.stringify(afterRefused.ledger) === JSON.stringify(beforeImport.ledger) && await evaluate(`localStorage.getItem('finance-tools.workspace.rejected') === null`), refused.slice(0, 200));
  const accepted = await importFile(beforeImport.ledger);
  check('partial import: matching ledger is still accepted', accepted.includes('帳本資料已匯入'), accepted.slice(0, 200));
} catch (err) { check('red-team browser paths harness', false, err.message); }
// own try again so a failure above cannot hide the phone-width result
try {
  // 7. phone width (390px): html{overflow-x:hidden} silently clips an unwrapped wide table, so check each table is
  //    wrapped in .table-scroll or fits, and the page does not scroll sideways. A goal is set so the 固定情境 table renders.
  await go(`${base}/README.md`);
  const phoneLedger = JSON.parse(fs.readFileSync(path.join(root, 'sample-data/ledger.sample.json'), 'utf8'));
  const phoneConfig = JSON.parse(fs.readFileSync(path.join(root, 'sample-data/config.sample.json'), 'utf8'));
  phoneConfig.quickPlan = { ...(phoneConfig.quickPlan || {}), goalScenarioId: 'manual', goalAmountTodayCents: 1234500000, goalTargetMonth: '2030-06' };
  await evaluate(`localStorage.setItem('finance-tools.workspace.v1', ${JSON.stringify(JSON.stringify({ schemaVersion: 1, savedAt: '2026-10-01T00:00:00.000Z', config: phoneConfig, ledger: phoneLedger }))}); true`);
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await go(`${base}/index.html`);
  const phoneProbe = `(() => { document.querySelectorAll('details').forEach((x) => x.open = true); const vw = document.documentElement.clientWidth;
    const unwrapped = [...document.querySelectorAll('table')].filter((t) => t.offsetParent && !t.closest('.table-scroll') && t.getBoundingClientRect().width > vw + 1).map((t) => t.className || 'table');
    return { sw: document.documentElement.scrollWidth, vw, unwrapped, fixed: [...document.querySelectorAll('h3')].some((h) => h.textContent.includes('固定情境')) }; })()`;
  const phone = [], rateShockText = [];
  for (const mode of ['simple', 'detailed']) {
    await evaluate(`document.querySelector('.view-mode-btn[data-view-mode=${mode}]').click(); true`);
    for (const tab of ['health', 'ledger', 'estimator', 'wage']) {
      await evaluate(`document.querySelector('[data-tab=${tab}]').click(); true`);
      await sleep(600);
      if (tab === 'estimator') {
        // Compare mode replaces the single-scenario view, so read the mortgage block before switching it on.
        await evaluate(`(() => { const c = document.querySelector('#compare-toggle'); c.checked = false; c.dispatchEvent(new Event('change')); const s = document.querySelector('#scenario-select'); s.value = 'buy_house'; s.dispatchEvent(new Event('change')); return true; })()`);
        await sleep(400);
        rateShockText.push(await evaluate(`document.querySelector('.mortgage-stress')?.textContent || ''`));
        await evaluate(`(() => { const c = document.querySelector('#compare-toggle'); c.checked = true; c.dispatchEvent(new Event('change')); return true; })()`);
        await sleep(400);
      }
      const r = await evaluate(phoneProbe);
      phone.push({ mode, tab, sw: r.sw, vw: r.vw, unwrapped: r.unwrapped, fixed: r.fixed });
    }
  }
  const phoneBad = phone.filter((p) => p.sw > p.vw || p.unwrapped.length);
  check('390px: no sideways page scroll or unwrapped wide table, both modes, all four tabs', phoneBad.length === 0 && phone.some((p) => p.mode === 'detailed' && p.tab === 'health' && p.fixed), JSON.stringify(phoneBad.length ? phoneBad : phone.filter((p) => p.fixed)));
  // Rate-shock rows come from PLANNING_RULES.stressCases.loanRateShocks; both must still render after loading a saved workspace.
  check('mortgage rate-shock rows render from stressCases, both modes', rateShockText.length === 2 && rateShockText.every((t) => t.includes('升 1%：') && t.includes('升 2%：')), JSON.stringify(rateShockText));
  await send('Emulation.clearDeviceMetricsOverride');
} catch (err) { check('phone width harness', false, err.message); }
finally {
  try { ws?.close(); } catch {}
  // Windows 上 proc.kill() 只殺主行程，子行程會留著佔住除錯埠，下次執行就卡住
  if (process.platform === 'win32') spawn('taskkill', ['/T', '/F', '/PID', String(proc.pid)], { stdio: 'ignore' }); else proc.kill();
  server.close();
  await sleep(1500);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}
console.log(`${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
