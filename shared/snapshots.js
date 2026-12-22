// snapshots.js — 帳戶核對模式：不逐筆記帳，只定期記下各帳戶餘額，推算每段期間用掉多少。
// 純函式、不碰畫面（tests/core.test.mjs 用 Node 直接測）。金額一律整數「分」。
//
// 推算方式（每個帳戶、每段期間）：
//   應存入 = 期間內依「固定出入帳」計畫進帳的金額（收入入帳、儲蓄轉入 − 儲蓄轉出）
//   推算流出 = 期初餘額 + 應存入 − 期末餘額
//   其中固定支出 = 計畫中從這個帳戶扣的固定支出；生活花費 = 推算流出 − 固定支出
// 推算流出為負時是「多出」（利息、退款、計畫外收入），不當成負的支出。
// 帳戶互轉沒有記錄時，單一帳戶會一邊多花、一邊多存，但全部帳戶加總不受影響，所以總覽以加總為主。
// 新增的帳戶（第一次出現在核對紀錄）：使用者填了期初餘額（snapshot.openings）就用它；沒填期初就整期不計入並提示補填，不拿 0 充數。
// 某次漏填的帳戶：用上次已知餘額銜接到下次有填的那期（bridged），中間的金流不丟掉。
// 這次沒填期末的帳戶，本期不計入。
// 核對日期不固定（月初、月中都可能），比較各期時用每 30 天的換算值。

