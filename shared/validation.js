// validation.js — 所有畫面輸入、匯入資料與計算入口共用的資料驗證。
const Validation = (() => {
  const error = (path, code, message) => ({ path, code, message });
  const finite = (v) => typeof v === 'number' && Number.isFinite(v);
  const integer = (v) => Number.isInteger(v);
  const datePattern = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
  const monthPattern = /^\d{4}-(0[1-9]|1[0-2])$/;
  const currencies = new Set(['TWD', 'EUR', 'JPY', 'USD']);

  // 年份範圍：打錯年份（0026、2206）要擋下；new Date 對 0–99 年會當成 1900+，範圍外的日期也會讓固定項目排程算出錯的月份
  const MIN_YEAR = 1990, MAX_YEAR = 2100;
  const yearInRange = (value) => { const y = Number(value.slice(0, 4)); return y >= MIN_YEAR && y <= MAX_YEAR; };
  const isValidDate = (value) => {
    if (typeof value !== 'string' || !datePattern.test(value) || !yearInRange(value)) return false;
    const d = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
  };
  const isValidMonth = (value) => typeof value === 'string' && monthPattern.test(value) && yearInRange(value);

  // 量級與筆數上限：單筆超過 10 億元多半是多打了零；最大筆數×最大金額仍在 Number.MAX_SAFE_INTEGER 內，加總不失真
  const LIMITS = Object.freeze({ maxAbsAmountCents: 100_000_000_000, maxLedgerEntries: 50_000, maxRecurringFlows: 1_000, maxScenarioItems: 1_000 });
  const tooLarge = (v) => finite(v) && Math.abs(v) > LIMITS.maxAbsAmountCents;
  const tooLargeError = (path) => error(path, 'AMOUNT_TOO_LARGE', `金額超過上限 ${(LIMITS.maxAbsAmountCents / 100).toLocaleString('zh-Hant-TW')} 元，請確認是否多打了零`);
  const tooManyError = (path, code, max) => error(path, code, `筆數超過上限 ${max.toLocaleString('zh-Hant-TW')} 筆`);

  const validRate = (r) => finite(r) && r > -1 && r <= 0.20;
  const validateQuickPlan = (p) => {
    const errors = [];
    if (!integer(p.currentAge) || p.currentAge < 0 || p.currentAge > 120) errors.push(error('currentAge', 'OUT_OF_RANGE', '目前年齡須為 0–120 的整數'));
    for (const key of ['monthlyNetIncomeCents', 'monthlyEssentialExpenseCents', 'monthlyOtherExpenseCents', 'liquidAssetsCents', 'goalAmountTodayCents']) {
      if (!finite(p[key]) || p[key] < 0) errors.push(error(key, 'INVALID_MONEY', `${key} 必須是大於或等於 0 的有限金額`));
    }
    if (!isValidMonth(p.goalTargetMonth)) errors.push(error('goalTargetMonth', 'INVALID_MONTH', '目標月份必須是 YYYY-MM'));
    // 年通膨率存在 config.inflationRates；健檢呼叫 Planning.assess 時才帶入 inflationAnnualRate
    if (p.inflationAnnualRate !== undefined && !validRate(p.inflationAnnualRate)) errors.push(error('inflationAnnualRate', 'OUT_OF_RANGE', '年通膨率須大於 −100% 且不高於 20%'));
    const em = PLANNING_RULES.emergencyMonths;
    if (p.emergencyTargetMonths !== undefined && (!finite(p.emergencyTargetMonths) || p.emergencyTargetMonths < em.min || p.emergencyTargetMonths > em.max)) errors.push(error('emergencyTargetMonths', 'OUT_OF_RANGE', `緊急預備金目標須介於 ${em.min}–${em.max} 個月`));
    if (p.emergencyReserveCents !== undefined && (!finite(p.emergencyReserveCents) || p.emergencyReserveCents < 0)) errors.push(error('emergencyReserveCents', 'INVALID_MONEY', '指定緊急預備金必須是非負有限金額'));
    if (!finite(p.nominalReturnAnnualRate) || p.nominalReturnAnnualRate <= -1 || p.nominalReturnAnnualRate > 0.50) errors.push(error('nominalReturnAnnualRate', 'OUT_OF_RANGE', '名目年報酬率須大於 −100% 且不高於 50%'));
    return { valid: errors.length === 0, errors, warnings: [] };
  };

  const validateLedger = (data) => {
    const errors = [];
    if (!data || typeof data !== 'object' || !Array.isArray(data.entries)) return { valid: false, errors: [error('', 'INVALID_LEDGER', '帳本必須包含 entries 陣列')], warnings: [] };
    const ids = new Set();
    if (data.entries.length > LIMITS.maxLedgerEntries) errors.push(tooManyError('entries', 'TOO_MANY_ENTRIES', LIMITS.maxLedgerEntries));
    data.entries.forEach((e, i) => {
      const p = `entries[${i}]`;
      if (!e || typeof e !== 'object') { errors.push(error(p, 'INVALID_ENTRY', '帳目必須是物件')); return; }
      if (typeof e.id !== 'string' || !e.id) errors.push(error(`${p}.id`, 'MISSING_ID', '帳目缺少 ID'));
      else if (ids.has(e.id)) errors.push(error(`${p}.id`, 'DUPLICATE_ID', `帳目 ID 重複：${e.id}`));
      else ids.add(e.id);
      if (!isValidDate(e.date)) errors.push(error(`${p}.date`, 'INVALID_DATE', '日期必須是有效的 YYYY-MM-DD'));
      if (!['expense', 'income', 'wishlist', 'transfer'].includes(e.type)) errors.push(error(`${p}.type`, 'INVALID_TYPE', '帳目類型不合法'));
      if (e.type === 'transfer' && (!e.fromAccount || !e.toAccount || e.fromAccount === e.toAccount)) errors.push(error(p, 'INVALID_TRANSFER', '轉帳必須指定兩個不同帳戶'));
      if (!finite(e.amountCents) || !integer(e.amountCents)) errors.push(error(`${p}.amountCents`, 'INVALID_MONEY', '金額必須是有限整數分'));
      if (tooLarge(e.amountCents)) errors.push(tooLargeError(`${p}.amountCents`));
      if (tooLarge(e.feeCents)) errors.push(tooLargeError(`${p}.feeCents`));
      if (e.feeCents !== undefined && e.feeCents !== null && (e.type !== 'expense' || !integer(e.feeCents) || e.feeCents < 0)) errors.push(error(`${p}.feeCents`, 'INVALID_FEE', '手續費只能記在支出，且必須是非負整數分'));
      if (!currencies.has(e.currency || 'TWD')) errors.push(error(`${p}.currency`, 'INVALID_CURRENCY', '不支援此幣別'));
      if ((e.currency || 'TWD') !== 'TWD' && (!finite(e.rateToTWD) || e.rateToTWD <= 0)) errors.push(error(`${p}.rateToTWD`, 'INVALID_RATE', '外幣匯率必須大於 0'));
      if (e.floating && (!['expense', 'income'].includes(e.type) || e.recurringFlowId || typeof e.nature !== 'string' || !e.nature.trim() || !e.account || !e.amountCents)) errors.push(error(p, 'INVALID_FLOATING', '浮動收支必須是收入或支出、不能來自固定項目，且要有性質、綁定帳戶與非 0 金額'));
    });
    // 帳戶核對紀錄（帳戶核對模式，可沒有）；規則只寫在 snapshots.js
    if (typeof Snapshots !== 'undefined') Snapshots.validate(data.snapshots).forEach((msg) => errors.push(error('snapshots', 'INVALID_SNAPSHOT', msg)));
    return { valid: errors.length === 0, errors, warnings: [] };
  };

  const normalizeScenario = (scenario) => {
    const s = structuredClone(scenario);
    const normalizeItems = (items) => Array.isArray(items) ? items.map((item) => {
      if (!item || typeof item !== "object") return item;
      const legacyDiscount = item.kind === undefined && (Number(item.amountCents) < 0 || /折扣|減免|補助/.test(String(item.label || "")));
      const kind = item.kind === "discount" || legacyDiscount ? "discount" : (item.kind || "cost");
      const amountCents = Number.isFinite(item.amountCents) ? Math.abs(item.amountCents) : item.amountCents;
      const label = typeof item.label === "string" && item.label.trim() ? item.label : "未命名項目";
      return { ...item, label, kind, amountCents };
    }) : items;
    // FIRE 緊急預備金月數預設跟隨首頁；舊存檔月數等於預設的繼續跟隨，改過的維持獨立（數字不變）
    if (s.calcType === 'fire' && typeof s.followHome !== 'boolean') s.followHome = s.emergencyFundMonths === PLANNING_RULES.emergencyMonths.default;
    if (Array.isArray(s.items)) s.items = normalizeItems(s.items);
    if (Array.isArray(s.itemTemplate)) s.itemTemplate = normalizeItems(s.itemTemplate);
    // 改版前的旅費情境沒有天數／人數：沒改過的內建項目換成新範例（1 人 10 天總額不變）；
    // 改過的保留原項目，一律視為「整趟一次、台幣」，總額也不變
    if (s.scenarioId === 'trip_budget' && s.calcType === 'items' && !s.trip && Array.isArray(s.items)) {
      const untouched = s.items.length === LEGACY_TRIP_ITEMS.length && s.items.every((item, i) => item?.label === LEGACY_TRIP_ITEMS[i][0] && item.amountCents === LEGACY_TRIP_ITEMS[i][1] && item.kind === 'cost');
      if (untouched) {
        const { currency, rateToTWD, inflationKey, applyInflation, trip, items } = structuredClone(SCENARIO_TRIP_BUDGET);
        Object.assign(s, { currency, rateToTWD, inflationKey, applyInflation, trip, items });
      } else {
        const destination = Object.keys(TRIP_DESTINATIONS).find(k => s.inflationKey && TRIP_DESTINATIONS[k].inflationKey === s.inflationKey) || 'OTHER';
        s.trip = { destination, days: 10, people: 1 };
        s.currency = TRIP_DESTINATIONS[destination].currency;
        s.rateToTWD = s.currency === 'TWD' ? 1 : 0;
        s.items = s.items.map(item => item && typeof item === 'object' ? { ...item, basis: 'trip', currency: 'TWD' } : item);
      }
    }
    const discountLabels = new Set((s.itemTemplate || []).filter(item => item?.kind === "discount").map(item => item.label));
    if (Array.isArray(s.periods)) s.periods = s.periods.map(period => {
      if (!period || typeof period !== "object" || !period.overrides || typeof period.overrides !== "object") return period;
      const overrides = Object.fromEntries(Object.entries(period.overrides).map(([label, value]) => [
        label,
        discountLabels.has(label) && Number.isFinite(value) ? Math.abs(value) : value
      ]));
      return { ...period, overrides };
    });
    return s;
  };

  const validateScenario = (s, path = 'scenario') => {
    const errors = [];
    if (!s || typeof s !== 'object') return { valid: false, errors: [error(path, 'INVALID_SCENARIO', '情境必須是物件')], warnings: [] };
    if (typeof s.scenarioId !== 'string' || !s.scenarioId) errors.push(error(`${path}.scenarioId`, 'MISSING_ID', '情境缺少 scenarioId'));
    if (s.calcType !== undefined && !['items', 'periods', 'retirement_fund', 'fire'].includes(s.calcType)) errors.push(error(path + '.calcType', 'INVALID_TYPE', 'Unsupported scenario type'));
    // 貸款與已存金額直接參與差額計算：負數或壞值會讓差額、每月所需靜默算錯
    for (const key of ['loanAmountCents', 'currentSavedCents']) {
      const value = s[key];
      if (value === undefined || value === null) continue;
      if (tooLarge(value)) errors.push(tooLargeError(`${path}.${key}`));
      else if (!finite(value) || !integer(value) || value < 0) errors.push(error(`${path}.${key}`, 'INVALID_AMOUNT', `${key === 'loanAmountCents' ? '貸款金額' : '目前已存金額'}必須是 0 以上的金額`));
    }
    if (Array.isArray(s.items) && s.items.length > LIMITS.maxScenarioItems) errors.push(tooManyError(`${path}.items`, 'TOO_MANY_ITEMS', LIMITS.maxScenarioItems));
    if (Array.isArray(s.items)) s.items.forEach((item, i) => {
      if (tooLarge(item?.amountCents)) errors.push(tooLargeError(`${path}.items[${i}].amountCents`));
      if (!item || typeof item.label !== "string" || !item.label.trim() || !["cost", "discount"].includes(item.kind || "cost") || !finite(item.amountCents) || !integer(item.amountCents) || item.amountCents < 0) errors.push(error(path + ".items[" + i + "]", "INVALID_ITEM", "項目必須包含名稱、類型與非負整數分金額"));
    });
    if (s.trip !== undefined) {
      const t = s.trip && typeof s.trip === 'object' ? s.trip : {};
      if (!TRIP_DESTINATIONS[t.destination]) errors.push(error(`${path}.trip.destination`, 'INVALID_DESTINATION', '請選擇旅行目的地'));
      if (!integer(t.days) || t.days < 1 || t.days > TRIP_LIMITS.maxDays) errors.push(error(`${path}.trip.days`, 'INVALID_DAYS', `旅行天數須為 1–${TRIP_LIMITS.maxDays} 的整數`));
      if (!integer(t.people) || t.people < 1 || t.people > TRIP_LIMITS.maxPeople) errors.push(error(`${path}.trip.people`, 'INVALID_PEOPLE', `人數須為 1–${TRIP_LIMITS.maxPeople} 的整數`));
      if (!currencies.has(s.currency || 'TWD')) errors.push(error(`${path}.currency`, 'INVALID_CURRENCY', '不支援此幣別'));
      const items = Array.isArray(s.items) ? s.items : [];
      items.forEach((item, i) => {
        if (!TRIP_BASES[item?.basis || 'trip']) errors.push(error(`${path}.items[${i}].basis`, 'INVALID_BASIS', '計算方式不合法'));
        if (!['TWD', s.currency].includes(item?.currency || 'TWD')) errors.push(error(`${path}.items[${i}].currency`, 'INVALID_CURRENCY', `「${item?.label}」的幣別只能是台幣或目的地貨幣`));
      });
      if ((s.currency || 'TWD') !== 'TWD' && items.some(item => (item?.currency || 'TWD') !== 'TWD') && (!finite(s.rateToTWD) || s.rateToTWD <= 0)) errors.push(error(`${path}.rateToTWD`, 'INVALID_RATE', `請輸入匯率：1 ${s.currency} 等於多少台幣`));
    }
    if (s.mortgage) {
      if (!finite(s.mortgage.purchaseAge) || s.mortgage.purchaseAge < 0) errors.push(error(`${path}.mortgage.purchaseAge`, 'INVALID_AGE', '購屋年齡必須為非負數'));
      if (!finite(s.mortgage.annualRate) || s.mortgage.annualRate < 0 || s.mortgage.annualRate > 0.20) errors.push(error(`${path}.mortgage.annualRate`, 'INVALID_RATE', '房貸年利率須介於 0%–20%'));
      if (!finite(s.mortgage.termYears) || s.mortgage.termYears < 1) errors.push(error(`${path}.mortgage.termYears`, 'INVALID_TERM', '房貸年限至少一年'));
      if (!finite(s.mortgage.graceYears) || s.mortgage.graceYears < 0 || s.mortgage.graceYears >= s.mortgage.termYears) errors.push(error(`${path}.mortgage.graceYears`, 'INVALID_TERM', '房貸寬限期必須小於總年限'));
      if (!['estimated', 'manual'].includes(s.mortgage.principalMode || 'estimated')) errors.push(error(`${path}.mortgage.principalMode`, 'INVALID_MODE', '房貸本金來源不合法'));
      if (s.mortgage.principalMode === 'manual' && (!finite(s.mortgage.manualPrincipalCents) || s.mortgage.manualPrincipalCents < 0)) errors.push(error(`${path}.mortgage.manualPrincipalCents`, 'INVALID_MONEY', '房貸未償本金必須為非負金額'));
    }
    if (s.calcType === 'retirement_fund') {
      if (!integer(s.currentAge) || !integer(s.retireAge) || !integer(s.deathAge) || !(s.currentAge < s.retireAge && s.retireAge < s.deathAge)) errors.push(error(path, 'AGE_ORDER', '養老金必須符合目前年齡 < 退休年齡 < 預期壽命'));
      // null＝尚未填寫，app.js 第一次開啟時帶入目前每月支出
      if (s.monthlyLivingCostCents !== null && (!finite(s.monthlyLivingCostCents) || s.monthlyLivingCostCents < 0)) errors.push(error(`${path}.monthlyLivingCostCents`, 'INVALID_MONEY', '每月生活費必須是非負有限金額'));
    }
    if (s.calcType === 'periods') {
      if (!Array.isArray(s.itemTemplate) || !Array.isArray(s.periods)) errors.push(error(path, 'INVALID_PERIODS', '期別情境缺少範本或期別陣列'));
      if (Array.isArray(s.itemTemplate)) s.itemTemplate.forEach((item, i) => {
        if (tooLarge(item?.amountCents)) errors.push(tooLargeError(`${path}.itemTemplate[${i}].amountCents`));
        if (!item || typeof item.label !== "string" || !item.label.trim() || !['cost', 'discount'].includes(item.kind || 'cost') || !finite(item.amountCents) || !integer(item.amountCents) || item.amountCents < 0) errors.push(error(`${path}.itemTemplate[${i}]`, "INVALID_ITEM", "期別項目必須包含名稱、類型與非負整數分金額"));
      });
      if (s.repayment) {
        if (!finite(s.repayment.graduationAge) || s.repayment.graduationAge < 0) errors.push(error(`${path}.repayment.graduationAge`, 'INVALID_AGE', '預計畢業年齡必須為非負數'));
        if (!finite(s.repayment.graceYears) || s.repayment.graceYears < 0) errors.push(error(`${path}.repayment.graceYears`, 'INVALID_TERM', '寬限年數必須為非負數'));
        if (!finite(s.repayment.annualRate) || s.repayment.annualRate < 0 || s.repayment.annualRate > 0.20) errors.push(error(`${path}.repayment.annualRate`, 'INVALID_RATE', '學貸年利率須介於 0%–20%'));
        if (!['standard', 'extended', 'low_income'].includes(s.repayment.termPlan)) errors.push(error(`${path}.repayment.termPlan`, 'INVALID_TERM', '學貸攤還方案不合法'));
        if (!['estimated', 'manual'].includes(s.repayment.principalMode || 'estimated')) errors.push(error(`${path}.repayment.principalMode`, 'INVALID_MODE', '學貸本金來源不合法'));
        if (s.repayment.principalMode === 'manual' && (!finite(s.repayment.manualPrincipalCents) || s.repayment.manualPrincipalCents < 0)) errors.push(error(`${path}.repayment.manualPrincipalCents`, 'INVALID_MONEY', '銀行未償本金必須為非負金額'));
        if (!finite(s.repayment.reserveMonths) || s.repayment.reserveMonths < 0) errors.push(error(`${path}.repayment.reserveMonths`, 'INVALID_TERM', '預備金月數必須為非負數'));
        if (s.repayment.billedLoans !== undefined && !Array.isArray(s.repayment.billedLoans)) errors.push(error(`${path}.repayment.billedLoans`, 'INVALID_TYPE', '帳單中的學貸必須為清單'));
        (Array.isArray(s.repayment.billedLoans) ? s.repayment.billedLoans : []).forEach((l, j) => {
          const at = `${path}.repayment.billedLoans[${j}]`;
          if (!l || typeof l !== 'object') { errors.push(error(at, 'INVALID_TYPE', '帳單中的學貸格式不正確')); return; }
          if (!finite(l.principalCents) || l.principalCents < 0) errors.push(error(`${at}.principalCents`, 'INVALID_MONEY', '帳單學貸本金必須為非負金額'));
          if (l.firstDueDate && !isValidDate(l.firstDueDate)) errors.push(error(`${at}.firstDueDate`, 'INVALID_DATE', '第 1 期扣款日格式須為 YYYY-MM-DD'));
          if (!finite(l.termMonths) || l.termMonths < 1) errors.push(error(`${at}.termMonths`, 'INVALID_TERM', '總期數至少 1 期'));
          if (!finite(l.semesters) || l.semesters < 0) errors.push(error(`${at}.semesters`, 'INVALID_TERM', '涵蓋學期數必須為非負數'));
        });
      }
    }
    if (s.calcType === 'fire') {
      if (!integer(s.startAge) || !integer(s.retireAge) || !integer(s.deathAge)) errors.push(error(path, 'INVALID_AGE', 'FIRE 年齡必須是整數'));
      else if (!(s.startAge < s.retireAge && s.retireAge < s.deathAge)) errors.push(error(path, 'AGE_ORDER', '必須符合目前年齡 < 退休年齡 < 預期壽命'));
      if (!finite(s.postRetirementAnnualReturnRate) || s.postRetirementAnnualReturnRate < 0 || s.postRetirementAnnualReturnRate > 0.20) errors.push(error(`${path}.postRetirementAnnualReturnRate`, 'INVALID_RATE', '退休後年化報酬率須介於 0%–20%'));
      if (!['perpetuity', 'finite'].includes(s.retirementFundingModel || 'perpetuity')) errors.push(error(path + '.retirementFundingModel', 'INVALID_MODEL', 'Invalid retirement funding model'));
      if (s.retirementInflationAnnualRate !== undefined && (!finite(s.retirementInflationAnnualRate) || s.retirementInflationAnnualRate < 0 || s.retirementInflationAnnualRate > 0.20)) errors.push(error(path + '.retirementInflationAnnualRate', 'INVALID_RATE', '退休後通膨率須介於 0%–20%'));
      // money.js 的 calcFireScenario 一律用 `?? 0` 補上未填的通膨率再計算，
      // 這裡的永續模型可行性檢查也必須用同一個補完後的值比對，不能只在
      // 使用者「有明確填」時才檢查——否則單純省略此欄位（等同於填0）就會
      // 繞過這條防呆，money.js 那邊仍然照樣用0去算，算出一個看似合法但
      // 數學上不可能永續的財務獨立目標金額（2026-09-11全倉庫稽核發現）。
      const effectiveRetirementInflationRate = s.retirementInflationAnnualRate ?? 0;
      if ((s.retirementFundingModel || 'perpetuity') === 'perpetuity' && s.postRetirementAnnualReturnRate <= effectiveRetirementInflationRate) errors.push(error(path + '.retirementInflationAnnualRate', 'UNSUSTAINABLE_WITHDRAWAL', '永續模型要求退休後報酬率高於退休後通膨率'));
      const fireMoneyFields = ["currentMonthlySalaryCents", "currentMonthlyExpenseCents", "retirementMonthlyExpenseCents", "totalSavedCents", "insuredSalaryCents"];
      fireMoneyFields.forEach((key) => { if (!finite(s[key]) || s[key] < 0) errors.push(error(`${path}.${key}`, "INVALID_MONEY", `${key} 必須是非負有限金額`)); });
      // 選填：其他目標、緊急預備金（連動帶入）與改版前的買房／留學目標
      ["otherGoalsCents", "emergencyFundCents", "buyHouseGoalCents", "studyAbroadFundCents"].forEach((key) => { if (s[key] !== undefined && (!finite(s[key]) || s[key] < 0)) errors.push(error(`${path}.${key}`, "INVALID_MONEY", `${key} 必須是非負有限金額`)); });
      if (!finite(s.emergencyFundMonths) || s.emergencyFundMonths < 0 || s.emergencyFundMonths > 120) errors.push(error(`${path}.emergencyFundMonths`, "INVALID_TERM", "FIRE 緊急預備金月數須介於 0–120 個月"));
      if (!finite(s.assumedSalaryGrowthRate) || s.assumedSalaryGrowthRate <= -1 || s.assumedSalaryGrowthRate > 0.50) errors.push(error(`${path}.assumedSalaryGrowthRate`, 'INVALID_RATE', '薪資成長率須大於 −100% 且不高於 50%'));
      const preRetirementRate = s.preRetirementAnnualReturnRate ?? 0;
      if (!finite(preRetirementRate) || preRetirementRate < 0 || preRetirementRate > 0.50) errors.push(error(`${path}.preRetirementAnnualReturnRate`, 'INVALID_RATE', '退休前年報酬率須介於 0%–50%'));
    }
    return { valid: errors.length === 0, errors, warnings: [] };
  };

  // contentChecks=false 只檢查結構（物件、ID 唯一）；載入工作區時用，
  // 因為編輯中的情境本來就可能暫時不合法（例如先改退休年齡再改目前年齡），
  // 若連內容一起當成致命錯誤，整份工作區（含自訂情境）會在重新載入時被丟棄。
  const validateScenarios = (data, { contentChecks = true } = {}) => {
    const errors = [];
    if (!data || !Array.isArray(data.scenarios) || data.scenarios.length === 0) return { valid: false, errors: [error('scenarios', 'INVALID_SCENARIOS', '試算情境必須是非空陣列')], warnings: [] };
    const ids = new Set();
    data.scenarios.forEach((s, i) => {
      if (contentChecks) errors.push(...validateScenario(s, `scenarios[${i}]`).errors);
      else if (!s || typeof s !== 'object') errors.push(error(`scenarios[${i}]`, 'INVALID_SCENARIO', '情境必須是物件'));
      else if (typeof s.scenarioId !== 'string' || !s.scenarioId) errors.push(error(`scenarios[${i}].scenarioId`, 'MISSING_ID', '情境缺少 scenarioId'));
      if (s?.scenarioId && ids.has(s.scenarioId)) errors.push(error(`scenarios[${i}].scenarioId`, 'DUPLICATE_ID', `情境 ID 重複：${s.scenarioId}`));
      else if (s?.scenarioId) ids.add(s.scenarioId);
    });
    return { valid: errors.length === 0, errors, warnings: [] };
  };

  const validateWage = (s) => {
    const errors = [];
    if (!s || typeof s !== 'object') return { valid: false, errors: [error('', 'INVALID_WAGE', '工時情境必須是物件')], warnings: [] };
    if (!finite(s.targetAmountCents) || s.targetAmountCents < 0) errors.push(error('targetAmountCents', 'INVALID_MONEY', '目標金額必須為非負有限數字'));
    else if (tooLarge(s.targetAmountCents)) errors.push(tooLargeError('targetAmountCents'));
    if (!finite(s.baseRateCentsPerHour) || s.baseRateCentsPerHour <= 0) errors.push(error('baseRateCentsPerHour', 'INVALID_RATE', '時薪必須大於 0'));
    if (!currencies.has(s.currency || 'TWD')) errors.push(error('currency', 'INVALID_CURRENCY', '不支援此幣別'));
    if ((s.currency || 'TWD') !== 'TWD' && (!finite(s.rateToTWD) || s.rateToTWD <= 0)) errors.push(error('rateToTWD', 'INVALID_RATE', '外幣匯率必須大於 0'));
    // 換算一律是除法（money.js calcWageReverseChain）；op 只接受 divide，元素必須是物件，載入舊檔時才不會在讀 factor 時丟錯
    const badChain = (chain) => !Array.isArray(chain) || chain.length > 20 || chain.some(x => !x || typeof x !== 'object' || !finite(x.factor) || x.factor <= 0 || ![undefined, 'divide'].includes(x.op));
    if (badChain(s.conversionChain)) errors.push(error('conversionChain', 'INVALID_CHAIN', '換算鏈的每個係數都必須大於 0'));
    if (s.altChain !== undefined && s.altChain !== null && badChain(s.altChain)) errors.push(error('altChain', 'INVALID_CHAIN', '備用換算鏈的每個係數都必須大於 0'));
    if (s.grossMonthlySalaryCents !== undefined && (!finite(s.grossMonthlySalaryCents) || s.grossMonthlySalaryCents <= 0)) errors.push(error('grossMonthlySalaryCents', 'INVALID_MONEY', '月總工資必須大於 0'));
    if (s.monthlyWorkHours !== undefined && (!finite(s.monthlyWorkHours) || s.monthlyWorkHours <= 0)) errors.push(error('monthlyWorkHours', 'INVALID_HOURS', '月工時必須大於 0'));
    return { valid: errors.length === 0, errors, warnings: [] };
  };
  const validateRecurringFlows = (flows) => {
    const errors = [], ids = new Set();
    if (!Array.isArray(flows)) return { valid: false, errors: [error('recurringCashFlows', 'INVALID_RECURRING', '固定出入帳必須是陣列')], warnings: [] };
    if (flows.length > LIMITS.maxRecurringFlows) errors.push(tooManyError('recurringCashFlows', 'TOO_MANY_ITEMS', LIMITS.maxRecurringFlows));
    flows.forEach((f, i) => {
      const p = `recurringCashFlows[${i}]`;
      if (!f || typeof f !== 'object') { errors.push(error(p, 'INVALID_FLOW', '固定項目必須是物件')); return; }
      if (typeof f.id !== 'string' || !f.id || ids.has(f.id)) errors.push(error(`${p}.id`, 'INVALID_ID', '固定項目 ID 不可空白或重複')); else ids.add(f.id);
      if (!['income', 'expense', 'saving'].includes(f.type)) errors.push(error(`${p}.type`, 'INVALID_TYPE', '固定項目只能是收入、支出或儲蓄'));
      if (!integer(f.amountCents) || f.amountCents < 0) errors.push(error(`${p}.amountCents`, 'INVALID_MONEY', '固定金額必須是非負整數分'));
      else if (tooLarge(f.amountCents)) errors.push(tooLargeError(`${p}.amountCents`));
      if (f.feeCents !== undefined && f.feeCents !== null && (f.type !== 'expense' || !integer(f.feeCents) || f.feeCents < 0)) errors.push(error(`${p}.feeCents`, 'INVALID_FEE', '手續費只能記在固定支出，且必須是非負整數分'));
      if (!integer(f.dayOfMonth) || f.dayOfMonth < 1 || f.dayOfMonth > 31) errors.push(error(`${p}.dayOfMonth`, 'INVALID_DAY', '固定日期須介於 1–31 日'));
      if (f.type === 'income') {
        const basis = f.payBasis === undefined ? 'monthly' : f.payBasis;
        const nonNeg = (v) => finite(v) && v >= 0;
        if (!['monthly', 'hourly', 'per_case'].includes(basis)) errors.push(error(`${p}.payBasis`, 'INVALID_PAY_BASIS', '計薪方式只能是月薪、時薪或按件'));
        // 時薪與按件的本月工時可以是 0（當月沒排班或沒接案）；月薪需要正工時才能換算時薪
        if (basis === 'monthly' ? (!finite(f.monthlyWorkHours) || f.monthlyWorkHours <= 0) : !nonNeg(f.monthlyWorkHours)) errors.push(error(`${p}.monthlyWorkHours`, 'INVALID_HOURS', '收入來源的月工時不正確'));
        if ((basis === 'hourly' || (basis === 'per_case' && f.caseFeeMode !== 'fixed')) && (!integer(f.hourlyRateCents) || f.hourlyRateCents < 0)) errors.push(error(`${p}.hourlyRateCents`, 'INVALID_RATE', '時薪必須是非負整數分'));
        if (basis === 'per_case') {
          if (!nonNeg(f.caseCount)) errors.push(error(`${p}.caseCount`, 'INVALID_CASE_COUNT', '案件數不可為負'));
          if (!finite(f.hoursPerCase) || f.hoursPerCase <= 0) errors.push(error(`${p}.hoursPerCase`, 'INVALID_HOURS', '每件時數必須大於 0'));
          if (f.caseFeeMode === 'fixed' && (!integer(f.caseFeeCents) || f.caseFeeCents < 0)) errors.push(error(`${p}.caseFeeCents`, 'INVALID_MONEY', '每件報酬必須是非負整數分'));
        }
      }
      if (f.housing !== undefined) {
        const h = f.housing, hp = `${p}.housing`;
        const optDate = (v) => v === undefined || v === '' || isValidDate(v);
        const nonNeg = (v) => v === undefined || (finite(v) && v >= 0);
        if (!h || typeof h !== 'object') errors.push(error(hp, 'INVALID_HOUSING', '租屋設定必須是物件'));
        else {
          if (![1, 2, 3, 6, 12].includes(h.payCycleMonths)) errors.push(error(`${hp}.payCycleMonths`, 'INVALID_CYCLE', '繳租週期只能是 1、2、3、6、12 個月'));
          if (h.depositCents !== undefined && (!integer(h.depositCents) || h.depositCents < 0)) errors.push(error(`${hp}.depositCents`, 'INVALID_MONEY', '押金必須是非負整數分'));
          if (!integer(h.rentCents) || h.rentCents < 0) errors.push(error(`${hp}.rentCents`, 'INVALID_MONEY', '月租必須是非負整數分'));
          if (h.payDay !== undefined && h.payDay !== '' && (!integer(h.payDay) || h.payDay < 1 || h.payDay > 31)) errors.push(error(`${hp}.payDay`, 'INVALID_PAY_DAY', '繳租日須為 1–31 的整數（每月幾號）'));
          if (!integer(h.occupants) || h.occupants < 1) errors.push(error(`${hp}.occupants`, 'INVALID_OCCUPANTS', '同住人數至少 1 人'));
          if (!optDate(h.contractStart) || !optDate(h.contractEnd) || !optDate(h.lastPaidDate)) errors.push(error(hp, 'INVALID_DATE', '租約日期格式不正確'));
          if (!Array.isArray(h.fees) || h.fees.some(x => !x || !integer(x.amountCents) || x.amountCents < 0)) errors.push(error(`${hp}.fees`, 'INVALID_MONEY', '租屋費用金額必須是非負整數分'));
          const e = h.electricity || {};
          if (![e.rateCentsPerKwh, e.lastReading, e.currentReading, e.fallbackMonthlyKwh].every(nonNeg) || !optDate(e.lastReadingDate) || !optDate(e.currentReadingDate)) errors.push(error(`${hp}.electricity`, 'INVALID_ELECTRICITY', '電費設定的度數、單價或日期不正確'));
          const s = h.subsidy;
          const optMonth = (v) => v === undefined || v === '' || isValidMonth(v);
          if (s !== undefined && (!s || typeof s !== 'object' || (s.amountCents !== undefined && (!integer(s.amountCents) || s.amountCents < 0)) || !optMonth(s.startMonth) || !optMonth(s.endMonth) || (s.startMonth && s.endMonth && s.endMonth < s.startMonth))) errors.push(error(`${hp}.subsidy`, 'INVALID_SUBSIDY', '租屋補助的金額或核定期間不正確'));
        }
      }
      if (f.payCycleMonths !== undefined && ![1, 2, 3, 6, 12].includes(f.payCycleMonths)) errors.push(error(`${p}.payCycleMonths`, 'INVALID_CYCLE', '繳款週期只能是 1、2、3、6、12 個月'));
      else if (f.payCycleMonths > 1 && !isValidMonth(f.payStartMonth)) errors.push(error(`${p}.payStartMonth`, 'INVALID_DATE', '非每月繳的固定支出必須指定首次繳款月份'));
      if (typeof f.accountId !== 'string' || !f.accountId) errors.push(error(`${p}.accountId`, 'MISSING_ACCOUNT', '固定項目必須指定帳戶'));
      if (f.type === 'saving' && (typeof f.fromAccountId !== 'string' || !f.fromAccountId || f.fromAccountId === f.accountId)) errors.push(error(p, 'INVALID_SAVING_TRANSFER', '固定儲蓄必須指定兩個不同帳戶'));
    });
    return { valid: errors.length === 0, errors, warnings: [] };
  };

  const validateWorkspace = (data, { scenarioContentChecks = true } = {}) => {
    const errors = [];
    if (!data || typeof data !== "object" || !data.config || !data.ledger || !Array.isArray(data.scenarios)) return { valid: false, errors: [error("", "INVALID_WORKSPACE", "工作區缺少設定、帳本或情境")], warnings: [] };
    errors.push(...validateQuickPlan(data.config.quickPlan || {}).errors);
    Object.entries(data.config.inflationRates || {}).forEach(([key, rate]) => { if (!validRate(rate)) errors.push(error(`config.inflationRates.${key}`, 'OUT_OF_RANGE', '年通膨率須大於 −100% 且不高於 20%')); });
    errors.push(...validateLedger(data.ledger).errors);
    errors.push(...validateScenarios({ scenarios: data.scenarios }, { contentChecks: scenarioContentChecks }).errors);
    const profiles = Array.isArray(data.config.accountProfiles) ? data.config.accountProfiles : [];
    const accountIds = new Set();
    const accountKeys = new Set();
    profiles.forEach((account, index) => { if (!account || typeof account.id !== "string" || !account.id || accountIds.has(account.id)) errors.push(error(`config.accountProfiles[${index}].id`, "INVALID_ACCOUNT", "帳戶 ID 不可空白或重複")); else { accountIds.add(account.id); accountKeys.add(account.id); if (typeof account.name === "string" && account.name) accountKeys.add(account.name); } });
    // 活存利率（％）0～20、優惠上限為非負整數（分）；沒填＝undefined，不檢查
    profiles.forEach((account, index) => { if (!account) return; ["ratePct", "rateAbovePct"].forEach((key) => { if (account[key] !== undefined && account[key] !== null && !(finite(account[key]) && account[key] >= 0 && account[key] <= 20)) errors.push(error(`config.accountProfiles[${index}].${key}`, "OUT_OF_RANGE", "活存年利率須介於 0% 與 20%")); }); if (account.rateCapCents !== undefined && !(Number.isInteger(account.rateCapCents) && account.rateCapCents >= 0)) errors.push(error(`config.accountProfiles[${index}].rateCapCents`, "OUT_OF_RANGE", "優惠上限須為非負金額")); });
    data.ledger.entries.forEach((entry, index) => { ["account", "fromAccount", "toAccount"].forEach((key) => { if (entry[key] !== undefined && entry[key] !== null && !accountKeys.has(entry[key])) errors.push(error(`ledger.entries[${index}].${key}`, "MISSING_ACCOUNT", "帳本指定的帳戶不存在")); }); });
    const dashboard = data.config.dashboard || {};
    ALLOCATION_PURPOSES.map(p => p.field).forEach((key) => { if (dashboard[key] !== undefined && dashboard[key] !== null && !accountIds.has(dashboard[key])) errors.push(error(`config.dashboard.${key}`, "MISSING_ACCOUNT", "首頁指定帳戶不存在")); });
    if (dashboard.emergencyExtraAccountId && (!accountIds.has(dashboard.emergencyExtraAccountId) || dashboard.emergencyExtraAccountId === dashboard.emergencyAccountId)) errors.push(error("config.dashboard.emergencyExtraAccountId", "MISSING_ACCOUNT", "第二個緊急預備金帳戶不存在或與主帳戶相同"));
    if (dashboard.livingCashAccountId && !accountIds.has(dashboard.livingCashAccountId)) errors.push(error("config.dashboard.livingCashAccountId", "MISSING_ACCOUNT", "生活費現金帳戶不存在"));
    const flows = data.config.recurringCashFlows || [];
    errors.push(...validateRecurringFlows(flows).errors);
    flows.forEach((flow, index) => { ["accountId", "fromAccountId"].forEach((key) => { if (flow[key] !== undefined && !accountKeys.has(flow[key])) errors.push(error(`config.recurringCashFlows[${index}].${key}`, "MISSING_ACCOUNT", "固定項目指定的帳戶不存在")); }); });
    const managedIds = new Map([
      ['system-student-loan-repayment', { systemManaged: 'student_loan', source: 'scenario:student_loan' }],
      ['system-mortgage-repayment', { systemManaged: 'mortgage', source: 'scenario:mortgage' }]
    ]);
    const managedSources = new Set();
    flows.forEach((flow, index) => {
      const expected = managedIds.get(flow?.id) || [...managedIds.values()].find(item => item.source === flow?.source || item.systemManaged === flow?.systemManaged);
      if (!expected) return;
      if (flow.systemManaged && flow.systemManaged !== expected.systemManaged) errors.push(error('config.recurringCashFlows[' + index + '].systemManaged', 'INVALID_SOURCE', '自動固定支出的來源類型不一致'));
      if (flow.source && flow.source !== expected.source) errors.push(error('config.recurringCashFlows[' + index + '].source', 'INVALID_SOURCE', '自動固定支出的來源不一致'));
      if (managedSources.has(expected.source)) errors.push(error('config.recurringCashFlows[' + index + '].source', 'DUPLICATE_SOURCE', '同一情境不可產生多筆自動固定支出'));
      managedSources.add(expected.source);
    });
    if (data.wageReverseScenario !== undefined) errors.push(...validateWage(data.wageReverseScenario).errors);
    const scenarioIds = new Set(data.scenarios.map(s => s?.scenarioId).filter(Boolean));
    Object.keys(dashboard.scenarioSelections || {}).forEach((id) => { if (!scenarioIds.has(id)) errors.push(error('config.dashboard.scenarioSelections.' + id, 'MISSING_SCENARIO', '首頁選取的情境不存在')); });
    Object.keys(dashboard.scenarioTargetMonths || {}).forEach((id) => { if (!scenarioIds.has(id) || !isValidMonth(dashboard.scenarioTargetMonths[id])) errors.push(error('config.dashboard.scenarioTargetMonths.' + id, 'INVALID_TARGET_MONTH', '首頁情境目標月份無效或情境不存在')); });
    return { valid: errors.length === 0, errors, warnings: [] };
  };

  // 載入前修復「可安全自動修正」的欄位，避免單一欄位讓整份工作區被拒絕：
  // 首頁情境設定指向已不存在的情境或空白月份 → 移除該筆（畫面會回退到健檢目標月份）；
  // 首頁指定帳戶已不存在 → 改回第一個帳戶；
  // 快速健檢的不合法欄位 → 換回預設值。會直接修改 data，回傳修正筆數。
  const repairWorkspace = (data, defaults) => {
    let repaired = 0;
    if (!data || typeof data !== 'object' || !data.config || !Array.isArray(data.scenarios)) return repaired;
    const scenarioIds = new Set(data.scenarios.map(s => s?.scenarioId).filter(Boolean));
    const dashboard = data.config.dashboard || {};
    for (const key of ['scenarioSelections', 'scenarioAccountMap', 'scenarioTargetMonths']) {
      const map = dashboard[key];
      if (!map || typeof map !== 'object') continue;
      Object.keys(map).forEach((id) => {
        if (scenarioIds.has(id) && (key !== 'scenarioTargetMonths' || isValidMonth(map[id]))) return;
        delete map[id]; repaired++;
      });
    }
    // 首頁指定帳戶被刪除時改回第一個帳戶（與下方 normalizeDashboard 相同規則）
    const accountIds = (data.config.accountProfiles || []).map(a => a?.id).filter(Boolean);
    for (const key of ALLOCATION_PURPOSES.map(p => p.field)) {
      if (dashboard[key] === undefined || dashboard[key] === null || accountIds.includes(dashboard[key])) continue;
      dashboard[key] = accountIds[0] ?? null; repaired++;
    }
    // 第二個緊急預備金帳戶是選用的：帳戶被刪除或與主帳戶相同時改回不使用
    if (dashboard.emergencyExtraAccountId && (!accountIds.includes(dashboard.emergencyExtraAccountId) || dashboard.emergencyExtraAccountId === dashboard.emergencyAccountId)) { dashboard.emergencyExtraAccountId = ''; repaired++; }
    // 生活費現金是選用的：帳戶被刪除時改回不使用
    if (dashboard.livingCashAccountId && !accountIds.includes(dashboard.livingCashAccountId)) { dashboard.livingCashAccountId = ''; repaired++; }
    const repairFields = (target, fallback, errors) => errors.forEach(({ path }) => {
      if (!target || !fallback || !Object.prototype.hasOwnProperty.call(fallback, path)) return;
      target[path] = structuredClone(fallback[path]); repaired++;
    });
    if (data.config.quickPlan) repairFields(data.config.quickPlan, defaults?.quickPlan, validateQuickPlan(data.config.quickPlan).errors);
    // 月薪收入缺月工時（舊版或手改的存檔）：計算本來就以預設月工時代入，補上同一個值，不讓整份工作區被拒
    (Array.isArray(data.config.recurringCashFlows) ? data.config.recurringCashFlows : []).forEach((f) => {
      if (!f || f.type !== 'income' || (f.payBasis ?? 'monthly') !== 'monthly' || (finite(f.monthlyWorkHours) && f.monthlyWorkHours > 0)) return;
      f.monthlyWorkHours = PLANNING_RULES.defaultMonthlyWorkHours; repaired++;
    });
    // 固定儲蓄轉出、轉入同一帳戶（舊版下拉選單沒擋）：改成另一個帳戶並先停用，
    // 讓使用者確認轉出帳戶後再啟用；不猜測就讓錢開始搬，也不讓整份工作區被拒
    (Array.isArray(data.config.recurringCashFlows) ? data.config.recurringCashFlows : []).forEach((f) => {
      if (!f || f.type !== 'saving' || (typeof f.fromAccountId === 'string' && f.fromAccountId && f.fromAccountId !== f.accountId)) return;
      const other = accountIds.find(id => id !== f.accountId);
      if (!other) return;
      f.fromAccountId = other; f.active = false; f.repairNote = '轉出與轉入原本是同一個帳戶，已暫停；請確認轉出帳戶後再勾選啟用'; repaired++;
    });
    // 工時反推：壞欄位逐一換回預設（WAGE_REVERSE_SCENARIO 在 config.js），不讓整份工作區被拒
    const wage = data.wageReverseScenario;
    if (wage && typeof wage === 'object' && typeof WAGE_REVERSE_SCENARIO !== 'undefined') repairFields(wage, WAGE_REVERSE_SCENARIO, validateWage(wage).errors);
    // 未列管的設定欄位（保費費率、個人基準、分類、介面狀態）：型別或範圍不對就換回預設
    if (defaults) {
      const c = data.config;
      const reset = (key) => { c[key] = structuredClone(defaults[key]); repaired++; };
      const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
      if (c.ui !== undefined && !isObj(c.ui)) reset('ui');
      if (c.categories !== undefined && (!Array.isArray(c.categories) || c.categories.some(x => typeof x !== 'string' || !x.trim()))) reset('categories');
      if (c.insuranceRates !== undefined && !isObj(c.insuranceRates)) reset('insuranceRates');
      else if (c.insuranceRates) repairFields(c.insuranceRates, defaults.insuranceRates, Object.keys(defaults.insuranceRates)
        .filter(k => !(finite(c.insuranceRates[k]) && c.insuranceRates[k] >= 0 && c.insuranceRates[k] <= 1)).map(path => ({ path })));
      if (c.personalBaseline !== undefined && !isObj(c.personalBaseline)) reset('personalBaseline');
      else if (c.personalBaseline) {
        const b = c.personalBaseline;
        const bad = [];
        if (!integer(b.currentAge) || b.currentAge < 0 || b.currentAge > 120) bad.push('currentAge');
        if (b.birthYear !== undefined && (!integer(b.birthYear) || b.birthYear < 1900 || b.birthYear > MAX_YEAR)) bad.push('birthYear');
        if (!integer(b.monthlySavingsCapacityCents) || tooLarge(b.monthlySavingsCapacityCents)) bad.push('monthlySavingsCapacityCents');
        repairFields(b, defaults.personalBaseline, bad.map(path => ({ path })));
      }
    }
    const rates = data.config.inflationRates;
    if (rates && typeof rates === 'object') Object.keys(rates).forEach((key) => {
      if (validRate(rates[key])) return;
      if (defaults?.inflationRates && key in defaults.inflationRates) rates[key] = defaults.inflationRates[key]; else delete rates[key];
      repaired++;
    });
    return repaired;
  };

  // 舊資料轉成目前格式的唯一入口（2026-12-12 使用者：一切更新可溯及既往）。
  // 載入、匯入、畫面使用前都呼叫這一個；只補缺的欄位、把舊帳戶名稱換成 ID，不刪使用者資料。
  // 刻意不補的欄位：活存利率 ratePct／rateAbovePct（沒填＝沒資料，補 0 會被當成最低利率而建議搬走）。
  // 就地修改 data（{ config, ledger }），回傳補值與換算筆數（首頁設定每次重新整理，不計入）。
  const normalizeWorkspace = (data, defaults) => {
    let changed = 0;
    if (!data || typeof data !== 'object') return changed;
    const config = data.config && typeof data.config === 'object' && !Array.isArray(data.config) ? data.config : null;
    const entries = Array.isArray(data.ledger?.entries) ? data.ledger.entries.filter(e => e && typeof e === 'object') : [];
    if (config) {
      if (!Array.isArray(config.accountProfiles)) { config.accountProfiles = []; changed++; }
      const profiles = config.accountProfiles;
      const flows = (Array.isArray(config.recurringCashFlows) ? config.recurringCashFlows : []).filter(f => f && typeof f === 'object');
      const entryKeys = ['account', 'fromAccount', 'toAccount'], flowKeys = ['accountId', 'fromAccountId'];
      // 最早的存檔只有 config.accounts（名稱陣列）：沒有帳戶設定時全部轉成帳戶；
      // 已有帳戶設定時只轉帳目或固定項目還在用的名稱，否則那幾筆會因帳戶不存在讓整份工作區被拒
      const legacy = Array.isArray(config.accounts) ? config.accounts.filter(n => typeof n === 'string' && n) : [];
      const used = new Set([...entries.flatMap(e => entryKeys.map(k => e[k])), ...flows.flatMap(f => flowKeys.map(k => f[k]))]);
      const known = (key) => profiles.some(a => a && (a.id === key || a.name === key));
      const wanted = profiles.length ? legacy.filter(n => used.has(n)) : legacy;
      for (const name of wanted) {
        if (known(name)) continue;
        let id = `legacy-${legacy.indexOf(name) + 1}`;
        while (profiles.some(a => a?.id === id)) id += '-1';
        profiles.push({ id, name, nature: name === '現金' ? 'cash' : 'checking', initialBalanceCents: 0 }); changed++;
      }
      if ('accounts' in config) { delete config.accounts; changed++; }
      for (const a of profiles) {
        if (!a || typeof a !== 'object') continue;
        if (a.name === undefined && typeof a.id === 'string') { a.name = a.id; changed++; }
        if (a.nature === undefined) { a.nature = a.name === '現金' ? 'cash' : 'checking'; changed++; }
        if (a.initialBalanceCents === undefined) { a.initialBalanceCents = 0; changed++; }
      }
      // 帳目與固定項目一律存帳戶 ID；舊版存的是名稱（轉帳的轉出、轉入也是）
      const toId = (target, key) => {
        const v = target[key];
        if (typeof v !== 'string' || !v || profiles.some(a => a?.id === v)) return;
        const hit = profiles.find(a => a?.name === v);
        if (hit && typeof hit.id === 'string') { target[key] = hit.id; changed++; }
      };
      entries.forEach(e => entryKeys.forEach(k => toId(e, k)));
      flows.forEach(f => flowKeys.forEach(k => toId(f, k)));
      normalizeDashboard(config, defaults);
      // 堡壘規劃新增的設定（之後各 PR 讀取；預設值只在這裡定）：
      // savingMode：緩衝月額算法。舊存檔（已有帳目或固定項目）缺值時採新算法，並標記首次載入要顯示一次新舊差額（可一鍵切回 'legacy'）
      if (config.savingMode !== 'derived' && config.savingMode !== 'legacy') {
        const hasData = entries.length > 0 || flows.length > 0;
        config.savingMode = 'derived'; if (hasData) config.savingModeNoticePending = true; changed++;
      }
      if (typeof config.savingModeNoticePending !== 'boolean' && config.savingModeNoticePending !== undefined) { config.savingModeNoticePending = false; changed++; }
      // stressCases：使用者對 PLANNING_RULES.stressCases 的覆寫，空物件＝全用預設
      if (!config.stressCases || typeof config.stressCases !== 'object' || Array.isArray(config.stressCases)) { config.stressCases = {}; changed++; }
      // 固定支出的 debt 旗標：貸款情境產生的流水視為償債；其餘預設否（使用者可手動勾）
      for (const f of flows) {
        if (f.type !== 'expense' || typeof f.debt === 'boolean') continue;
        f.debt = typeof f.source === 'string' && f.source.startsWith('scenario:'); changed++;
      }
    }
    // 帳目：最早版本就有的欄位手改或匯入時缺了，補上與讀取時相同意義的值（數字不變）
    for (const e of entries) {
      if (e.currency === undefined) { e.currency = 'TWD'; changed++; }
      if (e.currency === 'TWD' && e.rateToTWD === undefined) { e.rateToTWD = 1; changed++; }
      if (e.status === undefined && e.type !== 'wishlist') { e.status = 'realized'; changed++; }
      if (e.note === undefined) { e.note = ''; changed++; }
    }
    return changed;
  };

  // 首頁各用途帳戶與卡片：帳戶被刪、舊存檔沒有的設定，補成目前規則下的值（原 app.js ensureDashboard）
  const normalizeDashboard = (config, defaults) => {
    const profiles = config.accountProfiles;
    const flows = Array.isArray(config.recurringCashFlows) ? config.recurringCashFlows : [];
    const first = profiles[0]?.id || null;
    const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
    if (!isObj(config.dashboard)) config.dashboard = {};
    const d = config.dashboard;
    for (const key of ['scenarioSelections', 'scenarioAccountMap', 'scenarioTargetMonths', 'targetInputModes']) if (!isObj(d[key])) d[key] = {};
    // 選進分配的成本目標要有自己的月份；沒有時會跟著健檢目標月份變，改健檢日期會悄悄改動分配（2026-10-22 紅隊）。
    // 補上目前實際使用的月份，數字不變、之後兩者分開
    for (const [id, on] of Object.entries(d.scenarioSelections)) if (on && !isValidMonth(d.scenarioTargetMonths[id]) && isValidMonth(config.quickPlan?.goalTargetMonth)) d.scenarioTargetMonths[id] = config.quickPlan.goalTargetMonth;
    const valid = (id) => profiles.some(a => a?.id === id);
    for (const { key, field, fallback } of ALLOCATION_PURPOSES) {
      if (valid(d[field])) continue;
      // 緩衝預備金沿用改版前的預設：有固定儲蓄就用它轉入的帳戶，否則跟緊急預備金同帳戶
      const fromFlow = key === 'saving' ? flows.find(f => f?.type === 'saving' && f.active !== false)?.accountId : null;
      d[field] = [fromFlow, fallback && d[fallback]].find(valid) || first;
    }
    // 生活費現金帳戶與第二個緊急預備金帳戶是選用的（空＝不使用）；刪掉的帳戶或跟主帳戶相同時改回不使用
    d.livingCashAccountId = valid(d.livingCashAccountId) && d.livingCashAccountId !== d.livingAccountId ? d.livingCashAccountId : '';
    d.emergencyExtraAccountId = valid(d.emergencyExtraAccountId) && d.emergencyExtraAccountId !== d.emergencyAccountId ? d.emergencyExtraAccountId : '';
    // 主帳戶的緊急預備金上限（分，0＝不設上限）：主帳戶放滿後每月轉入才改進第二個帳戶
    d.emergencyMainCapCents = integer(d.emergencyMainCapCents) && d.emergencyMainCapCents > 0 ? d.emergencyMainCapCents : 0;
    // 固定支出緩衝月數：整數、在 PLANNING_RULES 範圍內，否則用預設
    const fb = PLANNING_RULES.fixedBufferMonths;
    d.fixedBufferMonths = integer(d.fixedBufferMonths) && d.fixedBufferMonths >= fb.min && d.fixedBufferMonths <= fb.max ? d.fixedBufferMonths : fb.default;
    // 計入生活花費的帳戶（空＝自動判斷）；刪掉的帳戶移除
    d.livingSpendAccountIds = (Array.isArray(d.livingSpendAccountIds) ? d.livingSpendAccountIds : []).filter(valid);
    const builtIn = defaults?.dashboard?.summaryCards || [];
    if (!Array.isArray(d.summaryCards)) d.summaryCards = structuredClone(builtIn);
    d.summaryCards = d.summaryCards.filter(isObj).map((card, index) => ({
      id: String(card.id || `custom-${index}`), source: String(card.source || 'monthlyFlex'),
      label: String(card.label || '摘要'), visible: card.visible !== false, builtIn: card.builtIn === true
    }));
    // 改版後新增的內建卡補進舊存檔；內建卡不能刪只能隱藏，所以缺少就代表存檔早於該卡
    for (const card of builtIn) if (!d.summaryCards.some(c => c.id === card.id)) d.summaryCards.push(structuredClone(card));
  };

  const validateImported = (data, kind) => {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { valid: false, errors: [error('', 'INVALID_ROOT', 'JSON 根節點必須是物件')], warnings: [] };
    if (!integer(data.schemaVersion)) return { valid: false, errors: [error('schemaVersion', 'MISSING_VERSION', '資料缺少整數 schemaVersion')], warnings: [] };
    if (kind === 'ledger') return validateLedger(data);
    return { valid: true, errors: [], warnings: [] };
  };

  return { LIMITS, finite, isValidDate, isValidMonth, normalizeScenario, validateQuickPlan, validateLedger, validateScenario, validateScenarios, validateWage, validateRecurringFlows, validateWorkspace, repairWorkspace, normalizeWorkspace, validateImported };
})();