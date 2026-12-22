// planning.js — 今日幣值、少輸入財務健檢與固定壓力情境；純函式、無網路、無 AI。
const Planning = (() => {
  const addMonths = (year, month, count) => {
    const d = new Date(Date.UTC(year, month - 1 + count, 1));
    return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 };
  };
  const monthsBetween = (fromDate, targetMonth) => {
    const [y, m] = targetMonth.split('-').map(Number);
    return Math.max(0, (y - fromDate.getFullYear()) * 12 + (m - 1 - fromDate.getMonth()));
  };
  // 目標時間三種填法（age 目標年紀／years 幾年後／month 年月）一律換算成年月存；至少下個月
  const targetMonthFrom = (mode, value, now, currentAge) => {
    if (mode !== 'age' && mode !== 'years') return value;
    const d = addMonths(now.getFullYear(), now.getMonth() + 1, Math.max(1, mode === 'age' ? Math.ceil((value - currentAge) * 12) : Math.round(value * 12)));
    return `${d.year}-${String(d.month).padStart(2, '0')}`;
  };
  // 反向：年月 → 幾年後、屆時年紀，給輸入欄旁的換算說明
  const describeTargetMonth = (month, now, currentAge) => {
    const years = monthsBetween(now, month) / 12;
    return { years, age: currentAge + years };
  };
  const futureValue = (todayCents, annualInflation, months) => Math.round(todayCents * Math.pow(1 + annualInflation, months / 12));
  const realRate = (nominal, inflation) => (1 + nominal) / (1 + inflation) - 1;
  const requiredMonthlyContribution = (targetFutureCents, currentCents, annualReturn, months) => {
    if (months <= 0) return Math.max(0, targetFutureCents - currentCents);
    const monthlyRate = Math.pow(1 + annualReturn, 1 / 12) - 1;
    const grownCurrent = currentCents * Math.pow(1 + monthlyRate, months);
    const gap = Math.max(0, targetFutureCents - grownCurrent);
    if (Math.abs(monthlyRate) < 1e-12) return Math.ceil(gap / months);
    const annuityFactor = (Math.pow(1 + monthlyRate, months) - 1) / monthlyRate;
    return Math.ceil(gap / annuityFactor);
  };
  const monthsToReachGoal = (goalTodayCents, currentCents, monthlyContributionCents, annualInflation, annualReturn, maxMonths = 1200) => {
    let balance = Math.max(0, Math.round(currentCents || 0));
    const contribution = Math.max(0, Math.round(monthlyContributionCents || 0));
    const monthlyReturn = Math.pow(1 + annualReturn, 1 / 12) - 1;
    for (let month = 1; month <= maxMonths; month++) {
      balance = Math.round(balance * (1 + monthlyReturn)) + contribution;
      const target = futureValue(goalTodayCents, annualInflation, month);
      if (balance >= target) return month;
    }
    return null;
  };
  const fmt = (c) => `${Math.round(c / 100).toLocaleString('en-US')}元`;
  // 緊急預備金的唯一算法：首頁分配、進階健檢與 FIRE 連動都用這裡。
  // baseMonthlyCents＝未扣任何補助的必要固定支出＋生活費（由 app.js 的 plannedExpenses 提供）
  const emergencyFund = ({ baseMonthlyCents, months, balanceCents }) => {
    const rule = PLANNING_RULES.emergencyMonths;
    const targetMonths = Number.isFinite(months) ? Math.min(rule.max, Math.max(rule.min, months)) : rule.default;
    const base = Math.max(0, Math.round(baseMonthlyCents || 0));
    const balance = Math.max(0, Math.round(balanceCents || 0));
    const targetCents = base * targetMonths;
    const gapCents = Math.max(0, targetCents - balance);
    return { baseMonthlyCents: base, targetMonths, targetCents, balanceCents: balance, gapCents, coverageMonths: base > 0 ? balance / base : null, monthlyCents: Math.ceil(gapCents / PLANNING_RULES.emergencyFillMonths) };
  };
  // 生活花費的唯一判斷：已入帳的支出、不是固定項目產生的、記在計入生活花費的帳戶。
  // 沒指定帳戶的舊帳目無從歸屬，一律算進來；信用卡繳款記成轉帳，不是支出，所以刷卡不會算兩次
  // 紅隊：手動記的支出可能就是固定支出（例如自己記了一筆房租），直接加總會把固定支出算成生活花費；
  // 手記的薪水也已在排程裡，核對對帳時會重複計入。
  // fixedEntryMatch：期間 [from, to) 內每一筆排定的固定支出與收入（Money.flowEvents，與帳本預測同一份），
  //   配對一筆同類型、同帳戶（或沒填帳戶）、同金額、同期間、非排程產生的實際帳目；配到的不算生活花費、不重複對帳。
  //   duplicates＝排程帳目已確認、又另外手記了一筆＝同一筆錢記了兩次，帳戶餘額會少算
  const fixedEntryMatch = ({ entries, items = [], from, to }) => {
    const matched = new Set(), duplicates = [];
    if (!items.length) return { matched, duplicates };
    const last = Money.ymd(new Date(+to.slice(0, 4), +to.slice(5, 7) - 1, +to.slice(8, 10) - 1));
    const byId = new Map(entries.map(e => [e.id, e]));
    const manual = entries.filter(e => (e.type === 'expense' || e.type === 'income' || e.type === 'transfer') && e.status !== 'projected' && !e.recurringFlowId && !e.floating && e.date >= from && e.date < to).sort((a, b) => a.date.localeCompare(b.date));
    for (const ev of Money.flowEvents(items, from, last)) {
      // 固定儲蓄＝每月預測轉帳：手記的轉帳轉出、轉入帳戶與排程相同、同金額，就是同一筆
      const isSaving = ev.type === 'saving';
      if (ev.type !== 'expense' && ev.type !== 'income' && !isSaving) continue;
      const hit = manual.find(e => !matched.has(e.id) && (isSaving
        ? e.type === 'transfer' && e.fromAccount === ev.fromAccountId && e.toAccount === ev.accountId
        : e.type === ev.type && (!e.account || e.account === ev.accountId)) && Math.abs(Money.entryTWDCents(e) ?? 0) === ev.cents);
      if (!hit) continue;
      matched.add(hit.id);
      if (byId.get(ev.id)?.status === 'realized') duplicates.push({ entryId: hit.id, flowId: ev.flowId, date: hit.date, cents: ev.cents });
    }
    return { matched, duplicates };
  };
  // 新增帳目時可對應的固定項目排程（收入或支出）：已確認入帳的不再列出，選了就是那一筆的實際入帳，
  //   id 與排程帳目相同（recurring-<flowId>-<YYYY-MM>），所以排程、核對、本期應扣都只算這一筆，不重複扣
  //   收入例外：同一項目一期可能有多個來源，記過仍可再選；另給 id（期別仍在尾碼），recorded＝已記筆數
  const linkableFlowEvents = ({ entries, items, from, to, type }) => {
    if (type !== 'expense' && type !== 'income' && type !== 'transfer') return [];
    const realized = new Set((entries || []).filter(e => e.recurringFlowId && e.status === 'realized').map(e => e.id));
    // 轉帳對應固定儲蓄（item.type 是 saving）；同一期只會有一筆，記過就不再列
    const events = Money.flowEvents(items, from, to).filter(ev => ev.type === (type === 'transfer' ? 'saving' : type));
    if (type === 'expense' || type === 'transfer') return events.filter(ev => !realized.has(ev.id));
    const taken = new Set((entries || []).map(e => e.id));
    return events.map((ev) => {
      if (!realized.has(ev.id)) return ev;
      const idOf = n => ev.id.replace(/-(\d{4}-\d{2})$/, `-extra${n}-$1`);
      let n = 2;
      while (taken.has(idOf(n))) n += 1;
      return { ...ev, id: idOf(n), recorded: n - 1 };
    });
  };
  // 固定收支的實際金額：已入帳、掛在固定項目上的帳目（id 尾碼是期別，付款日可以落在別的月份），取最近 limit 期。
  //   金額是「每期實際收付」（含手續費，同一期多筆加總）；suggest 把它換回固定項目的每月金額，換不回去的（租屋、貸款、
  //   非月薪或代扣勞健保的收入是算出來的）回 null，只供對照
  const recurringActuals = ({ entries, items = [], limit = 12 }) => items.filter(f => f.type === 'expense' || f.type === 'income').map((item) => {
    const byYm = new Map();
    (entries || []).filter(e => e.recurringFlowId === item.id && e.status === 'realized' && e.type === item.type && !String(e.id).includes('-subsidy-'))
      .map(e => ({ ym: (/-(\d{4}-\d{2})$/.exec(String(e.id)) || [])[1] || String(e.date).slice(0, 7), cents: Math.abs(Money.entryTWDCents(e) ?? 0) }))
      .forEach(p => byYm.set(p.ym, (byYm.get(p.ym) || 0) + p.cents));
    const periods = [...byYm].map(([ym, cents]) => ({ ym, cents })).filter(p => p.cents > 0).sort((a, b) => b.ym.localeCompare(a.ym)).slice(0, limit);
    if (!periods.length) return null;
    const amounts = periods.map(p => p.cents);
    const avgCents = mean(amounts);
    const medianCents = median(amounts);
    const isExpense = item.type === 'expense';
    const computed = Boolean(item.housingCalc || item.systemManaged || (!isExpense && ((item.payBasis && item.payBasis !== 'monthly') || item.applyInsurance)));
    const currentCents = item.housingCalc ? null : (isExpense ? Money.flowPerPaymentCents(item) : item.netCents || 0);
    const suggest = cents => (computed ? null : Money.flowMonthlyFromPaymentCents(item, cents));
    return { item, count: periods.length, latest: periods[0], avgCents, medianCents, currentCents, avgAmountCents: suggest(avgCents), medianAmountCents: suggest(medianCents) };
  }).filter(Boolean);
  // 固定項目以外的實際收入（浮動＋一般手記）；手記但配到固定收入排程的那筆已算在固定收入，不再算一次
  const nonFixedIncomeCents = ({ entries, items = [], from, to }) => {
    const { matched } = fixedEntryMatch({ entries, items, from, to });
    return entries.filter(e => e.type === 'income' && !e.recurringFlowId && e.status !== 'projected' && !matched.has(e.id) && e.date >= from && e.date < to)
      .reduce((s, e) => s + Math.abs(Money.entryTWDCents(e) ?? 0), 0);
  };
  // Floating cash flows (entry.floating) in [from, to); omit from/to for all time. Only realized entries count.
  //   rows: per type+nature, largest first; outCents is a positive magnitude; netCents = in − out
  const floatingSummary = (entries, from = '', to = '9999-12-31') => {
    const groups = new Map();
    let inCents = 0, outCents = 0;
    for (const e of entries || []) {
      if (!e.floating || e.status === 'projected' || !(e.date >= from && e.date < to)) continue;
      const cents = Math.abs(Money.entryTWDCents(e) ?? 0);
      if (e.type === 'income') inCents += cents; else outCents += cents;
      const key = `${e.type}|${e.nature}`;
      const row = groups.get(key) || { type: e.type, nature: e.nature, cents: 0, count: 0 };
      row.cents += cents; row.count += 1; groups.set(key, row);
    }
    const rows = [...groups.values()].sort((a, b) => b.cents - a.cents);
    return { inCents, outCents, netCents: inCents - outCents, rows };
  };
  // 加總只在這一層做：畫面層（app.js）拿結果來顯示，一個數字一個函式
  const centsOf = (e) => Math.abs(Money.entryTWDCents(e) ?? 0);
  const total = (list, pick) => list.reduce((s, x) => s + pick(x), 0);
  const sumValues = (byKey) => total(Object.values(byKey || {}), c => c);
  const liquidAssets = (profiles, balances, isLiquid) => total(profiles.filter(a => isLiquid(a.nature)), a => Math.max(0, balances[a.id] || 0));
  const openingTotal = (profiles) => total(profiles, a => a.initialBalanceCents || 0);
  const goalsTargetTotal = (summaries) => total(summaries, s => Math.max(0, s.targetCents || 0));
  const billedDueTotal = (billed) => total(billed, b => (b && b.status === 'repaying' && b.next ? b.next.paymentCents : 0));
  // 各扣款帳戶現在應有（本期還沒扣的＋本期結束應留）、本期開始時的不足、建議及早存的部分
  const fixedNeeds = ({ reserve, cycleIdx, startOf, dueByAccount, dueRemainingByAccount }) => {
    const fixedNeedByAccount = {}, fixedStartLackByAccount = {}, fixedEarlyByAccount = {};
    for (const id of new Set([...Object.keys(dueByAccount), ...Object.keys(reserve)])) {
      const after = reserve[id] ? reserve[id].heldAt(cycleIdx) : 0;
      const start = startOf(id);
      fixedNeedByAccount[id] = (dueRemainingByAccount[id] || 0) + after;
      fixedStartLackByAccount[id] = Math.max(0, (dueByAccount[id] || 0) + after - start);
      const early = reserve[id] ? reserve[id].earlyAt(cycleIdx, start - (dueByAccount[id] || 0)) : 0;
      if (early > fixedStartLackByAccount[id]) fixedEarlyByAccount[id] = early - fixedStartLackByAccount[id];
    }
    return { fixedNeedByAccount, fixedStartLackByAccount, fixedEarlyByAccount };
  };
  // 本期固定支出：應扣、已確認扣款、已過扣款日但還沒確認
  const dueSummary = (dueEvents, entries) => {
    const ids = new Set(dueEvents.map(ev => ev.id));
    const byId = new Map(entries.map(e => [e.id, e]));
    const unpaidEvents = dueEvents.filter(ev => byId.get(ev.id)?.status !== 'realized');
    const byAccount = (events) => events.reduce((m, ev) => { m[ev.accountId] = (m[ev.accountId] || 0) + ev.cents; return m; }, {});
    return {
      unpaidEvents, dueByAccount: byAccount(dueEvents), dueRemainingByAccount: byAccount(unpaidEvents),
      dueTotalCents: total(dueEvents, ev => ev.cents),
      paidCents: total(dueEvents, ev => (byId.get(ev.id)?.status === 'realized' ? centsOf(byId.get(ev.id)) : 0)),
      unconfirmedCents: total(entries.filter(e => ids.has(e.id) && e.status === 'projected'), centsOf)
    };
  };
  // 每個帳戶本期已入帳的淨轉入與固定儲蓄的預測轉入；沒有轉帳的帳戶也帶實際餘額，不然會被當成 0 而叫人補錢
  const accountMovements = ({ balances, entries, cycle }) => {
    const facts = Object.fromEntries(Object.keys(balances).map(id => [id, { balanceCents: balances[id], movedInCents: 0, projectedInCents: 0 }]));
    const at = (id) => (facts[id] ||= { balanceCents: 0, movedInCents: 0, projectedInCents: 0 });
    for (const e of entries) {
      if (e.type !== 'transfer') continue;
      if (e.status !== 'projected' && e.date >= cycle.start && e.date <= cycle.today) { at(e.toAccount).movedInCents += centsOf(e); at(e.fromAccount).movedInCents -= centsOf(e); }
      else if (e.status === 'projected' && e.recurringFlowId && e.date >= cycle.start && e.date < cycle.next) at(e.toAccount).projectedInCents += centsOf(e);
    }
    return facts;
  };
  // 帳戶餘額的唯一算法：有帳戶核對紀錄的帳戶，以最近一次（今天以前）核對的餘額為準，再加上核對日之後的帳目；
  // 沒核對過的帳戶＝期初餘額＋全部帳目。核對當天的帳目視為已含在核對餘額裡。
  const latestSnapshots = (snapshots, today) => {
    const out = {};
    for (const s of [...(snapshots || [])].filter(s => s.date <= today).sort((a, b) => a.date.localeCompare(b.date)))
      for (const [id, cents] of Object.entries(s.balances || {})) if (Number.isInteger(cents)) out[id] = { date: s.date, cents };
    return out;
  };
  const accountBalances = ({ profiles, entries, snapshots, today, includeProjected = false }) => {
    const snap = latestSnapshots(snapshots, today);
    const balances = Object.fromEntries(profiles.map(a => [a.id, snap[a.id] ? snap[a.id].cents : (a.initialBalanceCents || 0)]));
    for (const entry of entries) {
      if (!includeProjected && entry.status === 'projected') continue;
      for (const [id, cents] of Money.entryDeltas(entry)) {
        if (!id || (snap[id] && entry.date <= snap[id].date)) continue;
        balances[id] = (balances[id] || 0) + cents;
      }
    }
    return balances;
  };
  // 帳戶在本期開始時（發薪入帳前）的餘額：把本期已入帳的轉帳推回去；withFlows 時連收入與固定支出也推回去。
  // 核對日落在本期時，核對餘額已含核對日前的本期變動，依固定項目排程推回去
  const balanceAtCycleStart = ({ accountId, cycle, balances, entries, snapshots, items = [], withFlows = false }) => {
    let cents = balances[accountId] || 0;
    const snap = latestSnapshots(snapshots, cycle.today)[accountId];
    for (const e of entries) {
      if (e.status === 'projected' || !(e.date >= cycle.start && e.date <= cycle.today) || (snap && e.date <= snap.date)) continue;
      if (e.type !== 'transfer' && !withFlows) continue;
      for (const [id, delta] of Money.entryDeltas(e)) if (id === accountId) cents -= delta;
    }
    if (snap && snap.date >= cycle.start) {
      for (const ev of Money.flowEvents(items, cycle.start, snap.date)) {
        if (ev.type === 'saving') { if (ev.accountId === accountId) cents -= ev.cents; if (ev.fromAccountId === accountId) cents += ev.cents; continue; }
        if (!withFlows || ev.accountId !== accountId) continue;
        cents += ev.type === 'expense' ? ev.cents : -ev.cents;
      }
    }
    return cents;
  };
  // 緊急預備金帳戶的可用餘額（目前與期初共用同一條式子）
  const emergencyAvailable = (accountIds, balanceOf, need) => total(accountIds, id => (balanceOf(id) || 0) - (need[id] || 0));
  // 緊急預備金目標依帳戶順序保留，放不下的落在最後一個帳戶
  const reserveEmergency = (accountIds, targetCents, balances, need) => {
    const reserved = {};
    let left = targetCents;
    accountIds.forEach((id, i) => {
      const room = i === accountIds.length - 1 ? left : Math.min(left, Math.max(0, (balances[id] || 0) - (need[id] || 0)));
      reserved[id] = (reserved[id] || 0) + room; left -= room;
    });
    return reserved;
  };
  // 固定支出扣款帳戶的缺額
  const fixedShortfall = (needByAccount, balances) => {
    const lacking = Object.entries(needByAccount).map(([id, need]) => [id, Math.max(0, need - Math.max(0, balances[id] || 0))]).filter(([, lack]) => lack > 0);
    return { accountIds: lacking.map(([id]) => id), lackCents: total(lacking, ([, lack]) => lack) };
  };
  const goalTotals = (goals) => ({
    monthlyCents: total(goals, g => g.monthlyRequiredCents),
    savedByAccount: goals.reduce((m, g) => { m[g.accountId] = (m[g.accountId] || 0) + g.savedCents; return m; }, {})
  });
  // 每個目的帳戶的理想差額與由閒錢補的金額（分兩帳戶時記在第二個）
  const idealGapByAccount = (rows) => rows.reduce((gaps, r) => {
    const parts = r.splits || [{ accountId: r.accountId }];
    const g = (gaps[parts[parts.length - 1].accountId] ||= { shortCents: 0, savedCents: 0 });
    g.shortCents += r.shortfallCents; g.savedCents += r.fromSavedCents || 0;
    return gaps;
  }, {});
  // 轉帳指示依來源帳戶分組（付款用排在儲蓄前），小計與兩類合計同一份
  const transferGroups = (lines) => {
    const groups = new Map();
    for (const l of lines) {
      if (!groups.has(l.from)) groups.set(l.from, []);
      groups.get(l.from).push(l);
    }
    return {
      groups: [...groups].map(([from, rows]) => ({ from, rows, totalCents: total(rows, r => r.cents) })),
      mustCents: total(lines.filter(l => l.kind === 'must'), l => l.cents),
      saveCents: total(lines.filter(l => l.kind === 'save'), l => l.cents)
    };
  };
  // Floating expenses are deliberately not living spend (irregular, mostly non-subsistence)
  const isLivingSpend = (e, accountIds, fixedIds) => e.type === 'expense' && e.status !== 'projected' && !e.recurringFlowId && !e.floating && !(fixedIds && fixedIds.has(e.id)) && (!e.account || accountIds.has(e.account));
  const livingSpendCents = (entries, accountIds, from, to, items = []) => {
    const { matched } = fixedEntryMatch({ entries, items, from, to });
    return entries.filter(e => isLivingSpend(e, accountIds, matched) && e.date >= from && e.date < to)
      .reduce((s, e) => s + Math.abs(Money.entryTWDCents(e) ?? 0), 0);
  };
  // 哪些帳戶的支出算生活花費：使用者有勾選就照勾選；沒勾選時自動判斷——
  //   算：生活費、固定支出、薪資入帳帳戶，信用卡（刷卡就是花費），其他可動用帳戶（例如現金）
  //   不算：專款帳戶（nature earmarked，花費只屬於其專案）、只搭配儲蓄用途的帳戶（緊急預備金、緩衝預備金、成本目標；在那裡付款多半是動用存款）、投資等不算可動用的帳戶
  //   accounts：[{ id, nature, liquid }]
  const livingSpendAccounts = ({ accounts, chosenIds = [], spendIds = [], savingIds = [] }) => {
    const chosen = chosenIds.filter(id => accounts.some(a => a.id === id));
    if (chosen.length) return { ids: new Set(chosen), auto: false, reasons: Object.fromEntries(accounts.map(a => [a.id, chosen.includes(a.id) ? '你勾選計入' : '你沒勾選']))};
    const spend = new Set(spendIds), saving = new Set(savingIds);
    // 每個帳戶的判斷原因一起回傳，畫面逐列顯示「計入／不計入＋一句原因」，不讓使用者猜
    const why = (a) => {
      // 專款專用的花費只屬於它的專案，不混進日常生活花費（即使它是可動用帳戶或掛了固定支出）；要計入請手動勾選
      if (a.nature === 'earmarked') return [false, '專款帳戶，花費只屬於它的專案'];
      if (spend.has(a.id)) return [true, '生活費、固定支出或薪資入帳帳戶'];
      if (a.nature === 'credit') return [true, '信用卡，刷卡就是花費'];
      if (a.liquid && !saving.has(a.id)) return [true, '可動用帳戶'];
      if (saving.has(a.id)) return [false, '專用於儲蓄用途，在這裡付款多半是動用存款'];
      return [false, '不是可動用的帳戶（例如投資）'];
    };
    const verdicts = accounts.map(a => [a.id, why(a)]);
    return { ids: new Set(verdicts.filter(([, v]) => v[0]).map(([id]) => id)), auto: true, reasons: Object.fromEntries(verdicts.map(([id, v]) => [id, v[1]])) };
  };
  const mean = (list) => (list.length ? Math.round(list.reduce((a, b) => a + b, 0) / list.length) : null);
  const median = (list) => {
    if (!list.length) return null;
    const sorted = [...list].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  };
  // 收入估計取平均與中位數較低者
  const conservativeIncome = (list) => Math.min(mean(list), median(list));
  // 已結束的完整發薪週期（新的在前）：只算開始記帳之後的週期，不然記帳前的空白週期會被當成「沒花錢、沒收入」
  const pastCycles = ({ entries, payday, today, count }) => {
    const started = entries.filter(e => e.status !== 'projected' && e.type !== 'wishlist' && e.date).map(e => e.date).sort()[0];
    const past = [];
    let c = payCycle(today, payday);
    while (started && past.length < count) {
      const [y, m, d] = c.start.split('-').map(Number);
      c = payCycle(new Date(y, m - 1, d - 1), payday);
      if (c.start < started) break;
      past.push(c);
    }
    return past;
  };
  // 每期收支報告（存花習慣的唯一資料來源）。互轉不是收入也不是支出，但要看錢有沒有真的放進儲蓄：
  //   savedCents＝收入－全部支出（＝帳面淨資產增加；帳戶間轉帳互相抵銷）
  //   toSavingsCents＝從其他帳戶轉進儲蓄帳戶的淨額；withdrawnCents＝從儲蓄帳戶轉回其他帳戶（動用存款）
  //   spentFromSavingsCents＝直接從儲蓄帳戶付的支出（也是動用存款）
  //   netWorthEndCents＝期初帳面淨資產（帳戶期初餘額合計）＋到期末為止的收入－支出；投資帳戶不含市價變動
  //   byCategory：生活花費依分類加總（isLivingSpend）
  const cycleReports = ({ entries, cycles, livingIds, savingIds, openingCents = 0, items = [] }) => {
    const saving = new Set(savingIds);
    const cents = (e) => Math.abs(Money.entryTWDCents(e) ?? 0);
    const realized = entries.filter(e => e.status !== 'projected' && e.type !== 'wishlist' && e.date);
    return cycles.map(c => {
      const inside = realized.filter(e => e.date >= c.start && e.date < c.next);
      const sum = (pred) => inside.filter(pred).reduce((s, e) => s + cents(e), 0);
      const { incomeCents, expenseCents } = Money.sumLedger(inside);
      const toSavingsCents = sum(e => e.type === 'transfer' && saving.has(e.toAccount) && !saving.has(e.fromAccount));
      const withdrawnCents = sum(e => e.type === 'transfer' && saving.has(e.fromAccount) && !saving.has(e.toAccount));
      const byCategory = {};
      const { matched } = fixedEntryMatch({ entries, items, from: c.start, to: c.next });
      for (const e of inside) if (isLivingSpend(e, livingIds, matched)) byCategory[e.category || '未分類'] = (byCategory[e.category || '未分類'] || 0) + cents(e);
      const flowsToEnd = Money.sumLedger(realized.filter(e => e.date < c.next)).netCents;
      return {
        start: c.start, next: c.next, incomeCents, expenseCents,
        livingCents: Object.values(byCategory).reduce((s, v) => s + v, 0),
        savedCents: incomeCents - expenseCents, savingsRate: incomeCents > 0 ? (incomeCents - expenseCents) / incomeCents : null,
        toSavingsCents: toSavingsCents - withdrawnCents, withdrawnCents, spentFromSavingsCents: sum(e => e.type === 'expense' && saving.has(e.account)),
        netWorthEndCents: openingCents + flowsToEnd, byCategory
      };
    });
  };
  // 滾動儲蓄率：薪水每月不固定，用最近幾個完整發薪週期的「累計實得」算真正平均，不看單月。
  //   reports＝cycleReports 輸出（新的在前）。滾動儲蓄率＝累計存下÷累計收入（收入高的月份權重較大，不是各月比率的平均）。
  //   累計差＝累計實際存下－基準率×累計收入（正＝超前、負＝落後）；建議儲蓄率＝基準率－累計差÷（平均月收入×補回期數），
  //   限制在 low～strong 之間：落後就多存一點、超前就放鬆一點，但不跌破「偏低」線、也不逼到「充足」線以上。
  //   完整週期不足 minCycles 時 ready＝false，呼叫端用基準率與計畫收入。
  const rollingSavings = ({ reports, windowCycles = PLANNING_RULES.habitCycles, minCycles = PLANNING_RULES.rollingMinCycles, catchUpCycles = PLANNING_RULES.rollingCatchUpCycles, targetRate = PLANNING_RULES.savingsRateTarget }) => {
    const used = (reports || []).slice(0, windowCycles);
    const n = used.length;
    const sum = (key) => used.reduce((s, r) => s + r[key], 0);
    const incomeCents = sum('incomeCents'), expenseCents = sum('expenseCents'), savedCents = sum('savedCents');
    const base = { ready: false, cycles: n, totalIncomeCents: incomeCents, totalExpenseCents: expenseCents, totalSavedCents: savedCents, avgIncomeCents: n ? Math.round(incomeCents / n) : null, avgExpenseCents: n ? Math.round(expenseCents / n) : null, avgSavedCents: n ? Math.round(savedCents / n) : null, minIncomeCents: n ? Math.min(...used.map(r => r.incomeCents)) : null, maxIncomeCents: n ? Math.max(...used.map(r => r.incomeCents)) : null, rollingRate: incomeCents > 0 ? savedCents / incomeCents : null, targetRate, adjustedRate: targetRate, gapCents: 0 };
    if (n < minCycles || incomeCents <= 0) return base;
    const gapCents = savedCents - Math.round(targetRate * incomeCents);
    const avgIncome = incomeCents / n;
    const bands = PLANNING_RULES.savingsRateBands;
    const raw = targetRate - gapCents / (avgIncome * Math.max(1, catchUpCycles));
    const adjustedRate = Math.round(Math.min(bands.strong, Math.max(bands.low, raw)) * 1000) / 1000;
    return { ...base, ready: true, gapCents, adjustedRate };
  };
  // 存花習慣：reports 新的在前（cycleReports），current＝本期到今天的報告
  //   上一期哪個分類比「平常」（再之前幾期的中位數）多花最多；本期哪些分類已超過平常一整期的量
  //   連續幾期實際存下的錢達到建議儲蓄；存下的錢有沒有轉進儲蓄帳戶、有沒有動用存款
  const habitInsights = ({ reports, current, recommendedSavingCents }) => {
    const rule = PLANNING_RULES.habitIncrease;
    const usual = (from) => {
      const cats = new Set(from.flatMap(r => Object.keys(r.byCategory)));
      return Object.fromEntries([...cats].map(k => [k, median(from.map(r => r.byCategory[k] || 0))]));
    };
    const notable = (spent, normal) => spent - normal >= Math.max(rule.minCents, normal * rule.ratio);
    const lines = [];
    let topIncrease = null;
    if (reports.length >= 2) {
      const base = usual(reports.slice(1));
      for (const [cat, spent] of Object.entries(reports[0].byCategory)) {
        const normal = base[cat] || 0;
        if (notable(spent, normal) && (!topIncrease || spent - normal > topIncrease.extraCents)) topIncrease = { category: cat, spentCents: spent, usualCents: normal, extraCents: spent - normal };
      }
      if (topIncrease) lines.push(`上期「${topIncrease.category}」花 ${fmt(topIncrease.spentCents)}，比平常多 ${fmt(topIncrease.extraCents)}；回到平常水準每期可多存 ${fmt(topIncrease.extraCents)}`);
    }
    const overNow = [];
    if (current && reports.length) {
      const base = usual(reports);
      for (const [cat, spent] of Object.entries(current.byCategory)) if (base[cat] > 0 && spent > base[cat]) overNow.push({ category: cat, spentCents: spent, usualCents: base[cat] });
      overNow.sort((a, b) => (b.spentCents - b.usualCents) - (a.spentCents - a.usualCents));
      if (overNow.length) lines.push(`本期「${overNow[0].category}」已花 ${fmt(overNow[0].spentCents)}，超過平常一整期的 ${fmt(overNow[0].usualCents)}`);
    }
    let streak = 0;
    for (const r of reports) { if (recommendedSavingCents > 0 && r.savedCents >= recommendedSavingCents) streak++; else break; }
    const last = reports[0];
    if (last) {
      if (last.withdrawnCents + last.spentFromSavingsCents > 0) lines.push(`上期動用存款 ${fmt(last.withdrawnCents + last.spentFromSavingsCents)}（從儲蓄帳戶轉出或直接付款）`);
      else if (last.savedCents > 0 && last.toSavingsCents < last.savedCents) lines.push(`上期存下 ${fmt(last.savedCents)}，只有 ${fmt(Math.max(0, last.toSavingsCents))} 轉進儲蓄帳戶；留在生活帳戶的錢容易被花掉`);
    }
    return { topIncrease, overNow, streak, lines };
  };
  // 照實際存錢速度預測各存錢項目何時達成：實際速度依計畫比例分給各項（與分配表同一順序與比例）
  //   items：[{ label, gapCents, plannedMonthlyCents, targetMonth? }]；actualMonthlyCents＝近幾期實際存下的中位數
  const goalForecast = ({ items, plannedSavingCents, actualMonthlyCents, today }) => {
    const factor = plannedSavingCents > 0 ? Math.max(0, actualMonthlyCents || 0) / plannedSavingCents : 0;
    return items.filter(i => i.gapCents > 0).map(i => {
      const pace = Math.floor(i.plannedMonthlyCents * factor);
      const months = pace > 0 ? Math.ceil(i.gapCents / pace) : null;
      const d = months === null ? null : new Date(today.getFullYear(), today.getMonth() + months, 1);
      const doneMonth = d ? Money.ym(d) : null;
      return { ...i, paceCents: pace, months, doneMonth, late: !!(i.targetMonth && (doneMonth === null || doneMonth > i.targetMonth)) };
    });
  };
  // 不定期支出提撥（個人版預期損失提列）：浮動支出的年化額 ÷ 12 ＝ 每月該提的錢；目標存量＝任一連續 90 天的最大合計。
  //   today＝'YYYY-MM-DD'；觀察月數＝min(windowMonths, 今天距最早一筆帳目的整月數)，不足 3 個月 ready:false（資料太少不外推）。
  //   浮動收入不抵減（不確定收入不算資本）。全部整數分。
  const irregularProvision = ({ entries, today, windowMonths = 12, minMonths = 3, spikeDays = 90 }) => {
    const dayNo = (s) => { const [y, m, d] = s.split('-').map(Number); return Math.round(Date.UTC(y, m - 1, d) / 86400000); };
    const monthDiff = (a, b) => { const [ay, am, ad] = a.split('-').map(Number), [by, bm, bd] = b.split('-').map(Number); return (by - ay) * 12 + (bm - am) - (bd < ad ? 1 : 0); };
    const live = (entries || []).filter(e => e.date && e.status !== 'projected' && e.date <= today);
    const first = live.reduce((min, e) => (min === null || e.date < min ? e.date : min), null);
    const months = first === null ? 0 : Math.max(0, Math.min(windowMonths, monthDiff(first, today)));
    if (months < minMonths) return { ready: false, months, rows: [], monthlyCents: 0, targetCents: 0 };
    const [ty, tm, td] = today.split('-').map(Number);
    const from = new Date(Date.UTC(ty, tm - 1 - windowMonths, td)).toISOString().slice(0, 10);
    const used = live.filter(e => e.floating && e.type === 'expense' && e.date > from)
      .map(e => ({ nature: e.nature, day: dayNo(e.date), cents: Math.abs(Money.entryTWDCents(e) ?? 0) })).sort((a, b) => a.day - b.day);
    const totals = new Map();
    for (const u of used) totals.set(u.nature, (totals.get(u.nature) || 0) + u.cents);
    const rows = [...totals].map(([nature, totalCents]) => ({ nature, totalCents, annualCents: Math.round(totalCents * 12 / months) })).sort((a, b) => b.totalCents - a.totalCents);
    let targetCents = 0, sum = 0, lo = 0;
    for (let hi = 0; hi < used.length; hi += 1) {
      sum += used[hi].cents;
      while (used[hi].day - used[lo].day >= spikeDays) { sum -= used[lo].cents; lo += 1; }
      targetCents = Math.max(targetCents, sum);
    }
    return { ready: true, months, rows, monthlyCents: Math.ceil(rows.reduce((s, r) => s + r.annualCents, 0) / 12), targetCents };
  };
  // 支應計畫需要的每月淨收入（與 currentMonthSavingsHealth 的應儲蓄同一規則）：
  //   應儲蓄 R(I)＝max(savingFloorCents, 儲蓄率基準 × I)；savingFloorCents＝緊急預備金＋成本目標＋存到其他帳戶的固定儲蓄
  //   minimum＝付得起固定支出與生活費；recommended＝最小的 I 使 I＝支出＋R(I)
  const requiredIncome = ({ spendCents, savingFloorCents, legacy = false }) => {
    const spend = Math.max(0, Math.round(spendCents || 0));
    const floor = Math.max(0, Math.round(savingFloorCents || 0));
    // 新算法：下限已含緩衝月額，收入付得起支出＋下限即可；舊算法保留 20% 無來源基準
    return { minimumCents: spend, recommendedCents: legacy ? Math.max(spend + floor, Math.ceil(spend / (1 - PLANNING_RULES.savingsRateTarget))) : spend + floor };
  };
  // 逐月現金模擬（唯一模擬器）：b_t＝b_{t−1}＋in_t−out_t；depletedAt＝第一個 b_t<0 的月（1 起算），沒見底為 null
  const cashRunway = ({ startCents, months }) => {
    let b = Math.round(startCents || 0);
    const balances = []; let depletedAt = null; let minCents = b;
    (months || []).forEach((m, i) => {
      b += Math.round(m.inCents || 0) - Math.round(m.outCents || 0);
      balances.push(b);
      if (b < minCents) minCents = b;
      if (b < 0 && depletedAt === null) depletedAt = i + 1;
    });
    return { balances, depletedAt, minCents };
  };
  // 收入歸零可撐幾個月：X 只用緊急＋緩衝預備金，Y 加上目標與可自由動用（投資等 locked 不算）；基數與緊急預備金同一個
  const survival = ({ moneyMapTotals, baseMonthlyCents }) => {
    const t = moneyMapTotals || {};
    const base = Math.max(0, Math.round(baseMonthlyCents || 0));
    const reserveCents = (t.emergencyCents || 0) + (t.bufferCents || 0);
    const allCents = reserveCents + (t.goalCents || 0) + (t.freeCents || 0);
    return { baseMonthlyCents: base, reserveCents, allCents, reserveMonths: base > 0 ? reserveCents / base : null, allMonths: base > 0 ? allCents / base : null };
  };
  // 聯合壓力測試：失業 N 月（之後收入打折）＋第 1 月醫療衝擊，12 個月逐月丟進 cashRunway
  //   out＝基本月支出＋不規則提撥月額（提撥是平常每月存起來的，壓力下也要付得起）；缺口＝見底後最低餘額的絕對值
  const stressTest = ({ baseCents, provisionMonthlyCents = 0, incomeCents, startCents, cases, medicalShockCents = 0, horizon = 12 }) => {
    const { incomeFactorAfter } = PLANNING_RULES.stressCases.jobLoss;
    return (cases || PLANNING_RULES.stressCases.jobLoss.months).map(jobLossMonths => {
      const months = Array.from({ length: horizon }, (_, i) => ({
        inCents: i < jobLossMonths ? 0 : Math.round(incomeCents * (jobLossMonths > 0 ? incomeFactorAfter : 1)),
        outCents: baseCents + provisionMonthlyCents + (i === 0 ? medicalShockCents : 0)
      }));
      const run = cashRunway({ startCents, months });
      return { jobLossMonths, survived: run.depletedAt === null, depletedAt: run.depletedAt, minCents: run.minCents, gapCents: Math.max(0, -run.minCents) };
    });
  };
  // 償債負擔：償債月付＝使用中支出流水裡 source 以 scenario: 開頭（學貸／房貸情境產生）或 debt===true（手動勾選）者的月額合計
  //   DTI＝償債月付／月收入；信用卡等無擔保餘額倍數＝餘額／月收入（對照 limitMultiple）；extraPaymentsCents＝升息等情境多出的月付，各算一個壓力 DTI
  //   月收入 ≤ 0 時比值為 null（不除以零、不假裝安全）
  const debtLoad = ({ flows, incomeCents, creditDebtCents = 0, extraPaymentsCents = [], limitMultiple }) => {
    const paymentCents = (flows || []).filter(f => f.type === 'expense' && f.active !== false && (f.debt === true || (typeof f.source === 'string' && f.source.startsWith('scenario:'))))
      .reduce((s, f) => s + Math.max(0, f.monthlyCents || 0), 0);
    const ratio = (cents) => (incomeCents > 0 ? cents / incomeCents : null);
    const creditMultiple = ratio(Math.max(0, creditDebtCents));
    return {
      paymentCents, dti: ratio(paymentCents), creditMultiple,
      overLimit: creditMultiple !== null && limitMultiple > 0 && creditMultiple > limitMultiple,
      stressed: extraPaymentsCents.map(extra => ({ extraCents: extra, dti: ratio(paymentCents + extra) }))
    };
  };
  // 收入結構：fixedIncomes＝[{ label, monthlyCents }] 固定收入各來源月額；floating12Cents＝近 12 個月沒有對應固定流水的收入合計
  //   最大單一占比＝各固定來源與「浮動收入」整體（月均 floating12/12）當作各一項，取最大者占全部月收入的比例
  //   浮動占比＝floating12 ／（floating12＋固定月額×12）；沒有任何收入時兩者為 null
  const incomeMix = ({ fixedIncomes, floating12Cents = 0 }) => {
    const parts = (fixedIncomes || []).map(f => ({ label: f.label, monthlyCents: Math.max(0, f.monthlyCents || 0) }));
    const floatingMonthly = Math.max(0, floating12Cents) / 12;
    if (floatingMonthly > 0) parts.push({ label: '浮動收入', monthlyCents: floatingMonthly });
    const total = parts.reduce((s, p) => s + p.monthlyCents, 0);
    const fixedYear = parts.filter(p => p.label !== '浮動收入').reduce((s, p) => s + p.monthlyCents, 0) * 12;
    const top = parts.reduce((best, p) => (!best || p.monthlyCents > best.monthlyCents ? p : best), null);
    return {
      totalMonthlyCents: Math.round(total),
      topLabel: total > 0 ? top.label : null,
      topShare: total > 0 ? top.monthlyCents / total : null,
      floatingShare: total > 0 ? Math.max(0, floating12Cents) / (Math.max(0, floating12Cents) + fixedYear) : null
    };
  };
  // 超額：分配表每個用途都滿額時，沒用途的錢就是「超額（可出手）」，同一個數字（unallocatedCents）不另算；有任何缺口回 0
  const surplusOf = (allocation) => (allocation && allocation.rows.every(r => !(r.shortfallCents > 0)) ? Math.max(0, allocation.unallocatedCents || 0) : 0);
  // 補回缺口要多少工時：缺口 ÷ 實領時薪，進位到 0.1 小時；沒缺口回 0，沒時薪回 null
  const makeupHours = ({ gapCents, hourlyNetCents }) => {
    if (!(gapCents > 0)) return 0;
    return hourlyNetCents > 0 ? Math.ceil(gapCents / hourlyNetCents * 10) / 10 : null;
  };
  // 要多少工時或時薪才賺得到 needNetCents：只調整一份收入（flow），其他收入照舊（otherNetCents）
  //   淨額換算稅前用這份收入目前的淨額／稅前比例（勞健保大致隨薪資比例）；時薪與工時都無條件進位
  //   flow：{ netCents, grossCents, hourlyRateCents, monthlyWorkHours }；maxMonthlyHours＝使用者設定的工時上限
  const workTarget = ({ needNetCents, otherNetCents = 0, flow, maxMonthlyHours, minimumHourlyCents }) => {
    const flowNeed = Math.max(0, Math.round(needNetCents - otherNetCents));
    const ratio = flow.grossCents > 0 && flow.netCents > 0 ? flow.netCents / flow.grossCents : 1;
    const grossNeeded = Math.ceil(flowNeed / ratio);
    const toYuan = (c) => Math.ceil(c / 100) * 100;
    const rate = Math.max(0, flow.hourlyRateCents || 0);
    const hours = Math.max(0, flow.monthlyWorkHours || 0);
    const hoursAtRate = rate > 0 ? Math.ceil(grossNeeded / rate) : null;
    return {
      grossNeededCents: grossNeeded, hoursAtRate,
      wageAtHoursCents: hours > 0 ? toYuan(grossNeeded / hours) : null,
      wageAtMaxCents: maxMonthlyHours > 0 ? Math.max(toYuan(grossNeeded / maxMonthlyHours), minimumHourlyCents || 0) : null,
      overMax: hoursAtRate !== null && hoursAtRate > maxMonthlyHours,
      belowMinimum: rate > 0 && minimumHourlyCents > 0 && rate < minimumHourlyCents
    };
  };
  // 某日適用的法定基本工資（reference-data 的唯一來源）；next＝之後已公告、還沒生效的一筆
  const minimumWageOn = (ymd) => {
    const list = [...REFERENCE_DATA.twMinimumWage.schedule].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
    return { current: [...list].reverse().find(w => w.effectiveFrom <= ymd) || null, next: list.find(w => w.effectiveFrom > ymd) || null };
  };
  // 帳戶裡本期還要用來付支出的錢：還沒扣的固定支出＋生活費預算還沒花的部分。
  // 同一個帳戶也放存款時，餘額依分配順序（固定支出→生活費→緊急預備金→儲蓄→目標）先留給這些支出，剩下的才算存款
  // 生活費現金帳戶（從生活費帳戶提領的現金）：還沒花的生活費先算在現金裡，現金不夠的部分才留在生活費帳戶，
  // 不然領了現金，生活費帳戶餘額變少，會被當成不夠而叫人再轉錢
  // fixedNeedByAccount（固定支出依各自的扣款帳戶，含預存與緩衝，見 fixedReserve）優先；舊呼叫仍可只給單一帳戶與本期未扣金額
  const spendingNeedByAccount = ({ fixedAccountId, livingAccountId, fixedDueRemainingCents, fixedNeedByAccount, livingBudgetCents, livingSpentCents, livingCashAccountId, livingCashBalanceCents }) => {
    const need = {};
    const add = (id, cents) => { if (id) need[id] = (need[id] || 0) + Math.max(0, Math.round(cents || 0)); };
    if (fixedNeedByAccount) Object.entries(fixedNeedByAccount).forEach(([id, cents]) => add(id, cents));
    else add(fixedAccountId, fixedDueRemainingCents);
    const living = Math.max(0, Math.round((livingBudgetCents || 0) - (livingSpentCents || 0)));
    const fromCash = livingCashAccountId && livingCashAccountId !== livingAccountId ? Math.min(living, Math.max(0, Math.round(livingCashBalanceCents || 0))) : 0;
    if (fromCash) add(livingCashAccountId, fromCash);
    add(livingAccountId, living - fromCash);
    return need;
  };
  // 固定支出扣款帳戶的最低餘額（每月預存＋緩衝），各帳戶各自計算，扣款帳戶以固定項目自己的 accountId 為準。
  //   每個固定支出（金額 P、每 c 個月扣一次）每個發薪週期預存 P÷c，扣款所在週期要整筆 P；
  //   另外常留 bufferMonths 個月的「每月平均扣款」當緩衝（扣款前後都要在）。
  //   週期以發薪日切（payday）：發薪日在扣款日之前時，扣款所在週期的收入就付得出，不必上一期先留。
  // 回傳 { [accountId]: { monthlyCents, bufferCents, flows: [{ item, next }], heldAt(cycleIdx), earlyAt(cycleIdx, heldCents) } }；
  //   next＝fromYmd 當天或之後的下一次扣款 { date, cents, cycle }；heldAt＝在那個週期結束時應已存好的錢（含緩衝）
  const cycleIndexOf = (ymd, payday = 1) => (+ymd.slice(0, 4)) * 12 + (+ymd.slice(5, 7)) - 1 - (+ymd.slice(8, 10) < Math.min(payday, new Date(+ymd.slice(0, 4), +ymd.slice(5, 7), 0).getDate()) ? 1 : 0);
  const fixedReserve = ({ items, fromYmd, payday = 1, bufferMonths = 0 }) => {
    const expenses = (items || []).filter(i => i.type === 'expense');
    const until = Money.ymd(new Date(+fromYmd.slice(0, 4), +fromYmd.slice(5, 7) + 12, 28)); // money.js 載入在後，呼叫時才取用
    const nextByFlow = new Map();
    for (const ev of Money.flowEvents(expenses, fromYmd, until).sort((a, b) => a.date.localeCompare(b.date))) {
      if (ev.subsidy || nextByFlow.has(ev.flowId)) continue;
      nextByFlow.set(ev.flowId, { date: ev.date, cents: ev.cents, cycle: ev.item.housingCalc ? ev.item.housingCalc.cycle : Money.flowPayCycle(ev.item) });
    }
    const out = {};
    for (const item of expenses) {
      const next = nextByFlow.get(item.id);
      if (!next || !item.accountId) continue;
      const a = (out[item.accountId] ||= { monthlyCents: 0, bufferCents: 0, flows: [] });
      a.flows.push({ item, next });
      a.monthlyCents += next.cents / next.cycle;
    }
    for (const a of Object.values(out)) {
      a.monthlyCents = Math.ceil(a.monthlyCents / 100) * 100;
      a.bufferCents = Math.ceil(a.monthlyCents * Math.max(0, Number(bufferMonths) || 0) / 100) * 100;
      a.heldAt = (cycleIdx) => a.bufferCents + a.flows.reduce((s, { next }) => {
        const k = cycleIndexOf(next.date, payday) - cycleIdx;
        return s + (k <= 0 ? next.cents : Math.ceil(next.cents * Math.max(0, next.cycle - k) / next.cycle / 100) * 100);
      }, 0);
      // 及早存（不強制）：heldCents＝週期開始時帳戶裡已留給之後扣款的錢（不含本期要扣的）。
      // 先補足緩衝，其餘依扣款日由近到遠分給各項目；每個項目還差的錢平均分到「本期到扣款所在週期」每一期。
      // 即使上期末已達 heldAt 的進度，只要離整筆還有差距，本期仍建議存入平均份額——早存比晚存好
      a.earlyAt = (cycleIdx, heldCents) => {
        let held = Math.max(0, Math.round(heldCents || 0));
        let cents = Math.max(0, a.bufferCents - held);
        held = Math.max(0, held - a.bufferCents);
        for (const { next } of [...a.flows].sort((x, y) => x.next.date.localeCompare(y.next.date))) {
          const used = Math.min(held, next.cents);
          held -= used;
          const left = Math.max(0, cycleIndexOf(next.date, payday) - cycleIdx) + 1;
          cents += Math.ceil((next.cents - used) / left / 100) * 100;
        }
        return cents;
      };
    }
    return out;
  };
  // 各帳戶扣款日前後的最低餘額（給人看的表）：下次扣款日 D 前一天應有＝D 所在週期要扣的整筆＋其他項目已預存＋緩衝；扣款後應留＝前者扣掉 D 當天扣的
  const accountFloors = ({ items, todayYmd, payday = 1, bufferMonths = 0 }) => {
    const reserve = fixedReserve({ items, fromYmd: todayYmd, payday, bufferMonths });
    return Object.entries(reserve).map(([accountId, a]) => {
      const nextDate = a.flows.map(f => f.next.date).sort()[0];
      const beforeCents = a.heldAt(cycleIndexOf(nextDate, payday));
      const debitCents = a.flows.filter(f => f.next.date === nextDate).reduce((s, f) => s + f.next.cents, 0);
      // 租屋項目的下次繳租日（不一定是這個帳戶最近一次扣款），表上要寫明
      const rents = a.flows.filter(f => f.item.housingCalc).map(f => ({ name: f.item.name || '租屋', date: f.next.date, cents: f.next.cents, payDay: f.item.housingCalc.payDay }));
      return { accountId, nextDate, debitCents, rents, beforeCents, afterCents: beforeCents - debitCents, monthlyCents: a.monthlyCents, bufferCents: a.bufferCents };
    }).sort((x, y) => x.nextDate.localeCompare(y.nextDate));
  };
  // 名稱取自 ALLOCATION_PURPOSES；用途沒登記在那裡就直接報錯，免得新用途少了搭配帳戶選單
  const purposeLabel = (key) => {
    const purpose = ALLOCATION_PURPOSES.find(p => p.key === key);
    if (!purpose) throw new Error(`分配用途 ${key} 未登記在 ALLOCATION_PURPOSES`);
    return purpose.label;
  };
  // 緊急預備金分兩個帳戶：主帳戶最多放到剩餘空間（mainRoomCents），超出的才放第二個帳戶（extraAccountId）；allocateMonthly 與 topUpAllocation 共用
  const splitEmergency = (row) => {
    delete row.splits;
    if (row.extraAccountId && row.mainRoomCents !== undefined && row.allocatedCents > row.mainRoomCents) {
      row.splits = [{ accountId: row.accountId, cents: row.mainRoomCents }, { accountId: row.extraAccountId, cents: row.allocatedCents - row.mainRoomCents }];
    }
    return row;
  };
  const allocateMonthly = ({ incomeCents, livingCents, fixedExpenseCents, emergencyMonthlyCents, savingCents = 0, livingAccountId, fixedExpenseAccountId, emergencyAccountId, savingsAccountId, goals = [], emergencyExtraAccountId = '', emergencyMainRoomCents = null }) => {
    let remaining = Math.max(0, Math.round(incomeCents || 0));
    const rows = [];
    const assign = (key, label, requestedCents, accountId, required, extra = {}) => {
      const requested = Math.max(0, Math.round(requestedCents || 0));
      const allocated = Math.min(remaining, requested);
      remaining -= allocated;
      rows.push({ key, label, requestedCents: requested, allocatedCents: allocated, shortfallCents: requested - allocated, accountId, required, ...extra });
    };
    // 固定支出是已約定的款項（房租、保費、貸款），收入不足時要先付，再分生活費
    assign('fixed', purposeLabel('fixed'), fixedExpenseCents, fixedExpenseAccountId, true);
    assign('living', purposeLabel('living'), livingCents, livingAccountId, true);
    assign('emergency', purposeLabel('emergency'), emergencyMonthlyCents, emergencyAccountId, true);
    // 兩個緊急預備金帳戶：每月轉入先補主帳戶（最多到它的剩餘空間），放不下的才轉第二個；列仍是一列，splits 記各帳戶金額
    const emergencyRow = rows[rows.length - 1];
    if (emergencyExtraAccountId && emergencyMainRoomCents !== null) Object.assign(emergencyRow, { extraAccountId: emergencyExtraAccountId, mainRoomCents: Math.max(0, Math.round(emergencyMainRoomCents)) });
    splitEmergency(emergencyRow);
    [...goals].sort((a, b) => (a.months || Infinity) - (b.months || Infinity)).forEach(g => {
      const requested = g.monthlyRequiredCents ?? Math.ceil(Math.max(0, g.gapCents || 0) / Math.max(1, g.months || 1));
      assign(g.key, g.label, requested, g.accountId, false, g);
    });
    // 緩衝預備金排在目標之後：收入不夠時先顧緊急預備金與有期限的目標（2026-12-13）
    if (savingCents > 0) assign('saving', purposeLabel('saving'), savingCents, savingsAccountId, true);
    return { incomeCents: Math.round(incomeCents || 0), rows, unallocatedCents: remaining, totalAllocatedCents: rows.reduce((s, r) => s + r.allocatedCents, 0) };
  };
  // 用現有閒錢補到理想（2026-12-11）：收入分不到的用途（shortfallCents），帳戶裡已有可自由動用的錢就依分配順序補上，
  // 不然實際額只看收入、太保守，錢明明夠卻要分好幾次轉。spareCents＝可自由動用的錢扣掉本期還沒轉出去的（呼叫端算，避免同一筆收入算兩次）。
  //   每列多記 incomeCents（收入分到的）與 fromSavedCents（閒錢補的），allocatedCents＝兩者合計；unallocatedCents 不變（那是收入的餘裕）
  const topUpAllocation = (allocation, spareCents) => {
    let spare = Math.max(0, Math.round(spareCents || 0));
    const rows = allocation.rows.map(r => {
      const add = Math.min(spare, Math.max(0, r.shortfallCents));
      spare -= add;
      const allocated = r.allocatedCents + add;
      return splitEmergency({ ...r, incomeCents: r.allocatedCents, fromSavedCents: add, allocatedCents: allocated, shortfallCents: r.requestedCents - allocated });
    });
    const fromSavedCents = rows.reduce((s, r) => s + r.fromSavedCents, 0);
    return { ...allocation, rows, fromSavedCents, spareLeftCents: spare, totalAllocatedCents: rows.reduce((s, r) => s + r.allocatedCents, 0) };
  };
  // 從哪裡轉（2026-12-11）：每筆轉帳依序從可自由動用的錢扣，先薪轉帳戶（preferredId），不夠再從其他帳戶（可動用多的先）；
  // 不從目的地自己轉。都不夠的部分仍記在第一順位，transferSummary 會報差額。lines＝[{ toId, cents, ... }]，回傳拆好來源的 [{ ...line, fromId, cents }]
  const assignSources = ({ lines, freeById = {}, preferredId = '' }) => {
    const free = Object.fromEntries(Object.entries(freeById).map(([id, c]) => [id, Math.max(0, Math.round(c || 0))]));
    const out = [];
    for (const l of lines) {
      let left = l.cents;
      const order = [preferredId, ...Object.keys(free).filter(id => id !== preferredId).sort((a, b) => free[b] - free[a])].filter(id => id && id !== l.toId);
      for (const id of order) {
        const take = Math.min(left, free[id] || 0);
        if (!(take > 0)) continue;
        free[id] -= take; left -= take;
        out.push({ ...l, fromId: id, cents: take });
        if (left <= 0) break;
      }
      if (left > 0) out.push({ ...l, fromId: order[0] || '', cents: left });
    }
    return out;
  };
  // 發薪週期：最近一次發薪日（含今天）到下次發薪日前一天；發薪日超過該月天數時用月底
  const payCycle = (today, payday) => {
    const d = Math.min(31, Math.max(1, Math.trunc(payday) || 1));
    const at = (y, m) => new Date(y, m, Math.min(d, new Date(y, m + 1, 0).getDate()));
    const t = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    let start = at(t.getFullYear(), t.getMonth());
    if (start > t) start = at(t.getFullYear(), t.getMonth() - 1);
    const next = at(start.getFullYear(), start.getMonth() + 1);
    const ymd = Money.ymd; // money.js 載入在後，呼叫時才取用
    const totalDays = Math.round((next - start) / 86400000);
    const elapsedDays = Math.round((t - start) / 86400000) + 1;
    // end＝本期最後一天（下次發薪前一天）
    return { payday: d, start: ymd(start), today: ymd(t), next: ymd(next), end: ymd(new Date(next.getFullYear(), next.getMonth(), next.getDate() - 1)), totalDays, elapsedDays, daysLeft: totalDays - elapsedDays + 1, ratio: elapsedDays / totalDays };
  };
  // 分配表「狀態」：依本期已過天數與實際帳務（已入帳的帳目、實際餘額）判斷每個用途是否跟上進度，並給下一步建議
  //   fixed：{ dueTotalCents, paidCents, balanceCents, accountName }  本期還沒扣的固定支出要由帳戶餘額撐住
  //   living：{ spentCents, spareCents, balanceCents, accountName } 已花 vs 依天數比例的進度，剩餘每日可花
  //           spareCents＝分配完沒有用途的錢；每日可花跟摘要卡「每日生活費」一樣算進來，花超預算但沒超過它只算留意
  //   其他（緊急預備金、儲蓄、成本目標）：{ movedInCents, projectedInCents, sharedWithIncome, accountName, outlookOf(inflowCents) }  發薪後應先轉入；outlookOf 回傳轉入後的展望一行（Planning.transferOutlook）
  //           projectedInCents＝本期固定儲蓄的預測轉帳（帳本還沒確認入帳）；夠的話只提醒確認，不判不足
  //   facts.noData：沒有任何已入帳帳目、帳戶餘額也都是 0 → 還沒開始記帳，不判斷進度（不然新使用者一打開就全紅）
  // tag＝整體狀態卡列出的簡短原因：「不足」可能是收入結構不夠，也可能只是本期還沒轉帳，兩者要分開講
  //   fixed 另收 unconfirmedCents：扣款日已過、帳本仍是預測的固定支出（多半已扣款，只是還沒按「確認入帳」）
  const allocationStatus = (row, cycle, facts = {}) => {
    if (facts.noData) return { level: 'none', text: '尚未記帳或填寫帳戶餘額，暫不判斷進度' };
    // action: one imperative line for the homepage; a row short on income has none (the homepage verdict covers it)
    // transfer：這個解方是「轉錢到某帳戶」；首頁改用 transferPlan 依帳戶合併後的指示，不逐列重複
    // text 可傳陣列＝[結論, 原因, 參考數字…]：分配表第一行粗體、其餘小字；其他地方用 text（各行以「；」接起）
    const out = (level, text, tag, action, transfer) => {
      const shown = level === 'ok' || row.shortfallCents > 0 ? undefined : action;
      // 收入不夠是結構性的附帶說明，放最後一行，不搶結論與直接原因
      const lines = [...[].concat(text), ...(row.shortfallCents > 0 ? [`${row.fromSavedCents > 0 ? '收入加現有閒錢' : '收入'}只夠分配 ${fmt(row.allocatedCents)}（需要 ${fmt(row.requestedCents)}）`] : [])];
      return { level, tag: level === 'ok' ? undefined : (row.shortfallCents > 0 ? '收入不夠分配' : tag), text: lines.join('；'), lines, action: shown, ...(shown && transfer ? { transfer: true } : {}) };
    };
    const target = row.allocatedCents;
    if (row.key === 'fixed') {
      const remaining = Math.max(0, (facts.dueTotalCents || 0) - (facts.paidCents || 0));
      if (!(facts.dueTotalCents > 0)) return out('ok', '本期沒有要扣的固定支出');
      if (remaining <= 0) return out('ok', `本期固定支出 ${fmt(facts.dueTotalCents)} 已全部扣款`);
      const unconfirmed = Math.min(remaining, Math.max(0, facts.unconfirmedCents || 0));
      const confirmNote = unconfirmed > 0 ? [`其中 ${fmt(unconfirmed)} 已過扣款日，扣款後到帳本按「確認入帳」`] : [];
      // lackCents（各扣款帳戶缺額合計，含預存與緩衝）由呼叫端算好時優先；否則用單一帳戶餘額比本期未扣
      const lack = facts.lackCents ?? (remaining - Math.max(0, facts.balanceCents || 0));
      if (lack > 0) return out('short', [`扣款日前轉 ${fmt(lack)} 到${facts.accountName}`, `因為本期還要扣 ${fmt(remaining)}，${facts.accountName}餘額不足 ${fmt(lack)}`, ...confirmNote], '餘額不足', `扣款日前轉 ${fmt(lack)} 到${facts.accountName}`, true);
      return out(unconfirmed > 0 ? 'watch' : 'ok', [`本期還要扣 ${fmt(remaining)}，${facts.accountName}餘額足夠`, ...confirmNote], '待確認入帳', `固定支出扣款後到帳本按「確認入帳」（${fmt(unconfirmed)}）`);
    }
    if (row.key === 'living') {
      const spent = Math.max(0, facts.spentCents || 0);
      const spendable = target + Math.max(0, facts.spareCents || 0);
      const expected = Math.round(target * cycle.ratio);
      // 每日可花取整數元並無條件捨去，不高估能花的錢
      const perDay = Math.floor(Math.max(0, spendable - spent) / Math.max(1, cycle.daysLeft) / 100) * 100;
      // 結論（要做什麼）→ 原因 → 參考數字；第 X／Y 天已在分配表上方的本期說明
      const pace = `已花 ${fmt(spent)}，照天數平均到今天約 ${fmt(expected)}`;
      if (spent > spendable) return out('short', [`已超支 ${fmt(spent - spendable)}，剩 ${cycle.daysLeft} 天只花必要開銷`, `因為已花 ${fmt(spent)}，超過本期可花的 ${fmt(spendable)}（預算＋未分配的錢）`], '超支', `生活費已超支 ${fmt(spent - spendable)}，剩 ${cycle.daysLeft} 天只花必要開銷`);
      const lack = target - spent - Math.max(0, facts.balanceCents ?? Infinity);
      const lowBalance = lack > 0 ? `${facts.accountName}只有 ${fmt(Math.max(0, facts.balanceCents))}，這期生活費還有 ${fmt(target - spent)}沒花` : '';
      const daily = `剩 ${cycle.daysLeft} 天，每日可花 ${fmt(perDay)}`;
      const over = spent > target || spent > expected * 1.1;
      let lines;
      if (spent > target) lines = [`已超出生活費預算 ${fmt(spent - target)}；${daily}`, `因為已花 ${fmt(spent)}，預算 ${fmt(target)}，超出的部分正在用未分配的錢`];
      else if (spent > expected * 1.1) lines = [`花得比平均快；${daily}`, `因為${pace}，多了 ${fmt(spent - expected)}`];
      else if (lowBalance) lines = [`先轉 ${fmt(lack)} 到${facts.accountName}`, `因為${lowBalance}`, `轉完後${daily}（${pace}）`];
      else lines = [`生活費正常；${daily}`, pace];
      if (over && lowBalance) lines.push(`另外${lowBalance}，要轉入 ${fmt(lack)}`);
      return out(over || lowBalance ? 'watch' : 'ok', lines, spent > target ? '超出預算' : (over ? '花得比進度快' : '餘額偏低'),
        over ? `剩 ${cycle.daysLeft} 天每天最多花 ${fmt(perDay)}` : `轉 ${fmt(lack)} 到${facts.accountName}當生活費`, !over);
    }
    if (target <= 0) return row.shortfallCents > 0 ? { level: 'short', tag: '收入不夠分配', text: `收入付完前面的用途後沒有剩，這期無法提撥（需要 ${fmt(row.requestedCents)}）` } : out('ok', '本期不需提撥');
    if (facts.sharedWithIncome) return out('watch', [`建議改搭配薪資以外的帳戶`, `因為${facts.accountName}也是薪資入帳帳戶，分不出這期轉入多少`], '無法追蹤', `${row.label}改搭配薪資以外的帳戶`);
    const moved = Math.max(0, facts.movedInCents || 0);
    if (moved >= target) return out('ok', `本期已轉入 ${fmt(moved)}，達建議 ${fmt(target)}`);
    // 轉入後展望（facts.outlookOf 由呼叫端依目標缺口建好）：這次補上的金額含預計入帳，沒有目標資料時不顯示
    const outlook = facts.outlookOf ? [facts.outlookOf(target - moved)] : [];
    const projected = Math.max(0, facts.projectedInCents || 0);
    if (moved + projected >= target) return out('watch', [`轉帳後到帳本按「確認入帳」`, `固定儲蓄預計轉入 ${fmt(projected)} 到${facts.accountName}，帳本還沒確認`, ...outlook], '待確認入帳', `固定儲蓄轉帳後到帳本按「確認入帳」（${fmt(projected)}）`);
    if (cycle.elapsedDays <= 3) return out('watch', [`發薪後先轉入 ${fmt(target - moved)} 到${facts.accountName}`, ...outlook], '待轉入', `轉 ${fmt(target - moved)} 到${facts.accountName}（${row.label}）`, true);
    const pendingNote = projected > 0 ? [`其中固定儲蓄預計轉入 ${fmt(projected)}，帳本尚未確認`] : [];
    return out('short', [`先轉 ${fmt(target - moved)} 到${facts.accountName}`, `因為第 ${cycle.elapsedDays} 天了，本期還差 ${fmt(target - moved)} 沒轉入`, ...pendingNote, ...outlook], '尚未轉入', `轉 ${fmt(target - moved)} 到${facts.accountName}（${row.label}）`, true);
  };
  // 每期轉帳指示的唯一算法，依目的帳戶合併（首頁「要做的事」與分配狀態的已轉入金額都讀這裡）：
  //   plannedCents＝每期要轉進該帳戶的分配額；薪資入帳帳戶的用途不用轉（stay，金額計入 stayCents）
  //     非 stay 的 plannedCents 加總＋stayCents＝已分配的收入
  //   stay 帳戶只回報支出缺額（薪資帳戶餘額不夠付本期剩下的支出，要從別的帳戶補）；那裡的存款分不出轉入多少，不追蹤
  //   remainingCents＝本期還要轉：
  //     支出用途（固定支出、生活費）補到夠付本期剩下的支出：spendingNeed－可用餘額
  //     儲蓄用途（緊急預備金、儲蓄、成本目標）每期都要存入：分配額－本期已轉入－固定儲蓄預計轉入
  //   同帳戶多用途時，本期轉入的錢依分配順序先算支出用途、剩下的才算存入；本期存入的錢不算可用餘額
  //   accounts[id]＝{ balanceCents, movedInCents（本期已入帳的淨轉入）, projectedInCents（固定儲蓄預測轉入） }
  //   主次：mustCents＝支出缺額（不轉就不夠付，先做；mustPurposes），saveCents＝儲蓄還沒存的（錢夠再轉；savePurposes）
  //     mustCents＋saveCents＝remainingCents；同一帳戶可能兩者都有，首頁分開列
  const SPEND_KEYS = ['fixed', 'living'];
  const transferPlan = ({ rows, stayAccountIds = [], accounts = {}, spendingNeed = {} }) => {
    const stay = new Set(stayAccountIds.filter(Boolean));
    const byAccount = new Map();
    for (const row of rows) {
      if (!(row.allocatedCents > 0)) continue;
      // 有 splits 的列（緊急預備金分到兩個帳戶）拆成每個帳戶一列，其餘邏輯照舊
      for (const part of row.splits || [{ accountId: row.accountId, cents: row.allocatedCents }]) {
        if (!(part.cents > 0)) continue;
        if (!byAccount.has(part.accountId)) byAccount.set(part.accountId, []);
        byAccount.get(part.accountId).push(row.splits ? { ...row, accountId: part.accountId, allocatedCents: part.cents } : row);
      }
    }
    const transfers = [], rowFacts = {};
    let stayCents = 0;
    for (const [accountId, list] of byAccount) {
      const plannedCents = list.reduce((s, r) => s + r.allocatedCents, 0);
      const isStay = stay.has(accountId);
      if (isStay) stayCents += plannedCents;
      const a = accounts[accountId] || {};
      const spendRows = list.filter(r => SPEND_KEYS.includes(r.key));
      const spendAlloc = spendRows.reduce((s, r) => s + r.allocatedCents, 0);
      let movedSave = Math.max(0, Math.round(a.movedInCents || 0) - spendAlloc);
      let projected = Math.max(0, Math.round(a.projectedInCents || 0));
      // A savings-only account can still have fixed debits (2026-11-03: an account holding 緩衝預備金 with a near-empty balance before a
      // debit lost its shortfall because only spend rows were checked)
      const spendLackCents = spendRows.length || spendingNeed[accountId] > 0 ? Math.max(0, (spendingNeed[accountId] || 0) - Math.max(0, Math.round(a.balanceCents || 0) - movedSave)) : 0;
      let remainingCents = spendLackCents;
      const saveRows = [];
      for (const r of isStay ? [] : list.filter(r => !SPEND_KEYS.includes(r.key))) {
        const moved = Math.min(movedSave, r.allocatedCents);
        movedSave -= moved;
        const proj = Math.min(projected, r.allocatedCents - moved);
        projected -= proj;
        const prev = rowFacts[r.key] || { movedInCents: 0, projectedInCents: 0 };
        rowFacts[r.key] = { movedInCents: prev.movedInCents + moved, projectedInCents: prev.projectedInCents + proj };
        remainingCents += r.allocatedCents - moved - proj;
        saveRows.push({ key: r.key, label: r.label, transferCents: r.allocatedCents - moved - proj, projectedCents: proj, monthlyCents: r.allocatedCents });
      }
      transfers.push({ accountId, purposes: list.map(r => r.label), plannedCents, remainingCents, spendLackCents, stay: isStay, saveRows, needCents: Math.max(0, spendingNeed[accountId] || 0),
        mustCents: spendLackCents, mustPurposes: spendRows.length ? spendRows.map(r => r.label) : [purposeLabel('fixed')],
        saveCents: remainingCents - spendLackCents, savePurposes: isStay ? [] : list.filter(r => !SPEND_KEYS.includes(r.key)).map(r => r.label) });
    }
    // 只有固定支出從這個帳戶扣、但沒搭配任何分配用途的帳戶：也要補到夠扣（例如學貸從另一個帳戶扣款）
    for (const [accountId, needCents] of Object.entries(spendingNeed)) {
      if (byAccount.has(accountId) || !(needCents > 0)) continue;
      const lack = Math.max(0, needCents - Math.max(0, Math.round(accounts[accountId]?.balanceCents || 0)));
      if (lack > 0) transfers.push({ accountId, purposes: [purposeLabel('fixed')], plannedCents: 0, remainingCents: lack, spendLackCents: lack, stay: stay.has(accountId),
        mustCents: lack, mustPurposes: [purposeLabel('fixed')], saveCents: 0, savePurposes: [], saveRows: [], needCents });
    }
    // 檢核表：每個本期有扣款需求的帳戶一列（不論夠不夠），缺額與上面轉帳指示同一份；首頁只提醒、不擋
    const checks = Object.entries(spendingNeed).filter(([, need]) => need > 0).map(([accountId, needCents]) => {
      const t = transfers.find(x => x.accountId === accountId);
      return { accountId, needCents, balanceCents: Math.round(accounts[accountId]?.balanceCents || 0), lackCents: t ? t.spendLackCents : 0, purposes: t ? t.mustPurposes : [] };
    });
    return { transfers, stayCents, rowFacts, checks, remainingCents: transfers.reduce((s, t) => s + t.remainingCents, 0) };
  };
  // 轉入後的展望（首頁「本期轉帳」與分配表狀態共用，同一句話）：這次轉入（含預計入帳）後離目標還差多少、照每月分配額再幾個月達成
  //   gapCents＝目前離目標還差（沒有目標金額的緩衝預備金傳 null）；monthlyCents＝每月分配額；deadlineMonths＝目標期限剩幾個月（可省略）
  const transferOutlook = ({ label, inflowCents, gapCents, monthlyCents, targetCents, deadlineMonths }) => {
    if (gapCents === null || gapCents === undefined || !Number.isFinite(gapCents)) return `${label}：沒有目標金額，每期固定存入`;
    const head = targetCents > 0 ? `${label}（目標 ${fmt(targetCents)}）` : label;
    if (gapCents <= 0) return `${head}：已達目標，這筆是維持水位`;
    const after = gapCents - Math.max(0, Math.round(inflowCents || 0));
    if (after <= 0) return `${head}：轉入後達成目標`;
    const monthly = Math.max(0, Math.round(monthlyCents || 0));
    if (!(monthly > 0)) return `${head}：轉入後離目標還差 ${fmt(after)}，每月沒有分配額，無法估算何時達成`;
    const months = Math.ceil(after / monthly);
    const deadline = deadlineMonths > 0 ? (months + 1 > deadlineMonths ? `，比期限（${deadlineMonths} 個月內）晚` : `，趕得上期限（${deadlineMonths} 個月內）`) : '';
    return `${head}：轉入後離目標還差 ${fmt(after)}，照每月 ${fmt(monthly)} 再 ${months} 個月達成${deadline}`;
  };
  // 首頁結論：只回答「這個月夠不夠、能存多少、差多少怎麼補」，數字全取自同一份分配結果（allocateMonthly）
  const homeVerdict = ({ allocation, emergency }) => {
    const row = (key) => allocation.rows.find(r => r.key === key) || { label: purposeLabel(key), requestedCents: 0, allocatedCents: 0, shortfallCents: 0 };
    const fixed = row('fixed'), living = row('living');
    const spendShort = fixed.shortfallCents + living.shortfallCents;
    const shortfallCents = allocation.rows.reduce((s, r) => s + r.shortfallCents, 0);
    const savingCents = allocation.totalAllocatedCents - fixed.allocatedCents - living.allocatedCents;
    const level = spendShort > 0 ? 'short' : (shortfallCents > 0 ? 'watch' : 'ok');
    const headline = spendShort > 0 ? `收入不夠付支出，每月差 ${fmt(spendShort)}`
      : `本月可存 ${fmt(savingCents)}${shortfallCents > 0 ? `，離建議還差 ${fmt(shortfallCents)}` : ''}`;
    const fixes = [];
    // 生活費是唯一能自己調的大項：差額不超過生活費就說要降到多少，否則只能增加收入或減少固定支出
    if (shortfallCents > 0 && spendShort === 0 && living.requestedCents >= shortfallCents) fixes.push(`${living.label}預算降到 ${fmt(living.requestedCents - shortfallCents)}，就能存滿建議金額`);
    else if (shortfallCents > 0) fixes.push(`每月多 ${fmt(shortfallCents)} 收入，或減少固定支出`);
    const segments = [
      { key: 'fixed', label: fixed.label, cents: fixed.allocatedCents },
      { key: 'living', label: living.label, cents: living.allocatedCents },
      { key: 'saving', label: '儲蓄', cents: savingCents },
      shortfallCents > 0 ? { key: 'short', label: '缺', cents: shortfallCents } : { key: 'spare', label: '未分配', cents: allocation.unallocatedCents }
    ].filter(s => s.cents > 0);
    return { level, headline, fixes, segments, totalCents: segments.reduce((s, x) => s + x.cents, 0), savingCents, shortfallCents, emergency: { months: emergency.coverageMonths, targetMonths: emergency.targetMonths, gapCents: emergency.gapCents } };
  };
  // 首頁「本期轉帳」總覽（唯一算法）：應轉總額、理想 vs 實際可分配、來源帳戶夠不夠轉
  //   理想＝各用途想要的（requestedCents）；實際＝收入分到的＋現有閒錢補的（allocatedCents，topUpAllocation）；差＝兩者都補不到的部分
  //   groups＝[{ from, totalCents }]（依來源帳戶）；sourceFreeCents[from]＝該來源帳戶可自由動用的錢，不夠的記在 lacks
  const transferSummary = ({ allocation, groups = [], sourceFreeCents = {}, mustCents = 0, saveCents = 0 }) => {
    const idealCents = allocation.rows.reduce((s, r) => s + r.requestedCents, 0);
    const actualCents = allocation.totalAllocatedCents;
    const lacks = groups.filter(g => g.from in sourceFreeCents && g.totalCents > Math.max(0, sourceFreeCents[g.from]))
      .map(g => ({ from: g.from, totalCents: g.totalCents, freeCents: Math.max(0, sourceFreeCents[g.from]), lackCents: g.totalCents - Math.max(0, sourceFreeCents[g.from]) }));
    return { totalCents: mustCents + saveCents, mustCents, saveCents, idealCents, actualCents, fromSavedCents: allocation.fromSavedCents || 0, gapCents: Math.max(0, idealCents - actualCents), lacks };
  };
  // 成本目標的已存金額取自指定帳戶餘額；同帳戶先保留緊急預備金目標，再依期限先後分給各目標，同一筆錢不重複計算
  const poolGoalSavings = (goals, balances, reservedByAccount = {}) => {
    const pool = {};
    return [...goals].sort((a, b) => (a.months || Infinity) - (b.months || Infinity)).map((g) => {
      if (!(g.accountId in pool)) pool[g.accountId] = Math.max(0, Math.max(0, Math.round(balances[g.accountId] || 0)) - Math.max(0, Math.round(reservedByAccount[g.accountId] || 0)));
      const target = g.invalid ? 0 : Math.max(0, Math.round(g.targetCents || 0));
      const saved = Math.min(pool[g.accountId], target);
      pool[g.accountId] -= saved;
      const gap = target - saved;
      return { ...g, targetCents: target, savedCents: saved, gapCents: gap, monthlyRequiredCents: Math.ceil(gap / Math.max(1, g.months || 1)) };
    });
  };
  // 「錢在哪裡」的唯一算法（首頁存款分佈讀這裡）：每個帳戶的餘額依序切成
  //   本期還要付的固定支出 → 本期還要付的生活費 → 緊急預備金（必備）→ 目標已存 → 緩衝預備金 → 可自由動用；
  // 緩衝預備金＝緩衝預備金帳戶的剩餘＋各固定支出扣款帳戶的緩衝金，都屬預備金、不算可自由動用（使用者 2026-11-20）；
  // 順序與 currentMonthSavingsHealth 的保留順序相同，同一筆錢只算一次。
  // 不算可動用的帳戶（投資、定存、保險、退休金、不動產）整筆列「不可動用」，負債列負債。
  // fixedNeedByAccount＝cycleFacts 的固定支出需求；livingNeedByAccount＝spendingNeedByAccount 扣掉固定部分；goalSavedByAccount＝poolGoalSavings 的已存
  const moneyMap = ({ accounts, balances, fixedNeedByAccount = {}, livingNeedByAccount = {}, emergencyAccountId, emergencyExtraAccountId = '', emergencyTargetCents = 0, goalSavedByAccount = {}, savingAccountId = null, bufferNeedByAccount = {} }) => {
    const take = (left, want) => Math.min(left, Math.max(0, Math.round(want || 0)));
    const rows = accounts.map((a) => {
      const bal = Math.round(balances[a.id] || 0);
      const row = { id: a.id, name: a.name, nature: a.nature, balanceCents: bal, fixedCents: 0, livingCents: 0, emergencyCents: 0, goalCents: 0, bufferCents: 0, freeCents: 0, lockedCents: 0, debtCents: 0, fixedLackCents: 0, livingLackCents: 0 };
      if (a.nature === 'credit') { row.debtCents = bal; return row; }
      if (!a.liquid) { row.lockedCents = Math.max(0, bal); return row; }
      let left = Math.max(0, bal);
      row.fixedCents = take(left, fixedNeedByAccount[a.id]); left -= row.fixedCents;
      row.fixedLackCents = Math.max(0, Math.round(fixedNeedByAccount[a.id] || 0) - row.fixedCents);
      row.livingCents = take(left, livingNeedByAccount[a.id]); left -= row.livingCents;
      // 與首頁「扣款帳戶錢不夠」同一份缺額（固定＋生活費需求－餘額）：缺的部分各自列出，不讓生活費缺口在分佈裡消失
      row.livingLackCents = Math.max(0, Math.round(livingNeedByAccount[a.id] || 0) - row.livingCents);
      row.leftCents = left;
      return row;
    });
    // 緊急預備金目標先放主帳戶、放不下的才算在第二個帳戶
    let emergencyLeft = Math.max(0, Math.round(emergencyTargetCents || 0));
    for (const id of [emergencyAccountId, emergencyExtraAccountId]) {
      const row = id ? rows.find(r => r.id === id && r.leftCents !== undefined) : null;
      if (!row) continue;
      row.emergencyCents = take(row.leftCents, emergencyLeft); row.leftCents -= row.emergencyCents; emergencyLeft -= row.emergencyCents;
    }
    for (const row of rows) {
      if (row.leftCents === undefined) continue;
      let left = row.leftCents; delete row.leftCents;
      row.goalCents = take(left, goalSavedByAccount[row.id]); left -= row.goalCents;
      // 緩衝預備金帳戶：剩下的整筆是緩衝；其他帳戶只留固定支出的緩衝金
      row.bufferCents = row.id === savingAccountId ? left : take(left, bufferNeedByAccount[row.id]); left -= row.bufferCents;
      row.freeCents = left;
    }
    const sum = (k) => rows.reduce((s, r) => s + r[k], 0);
    return { rows, totals: { fixedCents: sum('fixedCents'), livingCents: sum('livingCents'), emergencyCents: sum('emergencyCents'), goalCents: sum('goalCents'), bufferCents: sum('bufferCents'), freeCents: sum('freeCents'), lockedCents: sum('lockedCents'), debtCents: sum('debtCents'), heldCents: ['fixedCents', 'livingCents', 'emergencyCents', 'goalCents', 'bufferCents', 'freeCents', 'lockedCents'].reduce((s, k) => s + sum(k), 0), fixedLackCents: sum('fixedLackCents'), livingLackCents: sum('livingLackCents') } };
  };
  // 活存利率比較（2026-12-11）：利率全由使用者自己填（不內建銀行利率表，避免過時）。
  //   rows＝moneyMap.rows；rates＝{ 帳戶id: { ratePct, capCents, abovePct } }，只放可動用、非信用卡、有填利率的帳戶。
  //   本期固定、生活費、目標已存的錢留在原帳戶（占該帳戶最底層額度）；可搬的是可自由動用＋緩衝＋緊急預備金。
  //   依利率由高到低把可搬的錢填進各帳戶的額度（優惠上限內一層、超過上限一層），同利率先填回原本就在那裡的錢，避免無意義搬動。
  const depositRateAdvice = ({ rows, rates, minGainCents = 10000 }) => {
    const accs = rows.filter(r => rates[r.id] && Number.isFinite(rates[r.id].ratePct)).map((r) => {
      const { ratePct, capCents = 0, abovePct } = rates[r.id];
      const cap = capCents > 0 ? Math.round(capCents) : Infinity;
      const stay = Math.max(0, r.fixedCents + r.livingCents + r.goalCents);
      const movable = Math.max(0, r.freeCents + r.bufferCents + r.emergencyCents);
      return { id: r.id, name: r.name, row: r, ratePct, cap, abovePct: Number.isFinite(abovePct) ? abovePct : ratePct, stay, movable, target: 0 };
    });
    // 一年利息（分）：上限內用 ratePct，超過的用 abovePct
    const interest = (a, bal) => (Math.min(bal, a.cap) * a.ratePct + Math.max(0, bal - a.cap) * a.abovePct) / 100;
    const tiers = accs.flatMap((a) => {
      const room1 = Math.max(0, a.cap - a.stay);
      const now1 = Math.min(a.movable, room1);
      const list = [{ acc: a, pct: a.ratePct, room: room1, now: now1 }];
      if (a.cap !== Infinity) list.push({ acc: a, pct: a.abovePct, room: Infinity, now: a.movable - now1 });
      return list;
    });
    let left = accs.reduce((s, a) => s + a.movable, 0);
    const pcts = [...new Set(tiers.map(t => t.pct))].sort((x, y) => y - x);
    for (const pct of pcts) {
      if (left <= 0) break;
      const group = tiers.filter(t => t.pct === pct);
      for (const t of group) { const put = Math.min(left, t.room, t.now); t.acc.target += put; t.room -= put; left -= put; }
      for (const t of group.sort((x, y) => y.now - x.now)) { const put = Math.min(left, t.room); t.acc.target += put; t.room -= put; left -= put; }
    }
    const nowCents = Math.round(accs.reduce((s, a) => s + interest(a, a.stay + a.movable), 0));
    const bestCents = Math.round(accs.reduce((s, a) => s + interest(a, a.stay + a.target), 0));
    // 轉出順序：先可自由動用、再緩衝、最後緊急預備金；動到預備金就提醒去改設定
    const outs = accs.filter(a => a.target < a.movable).map(a => ({ a, left: a.movable - a.target }));
    const ins = accs.filter(a => a.target > a.movable).map(a => ({ a, left: a.target - a.movable }));
    const moves = [];
    for (const o of outs) for (const i of ins) {
      const amt = Math.min(o.left, i.left);
      if (amt <= 0) continue;
      moves.push({ fromId: o.a.id, fromName: o.a.name, toId: i.a.id, toName: i.a.name, amountCents: amt });
      o.left -= amt; i.left -= amt;
    }
    const reserveMovedCents = outs.reduce((s, o) => s + Math.min(o.a.row.bufferCents + o.a.row.emergencyCents, Math.max(0, o.a.movable - o.a.target - o.a.row.freeCents)), 0);
    const gainCents = bestCents - nowCents;
    return { show: accs.length > 1 && gainCents >= minGainCents && moves.length > 0, accounts: accs.map(a => ({ id: a.id, name: a.name, currentCents: a.stay + a.movable, targetCents: a.stay + a.target })), moves, nowCents, bestCents, gainCents, reserveMovedCents };
  };
  // 數據對帳檢核（docs/設計架構與計算邏輯.md「數據一致性規範」）：同一件事的兩種算法必須相等，差超過 tolerance（分）就列出。
  //   純函式、只比對已算好的數字；任何一條不成立代表某處算法漂移，首頁會顯示警示，測試用固定資料鎖住「全部成立」。
  const crossChecks = ({ health, balances = {}, periods = [], tolerance = 100 }) => {
    const out = [];
    const add = (id, label, a, b) => { const diff = Math.round(a - b); out.push({ id, label, ok: Math.abs(diff) <= tolerance, diffCents: diff }); };
    const sumOf = (list, pick) => list.reduce((s, x) => s + pick(x), 0);
    // 1. 建議儲蓄＝緊急預備金＋成本目標＋緩衝預備金（三項各自來源，合計不可與總數分家）
    const goalMonthly = sumOf(health.goals || [], g => g.monthlyRequiredCents || 0);
    add('saving-sum', '建議儲蓄＝三項合計', health.recommendedSavingCents, health.emergencyMonthlyCents + goalMonthly + health.savingCents);
    // 1b. 提撥式緩衝月額＝max(存到其他帳戶的固定儲蓄, 提撥月額＋補缺)（只在新算法且提撥資料夠時成立）
    if (health.bufferBasis === 'provision') add('provision-sum', '緩衝月額＝提撥＋補缺', health.savingCents, Math.max(health.fixedSavingOtherCents || 0, health.provision.monthlyCents + health.bufferTopUpCents));
    // 2. 月分配：各列加未分配＝收入
    add('allocation-sum', '分配合計＝收入', health.allocation.totalAllocatedCents + health.allocation.unallocatedCents, health.allocation.incomeCents);
    // 3. 存款分佈：各部位加總＝帳戶餘額（可動用＋不可動用－信用卡欠款）
    const t = health.moneyMap.totals, rows = health.moneyMap.rows;
    const mapParts = t.fixedCents + t.livingCents + t.emergencyCents + t.goalCents + (t.bufferCents || 0) + t.freeCents + t.lockedCents - t.debtCents;
    add('money-map-sum', '存款分佈合計＝帳戶餘額', mapParts, sumOf(rows, r => r.nature === 'credit' ? -r.balanceCents : Math.max(0, r.balanceCents)));
    // 4. 月度餘裕：收入－固定－生活費預算－建議儲蓄
    const basis = health.savingsBasis || { incomeCents: health.incomeCents, livingCents: health.expenses.livingCents };
    add('flex', '月度餘裕＝收入扣各項', health.monthlyFlexCents, basis.incomeCents - health.fixedExpenseCents - basis.livingCents - health.recommendedSavingCents);
    // 5. 各期：生活費＝支出－固定支出－浮動支出（只有一條公式，見 Snapshots）
    periods.forEach((p, i) => add(`period-${i}`, '各期生活費殘差', p.total.livingCents, p.total.spentCents - p.total.fixedOutCents - (p.total.floatingOutCents || 0)));
    return out;
  };
  // 生活費建議值（首頁「套用為預算」的唯一來源）：三個依據各管一件事
  //   1. 歷史：各期每 30 天生活費，用 Tukey 圍籬把極端期壓到邊界（不剔除、不改成 0），再按天數加權平均
  //   2. 負擔：收入 − 固定支出 − 建議儲蓄＝付得起的上限，歷史超過就要求減少
  //   3. 對照：主計總處每人消費扣居住類；歷史遠低於它多半是漏記，不據此建議「大幅縮減」
  const livingGuide = ({ periods = [], incomeCents, fixedExpenseCents = 0, savingCents = 0, minDays = 14, lowRatio = 0.4, refGroup = 'adult' }) => {
    const ref = REFERENCE_DATA.twPerCapitaConsumption;
    const group = ref.groups[refGroup] || ref.groups.adult;
    const refCents = Math.round(group.annualPerPersonCents * (1 - ref.housingShare) / 12);
    const used = periods.filter(p => p.days > 0);
    const days = used.reduce((s, p) => s + p.days, 0);
    // 合計不到 minDays 天：換算成每 30 天只是放大抖動，不給建議（與 Snapshots.per30Of 同一門檻）
    if (days < minDays) return { ready: false, refCents, refLabel: group.label };
    const rate = (p) => p.livingCents * 30 / p.days;
    const long = used.filter(p => p.days >= minDays).map(rate).sort((a, b) => a - b);
    let lo = -Infinity, hi = Infinity;
    if (long.length >= 4) {
      const q = (f) => { const pos = (long.length - 1) * f, b = Math.floor(pos); return long[b] + (long[Math.min(b + 1, long.length - 1)] - long[b]) * (pos - b); };
      const q1 = q(0.25), q3 = q(0.75), iqr = q3 - q1;
      lo = q1 - 1.5 * iqr; hi = q3 + 1.5 * iqr;
    }
    // 太短的期間（隔兩天就核對）速率太抖：不算進圍籬，但仍按天數加權
    let clipped = 0, sum = 0;
    for (const p of used) {
      const r = rate(p), c = Math.min(hi, Math.max(lo, r));
      if (p.days >= minDays && c !== r) clipped += 1;
      sum += c * p.days;
    }
    const rawPer30Cents = Math.round(used.reduce((s, p) => s + p.livingCents, 0) * 30 / days);
    const typicalPer30Cents = Math.max(0, Math.round(sum / days));
    // 收入不明（沒記實收、也沒計畫收入）：不能判斷付不付得起，不憑空建議縮減，只給歷史常態
    const known = Number.isFinite(incomeCents);
    const affordableCents = known ? incomeCents - fixedExpenseCents - savingCents : null;
    const base = { ready: true, days, clipped, rawPer30Cents, typicalPer30Cents, affordableCents, refCents, refLabel: group.label };
    if (!known) return { ...base, verdict: typicalPer30Cents < refCents * lowRatio ? 'lowCheck' : 'unknownIncome', recommendedCents: typicalPer30Cents, cutCents: 0 };
    if (affordableCents <= 0) return { ...base, verdict: 'unaffordable', recommendedCents: null, cutCents: 0 };
    if (typicalPer30Cents < refCents * lowRatio) return { ...base, verdict: 'lowCheck', recommendedCents: typicalPer30Cents, cutCents: 0 };
    if (typicalPer30Cents > affordableCents) return { ...base, verdict: 'cut', recommendedCents: affordableCents, cutCents: typicalPer30Cents - affordableCents };
    return { ...base, verdict: 'ok', recommendedCents: typicalPer30Cents, cutCents: 0 };
  };
  // recommendedSavingCents 由呼叫端算好（含緊急預備金與成本目標）時直接用，問題點與摘要卡才會看同一個應儲蓄
  // spendableCents（可選）＝分配表的生活費＋未分配的錢；有給時每日生活費用它，跟分配表與生活費狀態同一個數字
  // 儲蓄率＝想存的÷收入；想存的（緊急預備金＋目標＋緩衝）可能超過收入，但收入最多只存得到 100%，所以上限 1。無收入回 null
  const savingsRateOf = (savingCents, incomeCents) => (incomeCents > 0 ? Math.min(1, Math.max(0, savingCents) / incomeCents) : null);
  // 實際可存（2026-12-13）：想存的先扣掉收入存不到的部分。收入與支出取最近幾期的保守值（收入取平均與中位數較小者、支出取中位數），
  //   不夠兩期完整週期時用計畫值。固定支出不低於計畫值；生活費＝歷史總支出扣固定支出（不為負）。
  //   reports＝cycleReports 輸出（新的在前）。
  const savingsBasis = ({ reports, cycles = PLANNING_RULES.basisCycles, fixedCents, plannedIncomeCents, plannedLivingCents }) => {
    // 真實數字優先：有 1 個完整發薪週期的實收就用實收；收入或支出為 0 代表沒記，該項才退回計畫值
    const used = (reports || []).slice(0, cycles);
    const fixed = Math.max(0, fixedCents || 0);
    const incomes = used.map(r => r.incomeCents).filter(c => c > 0);
    const spends = used.map(r => r.expenseCents).filter(c => c > 0);
    const incomeReal = incomes.length >= PLANNING_RULES.basisMinCycles;
    const livingReal = spends.length >= PLANNING_RULES.basisMinCycles;
    const incomeCents = incomeReal
      ? conservativeIncome(incomes)
      : Math.max(0, plannedIncomeCents || 0);
    const livingCents = livingReal ? Math.max(fixed, Math.round(median(spends))) - fixed : Math.max(0, plannedLivingCents || 0);
    return { ready: incomeReal && livingReal, incomeReal, livingReal, cycles: Math.min(incomes.length, spends.length), incomeCycles: incomes.length, incomeCents, livingCents };
  };
  // 想存的 vs 存得到的：存得到＝收入－固定支出－生活費（不為負）；實際可存率＝存得到的÷收入；缺口＝想存的－存得到的（不為負）
  const realisticSaving = ({ wantedCents, incomeCents, fixedCents, livingCents }) => {
    const income = Math.max(0, Math.round(incomeCents || 0));
    const wanted = Math.max(0, Math.round(wantedCents || 0));
    const fundableCents = Math.max(0, income - Math.max(0, fixedCents || 0) - Math.max(0, livingCents || 0));
    const fundedCents = Math.min(wanted, fundableCents);
    return { incomeCents: income, wantedCents: wanted, fundableCents, fundedCents, gapCents: wanted - fundedCents, rate: savingsRateOf(fundedCents, income) };
  };
  // 回測：拿「用前幾期預測的可存額」對照該期實際存下的錢。預測＝前 cycles 期的保守收入－中位數支出（至少要 rollingMinCycles 期歷史）；
  //   達標＝實際存下 ≥ 預測。reports 新的在前，每期只用比它更早的期。
  const backtestSavings = ({ reports, cycles = PLANNING_RULES.basisCycles }) => {
    const list = reports || [];
    let tested = 0, hits = 0, errorCents = 0;
    for (let i = 0; i < list.length; i++) {
      const prior = list.slice(i + 1, i + 1 + cycles);
      if (prior.length < PLANNING_RULES.rollingMinCycles) break;
      const incomes = prior.map(r => r.incomeCents);
      const predicted = Math.max(0, conservativeIncome(incomes) - median(prior.map(r => r.expenseCents)));
      const actual = Math.max(0, list[i].savedCents);
      tested += 1; if (actual >= predicted) hits += 1; errorCents += actual - predicted;
    }
    return { tested, hits, avgErrorCents: tested ? Math.round(errorCents / tested) : null };
  };
  const assessMonthlySavings = ({ incomeCents, fixedExpenseCents, fixedSavingCents, actualIncomeCents, actualExpenseCents, daysInMonth, recommendedSavingCents: plannedSavingCents, spendableCents, targetRate = PLANNING_RULES.savingsRateTarget }) => {
    const income = Math.max(0, Math.round(incomeCents || 0));
    const fixedExpense = Math.max(0, Math.round(fixedExpenseCents || 0));
    const fixedSaving = Math.max(0, Math.round(fixedSavingCents || 0));
    const bands = PLANNING_RULES.savingsRateBands;
    const targetPct = `${Math.round(targetRate * 100)}%`;
    const recommendedSavingCents = Number.isFinite(plannedSavingCents) ? Math.max(0, Math.round(plannedSavingCents)) : Math.max(fixedSaving, Math.ceil(income * targetRate));
    const plannedSavingsRate = savingsRateOf(recommendedSavingCents, income);
    const actualSavingsCents = Math.round((actualIncomeCents || 0) - Math.max(0, actualExpenseCents || 0));
    const actualSavingsRate = actualIncomeCents > 0 ? actualSavingsCents / actualIncomeCents : null;
    const attainmentRate = recommendedSavingCents > 0 ? actualSavingsCents / recommendedSavingCents : null;
    const days = Math.max(1, daysInMonth || 30);
    const livingSpaceCents = Math.max(0, income - fixedExpense - recommendedSavingCents);
    const dailyLivingCents = Math.floor((Number.isFinite(spendableCents) ? Math.max(0, spendableCents) : livingSpaceCents) / days);
    let health = { level: 'unknown', label: '資料不足' };
    const issues = [];
    const strengths = [];
    if (actualSavingsRate !== null) {
      if (actualSavingsRate < 0) health = { level: 'critical', label: '收支失衡' };
      else if (actualSavingsRate < bands.low) health = { level: 'risk', label: '偏低' };
      else if (actualSavingsRate < bands.healthy) health = { level: 'watch', label: '待改善' };
      else if (actualSavingsRate <= bands.strong) health = { level: 'healthy', label: '健康' };
      else health = { level: 'strong', label: '充足' };
    }
    if (income <= 0) issues.push('尚無本月收入，無法判斷儲蓄率');
    if (actualSavingsCents < 0) issues.push('本月支出已高於收入');
    else if (actualSavingsRate !== null && actualSavingsRate < bands.low) issues.push(`本期儲蓄率低於 ${Math.round(bands.low * 100)}%，緩衝不足`);
    else if (actualSavingsRate !== null && actualSavingsRate < targetRate) issues.push(`本期儲蓄率尚未達到 ${targetPct} 規劃基準`);
    if (livingSpaceCents <= 0 && income > 0) issues.push('扣除固定支出與應儲蓄後，已無每日生活費空間');
    if (attainmentRate !== null && attainmentRate < 1) issues.push('本期儲蓄尚未達成建議金額');
    if (actualIncomeCents > 0 && actualSavingsCents >= 0) strengths.push('本月收入仍高於或等於支出，現金流維持非負');
    if (actualSavingsRate !== null && actualSavingsRate >= targetRate) strengths.push(`本期儲蓄率 ${(actualSavingsRate * 100).toFixed(1)}%，已達 ${targetPct} 規劃基準`);
    if (attainmentRate !== null && attainmentRate >= 1) strengths.push('本期實際儲蓄已達成建議金額');
    if (fixedSaving > 0) strengths.push('已建立固定儲蓄安排，降低遺漏儲蓄的機會');
    if (livingSpaceCents > 0 && income > 0) strengths.push('依目前規劃，扣除固定支出與應儲蓄後仍保有生活費空間');
    return { recommendedSavingCents, plannedSavingsRate, actualSavingsCents, actualSavingsRate, attainmentRate, dailyLivingCents, health, issues, strengths };
  };

  const assess = (input, now = new Date()) => {
    // 未指定通膨率時用台灣官方預測（app.js 會帶入使用者在 inflationRates.TW 的覆寫值）
    const p = { ...input, inflationAnnualRate: input.inflationAnnualRate ?? REFERENCE_DATA.inflation.TW.annualRate };
    const checked = Validation.validateQuickPlan(p);
    if (!checked.valid) return { ok: false, errors: checked.errors };
    const monthlyExpense = p.monthlyEssentialExpenseCents + p.monthlyOtherExpenseCents;
    const monthlySurplus = p.monthlyNetIncomeCents - monthlyExpense;
    const savingsRate = p.monthlyNetIncomeCents > 0 ? monthlySurplus / p.monthlyNetIncomeCents : null;
    const emergency = emergencyFund({
      baseMonthlyCents: Number.isFinite(p.emergencyBaseCents) ? p.emergencyBaseCents : p.monthlyEssentialExpenseCents,
      months: p.emergencyTargetMonths,
      balanceCents: Number.isFinite(p.emergencyReserveCents) ? p.emergencyReserveCents : p.liquidAssetsCents
    });
    const { balanceCents: emergencyReserveCents, coverageMonths: emergencyMonths, targetMonths: emergencyTargetMonths, targetCents: emergencyTarget, gapCents: emergencyGap } = emergency;
    // 緊急預備金不可同時充當目標本金；只有超過設定目標月數必要支出的部分可投入主要目標。
    const goalStartingAssets = Math.max(0, p.liquidAssetsCents - emergencyTarget);
    const months = monthsBetween(now, p.goalTargetMonth);
    const futureGoal = futureValue(p.goalAmountTodayCents, p.inflationAnnualRate, months);
    const monthlyGoalContribution = requiredMonthlyContribution(futureGoal, goalStartingAssets, p.nominalReturnAnnualRate, months);
    // 月結餘要先補緊急預備金缺口（與首頁分配同一規則），剩下的才是目標能用的錢；否則同一筆錢被算兩次（紅隊 R1）
    const monthlyGoalCapacity = Math.max(0, monthlySurplus - emergency.monthlyCents);
    const contributionLoad = monthlyGoalCapacity > 0 ? monthlyGoalContribution / monthlyGoalCapacity : Infinity;
    const estimatedMonths = monthlyGoalCapacity > 0
      ? monthsToReachGoal(p.goalAmountTodayCents, goalStartingAssets, monthlyGoalCapacity, p.inflationAnnualRate, p.nominalReturnAnnualRate)
      : null;
    const completion = estimatedMonths === null ? null : addMonths(now.getFullYear(), now.getMonth() + 1, estimatedMonths);
    const realAnnualReturnRate = realRate(p.nominalReturnAnnualRate, p.inflationAnnualRate);

    const { goal: goalCases, inflationBounds } = PLANNING_RULES.stressCases;
    const shiftInflation = (delta) => {
      const v = p.inflationAnnualRate + delta;
      return delta < 0 ? Math.max(inflationBounds.min, v) : delta > 0 ? Math.min(inflationBounds.max, v) : v;
    };
    const scenarios = goalCases.map(c => ({
      key: c.key, label: c.label, inflation: shiftInflation(c.inflationDelta), incomeFactor: c.incomeFactor,
      returnRate: c.returnRate ?? p.nominalReturnAnnualRate + c.returnDelta
    })).map((s) => {
      const goal = futureValue(p.goalAmountTodayCents, s.inflation, months);
      const surplus = Math.round(p.monthlyNetIncomeCents * s.incomeFactor) - monthlyExpense;
      const need = requiredMonthlyContribution(goal, goalStartingAssets, s.returnRate, months);
      const capacity = Math.max(0, surplus - emergency.monthlyCents);
      return { ...s, futureGoalCents: goal, monthlySurplusCents: surplus, monthlyCapacityCents: capacity, monthlyRequiredCents: need, feasible: capacity >= need && surplus >= 0 };
    });

    const risks = [];
    if (monthlySurplus < 0) risks.push({ severity: 'high', code: 'NEGATIVE_CASHFLOW', text: '目前每月收支為負數' });
    if (emergencyMonths !== null && emergencyMonths < PLANNING_RULES.emergencyMonths.min) risks.push({ severity: 'high', code: 'LOW_EMERGENCY', text: `緊急預備金僅可支應 ${emergencyMonths.toFixed(1)} 個月必要支出` });
    else if (emergencyMonths !== null && emergencyMonths < emergencyTargetMonths) risks.push({ severity: 'medium', code: 'EMERGENCY_BELOW_TARGET', text: `緊急預備金未達 ${emergencyTargetMonths} 個月目標，仍差 ${fmt(emergencyGap)}` });
    // 沒設主要目標（金額 0）時不出現目標相關風險；收支為負已由 NEGATIVE_CASHFLOW 提醒
    const hasGoal = p.goalAmountTodayCents > 0;
    if (hasGoal && (!Number.isFinite(contributionLoad) || contributionLoad > 1)) risks.push({ severity: 'high', code: 'GOAL_INFEASIBLE', text: '目前月結餘不足以在期限內完成目標' });
    else if (hasGoal && contributionLoad > 0.8) risks.push({ severity: 'medium', code: 'GOAL_TIGHT', text: '目標提撥占月結餘超過 80%，緩衝有限' });
    const stressCase = scenarios.find(s => s.key === 'stress');
    if (hasGoal && !stressCase.feasible) risks.push({ severity: 'medium', code: 'INCOME_STRESS', text: `收入下降 ${Math.round((1 - stressCase.incomeFactor) * 100)}% 且零報酬時，目標無法如期完成` });

    return { ok: true, monthlyExpense, monthlySurplus, savingsRate, emergencyMonths, emergencyTargetMonths, emergencyTarget, emergencyReserveCents, emergencyGap, goalStartingAssets, monthsToGoal: months, futureGoal, monthlyGoalContribution, monthlyGoalCapacity, contributionLoad, estimatedMonths, completion, realAnnualReturnRate, scenarios, risks };
  };
  return { sumValues, fixedNeeds, liquidAssets, openingTotal, goalsTargetTotal, billedDueTotal, dueSummary, accountMovements, latestSnapshots, accountBalances, balanceAtCycleStart, emergencyAvailable, reserveEmergency, fixedShortfall, goalTotals, idealGapByAccount, transferGroups, savingsRateOf, savingsBasis, realisticSaving, backtestSavings, monthsBetween, targetMonthFrom, describeTargetMonth, futureValue, realRate, requiredMonthlyContribution, monthsToReachGoal, emergencyFund, isLivingSpend, floatingSummary, irregularProvision, cashRunway, survival, stressTest, debtLoad, incomeMix, surplusOf, makeupHours, linkableFlowEvents, nonFixedIncomeCents, fixedEntryMatch, livingSpendCents, livingSpendAccounts, spendingNeedByAccount, cycleIndexOf, fixedReserve, accountFloors, median, recurringActuals, pastCycles, cycleReports, rollingSavings, habitInsights, goalForecast, requiredIncome, workTarget, minimumWageOn, allocateMonthly, topUpAllocation, assignSources, payCycle, allocationStatus, transferPlan, transferOutlook, homeVerdict, transferSummary, poolGoalSavings, moneyMap, depositRateAdvice, livingGuide, crossChecks, assessMonthlySavings, assess };
})();
