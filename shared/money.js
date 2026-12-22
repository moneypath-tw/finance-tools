// money.js — 金額換算與計算引擎（帳本 + 成本試算 + 工時反推 共用）
// 設計原則：一律用整數「分」計算，避免浮點數誤差累積。
// v8 更新：匯率不再查共用設定表，改用每筆紀錄自帶的 currency + rateToTWD 手動換算。

const CURRENCY_UNITS = { TWD: '元', EUR: '€', JPY: '¥', USD: '$' };

const Money = (() => {
  const toCents = (yuan) => Math.round(Number(yuan) * 100);
  const toYuan = (cents) => cents / 100;
  // 推算出的台幣金額一律四捨五入到整數元（勞健保費、時薪、電費等），避免出現角、分
  // half away from zero, so -50 and +50 cents round to the same size (Math.round sends -0.5 up)
  const roundYuan = (cents) => Math.sign(cents) * Math.round(Math.abs(Math.round(cents)) / 100) * 100 || 0;

  // 幣別感知格式化：TWD 顯示「元」、EUR 顯示「€」...未知幣別直接顯示代碼，避免裸數字看不出單位
  const formatMoney = (cents, currency = 'TWD') => {
    const yuan = toYuan(cents);
    // 台幣顯示到整數元；外幣保留兩位小數（使用者輸入的原始金額，四捨五入會失真）
    const num = Math.abs(yuan).toLocaleString('zh-Hant-TW', { maximumFractionDigits: currency === 'TWD' ? 0 : 2 });
    // 四捨五入後是 0（例如 −0.3 元）就不帶負號，否則畫面會出現「-0元」
    const sign = yuan < 0 && /[1-9]/.test(num) ? '-' : '';
    const unit = CURRENCY_UNITS[currency] || currency;
    return currency === 'EUR' || currency === 'USD' ? `${sign}${unit}${num}` : `${sign}${num}${unit}`;
  };
  // 向下相容別名（原本呼叫 formatTWD 的地方仍可用，等同 formatMoney(cents,'TWD')）
  const formatTWD = (cents) => formatMoney(cents, 'TWD');

  // 換算成台幣分：非台幣一律用該筆紀錄自己帶的 rateToTWD 換算，缺少匯率就丟出明確錯誤，不靜默出 NaN
  const toTWDCents = (amountCents, currency, rateToTWD) => {
    if (!Number.isFinite(amountCents)) throw new Error('金額必須是有限數字');
    if (!currency || currency === 'TWD') return amountCents;
    if (!Number.isFinite(rateToTWD) || rateToTWD <= 0) {
      throw new Error(`幣別 ${currency} 缺少匯率，請先輸入這筆的「當下匯率」`);
    }
    return Math.round(amountCents * rateToTWD);
  };
  // 帳目對帳戶的台幣現金影響；缺匯率等無法換算時回 null，由呼叫端決定略過或當 0
  // 支出的手續費（feeCents，正數、同幣別）另外加在金額上一起扣：回傳值已含手續費，
  // 所以餘額、生活花費、固定支出配對、核對對帳都從這一處取，不各自再加
  const entryTWDCents = (e) => {
    try {
      const amount = toTWDCents(e.amountCents, e.currency, e.rateToTWD);
      return e.type === 'expense' && e.feeCents > 0 ? amount - toTWDCents(e.feeCents, e.currency, e.rateToTWD) : amount;
    } catch { return null; }
  };
  // 一筆帳目對各帳戶餘額的影響 [[accountId, cents], ...]（帳戶餘額、核對對帳的唯一算法）；
  // 支出的 amountCents 本身帶負號，轉帳是轉出帳戶減、轉入帳戶加
  const entryDeltas = (entry) => {
    const amount = entryTWDCents(entry);
    if (amount === null || entry.type === 'wishlist') return [];
    if (entry.type === 'transfer') return [[entry.fromAccount, -Math.abs(amount)], [entry.toAccount, Math.abs(amount)]];
    return entry.account ? [[entry.account, amount]] : [];
  };

  // 長期資料量：只讓「近 N 個月」（含本月與未來）直接顯示，更舊的依年月分組收起來，頁面不隨年數變長。
  // 回傳 { recent: rows（原順序）, older: [{ ym, rows }]（新到舊）}；dateOf(row) 要回傳 YYYY-MM-DD。
  const splitRecentMonths = (rows, dateOf, todayISO, months = 3) => {
    const [y, m] = todayISO.split('-').map(Number);
    const first = new Date(Date.UTC(y, m - months, 1)).toISOString().slice(0, 7);
    const recent = [];
    const groups = new Map();
    for (const row of rows) {
      const key = String(dateOf(row) || '').slice(0, 7);
      if (!key || key >= first) { recent.push(row); continue; }
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    const older = [...groups].sort(([a], [b]) => (a < b ? 1 : -1)).map(([ym, list]) => ({ ym, rows: list }));
    return { recent, older };
  };

  // 帳本收支加總的唯一算法（月度、年度、趨勢、本期、週期報表都從這裡取）：
  // 只算已入帳的收入與支出（預計、轉帳、願望清單不算），一律換台幣、支出含手續費並以正數回傳，net＝收入−支出。
  // 缺匯率的紀錄當 0；keyFn 回空值的紀錄不分組
  const ledgerTotals = (entries, keyFn = () => 'all') => {
    const out = {};
    for (const e of entries || []) {
      if (e.status === 'projected' || (e.type !== 'income' && e.type !== 'expense')) continue;
      const k = keyFn(e);
      if (!k) continue;
      const cents = Math.abs(entryTWDCents(e) ?? 0);
      const row = out[k] || (out[k] = { incomeCents: 0, expenseCents: 0, netCents: 0 });
      row[e.type === 'income' ? 'incomeCents' : 'expenseCents'] += cents;
      row.netCents = row.incomeCents - row.expenseCents;
    }
    return out;
  };
  const sumLedger = (entries) => ledgerTotals(entries).all || { incomeCents: 0, expenseCents: 0, netCents: 0 };
  const calcExpenseAverages = (entries) => {
    const expenses = (entries || []).filter(e => e.type === 'expense' && e.status !== 'projected' && /^\d{4}-\d{2}/.test(e.date || ''));
    if (!expenses.length) return { monthCount: 0, totalCents: 0, rows: [] };
    const months = expenses.map(e => e.date.slice(0, 7)).sort();
    const [sy, sm] = months[0].split('-').map(Number), [ey, em] = months.at(-1).split('-').map(Number);
    const monthCount = (ey - sy) * 12 + em - sm + 1;
    const byLabel = ledgerTotals(expenses, e => e.floating ? `浮動｜${e.nature}` : (e.category || '未分類'));
    const totalCents = sumLedger(expenses).expenseCents;
    const rows = Object.entries(byLabel).map(([label, { expenseCents: total }]) => ({ label, totalCents: total, monthlyAverageCents: Math.round(total / monthCount), share: totalCents > 0 ? total / totalCents : 0 })).sort((a, b) => b.totalCents - a.totalCents);
    return { monthCount, totalCents, rows };
  };

  const sumItems = (items) => {
    const costs = items.reduce((s, i) => s + (i.kind === "discount" ? 0 : Math.abs(i.amountCents)), 0);
    const discounts = items.reduce((s, i) => s + (i.kind === "discount" ? Math.abs(i.amountCents) : 0), 0);
    return Math.max(0, costs - discounts);
  };

  // 通膨一律複利：今日金額 ×(1＋年通膨率)^(月數÷12)，與首頁健檢的 Planning.futureValue 同一公式
  // 年通膨率取使用者覆寫的 config.inflationRates，沒有就用 reference-data.js 的官方預測
  const inflationRateOf = (config, key) => {
    const rate = config?.inflationRates?.[key];
    return Number.isFinite(rate) ? rate : (REFERENCE_DATA.inflation[key]?.annualRate ?? 0);
  };
  const inflationFactor = (annualRate, months) => Math.pow(1 + annualRate, Math.max(0, months) / 12);
  const applyInflation = (totalCents, factor) => Math.round(totalCents * factor);

  // 勞健保正推／反推：互為反函式，費率由使用者自填（不內建會過期的官方分級表）
  const insuranceFees = (insuredSalaryCents, rates) => ({
    laborFee: roundYuan(insuredSalaryCents * rates.laborInsuranceRate * rates.laborInsurancePersonalShare),
    healthFee: roundYuan(insuredSalaryCents * rates.healthInsuranceRate * rates.healthInsurancePersonalShare)
  });
  const grossToNet = (grossMonthlyCents, insuredSalaryCents, rates) => {
    const fees = insuranceFees(insuredSalaryCents, rates);
    return { ...fees, net: grossMonthlyCents - fees.laborFee - fees.healthFee };
  };
  const netToGross = (targetNetCents, insuredSalaryCents, rates) => {
    const fees = insuranceFees(insuredSalaryCents, rates);
    return { ...fees, gross: targetNetCents + fees.laborFee + fees.healthFee };
  };
  const calcPayroll = (grossMonthlyCents, monthlyWorkHours, insuredSalaryCents, rates) => {
    if (!Number.isFinite(grossMonthlyCents) || grossMonthlyCents <= 0) throw new RangeError('月總工資必須大於 0');
    if (!Number.isFinite(monthlyWorkHours) || monthlyWorkHours <= 0) throw new RangeError('月工時必須大於 0');
    const insured = Number.isFinite(insuredSalaryCents) && insuredSalaryCents >= 0 ? insuredSalaryCents : grossMonthlyCents;
    const payroll = grossToNet(grossMonthlyCents, insured, rates);
    return { ...payroll, gross: grossMonthlyCents, insuredSalaryCents: insured, hourlyRateCents: roundYuan(grossMonthlyCents / monthlyWorkHours) };
  };
  // 收入計薪方式：固定的是月薪或時薪與投保級距，每月變動的是工時或案件數
  //   monthly：月薪固定，時薪 = 月薪 ÷ 月工時
  //   hourly：月總收入 = 時薪 × 本月工時
  //   per_case：月總收入 = 案件數 × 每件報酬；每件報酬 = 案件時薪 × 每件時數，或固定每件價
  const INCOME_PAY_BASES = ['monthly', 'hourly', 'per_case'];
  const deriveIncome = (flow) => {
    const pos = (v) => (Number(v) > 0 ? Number(v) : 0);
    const payBasis = INCOME_PAY_BASES.includes(flow?.payBasis) ? flow.payBasis : 'monthly';
    if (payBasis === 'hourly') {
      const hourlyRateCents = Math.round(pos(flow.hourlyRateCents));
      const monthlyWorkHours = pos(flow.monthlyWorkHours);
      return { payBasis, grossCents: roundYuan(hourlyRateCents * monthlyWorkHours), monthlyWorkHours, hourlyRateCents };
    }
    if (payBasis === 'per_case') {
      const caseCount = pos(flow.caseCount);
      const hoursPerCase = pos(flow.hoursPerCase);
      const caseFeeCents = flow.caseFeeMode === 'fixed' ? Math.round(pos(flow.caseFeeCents)) : roundYuan(pos(flow.hourlyRateCents) * hoursPerCase);
      return {
        payBasis, caseCount, hoursPerCase, caseFeeCents,
        grossCents: Math.round(caseCount * caseFeeCents),
        monthlyWorkHours: caseCount * hoursPerCase,
        hourlyRateCents: hoursPerCase > 0 ? roundYuan(caseFeeCents / hoursPerCase) : 0
      };
    }
    const grossCents = Math.abs(Number(flow?.amountCents) || 0);
    const monthlyWorkHours = pos(flow?.monthlyWorkHours) || PLANNING_RULES.defaultMonthlyWorkHours;
    return { payBasis, grossCents, monthlyWorkHours, hourlyRateCents: roundYuan(grossCents / monthlyWorkHours) };
  };
  // 投保薪資是固定級距；只有勾選「跟著實際收入」才隨月總收入變動
  const insuredSalaryOf = (flow, grossCents) => (flow.insuredSalaryFollowsGross !== false ? grossCents : (Number(flow.insuredSalaryCents) || grossCents));
  const calcRecurringMonthly = (flows, rates) => {
    const items = (Array.isArray(flows) ? flows : []).filter(f => f.active !== false).map((f) => {
      if (f.type === 'income') {
        const income = deriveIncome(f);
        const amount = income.grossCents;
        const insured = insuredSalaryOf(f, amount);
        const fees = f.applyInsurance && amount > 0 ? grossToNet(amount, insured, rates) : { net: amount, laborFee: 0, healthFee: 0 };
        const payroll = { ...fees, gross: amount, hourlyRateCents: income.hourlyRateCents, insuredSalaryCents: insured };
        return { ...f, grossCents: amount, netCents: payroll.net, payroll, income };
      }
      const housingCalc = f.type === 'expense' && f.housing ? calcHousing(f.housing) : null;
      // 月化金額含手續費（每次扣款的手續費 ÷ 繳款週期月數），固定支出合計、必要／非必要支出與每月預算因此都含手續費
      const amount = housingCalc ? housingCalc.monthlyCents : Math.abs(Number(f.amountCents) || 0) + Math.round(flowFeeCents(f) / flowPayCycle(f));
      if (f.type === 'saving') return { ...f, grossCents: amount, netCents: 0, payroll: null };
      // 租屋的扣款日以繳租日為準（flowEvents 讀 dayOfMonth），不靠 App 同步寫回，舊資料的 dayOfMonth 過期也不會錯
      return { ...f, ...(housingCalc?.payDay ? { dayOfMonth: housingCalc.payDay } : {}), grossCents: amount, netCents: -amount, payroll: null, housingCalc };
    });
    const incomeCents = items.filter(f => f.type === 'income').reduce((s, f) => s + f.netCents, 0);
    const essentialExpenseCents = items.filter(f => f.type === 'expense' && f.essential !== false).reduce((s, f) => s + f.grossCents, 0);
    // 未扣租屋補助的必要支出：緊急預備金用這個，補助可能停發，不能拿來降低預備金
    const essentialExpenseGrossCents = items.filter(f => f.type === 'expense' && f.essential !== false).reduce((s, f) => s + (f.housingCalc ? f.housingCalc.grossMonthlyCents : f.grossCents), 0);
    const otherExpenseCents = items.filter(f => f.type === 'expense' && f.essential === false).reduce((s, f) => s + f.grossCents, 0);
    const fixedSavingCents = items.filter(f => f.type === 'saving').reduce((s, f) => s + f.grossCents, 0);
    return { items, incomeCents, essentialExpenseCents, essentialExpenseGrossCents, otherExpenseCents, fixedSavingCents };
  };
  const wageSettingsFromIncome = (flow) => {
    if (!flow || flow.type !== 'income') throw new TypeError('必須選擇有效的固定收入來源');
    const income = deriveIncome(flow);
    // 工時反推需要正工時；本月工時為 0（如當月沒接案）時以每件時數或預設月工時代入，時薪仍以計薪方式為準
    const monthlyWorkHours = income.monthlyWorkHours > 0 ? income.monthlyWorkHours : (income.hoursPerCase || PLANNING_RULES.defaultMonthlyWorkHours);
    const grossMonthlySalaryCents = income.grossCents > 0 ? income.grossCents : Math.round(income.hourlyRateCents * monthlyWorkHours);
    const insuredSalaryFollowsGross = flow.insuredSalaryFollowsGross !== false;
    return {
      grossMonthlySalaryCents, monthlyWorkHours, applyInsurance: !!flow.applyInsurance,
      insuredSalaryFollowsGross,
      insuredSalaryCents: insuredSalaryOf(flow, grossMonthlySalaryCents),
      baseRateCentsPerHour: income.hourlyRateCents || Math.round(grossMonthlySalaryCents / monthlyWorkHours)
    };
  };


  // 租屋：房租可每月／每兩月／每季／半年／一年繳，額外費用可按人數計，電費依電表度數推估
  // 本機時區的日期字串：全站唯一的年月／年月日組法
  const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const ym = (d) => ymd(d).slice(0, 7);
  const RENT_CYCLES = [1, 2, 3, 6, 12];
  const parseYmd = (s) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || ''); return m ? { y: +m[1], m: +m[2], d: +m[3] } : null; };
  const ymIndex = (y, m) => y * 12 + (m - 1);
  const dateInMonth = (index, day) => {
    const y = Math.floor(index / 12), m = index % 12 + 1;
    const d = Math.min(day, new Date(y, m, 0).getDate());
    return ymd(new Date(y, m - 1, d));
  };
  const daysBetween = (a, b) => Math.round((Date.UTC(b.y, b.m - 1, b.d) - Date.UTC(a.y, a.m - 1, a.d)) / 86400000);
  // 租屋補助：核定期間內每月撥款到自己帳戶（不從房租扣），金額由使用者依核定通知填寫，不內建會過期的官方級距
  const currentYm = () => ym(new Date());
  const housingSubsidyInMonth = (housing, ym) => {
    const s = housing?.subsidy;
    // enabled＝有領補助（資料保留）；includeInCalc＝是否扣入每月平均與記入帳本（舊資料未設定視為納入）
    if (!s?.enabled || s.includeInCalc === false || !/^\d{4}-\d{2}$/.test(ym || '')) return 0;
    if (s.startMonth && ym < s.startMonth) return 0;
    if (s.endMonth && ym > s.endMonth) return 0;
    return Math.max(0, Math.round(Number(s.amountCents) || 0));
  };
  const calcHousing = (housing, asOfYm = currentYm()) => {
    const h = housing || {};
    const cycle = RENT_CYCLES.includes(Number(h.payCycleMonths)) ? Number(h.payCycleMonths) : 1;
    const occupants = Number(h.occupants) >= 1 ? Math.trunc(Number(h.occupants)) : 1;
    const rentCents = Math.max(0, Math.round(Number(h.rentCents) || 0));
    const depositCents = Math.max(0, Math.round(Number(h.depositCents) || 0));
    const fees = (Array.isArray(h.fees) ? h.fees : []).map((f) => {
      const monthlyCents = Math.max(0, Math.round(Number(f.amountCents) || 0)) * (f.perPerson ? occupants : 1);
      return { ...f, monthlyCents };
    });
    const feesCents = fees.reduce((s, f) => s + f.monthlyCents, 0);
    const start = parseYmd(h.contractStart);
    // 繳租日：繳租月從簽約起租月起每 cycle 個月一次，日期用 payDay（每月幾號繳；沒填沿用起租日的號數，舊存檔結果不變）；
    // 小月夾到月底，到期日當天起不再繳
    // 有填「上次實際繳租日」就以它為錨：它那天就是一次繳款（房租預繳一個週期＋結清電費），之後每 cycle 個月一次；
    // 沒填才從起租日排起（舊存檔結果不變）
    const anchor = parseYmd(h.lastPaidDate) ? parseYmd(h.lastPaidDate) : null;
    const base = anchor || start;
    const baseIndex = base ? ymIndex(base.y, base.m) : null;
    const customDay = Number(h.payDay);
    const payDay = Number.isInteger(customDay) && customDay >= 1 && customDay <= 31 ? customDay : (base ? base.d : null);
    // 房租是預繳：第一次在入住（起租日）當天繳，涵蓋第一個週期；繳租日若比起租日早，第一次也不會早於入住日
    const paymentDateAt = (k) => {
      if (anchor && k === 0) return h.lastPaidDate;
      const date = dateInMonth(baseIndex + k * cycle, payDay);
      return !anchor && k === 0 && date < h.contractStart ? h.contractStart : date;
    };
    const nextPaymentOnOrAfter = (ymd, strict = false) => {
      if (!base || !parseYmd(ymd)) return null;
      const from = parseYmd(ymd);
      let k = Math.max(0, Math.floor((ymIndex(from.y, from.m) - baseIndex) / cycle) - 1);
      for (let guard = 0; guard < 1200; guard += 1, k += 1) {
        const date = paymentDateAt(k);
        if (h.contractEnd && date >= h.contractEnd) return null;
        if (strict ? date > ymd : date >= ymd) return date;
      }
      return null;
    };
    // 上次繳租日：有記錄用記錄，沒記錄就依排程推估（今天或之前最近的一個繳租日，租約開始前為 null）
    const previousPaymentOnOrBefore = (ymd) => {
      const to = parseYmd(ymd);
      if (!start || !to) return null;
      let k = Math.floor((ymIndex(to.y, to.m) - ymIndex(start.y, start.m)) / cycle) + 1;
      for (; k >= 0; k -= 1) {
        const date = paymentDateAt(k);
        if (date <= ymd) return h.contractEnd && date >= h.contractEnd ? null : date;
      }
      return null;
    };
    const lastPaidRecorded = parseYmd(h.lastPaidDate) ? h.lastPaidDate : null;
    const lastPaid = lastPaidRecorded ? { date: lastPaidRecorded, estimated: false } : (() => {
      const date = previousPaymentOnOrBefore(ymd(new Date()));
      return date ? { date, estimated: true } : null;
    })();
    // 電費跟房租同一天繳：每個繳租日結清上次抄表到該日的用電
    const e = h.electricity || {};
    const rate = Math.max(0, Number(e.rateCentsPerKwh) || 0);
    // 有繳租日錨點、但沒填上次結清日：電費從起租日算起（第一次結清）
    const last = parseYmd(e.lastReadingDate) || (anchor ? start : null), cur = parseYmd(e.currentReadingDate);
    const lastText = e.lastReadingDate || (anchor && start ? h.contractStart : '');
    const usedKwh = Number(e.currentReading) - Number(e.lastReading);
    const days = last && cur ? daysBetween(last, cur) : 0;
    const measured = days > 0 && usedKwh >= 0 && Number.isFinite(usedKwh);
    const fallbackKwh = Math.max(0, Number(e.fallbackMonthlyKwh) || 0);
    // 抄表間隔太短時放大成整月會失真：有填預估度數就用它，沒填才只能用實測
    const short = measured && days < Snapshots.MIN_PER30_DAYS;
    const dailyKwh = measured && !(short && fallbackKwh) ? usedKwh / days : (fallbackKwh * 12) / 365;
    const monthlyKwh = dailyKwh * 365 / 12;
    // 上次抄表日當天若剛好是繳租日，那天已結清，下一次結算是之後的繳租日
    const nextSettleDate = last ? nextPaymentOnOrAfter(lastText, true) : null;
    const projectedKwh = last && nextSettleDate ? dailyKwh * daysBetween(last, parseYmd(nextSettleDate)) : monthlyKwh * cycle;
    const electricity = {
      enabled: !!e.enabled, measured, short, usedKwh: measured ? usedKwh : 0, days, dailyKwh, monthlyKwh,
      usedSoFarCents: measured ? roundYuan(usedKwh * rate) : 0,
      nextSettleDate, projectedKwh, projectedBillCents: e.enabled ? roundYuan(projectedKwh * rate) : 0,
      monthlyCents: e.enabled ? roundYuan(monthlyKwh * rate) : 0
    };
    const grossMonthlyCents = rentCents + feesCents + electricity.monthlyCents;
    const subsidyCents = housingSubsidyInMonth(h, asOfYm);
    // 每月平均看實際負擔：房租＋費用＋電費－本月有效的補助
    const monthlyCents = Math.max(0, grossMonthlyCents - subsidyCents);
    // 某次繳租日的總額：房租＋費用 × 週期，加上這段期間的電費（下次結算用實測推估，之後用每月平均）
    // 這次繳租涵蓋幾個月：繳租日在租約到期日之前就一定要繳，但最後一期不足一個週期時只收到期為止的月數
    // （例如半年繳、離到期只剩 4 個月，最後一次繳 4 個月；四捨五入到整月，至少 1 個月）
    const monthsCovered = (date) => {
      const from = parseYmd(date), end = parseYmd(h.contractEnd);
      if (!from || !end) return cycle;
      return Math.min(cycle, Math.max(1, Math.round(daysBetween(from, end) / (365 / 12))));
    };
    const paymentOn = (date) => {
      const parts = [];
      const months = monthsCovered(date);
      if (rentCents > 0) parts.push({ label: months === 1 ? '房租' : `房租 ${months} 個月`, cents: rentCents * months });
      if (feesCents > 0) parts.push({ label: months === 1 ? '其他費用' : `其他費用 ${months} 個月`, cents: feesCents * months });
      if (electricity.enabled) {
        const cents = date === nextSettleDate ? electricity.projectedBillCents : electricity.monthlyCents * months;
        if (cents > 0) parts.push({ label: '電費（預估）', cents });
      }
      return { date, parts, cents: parts.reduce((s, p) => s + p.cents, 0) };
    };
    // 押金是退租會退回的暫付款，不是租金也不是支出：另列一項，絕不併入 paymentOn／monthlyCents／perPaymentCents／固定項目與帳本預測，
    // 否則會把可退回的錢當成花掉的租金，墊高每期應付與每月負擔
    const deposit = depositCents > 0 ? { cents: depositCents, paidOn: start ? h.contractStart : null, refundOn: h.contractEnd || null } : null;
    return { cycle, payDay, lastPaid, deposit, occupants, rentCents, fees, feesCents, electricity, grossMonthlyCents, subsidyCents, monthlyCents, paymentDateAt: base ? paymentDateAt : null, baseIndex, nextPaymentOnOrAfter, paymentOn };
  };
  // 某月實際要付的錢（現金流）：只有繳租月要付，房租、費用、電費同一天繳
  const housingDueInMonth = (housing, ym) => {
    const m = /^(\d{4})-(\d{2})$/.exec(ym || '');
    const r = calcHousing(housing);
    if (!r.paymentDateAt || !m) return { totalCents: 0, parts: [] };
    const diff = ymIndex(+m[1], +m[2]) - r.baseIndex;
    if (diff < 0 || diff % r.cycle !== 0) return { totalCents: 0, parts: [] };
    const date = r.paymentDateAt(diff / r.cycle);
    if (housing.contractEnd && date >= housing.contractEnd) return { totalCents: 0, parts: [] };
    const pay = r.paymentOn(date);
    return { totalCents: pay.cents, parts: pay.parts, date };
  };
  // 從 fromDate（YYYY-MM-DD）起列出接下來 count 次繳款的日期與總額
  const housingPaymentSchedule = (housing, fromDate, count = 6) => {
    const r = calcHousing(housing);
    const out = [];
    let date = r.nextPaymentOnOrAfter(fromDate);
    while (date && out.length < count) {
      out.push(r.paymentOn(date));
      date = r.nextPaymentOnOrAfter(date, true);
    }
    return out;
  };

  // 一般固定支出也跟房租一樣可選繳款週期：amountCents 是每月金額，從 payStartMonth 起每 cycle 個月付一次「每月金額 × 週期」
  const flowPayCycle = (flow) => (RENT_CYCLES.includes(Number(flow?.payCycleMonths)) ? Number(flow.payCycleMonths) : 1);
  // 固定支出每次扣款另收的手續費（分，台幣）：只有一般固定支出有；租屋與收入、儲蓄沒有
  const flowFeeCents = (flow) => (flow?.type === 'expense' && !flow.housing ? Math.max(0, Math.round(Number(flow.feeCents) || 0)) : 0);
  // 每月金額 ↔ 每次實付（含手續費）只在這兩支換算；收入沒有繳款週期
  const paymentCycle = (flow) => (flow?.type === 'income' ? 1 : flowPayCycle(flow));
  const flowPerPaymentCents = (flow) => Math.abs(Math.round(Number(flow?.amountCents) || 0)) * paymentCycle(flow) + flowFeeCents(flow);
  // 反向換算，取整元；實付不高於手續費就回 null
  const flowMonthlyFromPaymentCents = (flow, paidCents) => {
    const fee = flowFeeCents(flow);
    return paidCents > fee ? Math.round((paidCents - fee) / paymentCycle(flow) / 100) * 100 : null;
  };
  const flowDueInMonth = (flow, ym) => {
    const cycle = paymentCycle(flow);
    if (cycle === 1) return flowPerPaymentCents(flow);
    const s = /^(\d{4})-(\d{2})$/.exec(flow.payStartMonth || ''), m = /^(\d{4})-(\d{2})$/.exec(ym || '');
    if (!s || !m) return 0;
    const diff = ymIndex(+m[1], +m[2]) - ymIndex(+s[1], +s[2]);
    return diff >= 0 && diff % cycle === 0 ? flowPerPaymentCents(flow) : 0;
  };
  // 固定項目預測帳目的補算起點（YYYY-MM）：標記無效就只算本月；標記太舊（存檔異常、裝置時間曾錯）最多回補 maxMonths 個月
  const backfillStartYm = (marker, currentYm, maxMonths) => {
    const cur = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(currentYm || '');
    if (!cur) return currentYm;
    const curIndex = ymIndex(+cur[1], +cur[2]);
    const mk = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(marker || '');
    const resumeIndex = mk ? ymIndex(+mk[1], +mk[2]) + 1 : curIndex;
    const index = Math.max(Math.min(resumeIndex, curIndex), curIndex - Math.max(0, maxMonths));
    return `${String(Math.floor(index / 12)).padStart(4, '0')}-${String(index % 12 + 1).padStart(2, '0')}`;
  };
  // 固定項目（calcRecurringMonthly 的 items）在某月實際的現金流金額：租屋按繳租月、非月繳按繳款月、其餘每月
  const flowDueCents = (item, ym) => {
    if (item.type === 'income') return item.netCents || 0;
    if (item.type === 'saving') return item.fromAccountId && item.fromAccountId !== item.accountId ? item.grossCents || 0 : 0;
    if (item.housingCalc) return housingDueInMonth(item.housing, ym).totalCents;
    return flowPayCycle(item) > 1 ? flowDueInMonth(item, ym) : item.grossCents || 0;
  };
  // 固定項目在 [fromYmd, toYmd]（含兩端）內的每一筆現金流，是帳本預測帳目、本期應扣、帳戶核對、帳戶最低餘額的唯一排程來源。
  // id 與帳本預測帳目相同（recurring-<flowId>-<YYYY-MM>，租屋補助另加 -subsidy）
  const flowEvents = (items, fromYmd, toYmd) => {
    const from = parseYmd(fromYmd), to = parseYmd(toYmd);
    if (!from || !to || fromYmd > toYmd) return [];
    const events = [];
    const clampDay = (day) => Math.max(1, Math.trunc(Number(day) || 1));
    for (let index = ymIndex(from.y, from.m); index <= ymIndex(to.y, to.m); index += 1) {
      const ymText = dateInMonth(index, 1).slice(0, 7);
      for (const item of items || []) {
        const subsidyCents = item.housingCalc ? housingSubsidyInMonth(item.housing, ymText) : 0;
        if (subsidyCents > 0) {
          const date = dateInMonth(index, clampDay(item.housing.subsidy.dayOfMonth));
          if (date >= fromYmd && date <= toYmd) events.push({ id: `recurring-${item.id}-subsidy-${ymText}`, flowId: item.id, item, type: 'income', subsidy: true, accountId: item.accountId, date, ym: ymText, cents: subsidyCents });
        }
        // 租屋用實際繳款日（首次繳款可能被往後挪到入住日），不用 dayOfMonth
        const date = (item.housingCalc && housingDueInMonth(item.housing, ymText).date) || dateInMonth(index, clampDay(item.dayOfMonth));
        if (date < fromYmd || date > toYmd) continue;
        const cents = flowDueCents(item, ymText);
        if (!(cents > 0)) continue;
        events.push({ id: `recurring-${item.id}-${ymText}`, flowId: item.id, item, type: item.type, accountId: item.accountId, fromAccountId: item.fromAccountId, date, ym: ymText, cents });
      }
    }
    return events;
  };

  // 一次性情境（買房／買地自建／旅費／喪葬）；horizonMonths＝距目標月份的月數，由呼叫端依首頁目標月份算好
  const inflationText = (scenario, config, horizonMonths, factor) =>
    `通膨後總額 = 總額 ×(1＋${scenario.inflationKey} 年通膨率 ${(inflationRateOf(config, scenario.inflationKey) * 100).toFixed(2)}%)^(${horizonMonths} 個月 ÷ 12) = 總額 × ${factor.toFixed(4)}`;
  // 旅費：數量由天數、人數算出（TRIP_BASES）；目的地貨幣的項目用情境的 rateToTWD 換成台幣，金額 × 數量後只四捨五入一次
  const tripQuantity = (basis, trip) => {
    const nights = Math.max(0, trip.days - 1);
    return { trip: 1, person: trip.people, day: trip.days, person_day: trip.people * trip.days, night: nights, person_night: trip.people * nights }[basis || 'trip'];
  };
  const tripItemLines = (scenario) => scenario.items.map((item) => {
    const basis = item.basis || 'trip', currency = item.currency || 'TWD';
    const qty = tripQuantity(basis, scenario.trip);
    const localCents = Math.abs(item.amountCents) * qty;
    return { label: item.label, kind: item.kind, basis, currency, qty, unitCents: Math.abs(item.amountCents), localCents, twdCents: toTWDCents(localCents, currency, scenario.rateToTWD) };
  });
  // 換目的地：用舊貨幣輸入的項目先按舊匯率換成台幣，金額意義才不會跑掉；缺匯率時不動並回報要先補什麼
  const switchTripDestination = (scenario, key) => {
    const next = TRIP_DESTINATIONS[key];
    if (!next) return { ok: false, reason: '沒有這個目的地' };
    const currency = scenario.currency || 'TWD';
    const localItems = scenario.items.filter(i => (i.currency || 'TWD') !== 'TWD');
    if (next.currency !== currency && localItems.length) {
      if (!(scenario.rateToTWD > 0)) return { ok: false, reason: `有 ${localItems.length} 個項目用 ${currency} 輸入：請先填匯率（換目的地時會換算成台幣），或把這些項目改成台幣` };
      for (const i of localItems) { i.amountCents = toTWDCents(i.amountCents, currency, scenario.rateToTWD); i.currency = 'TWD'; }
    }
    if (next.currency !== currency) scenario.rateToTWD = next.currency === 'TWD' ? 1 : 0;
    scenario.trip.destination = key;
    scenario.currency = next.currency;
    scenario.applyInflation = Boolean(next.inflationKey);
    if (next.inflationKey) scenario.inflationKey = next.inflationKey;
    return { ok: true, converted: next.currency !== currency ? localItems.length : 0 };
  };
  const tripLineText = (l) => {
    const unit = TRIP_BASES[l.basis].unit;
    const qtyText = unit ? ` × ${l.qty} ${unit}` : '';
    const fx = l.currency === 'TWD' ? '' : ` = ${formatMoney(l.localCents, l.currency)} × 匯率`;
    return `${l.kind === 'discount' ? '－' : ''}${l.label}：${formatMoney(l.unitCents, l.currency)}${qtyText}${fx} = ${formatTWD(l.twdCents)}`;
  };
  const calcOneTimeScenario = (scenario, config, horizonMonths = 0) => {
    const lines = scenario.trip ? tripItemLines(scenario) : null;
    const total = lines ? sumItems(lines.map(l => ({ kind: l.kind, amountCents: l.twdCents }))) : sumItems(scenario.items);
    const multiplier = scenario.applyInflation ? inflationFactor(inflationRateOf(config, scenario.inflationKey), horizonMonths) : 1;
    const inflated = scenario.applyInflation ? applyInflation(total, multiplier) : total;
    const afterLoan = (scenario.loanAmountCents !== undefined && scenario.loanAmountCents !== null)
      ? total - scenario.loanAmountCents
      : null;
    const inflatedAfterLoan = (afterLoan !== null && scenario.applyInflation)
      ? applyInflation(total, multiplier) - scenario.loanAmountCents // the loan is a fixed nominal amount: inflate the cost, not the loan
      : afterLoan;
    const gap = (scenario.currentSavedCents !== undefined && scenario.currentSavedCents !== null)
      ? (inflatedAfterLoan ?? inflated) - scenario.currentSavedCents
      : null;

    const tripText = lines
      ? `${scenario.trip.days} 天 ${Math.max(0, scenario.trip.days - 1)} 晚、${scenario.trip.people} 人${scenario.currency !== 'TWD' ? `，匯率 1 ${scenario.currency} = ${scenario.rateToTWD} 元` : ''}\n${lines.map(tripLineText).join('\n')}\n總額 = ${formatTWD(total)}\n`
      : '';
    const formulaText = tripText + (scenario.applyInflation
      ? `${inflationText(scenario, config, horizonMonths, multiplier)}\n           = ${formatTWD(total)} × ${multiplier.toFixed(4)} = ${formatTWD(inflated)}`
      : `總額 = 各項目加總 = ${formatTWD(total)}（此情境未套用通膨）`);

    return { total, inflated, afterLoan, inflatedAfterLoan, gap, multiplier, formulaText, lines };
  };

  // 養老金情境：總額 = 每月生活費 × 12 × (身故年齡－退休年齡)，可選複利通膨到退休年齡
  const calcRetirementFundScenario = (scenario, config, horizonMonths = 0) => {
    const retirementYears = scenario.deathAge - scenario.retireAge;
    const baseTotal = (scenario.monthlyLivingCostCents || 0) * 12 * retirementYears;
    const multiplier = scenario.applyInflation ? inflationFactor(inflationRateOf(config, scenario.inflationKey), horizonMonths) : 1;
    const inflated = scenario.applyInflation ? applyInflation(baseTotal, multiplier) : baseTotal;
    const gap = inflated - (scenario.currentSavedCents || 0);
    const formulaText =
      `退休後年數 = 身故年齡(${scenario.deathAge}) － 退休年齡(${scenario.retireAge}) = ${retirementYears} 年\n` +
      `養老所需總額 = 每月生活費 × 12 × 退休後年數\n` +
      `            = ${formatTWD(scenario.monthlyLivingCostCents || 0)} × 12 × ${retirementYears}\n` +
      `            = ${formatTWD(baseTotal)}` +
      (scenario.applyInflation
        ? `\n${inflationText(scenario, config, horizonMonths, multiplier)} = ${formatTWD(inflated)}`
        : '') +
      `\n差額 = 通膨後總額 － 目前已存 = ${formatTWD(inflated)} － ${formatTWD(scenario.currentSavedCents || 0)} = ${formatTWD(gap)}`;
    return { retirementYears, baseTotal, inflated, gap, multiplier, formulaText };
  };

  // FIRE／財務獨立退休試算：逐步計算，每一步都已用原表數字驗證吻合
  // v8 更新：salaryType 切換稅前/稅後（透過勞健保函式換算一致）；retireAgeSolveMode 可切換成
  // 「已知薪資成長率，反推幾歲能退休」（同一組公式，解不同的未知數）
  const calcRetirementAssetTarget = (annualExpense, retirementYears, returnRate, inflationRate, fundingModel) => {
    const years = Math.max(0, retirementYears);
    const r = Number(returnRate) || 0;
    const g = Math.max(0, Number(inflationRate) || 0);
    if (years === 0) return 0;
    if (fundingModel === 'finite') {
      if (Math.abs(r) < 1e-12) return Math.round(g === 0 ? annualExpense * years : annualExpense * (Math.pow(1 + g, years) - 1) / g);
      if (Math.abs(r - g) < 1e-12) return Math.round(annualExpense * years / (1 + r));
      return Math.round(annualExpense * (1 - Math.pow((1 + g) / (1 + r), years)) / (r - g));
    }
    if (Math.abs(r) < 1e-12) return Math.round(annualExpense * years);
    if (r <= g) return Number.POSITIVE_INFINITY;
    return Math.round(annualExpense / (r - g));
  };

  // 其他目標與緊急預備金：連動模式由 app.js 帶入 otherGoalsCents／emergencyFundCents；手動模式緊急預備金＝目前月支出 × 月數
  const fireEmergencyFund = (scenario) => scenario.emergencyFundCents ?? scenario.currentMonthlyExpenseCents * scenario.emergencyFundMonths;
  const fireGoalsBeyondRetirement = (scenario) => (scenario.otherGoalsCents ?? ((scenario.buyHouseGoalCents || 0) + (scenario.studyAbroadFundCents || 0)))
    + fireEmergencyFund(scenario);
  const retirementTargetFor = (scenario, retirementYears) => calcRetirementAssetTarget(scenario.retirementMonthlyExpenseCents * 12, retirementYears,
    scenario.postRetirementAnnualReturnRate, scenario.retirementInflationAnnualRate ?? 0, scenario.retirementFundingModel || 'perpetuity');
  const calcFireScenario = (scenario, config) => {
    const validation = Validation.validateScenario(scenario);
    if (!validation.valid) throw new RangeError(validation.errors.map(e => e.message).join('；'));
    const workingYearsLeft = scenario.retireAge - scenario.startAge;
    const retirementYears = scenario.deathAge - scenario.retireAge;
    const retirementFundingModel = scenario.retirementFundingModel || 'perpetuity';
    const retirementInflationRate = scenario.retirementInflationAnnualRate ?? 0;
    const retirementAssetTarget = retirementTargetFor(scenario, retirementYears);
    const emergencyFundTotal = fireEmergencyFund(scenario);
    const totalNeededBeforeRetire = retirementAssetTarget + fireGoalsBeyondRetirement(scenario);
    // 缺口、所需月薪、所需成長率與反推退休年齡共用同一套假設（投資報酬、薪資成長、固定月支出），
    // 否則同一組輸入會一邊說缺口數千萬、另一邊說 44 歲就能退
    const monthsToRetire = Math.max(1, Math.round(workingYearsLeft * 12));
    const monthlyReturn = fireMonthlyReturn(scenario);
    const projectedAssets = fireAssetPath(scenario, config, scenario.assumedSalaryGrowthRate, monthsToRetire)[monthsToRetire - 1];
    const totalFundingGap = totalNeededBeforeRetire - projectedAssets;
    const totalExpenseBeforeRetire = scenario.currentMonthlyExpenseCents * 12 * workingYearsLeft;
    // 固定（不調薪）每月淨薪：S·q^n + s·annuity ＝ 目標，s 為每月可存
    const growthFactor = Math.pow(1 + monthlyReturn, monthsToRetire);
    const annuity = monthlyReturn === 0 ? monthsToRetire : (growthFactor - 1) / monthlyReturn;
    const requiredMonthlySaving = (totalNeededBeforeRetire - scenario.totalSavedCents * growthFactor) / annuity;
    const requiredAvgMonthlySalaryNet = Math.max(0, Math.round(requiredMonthlySaving + scenario.currentMonthlyExpenseCents));
    // salaryType 一律在「淨額」這個共同基準上比較（因為支出是用淨收入支付的），
    // 只有要顯示「應有月薪」給人看、要對照薪資單時，才換算回使用者選擇的 salaryType
    const requiredAvgMonthlySalaryDisplay = scenario.salaryType === 'gross'
      ? netToGross(requiredAvgMonthlySalaryNet, scenario.insuredSalaryCents, config.insuranceRates).gross
      : requiredAvgMonthlySalaryNet;
    const currentSalaryNet = scenario.salaryType === 'gross'
      ? grossToNet(scenario.currentMonthlySalaryCents, scenario.insuredSalaryCents, config.insuranceRates).net
      : scenario.currentMonthlySalaryCents;
    // 防呆：投保薪資高於實際月薪時，換算出的淨薪可能是負數，此時「年成長率」在數學上無意義
    // （負數開非整數次方在實數範圍內無解），改回傳 null，畫面上顯示「無法計算」而不是 NaN%
    // 所需成長率：同一套現金流下，剛好在退休年齡達標的年薪成長率（二分搜尋；薪資越高資產越多，單調）
    let impliedCAGR = null;
    if (totalFundingGap > 0 && currentSalaryNet > 0) {
      const assetsAt = (g) => fireAssetPath(scenario, config, g, monthsToRetire)[monthsToRetire - 1];
      let lo = -0.5, hi = 2;
      if (assetsAt(hi) >= totalNeededBeforeRetire) {
        for (let i = 0; i < 40; i++) {
          const mid = (lo + hi) / 2;
          if (assetsAt(mid) >= totalNeededBeforeRetire) hi = mid; else lo = mid;
        }
        impliedCAGR = hi;
      }
    }
    const nextYearTargetSalary = Math.round(scenario.currentMonthlySalaryCents * (1 + scenario.assumedSalaryGrowthRate));

    let solvedRetireAge = null;
    if (scenario.retireAgeSolveMode === 'given_growth_rate') {
      solvedRetireAge = solveFireRetireAge(scenario, config);
    }

    const retirementFormulaText = (retirementFundingModel === 'finite'
      ? `退休資產目標 = 退休後支出的有限年期現值（${retirementYears} 年）\n`
      : `退休資產目標 = 退休後年支出 ÷（退休後報酬率－退休後通膨率）\n`) +
      `退休後通膨率 = ${(retirementInflationRate * 100).toFixed(2)}%\n`;
    const formulaText =
      retirementFormulaText +
      `            = ${formatTWD(retirementAssetTarget)}\n` +
      `退休前總需求資金 = 退休資產目標 + 其他目標 + 緊急預備金\n` +
      `              = ${formatTWD(totalNeededBeforeRetire)}\n` +
      `退休時預估資產（含投資報酬與薪資成長） = ${formatTWD(projectedAssets)}\n` +
      `尚欠總資金缺口 = 退休前總需求資金 － 退休時預估資產 = ${formatTWD(totalFundingGap)}\n` +
      (totalFundingGap <= 0 ? `照目前假設，退休時資產已足夠\n` : `若月薪固定不調，往後應有平均月薪(淨) = 每月需存 + 每月支出 = ${formatTWD(requiredAvgMonthlySalaryNet)}\n`) +
      (scenario.salaryType === 'gross'
        ? `往後應有平均月薪(稅前，含勞健保換算) = ${formatTWD(requiredAvgMonthlySalaryDisplay)}\n`
        : '') +
      (impliedCAGR !== null
        ? `理論所需年成長率 ≈ ${(impliedCAGR * 100).toFixed(2)}%（供對照，實際採用你設定的 ${(scenario.assumedSalaryGrowthRate * 100).toFixed(0)}%）\n`
        : totalFundingGap <= 0 ? ''
        : currentSalaryNet <= 0
          ? `理論所需年成長率：無法計算（目前月薪換算成稅後淨薪後為負數，代表你填的「投保薪資」比實際月薪高很多，請檢查這兩個欄位是否合理）\n`
          : `理論所需年成長率：無法計算（即使薪資每年成長 200% 也達不到目標，請調整退休年齡或支出）\n`);

    return {
      workingYearsLeft, retirementYears, retirementAssetTarget, emergencyFundTotal,
      totalNeededBeforeRetire, totalFundingGap, totalExpenseBeforeRetire,
      requiredAvgMonthlySalary: requiredAvgMonthlySalaryDisplay, requiredAvgMonthlySalaryNet,
      impliedCAGR, nextYearTargetSalary, solvedRetireAge, formulaText
    };
  };

  // 反推「幾歲能退休」：以月度現金流累積，薪資先轉為淨薪、扣除生活費後投入，
  // 並要求資產同時覆蓋退休資產、其他目標與緊急預備金，避免和主試算口徑不一致。
  const fireMonthlyReturn = (scenario) => Math.pow(1 + (scenario.preRetirementAnnualReturnRate || 0), 1 / 12) - 1;
  // 逐月累積資產（第 i 項＝第 i+1 個月底）：缺口、所需成長率與反推年齡的唯一現金流來源
  const fireAssetPath = (scenario, config, salaryGrowthRate, months) => {
    let accumulated = scenario.totalSavedCents;
    let grossOrNetSalary = scenario.currentMonthlySalaryCents;
    const monthlySalaryGrowth = Math.pow(1 + salaryGrowthRate, 1 / 12) - 1;
    const monthlyInvestmentReturn = fireMonthlyReturn(scenario);
    const path = [];
    for (let month = 1; month <= months; month++) {
      grossOrNetSalary *= (1 + monthlySalaryGrowth);
      const salaryNet = scenario.salaryType === 'gross'
        ? grossToNet(Math.round(grossOrNetSalary), scenario.insuredSalaryCents, config.insuranceRates).net
        : Math.round(grossOrNetSalary);
      const surplus = salaryNet - scenario.currentMonthlyExpenseCents;
      accumulated = Math.round(accumulated * (1 + monthlyInvestmentReturn)) + surplus;
      path.push(accumulated);
    }
    return path;
  };
  const solveFireRetireAge = (scenario, config) => {
    const months = Math.floor((scenario.deathAge - scenario.startAge) * 12);
    const path = fireAssetPath(scenario, config, scenario.assumedSalaryGrowthRate, months);
    for (let month = 1; month <= months; month++) {
      const accumulated = path[month - 1];
      const age = scenario.startAge + month / 12;
      const retireAge = Math.ceil(age);
      const retirementTarget = retirementTargetFor(scenario, Math.max(0, scenario.deathAge - retireAge));
      const fullTarget = retirementTarget + fireGoalsBeyondRetirement(scenario);
      if (accumulated >= fullTarget) return retireAge; // whole age: the target above was sized for exactly this retire age
    }
    return null; // 70 歲前都達不到
  };


  // 期別型情境（學貸）：itemTemplate 逐期套用，periods 內的 overrides 覆寫個別項目
  // v8 更新：期別可標記 isLeaveOfAbsence（休學），該期金額自動算 0 但仍保留在時間軸上顯示
  const calcPeriodScenario = (scenario) => {
    const periods = scenario.periods.map((p) => {
      if (p.isLeaveOfAbsence) {
        return { label: p.label, items: [], total: 0, isLeaveOfAbsence: true };
      }
      const items = scenario.itemTemplate.map((tpl) => {
        const override = p.overrides && Object.prototype.hasOwnProperty.call(p.overrides, tpl.label)
          ? p.overrides[tpl.label]
          : null;
        return { label: tpl.label, kind: tpl.kind || "cost", amountCents: Math.max(0, override !== null ? override : tpl.amountCents) };
      });
      const periodTotal = sumItems(items);
      return { label: p.label, items, total: periodTotal };
    });
    const grandTotal = periods.reduce((s, p) => s + p.total, 0);
    return { periods, grandTotal };
  };

  const calcStudentLoanRepayment = (principalCents, borrowedSemesters, repayment, currentAge) => {
    const principal = Math.max(0, Math.round(Number(principalCents) || 0));
    const semesters = Math.max(1, Math.trunc(Number(borrowedSemesters) || 1));
    const ref = REFERENCE_DATA.twStudentLoan;
    const multiplier = repayment.termPlan === 'low_income' ? ref.lowIncomeTermMultiplier : (repayment.termPlan === 'extended' ? ref.extendedTermMultiplier : 1);
    const termMonths = repayment.termMonths != null ? Math.max(1, Math.round(Number(repayment.termMonths))) : Math.max(12, Math.round(semesters * 12 * multiplier));
    const annualRate = Math.max(0, Number(repayment.annualRate) || 0);
    const monthlyRate = annualRate / 12;
    const monthlyPaymentCents = principal === 0 ? 0 : Math.ceil(monthlyRate === 0
      ? principal / termMonths
      : principal * monthlyRate / (1 - Math.pow(1 + monthlyRate, -termMonths)));
    const totalRepaymentCents = monthlyPaymentCents * termMonths;
    const repaymentStartAge = repayment.startAge != null ? Number(repayment.startAge) : Number(repayment.graduationAge) + Number(repayment.graceYears);
    const repaymentEndAge = repaymentStartAge + termMonths / 12;
    const age = Number(currentAge);
    const status = age < repaymentStartAge ? 'waiting' : (age >= repaymentEndAge ? 'completed' : 'repaying');
    return { principalCents: principal, borrowedSemesters: semesters, termMonths, termYears: termMonths / 12, annualRate, monthlyPaymentCents, totalRepaymentCents, totalInterestCents: Math.max(0, totalRepaymentCents - principal), repaymentStartAge, repaymentEndAge, status };
  };

  // A leave is a gap between semesters, not a semester: after 復學 the student resumes the same grade and
  // graduates later. 臺銀 merges the unpaid loans of a student still studying in Taiwan and starts them after
  // the final stage (復學 is a listed case for 償還期限異動), so any leave followed by 復學 keeps one loan.
  // Only a leave never followed by 復學 starts repayment, leaveRepaymentDelayYears after the leave began
  // (辦法第 11 條). Ages count back from graduationAge at semesterYears per entry, since entries carry no dates.
  const leaveGap = () => ({ kind: 'leave', label: '休學一學期', isLeaveOfAbsence: true, overrides: {} });

  // Older saves marked a semester itself as 休學, which dropped that grade. After 復學 the student still takes
  // it, so restore the semester and put a leave gap before it. Mutates periods; returns how many moved.
  const migrateLeaveMarks = (periods) => {
    let moved = 0;
    for (let i = periods.length - 1; i >= 0; i -= 1) {
      const p = periods[i];
      if (p && p.isLeaveOfAbsence && p.kind !== 'leave') {
        delete p.isLeaveOfAbsence;
        periods.splice(i, 0, leaveGap());
        moved += 1;
      }
    }
    return moved;
  };

  // Each run of leave gaps, with the date the bank starts collecting (辦法第 11 條: 事實完成日後滿 2 年之次日;
  // 休學 counts from the leave start, 服義務役 from the end of service, 第 2 款). Settings live on the first gap.
  // A student who returns and notifies the bank before that date owes nothing until graduation + grace
  // (第 11 條但書「應於償還期起算日前通知承貸銀行」). Otherwise the bank collects from the deadline until the
  // 異動 is filed: lateNoticeMonths after the deadline, or after 復學 when the leave outlasted the deadline.
  const studentLoanLeaveRuns = (periods, graduationAge) => {
    const n = periods.length;
    const startOf = (i) => Number(graduationAge) - (n - i) * REFERENCE_DATA.twStudentLoan.semesterYears;
    const delay = REFERENCE_DATA.twStudentLoan.leaveRepaymentDelayYears;
    const runs = [];
    periods.forEach((p, i) => {
      if (!p.isLeaveOfAbsence) return;
      const last = runs[runs.length - 1];
      if (last && last.endIdx === i) last.endIdx = i + 1;
      else runs.push({ startIdx: i, endIdx: i + 1, first: p });
    });
    return runs.map(({ startIdx, endIdx, first }) => {
      const startAge = startOf(startIdx);
      const endAge = startOf(endIdx);
      const returned = endIdx < n;
      const military = first.leaveReason === 'military';
      const deadlineAge = (military ? endAge : startAge) + delay;
      const lateNoticeMonths = Math.max(0, Math.trunc(Number(first.lateNoticeMonths ?? 1) || 0));
      const canNotifyInTime = returned && endAge < deadlineAge;
      const inTime = canNotifyInTime && first.bankNotice !== 'late';
      return {
        startIdx, semesters: endIdx - startIdx, startAge, returnAge: returned ? endAge : null, military, deadlineAge,
        canNotifyInTime, inTime, lateNoticeMonths,
        collectUntilAge: !returned ? Infinity : (inTime ? null : Math.max(deadlineAge, endAge) + lateNoticeMonths / 12)
      };
    });
  };

  // Month-by-month student loan timeline. Entries are half a year each and the last one ends at graduationAge.
  // Interest before collection starts is paid by the government (第 8 條). Both points below are switchable in
  // repayment (user kept both options, 2026-11-02):
  //   interestAfterNotice 'government' — after the 異動 in-school interest is government-paid again (user, 2026-11-03);
  //     'student' keeps the costlier reading for comparison;
  //   mergedTerm 'deduct_paid' — confirmed by the user with the bank: the merged term subtracts months collected.
  const calcStudentLoanPlan = (periods, repayment, currentAge, options = {}) => {
    const ref = REFERENCE_DATA.twStudentLoan;
    const G = Number(repayment.graduationAge);
    const n = periods.length;
    const startMonth = (i) => Math.round((G - (n - i) * ref.semesterYears) * 12);
    const borrowed = periods.filter(p => !p.isLeaveOfAbsence).length;
    let amounts = periods.map(p => p.isLeaveOfAbsence ? 0 : Math.max(0, Math.round(Number(p.total) || 0)));
    if (options.manualPrincipalCents != null) {
      // A bank balance has no per-semester split; spread it over the semesters like the estimate.
      const est = amounts.reduce((s, a) => s + a, 0);
      const manual = Math.max(0, Math.round(Number(options.manualPrincipalCents) || 0));
      amounts = periods.map((p, i) => p.isLeaveOfAbsence ? 0 : (est > 0 ? manual * amounts[i] / est : manual / Math.max(1, borrowed)));
    }
    const runs = studentLoanLeaveRuns(periods, G);
    const trailing = runs.find(r => r.returnAge === null);
    const finalStartAge = trailing ? trailing.deadlineAge : G + Number(repayment.graceYears);
    const finalMonth = Math.round(finalStartAge * 12);
    const windows = runs.filter(r => r.returnAge !== null && r.collectUntilAge !== null)
      .map(r => [Math.round(r.deadlineAge * 12), Math.round(r.collectUntilAge * 12)]);
    const multiplier = repayment.termPlan === 'low_income' ? ref.lowIncomeTermMultiplier : (repayment.termPlan === 'extended' ? ref.extendedTermMultiplier : 1);
    const deductPaid = repayment.mergedTerm !== 'full_term';
    const studentPaysInterest = repayment.interestAfterNotice === 'student';
    const termFor = (semesters, paidMonths) => Math.max(1, Math.round(semesters * 12 * multiplier) - (deductPaid ? paidMonths : 0));
    const monthlyRate = Math.max(0, Number(repayment.annualRate) || 0) / 12;
    const disburse = new Map();
    periods.forEach((p, i) => { if (!p.isLeaveOfAbsence) disburse.set(startMonth(i), amounts[i]); });

    let balance = 0;
    let semesters = 0;
    let paidMonths = 0;
    let payment = 0;
    let mode = 'deferred';
    let collected = false;
    const segments = [];
    for (let m = n > 0 ? startMonth(0) : finalMonth; m < finalMonth; m += 1) {
      const next = windows.some(([a, b]) => m >= a && m < b) ? 'collecting' : (collected && studentPaysInterest ? 'interest_only' : 'deferred');
      if (next === 'collecting' && mode !== 'collecting') {
        payment = calcStudentLoanRepayment(balance, 1, { ...repayment, termMonths: termFor(semesters, paidMonths), startAge: 0 }, 0).monthlyPaymentCents;
      }
      mode = next;
      // Disburse after sizing the payment: collection covers loans already due, not a semester starting this month.
      if (disburse.has(m)) { balance += disburse.get(m); semesters += 1; }
      if (mode === 'deferred') continue;
      let paid;
      if (mode === 'collecting') {
        const due = balance * (1 + monthlyRate);
        paid = Math.min(payment, Math.ceil(due));
        balance = Math.max(0, due - paid);
        paidMonths += 1;
        collected = true;
      } else {
        paid = Math.ceil(balance * monthlyRate);
      }
      const seg = segments[segments.length - 1];
      if (seg && seg.kind === mode && seg.toMonth === m) {
        seg.toMonth = m + 1; seg.paidCents += paid; seg.monthlyPaymentCents = Math.max(seg.monthlyPaymentCents, paid);
      } else {
        segments.push({ kind: mode, fromMonth: m, toMonth: m + 1, paidCents: paid, monthlyPaymentCents: paid });
      }
    }
    const fin = calcStudentLoanRepayment(balance, 1, { ...repayment, startAge: finalStartAge, termMonths: termFor(borrowed, paidMonths) }, currentAge);
    const timeline = segments.map(s => ({ kind: s.kind, fromAge: s.fromMonth / 12, toAge: s.toMonth / 12, monthlyPaymentCents: s.monthlyPaymentCents, paidCents: s.paidCents }));
    timeline.push({ kind: 'final', fromAge: fin.repaymentStartAge, toAge: fin.repaymentEndAge, monthlyPaymentCents: fin.monthlyPaymentCents, paidCents: fin.totalRepaymentCents });

    const principalCents = Math.round(amounts.reduce((s, a) => s + a, 0));
    const totalRepaymentCents = timeline.reduce((s, t) => s + t.paidCents, 0);
    const age = Number(currentAge);
    const current = timeline.find(t => age >= t.fromAge && age < t.toAge && t.monthlyPaymentCents > 0);
    const upcoming = timeline.find(t => t.fromAge > age);
    const active = current || upcoming || timeline[timeline.length - 1];
    // What missing the notice deadline would cost, for each run that can still be notified in time.
    const missedNotice = options.skipMissed ? [] : runs.filter(r => r.inTime).map(r => {
      const late = calcStudentLoanPlan(periods.map((p, i) => i === r.startIdx ? { ...p, bankNotice: 'late' } : p), repayment, currentAge, { ...options, skipMissed: true });
      const firstCollect = late.timeline.find(t => t.kind === 'collecting');
      return { startIdx: r.startIdx, deadlineAge: r.deadlineAge, monthlyPaymentCents: firstCollect ? firstCollect.monthlyPaymentCents : 0, extraCents: late.totalRepaymentCents - totalRepaymentCents };
    });
    return {
      principalCents, borrowedSemesters: borrowed, leaveSemesters: n - borrowed,
      termMonths: fin.termMonths, termYears: fin.termYears, annualRate: fin.annualRate,
      monthlyPaymentCents: active.monthlyPaymentCents, totalRepaymentCents, totalInterestCents: Math.max(0, totalRepaymentCents - principalCents),
      repaymentStartAge: active.fromAge, repaymentEndAge: active.toAge,
      status: current ? 'repaying' : (upcoming ? 'waiting' : 'completed'),
      timeline, runs, missedNotice
    };
  };

  // A loan the bank already collects, followed by date rather than age. Each bill on the due day charges interest
  // for the days since the previous due day (actual days / 365, split at the rate change), and the fixed
  // installment is the annuity rounded up to a whole yuan, recomputed over the remaining terms when the rate
  // changes. Interest and principal are each truncated to whole yuan. Checked against 臺銀 bills (2026-11-03):
  // 3,477 before the change, 11/06 bill interest 22 exact and principal within 1 元 (the bank's re-amortised
  // installment is 1 元 higher; its exact method is not published).
  const calcBilledStudentLoan = (loan, today) => {
    const ref = REFERENCE_DATA.twStudentLoan;
    const first = parseYmd(loan.firstDueDate);
    const terms = Math.max(1, Math.trunc(Number(loan.termMonths) || 1));
    const principal = Math.max(0, Math.round(Number(loan.principalCents) || 0));
    if (!first) return null;
    const cut = parseYmd(ref.effectiveFrom);
    const rateFrom = (d) => (daysBetween(cut, d) >= 0 ? ref.borrowerAnnualRate : ref.previousBorrowerAnnualRate);
    const yuanFloor = (c) => Math.floor(c / 100) * 100;
    const annuity = (bal, rate, n) => Math.ceil(rate === 0 ? bal / n / 100 : bal * (rate / 12) / (1 - Math.pow(1 + rate / 12, -n)) / 100) * 100;
    const firstIdx = ymIndex(first.y, first.m);
    const todayD = parseYmd(today);
    let balance = principal;
    let installmentRate = null;
    let installment = 0;
    const schedule = [];
    for (let k = 0; k < terms; k += 1) {
      const from = parseYmd(dateInMonth(firstIdx + k - 1, first.d));
      const due = parseYmd(dateInMonth(firstIdx + k, first.d));
      const days = daysBetween(from, due);
      const newDays = Math.min(days, Math.max(0, daysBetween(cut, due)));
      const startRate = rateFrom(from);
      if (startRate !== installmentRate) { installment = annuity(balance, startRate, terms - k); installmentRate = startRate; }
      const exactInterest = balance * (ref.previousBorrowerAnnualRate * (days - newDays) + ref.borrowerAnnualRate * newDays) / 365;
      const interestCents = yuanFloor(exactInterest);
      const principalPart = k === terms - 1 ? balance : Math.min(balance, installment - interestCents);
      balance -= principalPart;
      schedule.push({ term: k + 1, dueDate: dateInMonth(firstIdx + k, first.d), interestCents, principalCents: principalPart, paymentCents: interestCents + principalPart, balanceAfterCents: balance });
    }
    const paid = todayD ? schedule.filter(r => daysBetween(parseYmd(r.dueDate), todayD) >= 0) : [];
    const next = schedule[paid.length] || null;
    return {
      label: loan.label || '', principalCents: principal, termMonths: terms, schedule,
      paidTerms: paid.length, remainingTerms: terms - paid.length,
      balanceCents: paid.length ? paid[paid.length - 1].balanceAfterCents : principal,
      next, lastDueDate: schedule[terms - 1].dueDate,
      status: paid.length === 0 ? 'waiting' : (paid.length < terms ? 'repaying' : 'completed')
    };
  };

  // Semesters already in a billed loan leave the age-based estimate, together with the leave gaps before the
  // next borrowed semester (those gaps only governed the billed loan's collection).
  const unbilledPeriods = (periods, billedLoans) => {
    const billed = (billedLoans || []).reduce((s, l) => s + Math.max(0, Math.trunc(Number(l.semesters) || 0)), 0);
    if (billed === 0) return periods;
    let seen = 0;
    const start = periods.findIndex(p => !p.isLeaveOfAbsence && (seen += 1) > billed);
    return start < 0 ? [] : periods.slice(start);
  };

  const calcMortgageRepayment = (principalCents, mortgage, currentAge) => {
    const principal = Math.max(0, Math.round(Number(principalCents) || 0));
    const annualRate = Math.max(0, Number(mortgage.annualRate) || 0);
    const monthlyRate = annualRate / 12;
    const termMonths = Math.max(12, Math.round(Math.max(1, Number(mortgage.termYears) || 1) * 12));
    const graceMonths = Math.min(termMonths - 1, Math.max(0, Math.round(Math.max(0, Number(mortgage.graceYears) || 0) * 12)));
    const amortizingMonths = termMonths - graceMonths;
    const interestOnlyPaymentCents = principal === 0 ? 0 : Math.ceil(principal * monthlyRate);
    const monthlyPaymentCents = principal === 0 ? 0 : Math.ceil(monthlyRate === 0 ? principal / amortizingMonths : principal * monthlyRate / (1 - Math.pow(1 + monthlyRate, -amortizingMonths)));
    const totalRepaymentCents = interestOnlyPaymentCents * graceMonths + monthlyPaymentCents * amortizingMonths;
    const repaymentStartAge = Number(mortgage.purchaseAge);
    const graceEndAge = repaymentStartAge + graceMonths / 12;
    const repaymentEndAge = repaymentStartAge + termMonths / 12;
    const age = Number(currentAge);
    const status = age < repaymentStartAge ? 'waiting' : (age < graceEndAge ? 'grace' : (age < repaymentEndAge ? 'repaying' : 'completed'));
    const currentPaymentCents = (status === 'grace' || (status === 'waiting' && graceMonths > 0)) ? interestOnlyPaymentCents : monthlyPaymentCents;
    return { principalCents: principal, annualRate, termMonths, termYears: termMonths / 12, graceMonths, graceYears: graceMonths / 12, amortizingMonths, interestOnlyPaymentCents, monthlyPaymentCents, currentPaymentCents, totalRepaymentCents, totalInterestCents: Math.max(0, totalRepaymentCents - principal), repaymentStartAge, graceEndAge, repaymentEndAge, status };
  };

  // 工時反推計算機：全站唯一實作，成本試算頁面的「自動提示」也是呼叫這個函式，不另外寫簡化公式。
  // 精度規則（已用「期望收益910,626」「學貸還款155,893」兩組真實數字重新驗證修正）：
  // 每一層要用「上一層無條件進位後的整數」往下除，是無條件進位（ceiling），不是四捨五入——
  // 例如 867.4 要進位成 868、542.125 要進位成 543，用 Math.round 會算錯，必須用 Math.ceil。
  const calcWageReverseChain = (targetAmountCents, chain) => {
    const steps = [];
    let current = targetAmountCents;
    for (const step of chain) {
      const raw = current / step.factor;
      const rounded = Math.ceil(raw);
      steps.push({ label: step.toLabel, raw, rounded });
      current = rounded; // 進位給下一層用「無條件進位後」的值，不是 raw
    }
    return steps;
  };

  const calcWageReverse = (scenario, config) => {
    const targetTWD = toTWDCents(scenario.targetAmountCents, scenario.currency, scenario.rateToTWD);
    const effectiveTarget = scenario.applyInsurance
      ? netToGross(targetTWD, scenario.insuredSalaryCents, config.insuranceRates).gross
      : targetTWD;
    const baseUnits = Math.ceil(effectiveTarget / scenario.baseRateCentsPerHour);
    const chain = calcWageReverseChain(baseUnits, scenario.conversionChain);
    const altChain = scenario.altChain ? calcWageReverseChain(baseUnits, scenario.altChain) : null;
    return { targetTWD, effectiveTarget, baseUnits, chain, altChain };
  };

  // 工時反推＋存款版雙提示（成本試算各項目下方的「自動提示」都呼叫這個，唯讀顯示、不寫回資料）
  // savingsCapacityCents＝每月可存，由 app.js 依帳本推算（收入－固定支出－生活開銷），與首頁同一口徑
  const calcAchievabilityHint = (amountCents, currency, rateToTWD, wageScenario, config, savingsCapacityCents) => {
    const twd = toTWDCents(amountCents, currency, rateToTWD);
    const wage = calcWageReverse({ ...wageScenario, targetAmountCents: twd, currency: 'TWD', rateToTWD: 1 }, config);
    const monthsViaSaving = savingsCapacityCents > 0
      ? Math.ceil(Math.max(0, twd) / savingsCapacityCents)
      : null;
    const ageAtCompletion = monthsViaSaving !== null
      ? Math.round((config.personalBaseline.currentAge + monthsViaSaving / 12) * 10) / 10
      : null;
    return { twd, hoursNeeded: wage.baseUnits, monthsViaSaving, ageAtCompletion };
  };


  const getScenarioType = (scenario) => scenario?.calcType || (Array.isArray(scenario?.periods) ? 'periods' : 'items');

  const toScenarioSummary = (scenario, result) => {
    const type = getScenarioType(scenario);
    if (type === 'periods') {
      const totalCents = Math.max(0, result.grandTotal || 0);
      return { type, totalCents, targetCents: totalCents, rawGapCents: totalCents, gapCents: totalCents, surplusCents: 0, status: totalCents > 0 ? 'planned' : 'empty', detail: result };
    }
    if (type === 'retirement_fund') {
      const totalCents = Math.max(0, result.inflated || 0);
      const gapCents = Math.max(0, result.gap || 0);
      return { type, totalCents, targetCents: gapCents, rawGapCents: result.gap || 0, gapCents, surplusCents: Math.max(0, -(result.gap || 0)), status: gapCents > 0 ? 'gap' : 'funded', detail: result };
    }
    if (type === 'fire') {
      const totalCents = Math.max(0, result.totalNeededBeforeRetire || 0);
      const gapCents = Math.max(0, result.totalFundingGap || 0);
      return { type, totalCents, targetCents: gapCents, rawGapCents: result.totalFundingGap || 0, gapCents, surplusCents: Math.max(0, -(result.totalFundingGap || 0)), status: gapCents > 0 ? 'gap' : 'funded', detail: result };
    }
    const totalCents = Math.max(0, scenario.applyInflation ? (result.inflated || 0) : (result.total || 0));
    const rawGapCents = result.gap ?? result.inflatedAfterLoan ?? result.afterLoan ?? totalCents;
    const targetCents = Math.max(0, result.gap ?? result.inflatedAfterLoan ?? result.afterLoan ?? totalCents);
    return { type, totalCents, targetCents, rawGapCents, gapCents: Math.max(0, rawGapCents), surplusCents: Math.max(0, -rawGapCents), status: targetCents > 0 ? 'planned' : (totalCents > 0 ? 'funded' : 'empty'), detail: result };
  };

  const calcScenario = (scenario, config, { horizonMonths = 0 } = {}) => {
    const type = getScenarioType(scenario);
    if (type === 'periods') return calcPeriodScenario(scenario);
    if (type === 'retirement_fund') return calcRetirementFundScenario(scenario, config, horizonMonths);
    if (type === 'fire') return calcFireScenario(scenario, config);
    if (type !== 'items') throw new RangeError(`不支援的試算類型：${type}`);
    return calcOneTimeScenario(scenario, config, horizonMonths);
  };

  // 純 SVG 趨勢圖：月度支出長條 + 薪資折線，無任何第三方套件依賴
  // 輸出會被 innerHTML 插入，月份字串來自帳本日期，仍一律跳脫
  const escapeXml = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const buildTrendChartSVG = (monthlyExpenseTWD, monthlySalaryTWD) => {
    const months = [...new Set([...Object.keys(monthlyExpenseTWD), ...Object.keys(monthlySalaryTWD)])].sort();
    if (months.length === 0) return '<svg viewBox="0 0 400 160"></svg>';
    const w = 400, h = 160, padding = 24;
    const values = months.flatMap((m) => [Math.abs(monthlyExpenseTWD[m] || 0), monthlySalaryTWD[m] || 0]);
    const maxV = Math.max(...values, 1);
    const barW = (w - padding * 2) / months.length * 0.6;
    const scaleY = (v) => h - padding - (Math.abs(v) / maxV) * (h - padding * 2);
    const stepX = (w - padding * 2) / Math.max(months.length - 1, 1);

    const bars = months.map((m, i) => {
      const x = padding + i * stepX - barW / 2;
      const val = Math.abs(monthlyExpenseTWD[m] || 0);
      const y = scaleY(val);
      return `<rect x="${x}" y="${y}" width="${barW}" height="${h - padding - y}" fill="var(--negative)" opacity="0.6"><title>${escapeXml(m)} 支出 ${formatTWD(val)}</title></rect>`;
    }).join('');

    const points = months.map((m, i) => {
      const x = padding + i * stepX;
      const y = scaleY(monthlySalaryTWD[m] || 0);
      return `${x},${y}`;
    }).join(' ');

    const labels = months.map((m, i) => {
      const x = padding + i * stepX;
      return `<text x="${x}" y="${h - 4}" font-size="9" text-anchor="middle" fill="var(--ink-soft)">${escapeXml(m.slice(5))}</text>`;
    }).join('');

    return `<svg viewBox="0 0 ${w} ${h}" class="trend-chart">
      ${bars}
      <polyline points="${points}" fill="none" stroke="var(--accent)" stroke-width="2"/>
      ${labels}
    </svg>`;
  };

  // 薪資年成長率超過這個值就提醒（台灣長期約 2～4%；2026-11 實存檔曾因舊預設 20% 把「往後應有月薪」拉到 13 萬）
  const SALARY_GROWTH_WARN_RATE = 0.08;
  return {
    SALARY_GROWTH_WARN_RATE, roundYuan, toCents, toYuan, formatMoney, formatTWD, toTWDCents, entryTWDCents, entryDeltas, ym, ymd, ledgerTotals, sumLedger, splitRecentMonths, calcExpenseAverages, sumItems, tripQuantity, switchTripDestination, inflationRateOf, inflationFactor,
    backfillStartYm, getScenarioType, toScenarioSummary, grossToNet, netToGross, calcPayroll, INCOME_PAY_BASES, deriveIncome, calcRecurringMonthly, wageSettingsFromIncome, RENT_CYCLES, flowPayCycle, flowPerPaymentCents, flowMonthlyFromPaymentCents, flowFeeCents, flowDueInMonth, flowDueCents, flowEvents, calcHousing, housingDueInMonth, housingSubsidyInMonth, housingPaymentSchedule, calcWageReverse, calcAchievabilityHint, calcScenario, calcStudentLoanRepayment, studentLoanLeaveRuns, calcStudentLoanPlan, calcBilledStudentLoan, unbilledPeriods, leaveGap, migrateLeaveMarks, calcMortgageRepayment, buildTrendChartSVG
  };
})();