const Snapshots = (() => {
  const DAY = 86400000;
  // 對不上的金額不到 1 元（100 分）是外幣換算的進位尾差：新台幣沒有比元更小的單位，不當成漏記、也不拿去配推算轉帳
  const snapNoise = (cents) => (Math.abs(cents) < 100 ? 0 : cents);
  // 「每 30 天」的唯一換算：不滿 14 天放大單日花費太多，全站一律不推估（回 null，畫面改列實際金額）
  const MIN_PER30_DAYS = 14;
  const per30Of = (cents, days) => (days >= MIN_PER30_DAYS ? Math.round(cents * 30 / days) : null);
  const UNASSIGNED = '__unassigned__'; // planned() 裡「沒指定帳戶的固定支出」的鍵，不是真的帳戶
  const dateValue = (s) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));

  // 期間 (from, to] 內有幾次「每月第 day 日」：月底較短時算在當月最後一天
  const occurrences = (day, from, to) => {
    let n = 0;
    const start = new Date(dateValue(from)), end = dateValue(to);
    for (let y = start.getUTCFullYear(), m = start.getUTCMonth(); ; m++) {
      const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
      const d = Date.UTC(y, m, Math.min(Math.max(1, Math.trunc(day || 1)), last));
      if (d > end) break;
      if (d > dateValue(from)) n++;
    }
    return n;
  };

  // 一段期間 (from, to] 內各帳戶依計畫的進出：{ [accountId]: { inCents, fixedOutCents } }
  // items 必須是 Money.calcRecurringMonthly 算好的固定項目（已排除停用、帶換算後金額）；
  // 每一筆的日期與金額取自 Money.flowEvents（與帳本預測帳目同一份排程：非月繳只算繳款月、租屋按繳租月、租屋補助入帳）。
  // money.js 載入在後，呼叫時才取用
  // entries（可省略）：已「確認入帳」的排程帳目（同 id、status realized）改過金額時，以實際金額為準；
  // 不然差額會落進生活花費，還被誤判成漏記。沒確認的仍用排程金額。
  const planned = (items, from, to, entries = null) => {
    const out = {};
    const add = (id, key, cents) => {
      if (!id) return; // 轉出方沒帳戶的儲蓄無從扣款，略過
      out[id] = out[id] || { inCents: 0, fixedOutCents: 0, savingCents: 0 };
      out[id][key] += cents;
    };
    // 已確認入帳的排程帳目以「實際」為準：日期、帳戶、金額都可能被使用者改過，事後也可能停用或刪掉原固定項目，
    // 所以直接依帳目本身計入、不看排程事件；只有金額無法換算（缺匯率）或為 0 時才退回排程金額。
    const actuals = [], moved = [];
    for (const e of entries || []) {
      if (!e.recurringFlowId || e.status !== 'realized') continue;
      // A confirmed saving is recorded as a transfer: its real amount and accounts replace the schedule
      if (e.type === 'transfer') { const deltas = Money.entryDeltas(e); if (deltas.length) moved.push({ e, deltas }); continue; }
      if (e.type !== 'expense' && e.type !== 'income') continue;
      const cents = Money.entryTWDCents(e);
      if (Number.isInteger(cents) && cents !== 0) actuals.push({ e, cents });
    }
    const actualIds = new Set([...actuals, ...moved].map(x => x.e.id));
    for (const { e, deltas } of moved) if (e.date > from && e.date <= to) for (const [id, cents] of deltas) add(id, 'savingCents', cents);
    const dayAfter = Money.ymd(new Date(+from.slice(0, 4), +from.slice(5, 7) - 1, +from.slice(8, 10) + 1));
    for (const ev of Money.flowEvents(items, dayAfter, to)) {
      if (actualIds.has(ev.id)) continue;
      // 沒指定帳戶的收入／儲蓄入帳記在 UNASSIGNED：不進任何帳戶的推算，但會在「為什麼對不上帳」提示
      if (ev.type === 'income') add(ev.accountId || UNASSIGNED, 'inCents', ev.cents);
      // Saving is a transfer, not income. With only one side known, leave it to balance inference and report it
      else if (ev.type === 'saving') {
        if (ev.accountId) { add(ev.accountId, 'savingCents', ev.cents); add(ev.fromAccountId, 'savingCents', -ev.cents); }
        else add(UNASSIGNED, 'savingCents', ev.cents);
      }
      else if (ev.type === 'expense') add(ev.accountId || UNASSIGNED, 'fixedOutCents', ev.cents); // 沒指定帳戶也要算進固定支出
    }
    for (const { e, cents } of actuals) {
      if (!(e.date > from && e.date <= to)) continue;
      const key = e.account || UNASSIGNED; // 沒選帳戶的實際入帳仍用實際金額與日期
      if (e.type === 'income') add(key, 'inCents', Math.abs(cents));
      else add(key, 'fixedOutCents', Math.abs(cents));
    }
    return out;
  };

  // 一組「對不上的金額」（正＝多出、負＝少了）配成帳戶互轉：先一對一同額，再一邊對另外幾邊加總（最多 10 個帳戶內窮舉）。
  //   回傳 [{ fromAccountId, toAccountId, cents }]；配不上的留給呼叫端報漏記
  const pairResiduals = (list) => {
    const out = [];
    let neg = list.filter(x => x.cents < 0).map(x => ({ id: x.id, c: -x.cents }));
    let pos = list.filter(x => x.cents > 0).map(x => ({ id: x.id, c: x.cents }));
    const take = (from, to, cents) => out.push({ fromAccountId: from, toAccountId: to, cents });
    for (const n of [...neg]) {
      const p = pos.find(x => x.c === n.c);
      if (!p) continue;
      take(n.id, p.id, n.c); neg = neg.filter(x => x !== n); pos = pos.filter(x => x !== p);
    }
    // 在 many 裡找加總剛好等於 target 的子集（至少 2 個）
    const subset = (many, target) => {
      if (many.length < 2 || many.length > 10) return null;
      for (let mask = 1; mask < (1 << many.length); mask++) {
        const pick = many.filter((_, i) => mask & (1 << i));
        if (pick.length >= 2 && pick.reduce((s, x) => s + x.c, 0) === target) return pick;
      }
      return null;
    };
    for (const n of [...neg]) {
      const pick = subset(pos, n.c);
      if (!pick) continue;
      pick.forEach(p => take(n.id, p.id, p.c)); neg = neg.filter(x => x !== n); pos = pos.filter(x => !pick.includes(x));
    }
    for (const p of [...pos]) {
      const pick = subset(neg, p.c);
      if (!pick) continue;
      pick.forEach(n => take(n.id, p.id, n.c)); pos = pos.filter(x => x !== p); neg = neg.filter(x => !pick.includes(x));
    }
    // 沒記到的只有「真實餐飲花費」與「轉帳」（其餘收支都會記）：多出的錢一定是轉入，錢從哪來由少掉的帳戶補，
    //   多出的部分（含餐飲均分到不同帳戶）仍是沒記的支出，留給呼叫端報漏記。
    //   每筆轉入由「剩餘額度加總剛好夠、又最接近」的轉出帳戶組成（最多 10 個帳戶窮舉，超過就由大到小湊），大的先扣
    const cap = new Map(neg.map(n => [n, n.c]));
    for (const p of [...pos].sort((a, b) => b.c - a.c)) {
      const open = neg.filter(n => cap.get(n) > 0);
      let best = null;
      if (open.length <= 10) {
        for (let mask = 1; mask < (1 << open.length); mask++) {
          const pick = open.filter((_, i) => mask & (1 << i));
          const total = pick.reduce((s, x) => s + cap.get(x), 0);
          if (total >= p.c && (!best || total < best.total || (total === best.total && pick.length < best.pick.length))) best = { pick, total };
        }
      } else {
        const pick = []; let total = 0;
        for (const n of [...open].sort((a, b) => cap.get(b) - cap.get(a))) { if (total >= p.c) break; pick.push(n); total += cap.get(n); }
        if (total >= p.c) best = { pick, total };
      }
      if (!best) continue;
      let left = p.c;
      for (const n of [...best.pick].sort((a, b) => cap.get(b) - cap.get(a))) {
        const use = Math.min(left, cap.get(n));
        if (use <= 0) break;
        take(n.id, p.id, use); cap.set(n, cap.get(n) - use); left -= use;
      }
      pos = pos.filter(x => x !== p);
    }
    neg = neg.filter(n => cap.get(n) > 0).map(n => ({ id: n.id, c: cap.get(n) }));
    // 只剩一減一增、轉入比轉出多不到一成：利息、退款等小額收入，轉帳照小的那邊記，差額單獨列為「真正差異」（總額不變）
    if (neg.length === 1 && pos.length === 1 && pos[0].c > neg[0].c) {
      const lo = Math.min(neg[0].c, pos[0].c), hi = Math.max(neg[0].c, pos[0].c);
      if (lo * 10 >= hi * 9) out.push({ fromAccountId: neg[0].id, toAccountId: pos[0].id, cents: lo, diffCents: neg[0].c - pos[0].c });
    }
    return out;
  };

  // 相鄰兩次核對之間的期間，最新的在前。期初＝這個帳戶上次已知的餘額；中間漏填過就從那天銜接（bridged，收支一併算到這期）。
  //   第一次出現的帳戶期初用 openings，沒填就整期不計入並提示，不當 0。
  // 給 entries 時自動對帳：total.shortCents／overCents（少記的支出／收入，不互抵）＝餘額變化−排程收支−期間內手記帳目（Money.entryDeltas），
  //   只算兩次都有填的帳戶；手記的固定收支已由 Planning.fixedEntryMatch 配對排除，不重複扣。負數＝有花費沒記到
  //   另給 total.floatingInCents／floatingOutCents（浮動收支）；livingCents＝spentCents−固定支出−浮動支出
  const periods = (snapshots, flows, entries = null, scopeIds = null) => {
    const sorted = [...(snapshots || [])].sort((a, b) => a.date.localeCompare(b.date));
    const result = [];
    const last = new Map(); // account id -> latest known balance and its date
    for (let i = 1; i < sorted.length; i++) {
      const a = sorted[i - 1], b = sorted[i];
      for (const [id, cents] of Object.entries(a.balances || {})) if (Number.isInteger(cents)) last.set(id, { date: a.date, cents });
      const days = Math.round((dateValue(b.date) - dateValue(a.date)) / DAY);
      const plan = planned(flows, a.date, b.date, entries);
      const plans = new Map([[a.date, plan]]);
      const planSince = (from) => plans.get(from) || plans.set(from, planned(flows, from, b.date, entries)).get(from);
      const waiting = []; // first seen here without an opening balance: excluded until the next period
      const accounts = Object.keys(b.balances || {})
        .filter((id) => Number.isInteger(b.balances[id]))
        .flatMap((id) => {
          const prev = last.get(id), opening = b.openings?.[id];
          if (!prev && !Number.isInteger(opening)) { waiting.push(id); return []; }
          const since = prev ? prev.date : a.date;
          const startCents = prev ? prev.cents : opening, endCents = b.balances[id];
          const { inCents = 0, fixedOutCents = 0, savingCents = 0 } = planSince(since)[id] || {};
          return [{ id, since, bridged: since !== a.date, inScope: !scopeIds || scopeIds.has(id), startCents, endCents, changeCents: endCents - startCents,
                    inCents, fixedOutCents, savingCents, outflowCents: startCents + inCents + savingCents - endCents }];
        });
      // A bridged account takes its entries from its own last known date
      const sinceOf = new Map(accounts.map(x => [x.id, x.since]));
      const earliest = accounts.reduce((min, x) => x.since < min ? x.since : min, a.date);
      const inWindow = (e, id) => e.date > (sinceOf.get(id) || a.date) && e.date <= b.date;
      // scopeIds（可省略）：支出、固定、浮動、生活、收入全部只算這些帳戶，數字之間才加得起來；其他帳戶（例如投資、
      //   緊急預備金）的市價與利息變動不混進來，和它們之間的轉帳視為資金移動。沒給＝所有有填餘額的帳戶
      const counted = accounts.filter(x => x.inScope);
      const sum = (key) => counted.reduce((s, x) => s + x[key], 0);
      const total = { startCents: sum('startCents'), endCents: sum('endCents'), changeCents: sum('changeCents'),
                      inCents: sum('inCents'), fixedOutCents: sum('fixedOutCents'), outflowCents: sum('outflowCents') };
      // 沒指定帳戶的固定支出與收入：從哪個帳戶進出不明，但錢一定已含在某個餘額裡，所以要算到，否則整筆消失
      const unassignedFixed = plan[UNASSIGNED]?.fixedOutCents || 0;
      total.fixedOutCents += unassignedFixed;
      let unassignedIn = plan[UNASSIGNED]?.inCents || 0;
      let floatingOutCents = 0;
      const extraTransfer = new Map(); // 推算出、帳本還沒寫入的互轉
      const issues = [];
      let matchedIds = new Set();
      if (entries) {
        const nextDay = (ymd) => Money.ymd(new Date(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10) + 1));
        const { matched } = Planning.fixedEntryMatch({ entries, items: flows, from: nextDay(earliest), to: nextDay(b.date) });
        matchedIds = matched;
        const noAccount = entries.filter(e => !e.account && e.type !== 'transfer' && e.status !== 'projected' && !e.recurringFlowId && !matched.has(e.id) && e.date > a.date && e.date <= b.date);
        unassignedIn += Money.sumLedger(noAccount).incomeCents;
        floatingOutCents += Money.sumLedger(noAccount.filter(e => e.floating)).expenseCents;
        const resid = new Map(accounts.map(x => [x.id, x.changeCents - x.inCents - x.savingCents + x.fixedOutCents]));
        // Floating expenses are part of spending but not of living costs; floating income is income
        const all = new Set(counted.map(x => x.id));
        let floatingInCents = 0, noRate = 0;
        const recorded = [];
        for (const e of entries) {
          if (e.status === 'projected' || !(e.date > earliest && e.date <= b.date)) continue;
          const current = e.date > a.date; // older entries only matter to bridged accounts
          // 缺匯率的帳目（含固定收支的實際入帳）一律提示，不能靜默改用排程金額
          if (current && e.type !== 'wishlist' && Money.entryTWDCents(e) === null) noRate++;
          if (e.recurringFlowId || matched.has(e.id)) continue;
          if (current && e.inferredFromSnapshot) recorded.push({ code: 'inferredTransfer', recorded: true, entryId: e.id, fromAccountId: e.fromAccount, toAccountId: e.toAccount, cents: Math.abs(e.amountCents) });
          for (const [id, cents] of Money.entryDeltas(e)) {
            if (!resid.has(id) || !inWindow(e, id)) continue;
            resid.set(id, resid.get(id) - cents);
            // 轉帳不算浮動收支（標了也一樣），否則同一筆在轉帳和浮動各扣一次
            if (!all.has(id) || !e.floating || e.type === 'transfer') continue;
            if (cents > 0) floatingInCents += cents; else floatingOutCents -= cents;
          }
        }
        for (const x of accounts) {
          x.unrecordedCents = resid.has(x.id) ? snapNoise(resid.get(x.id)) : null;
        }
        total.floatingInCents = floatingInCents;
        total.floatingOutCents = floatingOutCents;
        // 為什麼對不上：只列程式查得到的原因，每項附帳戶與金額，畫面逐項顯示
        // 推算轉帳：對不上的部分剛好互相抵銷（一邊少 X、另一邊多 X；或一邊少 X＝另外幾邊各多一些加總 X），就是沒記的帳戶互轉，不是漏記收支。
        //   配到的不再報漏記，視同轉帳（另一端不在計入範圍時就是資金移動，不是花費）。寫進帳本由 syncInferred 做
        const inferred = pairResiduals(accounts.filter(x => x.unrecordedCents).map(x => ({ id: x.id, cents: x.unrecordedCents })));
        const pairedIds = new Set();
        const diffIds = new Set(); // 轉入比轉出多的近似配對：差額由 transferDiff 說明，不再重複報漏記
        for (const t of inferred) {
          pairedIds.add(t.fromAccountId); pairedIds.add(t.toAccountId);
          if (t.diffCents) { diffIds.add(t.fromAccountId); diffIds.add(t.toAccountId); }
          extraTransfer.set(t.fromAccountId, (extraTransfer.get(t.fromAccountId) || 0) - t.cents);
          extraTransfer.set(t.toAccountId, (extraTransfer.get(t.toAccountId) || 0) + t.cents);
        }
        // Total gap = what the recorded items still do not explain: inferred transfers and items with no account are explained
        const gaps = [...resid].filter(([id]) => all.has(id)).map(([id, v]) => snapNoise(v - (extraTransfer.get(id) || 0)));
        // Accounts short of money and accounts with extra money are reported apart, never netted against each other.
        // Items with no account explain their own side first; what they over-explain becomes a gap on the other side
        const short = gaps.filter(v => v < 0).reduce((s, v) => s + v, 0) + unassignedFixed + Money.sumLedger(noAccount).expenseCents;
        const over = gaps.filter(v => v > 0).reduce((s, v) => s + v, 0) - unassignedIn;
        total.shortCents = snapNoise(Math.min(0, short) + Math.min(0, over));
        total.overCents = snapNoise(Math.max(0, over) + Math.max(0, short));
        total.unrecordedCents = total.shortCents + total.overCents;
        total.inferredTransfers = inferred;
        for (const t of inferred) issues.push({ code: 'inferredTransfer', fromAccountId: t.fromAccountId, toAccountId: t.toAccountId, cents: t.cents });
        // 轉出與轉入金額不一致：正＝轉出比收到多（手續費或另有支出），負＝收到比轉出多
        for (const t of inferred) if (t.diffCents) issues.push({ code: 'transferDiff', fromAccountId: t.fromAccountId, toAccountId: t.toAccountId, cents: t.diffCents });
        issues.push(...recorded);
        for (const x of accounts) {
          const left = x.unrecordedCents === null ? 0 : snapNoise(x.unrecordedCents - (extraTransfer.get(x.id) || 0)); // 轉帳配走後還剩的才是漏記（例如多轉出的餐飲花費）
          if (x.inScope && left && !diffIds.has(x.id)) issues.push({ code: left < 0 ? 'missingSpend' : 'missingIncome', accountId: x.id, cents: left });
          if (!x.inScope && x.fixedOutCents) issues.push({ code: 'fixedOutOfScope', accountId: x.id, cents: -x.fixedOutCents });
          if (x.bridged) issues.push({ code: 'bridged', accountId: x.id, since: x.since, cents: x.startCents });
        }
        for (const id of waiting) issues.push({ code: 'newAccount', accountId: id, cents: b.balances[id] });
        if (plan[UNASSIGNED]?.savingCents) issues.push({ code: 'savingOneSide', cents: plan[UNASSIGNED].savingCents });
        const seenNow = new Set(accounts.map(x => x.id));
        for (const id of Object.keys(plan)) if (id !== UNASSIGNED && plan[id].inCents && !seenNow.has(id)) issues.push({ code: 'incomeNotCounted', accountId: id, cents: plan[id].inCents });
        // 固定項目沒掛帳戶、或掛在這次沒有餘額的帳戶：金額不在任何帳戶的推算裡，要讓使用者看到而不是靜默略過
        if (plan[UNASSIGNED]?.fixedOutCents) issues.push({ code: 'unassignedFixed', cents: -plan[UNASSIGNED].fixedOutCents });
        if (unassignedIn) issues.push({ code: 'unassignedIncome', cents: unassignedIn });
        for (const id of Object.keys(plan)) if (id !== UNASSIGNED && plan[id].fixedOutCents && !seenNow.has(id)) issues.push({ code: 'fixedNotCounted', accountId: id, cents: -plan[id].fixedOutCents });
        for (const id of Object.keys(a.balances || {})) if (Number.isInteger(a.balances[id]) && !seenNow.has(id)) issues.push({ code: 'skippedAccount', accountId: id, cents: a.balances[id] });
        if (noRate) issues.push({ code: 'noRate', count: noRate });
        if (scopeIds) for (const x of accounts) if (!scopeIds.has(x.id) && x.unrecordedCents && !pairedIds.has(x.id)) issues.push({ code: 'outOfScope', accountId: x.id, cents: x.unrecordedCents });
      }
      // 支出＝期初＋收入（固定排程＋手記）＋轉帳淨額−期末：收入−支出＋轉帳淨額＝帳戶變動，畫面上加得起來。
      //   outflowCents 不含手記收入與轉帳，不直接顯示
      const entryFlow = new Map(accounts.map(x => [x.id, { income: 0, transfer: 0 }]));
      for (const e of entries || []) {
        if (e.status === 'projected' || e.recurringFlowId || matchedIds.has(e.id) || !(e.date > earliest && e.date <= b.date) || (e.type !== 'income' && e.type !== 'transfer')) continue;
        for (const [id, cents] of Money.entryDeltas(e)) if (entryFlow.has(id) && inWindow(e, id)) entryFlow.get(id)[e.type] += cents;
      }
      for (const x of accounts) {
        const flow = entryFlow.get(x.id);
        x.incomeCents = x.inCents + flow.income;
        x.transferCents = flow.transfer + x.savingCents + (extraTransfer.get(x.id) || 0);
        x.spentCents = x.startCents + x.incomeCents + x.transferCents - x.endCents;
      }
      total.incomeCents = sum('incomeCents') + unassignedIn;
      total.transferCents = sum('transferCents');
      total.spentCents = total.startCents + total.incomeCents + total.transferCents - total.endCents;
      // 恆等式：支出＝固定＋浮動＋生活
      total.livingCents = total.spentCents - total.fixedOutCents - floatingOutCents;
      total.issues = issues;
      total.outflowPer30Cents = per30Of(total.spentCents, days);
      result.push({ from: a.date, to: b.date, toId: b.id, days, note: b.note || '', accounts, total });
    }
    return result.reverse();
  };

  // 把推算出的轉帳寫成帳本裡的轉帳帳目（預設就記，過往核對一併補齊；純函式）。回傳 { entries, changed }。
  //   帳目 id 由「哪次核對＋轉出＋轉入」決定，重算不會重複；核對或其他帳目改了、不再需要的推算帳目自動移除；
  //   使用者刪掉的（id 在 dismissed）不再自動補。推算一律用「不含推算帳目」的帳本，避免自己解釋自己。
  const syncInferred = ({ snapshots, flows, entries, scopeIds = null, dismissed = [] }) => {
    const base = (entries || []).filter(e => !e.inferredFromSnapshot);
    const old = new Map((entries || []).filter(e => e.inferredFromSnapshot).map(e => [e.id, e]));
    const next = [];
    for (const p of periods(snapshots, flows, base, scopeIds)) {
      for (const t of p.total.inferredTransfers || []) {
        const id = `inferred-${p.toId}-${t.fromAccountId}-${t.toAccountId}`;
        if (dismissed.includes(id)) continue;
        const same = old.get(id);
        next.push(same && same.amountCents === t.cents ? same : {
          id, inferredFromSnapshot: p.toId, date: p.to, type: 'transfer', account: t.fromAccountId, fromAccount: t.fromAccountId, toAccount: t.toAccountId,
          amountCents: t.cents, currency: 'TWD', rateToTWD: 1, category: null, status: 'realized',
          note: `推算轉帳：${p.from} 到 ${p.to} 兩邊餘額一減一增（依核對自動記入，不對請改餘額或刪除）`
        });
      }
    }
    const changed = next.length !== old.size || next.some(e => old.get(e.id) !== e);
    return { entries: changed ? [...base, ...next] : entries, changed };
  };

  // 儲存前的檢查：日期、餘額為整數分、同一天不重複
  const validate = (snapshots) => {
    const errors = [];
    if (snapshots === undefined) return errors;
    if (!Array.isArray(snapshots)) return ['帳戶核對紀錄必須是陣列'];
    const dates = new Set(), ids = new Set();
    snapshots.forEach((s, i) => {
      if (!s || typeof s !== 'object') { errors.push(`第 ${i + 1} 筆核對紀錄格式錯誤`); return; }
      if (typeof s.id !== 'string' || !s.id || ids.has(s.id)) errors.push(`第 ${i + 1} 筆核對紀錄的 ID 缺少或重複`);
      ids.add(s.id);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s.date || '')) errors.push(`第 ${i + 1} 筆核對紀錄的日期必須是 YYYY-MM-DD`);
      else if (dates.has(s.date)) errors.push(`${s.date} 已有一筆核對紀錄`);
      dates.add(s.date);
      if (!s.balances || typeof s.balances !== 'object') errors.push(`第 ${i + 1} 筆核對紀錄缺少餘額`);
      else Object.values(s.balances).forEach((v) => { if (!Number.isInteger(v)) errors.push(`第 ${i + 1} 筆核對紀錄的餘額必須是整數分`); });
      // openings（選填）：第一次出現的帳戶的期初餘額，只能對應這筆有填餘額的帳戶
      if (s.openings !== undefined && (!s.openings || typeof s.openings !== 'object' || Object.entries(s.openings).some(([id, v]) => !Number.isInteger(v) || !Number.isInteger(s.balances?.[id])))) errors.push(`第 ${i + 1} 筆核對紀錄的期初餘額必須是整數分，且該帳戶這次要有填餘額`);
    });
    return errors;
  };

  // Actual living cost per 30 days over the latest reconciled periods (periodList is periods() output, newest first).
  // Periods with negative living cost stay in the sum: dropping them would bias the figure upward.
  // No estimate when the sum is not positive or covers too few days.
  const livingActual = (periodList, { minDays = MIN_PER30_DAYS, maxDays = 93 } = {}) => {
    const used = [];
    let days = 0, cents = 0;
    for (const p of (periodList || []).filter(p => p.days > 0)) {
      if (days >= maxDays) break;
      days += p.days; cents += p.total.livingCents; used.push(p);
    }
    if (days < minDays || cents <= 0) return { ready: false, per30Cents: null };
    // Same calculation as the rolling average on the comparison page
    return { ready: true, per30Cents: rollingAverage(used, null).livingPer30Cents };
  };
  // 各期比較的滾動平均：核對日不固定，所以按天數加權換成每 30 天，而不是把各期的數字直接平均。
  //   periodList＝periods() 輸出（新到舊）；windowN＝最近幾期（null＝全部累計）。回傳最近 windowN 期的平均每 30 天，與涵蓋的起訖日、期數。
  //   資產變化取 assetSeries 同一天的 changeCents（第一筆沒有前一次可比，不計入）。
  //   合計不滿 14 天時每 30 天欄位都是 null，畫面改列 spentCents 等實際合計。
  const spentOf = (total) => total.spentCents ?? total.outflowCents ?? 0;
  // 某月的總收支：結束日落在該月的各期加總（跨月的那一期整期算在結束月，回傳起訖日讓畫面講清楚涵蓋範圍）
  const monthSummary = (periodList, ym) => {
    const used = (periodList || []).filter(p => p.to.slice(0, 7) === ym);
    if (!used.length) return null;
    const sum = (pick) => used.reduce((s, p) => s + pick(p.total), 0);
    const spentCents = sum(spentOf), fixedCents = sum(t => t.fixedOutCents || 0), incomeCents = sum(t => t.incomeCents || 0);
    return { ym, periods: used.length, from: used[used.length - 1].from, to: used[0].to,
      incomeCents, spentCents, fixedCents, otherCents: spentCents - fixedCents, netCents: incomeCents - spentCents,
      transferCents: sum(t => t.transferCents || 0) };
  };
  // The one wording of a period's gap; empty when everything is explained
  const gapText = (total, format) => [
    total.shortCents ? `支出少記 ${format(-total.shortCents)}` : null,
    total.overCents ? `收入少記 ${format(total.overCents)}` : null
  ].filter(Boolean).join('・');
  const rollingAverage = (periodList, windowN, assets = []) => {
    const used = (periodList || []).filter(p => p.days > 0).slice(0, windowN || undefined);
    if (!used.length) return null;
    const days = used.reduce((s, p) => s + p.days, 0);
    const per30 = (cents) => per30Of(cents, days);
    const sum = (pick) => used.reduce((s, p) => s + pick(p), 0);
    const change = used.map(p => (assets.find(a => a.date === p.to) || {}).changeCents).filter(v => Number.isInteger(v));
    const spentCents = sum(p => spentOf(p.total)), fixedCents = sum(p => p.total.fixedOutCents || 0);
    const livingCents = sum(p => p.total.livingCents || 0), floatingCents = sum(p => p.total.floatingOutCents || 0);
    const assetChangeCents = change.length === used.length ? change.reduce((s, v) => s + v, 0) : null;
    return { periods: used.length, days, from: used[used.length - 1].from, to: used[0].to,
      spentCents, fixedCents, livingCents, floatingCents, assetChangeCents,
      outflowPer30Cents: per30(spentCents), fixedPer30Cents: per30(fixedCents), livingPer30Cents: per30(livingCents),
      floatingPer30Cents: per30(floatingCents),
      // Gaps never net against each other, neither between accounts nor between periods
      unrecordedCents: sum(p => (p.total.overCents || 0) - (p.total.shortCents || 0)),
      assetChangePer30Cents: assetChangeCents === null ? null : per30(assetChangeCents) };
  };
  // 總資產曲線：每次核對的帳戶合計（漏填的帳戶沿用上次數字）、與上次相比的變化，以及每 30 天換算的變化與前一期比進步或退步
  const assetSeries = (snapshots) => {
    const known = {};
    let prev = null;
    return [...(snapshots || [])].sort((a, b) => a.date.localeCompare(b.date)).map((s) => {
      // 增減只比前後都知道的帳戶：第一次出現的帳戶用期初餘額比，沒填期初就不算，不把整筆餘額當成變多的錢
      let delta = 0;
      const added = [];
      Object.entries(s.balances || {}).forEach(([id, v]) => {
        if (!Number.isInteger(v)) return;
        const base = id in known ? known[id] : s.openings?.[id];
        if (Number.isInteger(base)) delta += v - base;
        else if (prev) added.push(id);
        known[id] = v;
      });
      const totalCents = Object.values(known).reduce((x, y) => x + y, 0);
      // carried: accounts not filled this time, counted at their last known balance
      const carried = Object.keys(known).filter(id => !Number.isInteger(s.balances?.[id]));
      const point = { id: s.id, date: s.date, totalCents, carried, added, changeCents: null, changePer30Cents: null, trend: null };
      if (prev) {
        const days = Math.round((dateValue(s.date) - dateValue(prev.date)) / DAY);
        point.changeCents = delta;
        point.changePer30Cents = per30Of(point.changeCents, days);
        if (prev.changePer30Cents !== null && point.changePer30Cents !== null) point.trend = point.changePer30Cents > prev.changePer30Cents ? 'up' : (point.changePer30Cents < prev.changePer30Cents ? 'down' : 'flat');
      }
      prev = point;
      return point;
    });
  };

  // 「為什麼對不上」的白話說明與下一步（periods 的 total.issues 逐項轉成一行；畫面與測試共用，不在別處另寫）
  //   fmt＝金額格式化、nameOf＝帳戶名稱；回傳 { text, fix }，沒有對應說明的 code 回 null
  const ISSUE_LABEL = { missingSpend: '少了', missingIncome: '多了', inferredTransfer: '互轉', transferDiff: '轉帳差額', newAccount: '新帳戶', skippedAccount: '沒填', bridged: '銜接', incomeNotCounted: '沒算到', savingOneSide: '缺帳戶', noRate: '缺匯率', unassignedFixed: '沒指定帳戶', unassignedIncome: '沒指定帳戶', fixedNotCounted: '沒算到', outOfScope: '不計入', fixedOutOfScope: '不計入' };
  // 表格用的欄位（狀況／帳戶／金額）與說明文字同一來源，不在畫面另寫
  const explainIssue = (i, fmt, nameOf) => {
    const r = explainRaw(i, fmt, nameOf);
    if (!r) return null;
    const pair = i.code === 'inferredTransfer' || i.code === 'transferDiff';
    return { ...r, label: ISSUE_LABEL[i.code], who: pair ? `${nameOf(i.fromAccountId)} → ${nameOf(i.toAccountId)}` : (i.accountId === undefined ? '—' : nameOf(i.accountId)),
      amt: i.code === 'noRate' ? `${i.count} 筆` : fmt(Math.abs(i.cents || 0)) };
  };
  const explainRaw = (i, fmt, nameOf) => {
    const n = nameOf(i.accountId), abs = fmt(Math.abs(i.cents || 0));
    switch (i.code) {
      // mark＝行首符號（無彩色、靠形狀分辨）：▼少 ▲多 ⇄轉 ＋新 ？缺
      case 'missingSpend': return { mark: '▼', text: `${n} 少了 ${abs}，沒有對應帳目`, fix: '補記花費或轉帳；也可能餘額填錯' };
      case 'missingIncome': return { mark: '▲', text: `${n} 多了 ${abs}，沒有對應帳目`, fix: '補記收入、退款、利息；投資帳戶是市價漲跌，可不處理' };
      case 'inferredTransfer': return i.recorded
        ? { mark: '⇄', text: `${nameOf(i.fromAccountId)} 轉了 ${abs} 到 ${nameOf(i.toAccountId)}（已自動記入帳本）`, fix: '不是轉帳就改餘額，或刪掉帳本裡的「推算轉帳」' }
        : { mark: '⇄', text: `${nameOf(i.fromAccountId)} 可能轉了 ${abs} 到 ${nameOf(i.toAccountId)}`, fix: '再儲存一次核對就會自動補記' };
      case 'transferDiff': return i.cents > 0
        ? { mark: '▼', text: `${nameOf(i.fromAccountId)} 轉出比 ${nameOf(i.toAccountId)} 收到的多 ${abs}`, fix: '可能是手續費或匯差；若是別的花費請補記，轉帳本身已照較小金額記入' }
        : { mark: '▲', text: `${nameOf(i.toAccountId)} 收到的比 ${nameOf(i.fromAccountId)} 轉出的多 ${abs}`, fix: '可能是利息、退款或另有收入；請補記，轉帳本身已照較小金額記入' };
      case 'newAccount': return { mark: '？', text: `${n} 沒填期初，本期不計入（目前 ${fmt(i.cents)}）`, fix: '到「核對」補填期初餘額' };
      case 'skippedAccount': return { mark: '？', text: `${n} 這次沒填餘額（上次 ${fmt(i.cents)}）`, fix: '下次有填時併入計算；也可現在補填' };
      case 'bridged': return { mark: '↦', text: `${n} 從 ${i.since} 的 ${fmt(i.cents)} 銜接`, fix: '本期含中間沒填那段的收支' };
      case 'incomeNotCounted': return { mark: '？', text: `${n} 的固定收入 ${abs} 本期沒算到`, fix: '這個帳戶要有期初與本次餘額' };
      case 'savingOneSide': return { mark: '？', text: `儲蓄 ${abs} 缺轉入帳戶`, fix: '到固定收支補選轉入帳戶' };
      case 'unassignedFixed': return { mark: '？', text: `有 ${abs} 的固定支出沒指定帳戶`, fix: '已計入固定支出並從生活花費扣掉；到固定項目指定帳戶，各帳戶推算才準' };
      case 'unassignedIncome': return { mark: '？', text: `有 ${abs} 的收入或儲蓄入帳沒指定帳戶`, fix: '沒算進任何帳戶，可能讓某帳戶看起來多出；到固定項目指定帳戶' };
      case 'fixedNotCounted': return { mark: '？', text: `${n} 的固定支出 ${abs} 本期沒算到`, fix: '補填這個帳戶的餘額，固定支出與生活花費才完整' };
      case 'noRate': return { mark: '？', text: `${i.count} 筆外幣帳目缺匯率，沒有算進實際金額`, fix: '到帳本補「當下匯率」' };
      case 'outOfScope': return { mark: '—', text: `${n} 變動 ${fmt(i.cents)}，不計入支出與生活花費`, fix: '不影響生活費；要計入就到首頁勾選該帳戶' };
      case 'fixedOutOfScope': return { mark: '—', text: `${n} 不計入，它的固定支出 ${abs} 沒算進支出`, fix: '要計入就到首頁勾選該帳戶' };
      default: return null;
    }
  };

  // 核對表單的資料（畫面只負責顯示）：該日期已有紀錄就回那一筆，避免拿別天的數字蓋掉它；
  // 沒有才沿用它之前最近一次的餘額（沒有更早的就留空）。opens(id)＝這個帳戶在此日期可填期初
  const formState = (snapshots, date) => {
    const sorted = [...(snapshots || [])].sort((a, b) => a.date.localeCompare(b.date));
    const existing = sorted.find((s) => s.date === date);
    const prior = sorted.filter((s) => s.date < date);
    const previous = prior[prior.length - 1];
    const source = existing || previous;
    return {
      existing, previous,
      balances: { ...(source?.balances || {}) },
      openings: { ...(existing?.openings || {}) },
      note: existing?.note || '',
      opens: (id) => Number.isInteger(existing?.openings?.[id]) || (prior.length > 0 && !prior.some((s) => Number.isInteger(s.balances?.[id])))
    };
  };

  // 表單存成紀錄。form.balances 要含表單上的每個帳戶（空白＝undefined）、form.openings 只含有顯示期初欄的帳戶；
  // 表單上沒有的帳戶與欄位一律照舊保留。changes＝覆蓋既有紀錄會改掉的項目，畫面須先列出並確認
  const buildRecord = (existing, form, makeId) => {
    const merged = (old, edits) => {
      const out = { ...(old || {}) };
      for (const [id, v] of Object.entries(edits)) { if (v === undefined) delete out[id]; else out[id] = v; }
      return out;
    };
    const balances = merged(existing?.balances, form.balances);
    const openings = merged(existing?.openings, form.openings);
    Object.keys(openings).forEach((id) => { if (balances[id] === undefined) delete openings[id]; });
    const next = { ...(existing || {}), id: existing?.id || makeId(), date: form.date, balances, openings, note: form.note.trim() };
    if (!Object.keys(openings).length) delete next.openings;
    const changes = [];
    if (existing) {
      for (const [field, after] of [['balances', balances], ['openings', openings]]) {
        const before = existing[field] || {};
        for (const id of new Set([...Object.keys(before), ...Object.keys(after)]))
          if (before[id] !== after[id]) changes.push({ field, id, from: before[id], to: after[id] });
      }
      if ((existing.note || '') !== next.note) changes.push({ field: 'note', from: existing.note || '', to: next.note });
    }
    return { next, changes };
  };

  return { formState, buildRecord, occurrences, planned, periods, pairResiduals, syncInferred, validate, livingActual, rollingAverage, gapText, monthSummary, assetSeries, explainIssue, per30Of, MIN_PER30_DAYS };
})();
