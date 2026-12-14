// app.js — 主應用邏輯（Tab 切換 + 帳本 + 成本試算）

const App = (() => {
  let config = structuredClone(DEFAULT_CONFIG);
  let ledger = structuredClone(DEFAULT_LEDGER);
  let scenarios = structuredClone(DEFAULT_SCENARIOS).map(Validation.normalizeScenario);
  let wageReverseScenario = structuredClone(WAGE_REVERSE_SCENARIO);
  let currentScenarioId = scenarios[0].scenarioId;
  let compareMode = false;
  let summaryCardSettingsOpen = false;
  let expandedDetailKeys = new Set();
  let lastRestoreErrors = [];
  const workspaceSnapshot = () => ({ config, ledger, scenarios, wageReverseScenario });
  // 存檔設定的唯一轉換路徑：還原工作區與單獨匯入設定 JSON 都走這裡
  const migrateConfig = (sourceConfig) => {
    const nextConfig = { ...structuredClone(DEFAULT_CONFIG), ...sourceConfig,
      ui: { ...structuredClone(DEFAULT_CONFIG.ui), ...(sourceConfig.ui || {}) },
      dashboard: { ...structuredClone(DEFAULT_CONFIG.dashboard), ...(sourceConfig.dashboard || {}),
        scenarioSelections: { ...structuredClone(DEFAULT_CONFIG.dashboard.scenarioSelections), ...(sourceConfig.dashboard?.scenarioSelections || {}) },
        scenarioAccountMap: { ...structuredClone(DEFAULT_CONFIG.dashboard.scenarioAccountMap), ...(sourceConfig.dashboard?.scenarioAccountMap || {}) },
        scenarioTargetMonths: { ...structuredClone(DEFAULT_CONFIG.dashboard.scenarioTargetMonths), ...(sourceConfig.dashboard?.scenarioTargetMonths || {}) }
      },
      quickPlan: { ...structuredClone(DEFAULT_CONFIG.quickPlan), ...(sourceConfig.quickPlan || {}) },
      personalBaseline: { ...structuredClone(DEFAULT_CONFIG.personalBaseline), ...(sourceConfig.personalBaseline || {}) },
      insuranceRates: { ...structuredClone(DEFAULT_CONFIG.insuranceRates), ...(sourceConfig.insuranceRates || {}) },
      inflationRates: { ...structuredClone(DEFAULT_CONFIG.inflationRates), ...(sourceConfig.inflationRates || {}) }
    };
    if (!Object.prototype.hasOwnProperty.call(sourceConfig.personalBaseline || {}, "birthYear")) nextConfig.personalBaseline.birthYear = new Date().getFullYear() - Math.max(0, Math.min(120, Math.trunc(nextConfig.personalBaseline.currentAge || 0)));
    // 2026-10 前的舊欄位：勞保 11.5% 是未含就業保險的佔位值、年通膨率改存 inflationRates（0.0191 是當時的預設，視為未覆寫）
    if (sourceConfig.insuranceRates?.laborInsuranceRate === 0.115) nextConfig.insuranceRates.laborInsuranceRate = DEFAULT_CONFIG.insuranceRates.laborInsuranceRate;
    delete nextConfig.insuranceRates.note;
    // 載入時補一次；之後所有讀取直接當陣列用
    if (!Array.isArray(nextConfig.recurringCashFlows)) nextConfig.recurringCashFlows = [];
    const legacyRate = sourceConfig.quickPlan?.inflationAnnualRate;
    if (sourceConfig.inflationRates?.TW === undefined && Number.isFinite(legacyRate) && legacyRate !== 0.0191) nextConfig.inflationRates.TW = legacyRate;
    delete nextConfig.quickPlan.inflationAnnualRate;
    // 2026-10-22 前沒有「不設定」：從沒改過的範例目標（自填 30 萬、2028-12）會在首頁變成使用者沒設過的目標與風險
    // 舊存檔沒有 goalScenarioId 時當時的預設是自填；自填金額改過的照舊保留
    const legacyGoal = sourceConfig.quickPlan || {};
    // goalNoneOption 標記存檔已有「不設定」選項，之後使用者自己選回範例值的自填目標不會再被改掉
    if (!legacyGoal.goalNoneOption && (legacyGoal.goalScenarioId ?? 'manual') === 'manual') {
      const untouched = (legacyGoal.goalAmountTodayCents ?? 30000000) === 30000000 && (legacyGoal.goalTargetMonth ?? '2028-12') === '2028-12' && (legacyGoal.goalDeadlineMode ?? 'month') === 'month';
      nextConfig.quickPlan.goalScenarioId = untouched ? 'none' : 'manual';
    }
    for (const key of ['inflationMultipliers', 'budgetLimitsCents']) delete nextConfig[key];
    return nextConfig;
  };
  const restoreWorkspace = (saved) => {
    if (!saved || typeof saved !== "object") return false;
    const nextConfig = migrateConfig(saved.config && typeof saved.config === "object" ? saved.config : {});
    // 複製後再轉格式：載入被拒時另存的備份要是原始存檔
    const nextLedger = saved.ledger && typeof saved.ledger === "object" ? structuredClone(saved.ledger) : saved.ledger;
    Validation.normalizeWorkspace({ config: nextConfig, ledger: nextLedger }, DEFAULT_CONFIG);
    lastRestoreErrors = nextLedger ? Validation.validateLedger(nextLedger).errors : [{ path: 'ledger', message: '缺少帳本' }];
    if (lastRestoreErrors.length) return false;
    const nextScenarios = (Array.isArray(saved.scenarios) ? saved.scenarios : structuredClone(DEFAULT_SCENARIOS)).map(Validation.normalizeScenario);
    // 舊版欄位：FIRE 的第二套薪資分配、寫死的自備款與無來源的參考值都已移除
    for (const s of nextScenarios) for (const key of ['allocationPercents', 'downPaymentCurrentCents', 'downPaymentRequiredCents', 'referenceNote']) delete s[key];
    // 舊版預設的養老金每月生活費 1,901 元沒有依據，改成第一次開啟時帶入目前每月支出
    for (const s of nextScenarios) if (s.scenarioId === 'eldercare_fund' && s.monthlyLivingCostCents === 190100) s.monthlyLivingCostCents = null;
    // 工時反推設定也要經過修復與驗證：舊檔或手改的壞欄位（例如換算鏈有 null）換回預設，不在畫面計算時丟錯
    const nextWage = saved.wageReverseScenario && typeof saved.wageReverseScenario === "object" && !Array.isArray(saved.wageReverseScenario)
      ? { ...structuredClone(WAGE_REVERSE_SCENARIO), ...saved.wageReverseScenario } : structuredClone(WAGE_REVERSE_SCENARIO);
    Validation.repairWorkspace({ config: nextConfig, scenarios: nextScenarios, wageReverseScenario: nextWage }, DEFAULT_CONFIG);
    // 情境內容錯誤不擋載入：編輯中本來就允許暫時不合法，畫面會顯示錯誤讓使用者修正
    const checkedWorkspace = Validation.validateWorkspace({ config: nextConfig, ledger: nextLedger, scenarios: nextScenarios, wageReverseScenario: nextWage }, { scenarioContentChecks: false });
    lastRestoreErrors = checkedWorkspace.errors;
    if (!checkedWorkspace.valid) return false;
    config = nextConfig;
    ledger = nextLedger;
    scenarios = nextScenarios;
    const trip = scenarios.find(s => s.scenarioId === "trip_budget");
    if (trip?.label?.startsWith("旅費預算試算（")) trip.label = "旅費預算試算";
    wageReverseScenario = nextWage;
    currentScenarioId = scenarios.some(s => s.scenarioId === config.ui?.currentScenarioId) ? config.ui.currentScenarioId : scenarios[0]?.scenarioId;
    return true;
  };
  const updateStorageStatus = ({ message, ok, lastSavedAt, bindingName, fileStale }) => {
    const box = document.querySelector('#storage-status');
    const text = document.querySelector('#storage-status-text');
    if (box) box.classList.toggle('failed', !ok);
    if (text) text.textContent = message;
    const indicator = document.querySelector('#save-indicator');
    const indicatorText = document.querySelector('#save-indicator-text');
    const locationButton = document.querySelector('#choose-storage-location');
    if (indicator) indicator.classList.toggle('failed', !ok || !!fileStale);
    // 綁定檔案沒寫成功時不顯示「已綁定」，直接顯示原因（檔案才是單一權威，不能讓人以為已同步）
    if (indicatorText) indicatorText.textContent = fileStale ? `綁定檔案 ${bindingName} 未更新，點一下頁面即可重新授權` : lastSavedAt
      ? `上次保存 ${new Date(lastSavedAt).toLocaleString('zh-Hant-TW')}${bindingName ? `・已綁定 ${bindingName}` : '・瀏覽器本機'}`
      : message;
    if (locationButton) locationButton.textContent = bindingName ? `更改保存位置・${bindingName}` : '選擇本機保存位置';
  };
  const createEntryId = () => globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID()
    : `e-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const syncCurrentAgeFromBirthYear = () => {
    const year = new Date().getFullYear();
    const baseline = config.personalBaseline || (config.personalBaseline = {});
    if (!Number.isInteger(baseline.birthYear) || baseline.birthYear < year - 120 || baseline.birthYear > year) {
      const legacyAge = Number.isFinite(baseline.currentAge) ? Math.max(0, Math.min(120, Math.trunc(baseline.currentAge))) : 22;
      baseline.birthYear = year - legacyAge;
    }
    baseline.currentAge = year - baseline.birthYear;
    config.quickPlan.currentAge = baseline.currentAge;
    return baseline.currentAge;
  };
  const birthYearField = () => {
    const year = new Date().getFullYear();
    const age = syncCurrentAgeFromBirthYear();
    return el('div', { class: 'field' }, [
      el('label', { text: '出生年份（西元）' }),
      el('input', { type: 'number', min: String(year - 120), max: String(year), step: '1', value: config.personalBaseline.birthYear, onchange: e => {
        config.personalBaseline.birthYear = Math.max(year - 120, Math.min(year, Math.trunc(Number(e.target.value))));
        syncCurrentAgeFromBirthYear(); IO.markDirty(); renderAll();
      } }),
      el('small', { class: 'notice', text: `系統推算目前約 ${age} 歲；因未輸入生日，可能相差 1 歲。` })
    ]);
  };
  // 內建帳戶性質＝一張表（代號、名稱、算不算可動用資金）；新增市面常見類型只改這裡，選單與可動用判斷自動帶到
  const BUILTIN_NATURES = [
    ['checking', '活存／收支', true], ['savings', '儲蓄', true], ['cash', '現金', true],
    ['foreign', '外幣帳戶', true], ['ewallet', '電子支付／儲值卡', true], ['earmarked', '專款', true],
    ['timeDeposit', '定存', false], ['investment', '投資（證券／基金）', false], ['insurance', '保險／儲蓄險', false],
    ['retirement', '退休金', false], ['property', '不動產', false], ['credit', '信用卡／貸款（負債）', false]
  ];
  const accountNatures = Object.fromEntries(BUILTIN_NATURES.map(([id, label]) => [id, label]));
  const BUILTIN_LIQUID_NATURES = BUILTIN_NATURES.filter(([, , liquid]) => liquid).map(([id]) => id);
  // 使用者自訂的帳戶性質（config.customAccountNatures），可設定是否算可動用資金
  const natureLabels = () => ({ ...accountNatures, ...Object.fromEntries((config.customAccountNatures || []).map(n => [n.id, n.label || '未命名性質'])) });
  const isLiquidNature = (nature) => BUILTIN_LIQUID_NATURES.includes(nature) || (config.customAccountNatures || []).some(n => n.id === nature && n.liquid !== false);
  // 帳戶可關閉「連動固定收支」：關閉後不出現在固定項目的帳戶選單，掛在它上面的固定項目不計入每月總額與帳本預測
  const accountLinked = (id) => (config.accountProfiles || []).find(a => a.id === id)?.linkRecurring !== false;
  const flowLinked = (f) => accountLinked(f.accountId) && (f.type !== 'saving' || accountLinked(f.fromAccountId));
  // 補上缺少的預設值，但保留同一個物件：畫面上的輸入框綁的是這個物件，若換成新物件，
  // 之後的修改會寫進沒人再讀的舊物件（2026-10-20：房貸、學貸欄位改了立刻跳回預設值）
  const fillDefaults = (target, defaults) => {
    const obj = target && typeof target === 'object' && !Array.isArray(target) ? target : {};
    for (const [k, v] of Object.entries(defaults)) if (obj[k] === undefined) obj[k] = v;
    return obj;
  };
  // 舊資料轉成目前格式只寫在 Validation.normalizeWorkspace；畫面使用前再跑一次（剛刪帳戶、剛匯入帳本時）
  const ensureCurrentShape = () => Validation.normalizeWorkspace({ config, ledger }, DEFAULT_CONFIG);
  const accountName = (idOrName) => config.accountProfiles.find(a => a.id === idOrName || a.name === idOrName)?.name || idOrName || '—';
  const ensureSavingsAccount = (fromAccountId) => {
    let target = config.accountProfiles.find(a => a.id !== fromAccountId && ['savings', 'earmarked', 'investment'].includes(a.nature)) || config.accountProfiles.find(a => a.id !== fromAccountId);
    if (!target) {
      target = { id: createEntryId(), name: '儲蓄帳戶', nature: 'savings', initialBalanceCents: 0 };
      config.accountProfiles.push(target);
    }
    return target.id;
  };
  const recurringKinds = { salary: '正職薪資', part_time: '兼職薪資', freelance: '接案收入', other_income: '其他收入', fixed_expense: '固定支出' };
  // 帳戶餘額的唯一算法：有帳戶核對紀錄的帳戶，以最近一次（今天以前）核對的餘額為準，再加上核對日之後的帳目；
  // 沒核對過的帳戶＝期初餘額＋全部帳目。核對當天的帳目視為已含在核對餘額裡。
  // 回傳的 snapshotDates[id] 給 balanceAtCycleStart 用（核對日前的本期變動要從計畫推回去）
  const latestSnapshotByAccount = (today = Money.ymd(new Date())) => {
    const out = {};
    for (const s of [...(ledger.snapshots || [])].filter(s => s.date <= today).sort((a, b) => a.date.localeCompare(b.date)))
      for (const [id, cents] of Object.entries(s.balances || {})) if (Number.isInteger(cents)) out[id] = { date: s.date, cents };
    return out;
  };
  const getAccountBalances = (includeProjected = false) => {
    ensureCurrentShape();
    const snap = latestSnapshotByAccount();
    const balances = Object.fromEntries(config.accountProfiles.map(a => [a.id, snap[a.id] ? snap[a.id].cents : (a.initialBalanceCents || 0)]));
    for (const entry of ledger.entries) {
      if (!includeProjected && entry.status === 'projected') continue;
      for (const [id, cents] of Money.entryDeltas(entry)) {
        if (!id || (snap[id] && entry.date <= snap[id].date)) continue;
        balances[id] = (balances[id] || 0) + cents;
      }
    }
    return balances;
  };
  // 情境的目標月份只有一個來源：首頁為該情境設定的月份，沒設定就用健檢的目標月份
  const scenarioTargetMonth = (scenario) => {
    const configured = config.dashboard?.scenarioTargetMonths?.[scenario.scenarioId];
    return Validation.isValidMonth(configured) ? configured : config.quickPlan.goalTargetMonth;
  };
  // 通膨換算的期間：養老金到退休年齡，其餘到目標月份
  const scenarioHorizonMonths = (scenario, now = new Date()) => Money.getScenarioType(scenario) === 'retirement_fund'
    ? Math.max(0, Math.round((scenario.retireAge - syncCurrentAgeFromBirthYear()) * 12))
    : Planning.monthsBetween(now, scenarioTargetMonth(scenario));
  const liquidAssetsCents = (balances = getAccountBalances()) => config.accountProfiles.filter(a => isLiquidNature(a.nature)).reduce((sum, a) => sum + Math.max(0, balances[a.id] || 0), 0);
  // 可由帳本與首頁推得的情境欄位在計算前帶入，各頁面看到的是同一組數字
  // FIRE 各欄位能否由帳本推得；linkScenario 與畫面共用，畫面才知道哪些欄位改成唯讀
  const fireLinkSources = (plan = monthlyPlan()) => ({
    salary: plan.hasRecurringIncome,
    expense: plan.expenses.derived,
    saved: ledger.entries.length > 0 || config.accountProfiles.some(a => a.initialBalanceCents)
  });
  const linkScenario = (scenario) => {
    const type = Money.getScenarioType(scenario);
    if (type === 'retirement_fund') {
      scenario.currentAge = syncCurrentAgeFromBirthYear();
      if (!Number.isFinite(scenario.monthlyLivingCostCents)) scenario.monthlyLivingCostCents = Math.max(0, monthlyPlan().spendingCents);
    }
    if (type !== 'fire') return scenario;
    scenario.startAge = syncCurrentAgeFromBirthYear();
    // 手動模式：緊急預備金回到「目前月支出 × 月數」，其他目標用自填金額（舊存檔沒有時沿用買房＋留學欄位）
    // 月數預設跟著首頁「緊急預備金目標月數」（followHome）；使用者手動改過就不再跟
    if (scenario.followHome !== false && Number.isFinite(config.quickPlan?.emergencyTargetMonths)) scenario.emergencyFundMonths = config.quickPlan.emergencyTargetMonths;
    if (scenario.linkLedger === false) { delete scenario.emergencyFundCents; return scenario; }
    const plan = monthlyPlan();
    const src = fireLinkSources(plan);
    if (src.salary) { scenario.currentMonthlySalaryCents = plan.incomeCents; scenario.salaryType = 'net'; }
    if (src.expense) scenario.currentMonthlyExpenseCents = plan.spendingCents;
    if (src.saved) scenario.totalSavedCents = liquidAssetsCents();
    scenario.otherGoalsCents = scenarios.filter(s => s !== scenario && config.dashboard.scenarioSelections[s.scenarioId] && Money.getScenarioType(s) !== 'fire')
      .reduce((sum, s) => sum + Math.max(0, scenarioSummary(s).targetCents || 0), 0);
    scenario.emergencyFundCents = emergencyPlan().targetCents;
    return scenario;
  };
  const calcScenario = (scenario) => Money.calcScenario(linkScenario(scenario), config, { horizonMonths: scenarioHorizonMonths(scenario) });
  const inflationSourceNote = (key) => {
    const ref = REFERENCE_DATA.inflation[key];
    if (!ref) return null;
    const rate = Money.inflationRateOf(config, key);
    const basis = rate === ref.annualRate ? `：${ref.label}（${ref.source}，${ref.observedThrough}）` : '（已手動覆寫）';
    return el('p', { class: 'notice' }, [document.createTextNode(`${key} 年通膨率 ${(rate * 100).toFixed(2)}%${basis} `), el('a', { href: ref.sourceUrl, target: '_blank', rel: 'noopener', text: '官方來源' })]);
  };
  const scenarioSummary = (scenario) => {
    try {
      linkScenario(scenario);
      // 不合法的情境（可保存、待修正）不能把錯誤金額帶進首頁分配與健檢目標
      const issues = Validation.validateScenario(scenario).errors;
      if (issues.length) throw new RangeError(issues.map(e => e.message).join('；'));
      const result = calcScenario(scenario);
      return Money.toScenarioSummary(scenario, result);
    } catch (err) {
      return { type: Money.getScenarioType(scenario), totalCents: null, targetCents: null, rawGapCents: null, gapCents: null, surplusCents: null, status: 'invalid', error: err.message, detail: null };
    }
  };
  const scenarioTargetCents = (scenario) => scenarioSummary(scenario).targetCents;

  const ensureStudentLoanRepayment = (scenario) => {
    scenario.repayment = fillDefaults(scenario.repayment, STUDENT_LOAN_REPAYMENT_DEFAULTS);
    // The default list is frozen and shared; each save gets its own copy before anything is added.
    if (!Array.isArray(scenario.repayment.billedLoans) || Object.isFrozen(scenario.repayment.billedLoans)) scenario.repayment.billedLoans = [...(scenario.repayment.billedLoans || [])];
    ensureCurrentShape();
    if (!config.accountProfiles.some(a => a.id === scenario.repayment.accountId)) scenario.repayment.accountId = config.dashboard.fixedExpenseAccountId || config.accountProfiles[0]?.id || '';
    // Each restored semester now follows a leave gap, so graduation moves half a year later per gap.
    scenario.repayment.graduationAge += REFERENCE_DATA.twStudentLoan.semesterYears * Money.migrateLeaveMarks(scenario.periods);
    return scenario.repayment;
  };
  const leaveGap = Money.leaveGap;
  const loanAgeText = (age) => {
    if (!Number.isFinite(age)) return '—';
    const months = Math.round(age * 12);
    return `${Math.floor(months / 12)} 歲${months % 12 ? ` ${months % 12} 個月` : ''}`;
  };
  const studentLoanPlan = (scenario) => {
    const repayment = ensureStudentLoanRepayment(scenario);
    const result = calcScenario(scenario);
    // Leave settings live on scenario.periods; calcScenario supplies each semester's total.
    const all = scenario.periods.map((p, i) => ({ ...p, total: result.periods[i]?.total || 0 }));
    const plan = Money.calcStudentLoanPlan(Money.unbilledPeriods(all, repayment.billedLoans), repayment, config.personalBaseline.currentAge,
      repayment.principalMode === 'manual' ? { manualPrincipalCents: repayment.manualPrincipalCents } : {});
    const today = Money.ymd(new Date());
    // Index-aligned with repayment.billedLoans; null while a bill's first due date is still blank.
    const billed = repayment.billedLoans.map(l => Money.calcBilledStudentLoan(l, today));
    const billedDueCents = billed.reduce((s, b) => s + (b && b.status === 'repaying' && b.next ? b.next.paymentCents : 0), 0);
    // What leaves the account this month: billed installments plus the estimate once it is in repayment.
    const dueNowCents = billedDueCents + (plan.status === 'repaying' ? plan.monthlyPaymentCents : 0);
    return { ...plan, billed, billedDueCents, dueNowCents };
  };
  const syncStudentLoanFixedExpense = () => {
    const scenario = scenarios.find(s => s.scenarioId === 'student_loan');
    if (!scenario) return null;
    const repayment = ensureStudentLoanRepayment(scenario);
    const plan = studentLoanPlan(scenario);
    let flow = config.recurringCashFlows.find(f => f.id === 'system-student-loan-repayment');
    if (!flow && repayment.includeAsFixedExpense) {
      flow = { id: 'system-student-loan-repayment', name: '學貸每月攤還', type: 'expense', kind: 'fixed_expense', essential: true, source: 'scenario:student_loan' };
      config.recurringCashFlows.push(flow);
    }
    if (flow) Object.assign(flow, {
      amountCents: plan.dueNowCents || plan.monthlyPaymentCents, dayOfMonth: Math.min(31, Math.max(1, Math.trunc(repayment.paymentDay || 5))),
      accountId: repayment.accountId, active: !!repayment.includeAsFixedExpense && plan.dueNowCents > 0,
      systemManaged: 'student_loan', source: 'scenario:student_loan', scheduledStartAge: plan.repaymentStartAge, scheduledEndAge: plan.repaymentEndAge
    });
    return { repayment, plan, flow };
  };
  const ensureMortgageSettings = (scenario) => {
    scenario.mortgage = fillDefaults(scenario.mortgage, MORTGAGE_DEFAULTS);
    ensureCurrentShape();
    if (!config.accountProfiles.some(a => a.id === scenario.mortgage.accountId)) scenario.mortgage.accountId = config.dashboard.fixedExpenseAccountId || config.accountProfiles[0]?.id || '';
    return scenario.mortgage;
  };
  const mortgagePrincipal = (scenario, settings = ensureMortgageSettings(scenario)) => settings.principalMode === 'manual' ? settings.manualPrincipalCents : scenario.loanAmountCents;
  const mortgagePlan = (scenario) => Money.calcMortgageRepayment(mortgagePrincipal(scenario), ensureMortgageSettings(scenario), config.personalBaseline.currentAge);
  // 升息情境多出的月付（只在房貸已列為固定支出且在還款中時才有）：給堡壘的壓力負債比用，與房貸頁的升息試算同一個來源
  const mortgageShockExtras = (flows) => {
    const scenario = scenarios.find(s => s.scenarioId === 'buy_house');
    if (!scenario || !flows.some(f => f.id === 'system-mortgage-repayment' && f.active !== false)) return [];
    const settings = ensureMortgageSettings(scenario), principal = mortgagePrincipal(scenario, settings), base = mortgagePlan(scenario).currentPaymentCents;
    return PLANNING_RULES.stressCases.loanRateShocks.map(shock => Math.max(0, Money.calcMortgageRepayment(principal, { ...settings, annualRate: settings.annualRate + shock }, config.personalBaseline.currentAge).currentPaymentCents - base));
  };
  const syncMortgageFixedExpense = () => {
    const scenario = scenarios.find(s => s.scenarioId === 'buy_house');
    if (!scenario) return null;
    const settings = ensureMortgageSettings(scenario);
    const plan = mortgagePlan(scenario);
    let flow = config.recurringCashFlows.find(f => f.id === 'system-mortgage-repayment');
    if (!flow && settings.includeAsFixedExpense) {
      flow = { id: 'system-mortgage-repayment', name: '房貸每月攤還', type: 'expense', kind: 'fixed_expense', essential: true, source: 'scenario:mortgage' };
      config.recurringCashFlows.push(flow);
    }
    if (flow) Object.assign(flow, {
      amountCents: plan.currentPaymentCents, dayOfMonth: Math.min(31, Math.max(1, Math.trunc(settings.paymentDay || 5))),
      accountId: settings.accountId, active: !!settings.includeAsFixedExpense && ['grace', 'repaying'].includes(plan.status),
      systemManaged: 'mortgage', source: 'scenario:mortgage', scheduledStartAge: plan.repaymentStartAge, scheduledEndAge: plan.repaymentEndAge
    });
    return { settings, plan, flow };
  };
  // 首頁的必要／其他支出：有固定支出項目時，必要支出直接用標為必要的固定支出每月推估，
  // 其他支出＝非必要固定支出＋自填的「固定支出以外的生活開銷」；沒有固定支出時沿用自填的兩個數字
  // emergencyBaseCents＝緊急預備金的每月基數：未扣補助的必要固定支出＋生活費（沒有固定支出時用自填的必要支出）
  const plannedExpenses = (recurring = recurringSummary()) => {
    const q = config.quickPlan;
    const derived = recurring.items.some(f => f.type === 'expense');
    if (!derived) return { derived, essentialCents: q.monthlyEssentialExpenseCents, otherCents: q.monthlyOtherExpenseCents, livingCents: q.monthlyEssentialExpenseCents + q.monthlyOtherExpenseCents, emergencyBaseCents: q.monthlyEssentialExpenseCents };
    return { derived, essentialCents: recurring.essentialExpenseCents, otherCents: recurring.otherExpenseCents + q.monthlyOtherExpenseCents, livingCents: q.monthlyOtherExpenseCents, emergencyBaseCents: recurring.essentialExpenseGrossCents + q.monthlyOtherExpenseCents };
  };
  // 每月收支的唯一來源：收入、固定支出、生活開銷與每月可存（收入－固定支出－生活開銷）
  const monthlyPlan = (recurring = recurringSummary()) => {
    const expenses = plannedExpenses(recurring);
    const hasRecurringIncome = recurring.items.some(f => f.type === 'income');
    const incomeCents = hasRecurringIncome ? recurring.incomeCents : config.quickPlan.monthlyNetIncomeCents;
    const fixedExpenseCents = recurring.essentialExpenseCents + recurring.otherExpenseCents;
    const spendingCents = fixedExpenseCents + expenses.livingCents;
    const savingsCapacityCents = recurring.items.length ? incomeCents - spendingCents : config.personalBaseline.monthlySavingsCapacityCents;
    return { recurring, expenses, hasRecurringIncome, incomeCents, fixedExpenseCents, spendingCents, savingsCapacityCents };
  };
  const emergencyPlan = (plan = monthlyPlan(), balanceCents = emergencyAvailableCents(plan)) => Planning.emergencyFund({
    baseMonthlyCents: plan.expenses.emergencyBaseCents,
    months: config.quickPlan.emergencyTargetMonths,
    balanceCents
  });
  // 本期＝主要收入（金額最大的固定收入）發薪日到下次發薪前
  const currentPayCycle = (now = new Date(), recurring = recurringSummary()) => {
    const mainIncome = recurring.items.filter(f => f.type === 'income').sort((a, b) => (b.netCents || 0) - (a.netCents || 0))[0];
    return { mainIncome, cycle: Planning.payCycle(now, mainIncome?.dayOfMonth || 1) };
  };
  // 帳戶在本期開始時（發薪入帳前）的餘額：把本期已入帳的轉帳推回去；固定支出帳戶另把本期的收入與固定支出也推回去（withFlows）。
  // 每月建議提撥要用它算，不然本期轉入越多、建議額跟著變小，狀態會自己驗證自己（2026-10-22 紅隊 #8）。
  // 核對日落在本期時，核對餘額已含核對日前的本期變動：依固定項目排程（Money.flowEvents）推回去
  const balanceAtCycleStart = (accountId, cycle, balances = getAccountBalances(), { withFlows = false, items = [] } = {}) => {
    let cents = balances[accountId] || 0;
    const snap = latestSnapshotByAccount(cycle.today)[accountId];
    for (const e of ledger.entries) {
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
  // 首頁勾選的成本目標（期限、總額、搭配帳戶）；已存金額另由 Planning.poolGoalSavings 分配
  const selectedGoals = (now = new Date()) => scenarios.filter(s => config.dashboard.scenarioSelections[s.scenarioId]).map(s => {
    const accountId = config.dashboard.scenarioAccountMap[s.scenarioId] || config.accountProfiles[0]?.id;
    const targetMonth = scenarioTargetMonth(s);
    const months = Math.max(1, Planning.monthsBetween(now, targetMonth));
    const summary = scenarioSummary(s);
    // 目標月份已過不能照算（會變成本月要一次存完），排除並請使用者改月份
    const overdue = targetMonth < Money.ym(now);
    const invalid = summary.status === 'invalid' || overdue;
    return { key: s.scenarioId, label: s.label, accountId, targetMonth, months, targetCents: invalid ? 0 : summary.targetCents, invalid, overdue, error: overdue ? '目標月份已過' : (summary.error || null) };
  });
  // 帳戶用途：支出（生活費、固定支出、薪資入帳）與儲蓄（緊急預備金、緩衝預備金、成本目標）
  const accountRoles = (recurring = recurringSummary()) => {
    const d = config.dashboard;
    return {
      spendIds: [d.livingAccountId, d.livingCashAccountId, d.fixedExpenseAccountId, ...recurring.items.filter(f => f.type === 'income').map(f => f.accountId)],
      savingIds: [d.emergencyAccountId, d.emergencyExtraAccountId, d.savingAccountId, ...Object.keys(d.scenarioSelections).filter(id => d.scenarioSelections[id]).map(id => d.scenarioAccountMap[id])]
    };
  };
  // 計入生活花費的帳戶，規則在 Planning.livingSpendAccounts；使用者勾選存在 dashboard.livingSpendAccountIds
  // 生活費現金帳戶的支出一定算生活花費（錢就是生活費提領出來的），自選時也加進去
  const livingSpendAccountIds = (recurring = recurringSummary()) => {
    const result = Planning.livingSpendAccounts({
      accounts: config.accountProfiles.map(a => ({ id: a.id, nature: a.nature, liquid: isLiquidNature(a.nature) })),
      chosenIds: config.dashboard.livingSpendAccountIds || [], ...accountRoles(recurring)
    });
    if (config.dashboard.livingCashAccountId) result.ids.add(config.dashboard.livingCashAccountId);
    return result;
  };
  // 存花習慣裡的「儲蓄帳戶」：只搭配儲蓄用途的帳戶，加上投資等不算可動用、也不是信用卡的帳戶；
  // 同時是支出帳戶的不算（單一帳戶包辦一切時，分不出哪些錢是存款）
  const savingsAccountIds = (recurring = recurringSummary()) => {
    const { spendIds, savingIds } = accountRoles(recurring);
    return config.accountProfiles.filter(a => !spendIds.includes(a.id) && (savingIds.includes(a.id) || (!isLiquidNature(a.nature) && a.nature !== 'credit'))).map(a => a.id);
  };
  // 本期帳務事實的唯一來源：分配狀態、轉帳指示、緊急預備金與目標的可用餘額都讀這裡。
  // 本期＝主要收入（金額最大的固定收入）發薪日到下次發薪前；只看已入帳（非預測）的帳目與實際餘額
  const cycleFacts = (now = new Date(), recurring = recurringSummary()) => {
    const { mainIncome, cycle } = currentPayCycle(now, recurring);
    const balances = getAccountBalances();
    const twd = (e) => Math.abs(Money.entryTWDCents(e) ?? 0);
    const inCycle = (e) => e.status !== 'projected' && e.date >= cycle.start && e.date <= cycle.today;
    // 本期（發薪日到下次發薪前）每個固定支出的應扣金額，算法與帳本預測帳目相同
    const dueEvents = Money.flowEvents(recurring.items, cycle.start, cycle.end).filter(ev => ev.type === 'expense');
    const dueIds = new Set(dueEvents.map(ev => ev.id));
    const dueTotalCents = dueEvents.reduce((s, ev) => s + ev.cents, 0);
    const entryById = new Map(ledger.entries.map(e => [e.id, e]));
    const paidCents = dueEvents.reduce((s, ev) => s + (entryById.get(ev.id)?.status === 'realized' ? twd(entryById.get(ev.id)) : 0), 0);
    // 預測帳目只在扣款日當天或之後產生，仍是預測代表已過扣款日但還沒確認
    const unconfirmedCents = ledger.entries.filter(e => dueIds.has(e.id) && e.status === 'projected').reduce((s, e) => s + twd(e), 0);
    // 各扣款帳戶本期還沒扣的固定支出（依每個固定項目自己的扣款帳戶，不是首頁的搭配帳戶）
    const dueRemainingByAccount = {};
    const dueByAccount = {};
    for (const ev of dueEvents) {
      dueByAccount[ev.accountId] = (dueByAccount[ev.accountId] || 0) + ev.cents;
      if (entryById.get(ev.id)?.status !== 'realized') dueRemainingByAccount[ev.accountId] = (dueRemainingByAccount[ev.accountId] || 0) + ev.cents;
    }
    // 本期結束時各扣款帳戶應已預存的錢（非月繳的每月預存＋緩衝，Planning.fixedReserve）
    const reserve = Planning.fixedReserve({ items: recurring.items, fromYmd: cycle.next, payday: cycle.payday, bufferMonths: config.dashboard.fixedBufferMonths });
    const cycleIdx = Planning.cycleIndexOf(cycle.start, cycle.payday);
    const fixedIds = [...new Set([...Object.keys(dueByAccount), ...Object.keys(reserve)])];
    // 現在應有＝本期還沒扣的＋本期結束時應留；本期開始時應有＝本期全部要扣的＋本期結束時應留
    // fixedEarlyByAccount：本期建議多存（不強制）＝及早存的平均份額（Planning.fixedReserve.earlyAt）超過必要不足額的部分
    const fixedNeedByAccount = {}, fixedStartLackByAccount = {}, fixedEarlyByAccount = {};
    for (const id of fixedIds) {
      const after = reserve[id] ? reserve[id].heldAt(cycleIdx) : 0;
      const start = balanceAtCycleStart(id, cycle, balances, { withFlows: true, items: recurring.items });
      fixedNeedByAccount[id] = (dueRemainingByAccount[id] || 0) + after;
      fixedStartLackByAccount[id] = Math.max(0, (dueByAccount[id] || 0) + after - start);
      const early = reserve[id] ? reserve[id].earlyAt(cycleIdx, start - (dueByAccount[id] || 0)) : 0;
      if (early > fixedStartLackByAccount[id]) fixedEarlyByAccount[id] = early - fixedStartLackByAccount[id];
    }
    const spendAccounts = livingSpendAccountIds(recurring);
    const livingSpentCents = Planning.livingSpendCents(ledger.entries.filter(inCycle), spendAccounts.ids, cycle.start, cycle.next, recurring.items);
    // 每個帳戶本期已入帳的淨轉入，與固定儲蓄的預測轉入（本期內、帳本尚未確認）
    // 每個帳戶都要有一筆：本期沒有轉帳的帳戶也要帶實際餘額，不然會被當成 0 而叫人補錢
    const transferFacts = Object.fromEntries(Object.keys(balances).map(id => [id, { balanceCents: balances[id], movedInCents: 0, projectedInCents: 0 }]));
    const at = (id) => (transferFacts[id] ||= { balanceCents: 0, movedInCents: 0, projectedInCents: 0 });
    for (const e of ledger.entries) {
      if (e.type !== 'transfer') continue;
      if (inCycle(e)) { at(e.toAccount).movedInCents += twd(e); at(e.fromAccount).movedInCents -= twd(e); }
      else if (e.status === 'projected' && e.recurringFlowId && e.date >= cycle.start && e.date < cycle.next) at(e.toAccount).projectedInCents += twd(e);
    }
    const incomeAccountIds = [...new Set([mainIncome?.accountId, ...recurring.items.filter(f => f.type === 'income').map(f => f.accountId)].filter(Boolean))];
    const noData = !ledger.entries.some(e => e.status !== 'projected' && e.type !== 'wishlist') && !Object.values(balances).some(Boolean);
    // 本期還沒扣的租屋繳款（含繳租日），首頁轉帳說明用
    const rentDue = dueEvents.filter(ev => ev.item.housingCalc && entryById.get(ev.id)?.status !== 'realized').map(ev => ({ accountId: ev.accountId, name: ev.item.name || '租屋', date: ev.date, cents: ev.cents }));
    return { mainIncome, cycle, balances, rentDue, dueTotalCents, paidCents, unconfirmedCents, dueRemainingCents: Math.max(0, dueTotalCents - paidCents), fixedNeedByAccount, fixedStartLackByAccount, fixedEarlyByAccount, spendAccounts, livingSpentCents, transferFacts, incomeAccountIds, noData };
  };
  // 各扣款帳戶「扣款前一天至少」的唯一入口（首頁最低餘額表、帳戶核對頁欄位都讀這裡）：日期與發薪日取當下，不寫死
  const fixedFloorsNow = (recurring = recurringSummary()) => {
    const { cycle } = currentPayCycle(new Date(), recurring);
    return Planning.accountFloors({ items: recurring.items, todayYmd: cycle.today, payday: cycle.payday, bufferMonths: config.dashboard.fixedBufferMonths });
  };
  // 帳戶核對各期推算的唯一入口：生活花費只算「計入生活花費的帳戶」（投資、緊急預備金的市價與利息不混進生活費）
  const reconcilePeriods = (recurring = recurringSummary()) => Snapshots.periods(ledger.snapshots, recurring.items, ledger.entries, livingSpendAccountIds(recurring).ids);
  // 核對推算出的帳戶互轉預設直接記進帳本（過往核對一併補；規則在 Snapshots.syncInferred）。
  // 核對、帳目、固定項目任何一個改動後都要呼叫；沒變動不寫入。回傳是否有變
  const syncInferredTransfers = () => {
    if (!ledger.snapshots?.length && !ledger.entries.some(e => e.inferredFromSnapshot)) return false;
    const recurring = recurringSummary();
    const r = Snapshots.syncInferred({ snapshots: ledger.snapshots || [], flows: recurring.items, entries: ledger.entries, scopeIds: livingSpendAccountIds(recurring).ids, dismissed: ledger.dismissedInferred || [] });
    if (r.changed) { ledger.entries = r.entries; IO.markDirty(); }
    return r.changed;
  };
  // 實際生活費的唯一來源（首頁、預算頁都讀這裡）：帳戶核對之間的殘差按天數分攤（Snapshots.livingActual），
  // 不用逐筆明細加總（只記特別花費的人，明細加總不是生活費）。核對不足時 source 為 null，不建議預算
  // 「付得起」的收入：有實收就用實收（savingsBasis.incomeCents＝最近幾期實收的保守值），否則才用計畫收入；兩者都 0 代表沒記，回 null
  const livingIncomeCents = (health) => { const c = health.savingsBasis?.incomeCents ?? health.incomeCents; return c > 0 ? c : null; };
  const livingEstimate = (recurring, spendIds, payday, health = null) => {
    const now = new Date();
    // 近 93 天同一筆固定收支記了兩次（排程帳目已確認＋另外手記）：帳戶餘額會少算，首頁提醒刪掉一筆
    const duplicates = Planning.fixedEntryMatch({ entries: ledger.entries, items: recurring.items, from: Money.ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 93)), to: Money.ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)) }).duplicates;
    // entries 讓推算扣掉浮動收支（接案入帳不會把花費算少、大筆偶發支出不會把花費算多）
    const periodList = reconcilePeriods(recurring);
    const actual = Snapshots.livingActual(periodList, { payday, today: now });
    const roundUp = (cents) => Math.ceil(cents / 10000) * 10000;
    const md = (ymd) => ymd.slice(5).replace('-', '/');
    // 提示文字不顯示資料品質細節（近幾天、未納入、疑似未記收入）：存花習慣即時更新就好（使用者 2026-11-17）
    // 核對不足＝不能建議把預算改成 0
    if (!actual.ready) return { source: null, actual, monthlyCents: null, suggestedCents: null, text: null, hint: `還不能估實際生活費，再核對一次更準`, duplicates, guide: null, guideLines: [] };
    const monthlyCents = actual.per30Cents;
    const plain = { source: 'snapshot', actual, monthlyCents, suggestedCents: roundUp(monthlyCents), text: `實際生活費每 30 天約 ${Money.formatTWD(monthlyCents)}`, hint: null, duplicates, guide: null, guideLines: [] };
    if (!health) return plain;
    // 建議值＝歷史常態（極端期壓到邊界）與付得起的上限取小；依據與判斷全在 Planning.livingGuide
    const guide = Planning.livingGuide({ periods: periodList.slice(0, 12).map(p => ({ days: p.days, livingCents: p.total.livingCents })), incomeCents: livingIncomeCents(health), fixedExpenseCents: health.fixedExpenseCents, savingCents: health.recommendedSavingCents, refGroup: config.ui.refGroup });
    if (!guide.ready) return plain;
    const fmt = Money.formatTWD;
    const lines = [];
    if (guide.clipped) lines.push(`有 ${guide.clipped} 期特別高或低，已壓到常態範圍再平均`);
    if (guide.verdict === 'cut') lines.push(`收入扣固定支出與儲蓄後只剩 ${fmt(guide.affordableCents)}，生活費要比常態少 ${fmt(guide.cutCents)}`);
    else if (guide.verdict === 'unaffordable') lines.push('收入扣固定支出與建議儲蓄已不夠生活費，先調儲蓄目標或固定支出');
    else if (guide.verdict === 'lowCheck') lines.push('比台灣人均低很多，可能漏記，先核對');
    const down = (cents) => Math.floor(cents / 10000) * 10000;
    const suggestedCents = guide.recommendedCents === null ? null : (guide.verdict === 'cut' ? down(guide.recommendedCents) : roundUp(guide.recommendedCents));
    return { ...plain, monthlyCents: guide.typicalPer30Cents, suggestedCents, text: `生活費常態每 30 天約 ${fmt(guide.typicalPer30Cents)}`, guide, guideLines: lines };
  };
  // 本期還要付的支出依帳戶（Planning.spendingNeedByAccount）；livingBudgetCents 沒給時用生活費預算
  const spendNeedNow = (plan, facts, livingBudgetCents = plan.expenses.livingCents) => Planning.spendingNeedByAccount({
    livingAccountId: config.dashboard.livingAccountId,
    fixedNeedByAccount: facts.fixedNeedByAccount, livingBudgetCents, livingSpentCents: facts.livingSpentCents,
    livingCashAccountId: config.dashboard.livingCashAccountId, livingCashBalanceCents: facts.balances[config.dashboard.livingCashAccountId] || 0
  });
  // 緊急預備金帳戶：主帳戶＋選用的第二個帳戶（兩者餘額合計當預備金，每月轉入只進主帳戶）
  const emergencyAccountIds = () => [...new Set([config.dashboard.emergencyAccountId, config.dashboard.emergencyExtraAccountId].filter(Boolean))];
  // 緊急預備金的可用餘額：同帳戶先留本期還要付的支出；首頁、健檢與 FIRE 都經 emergencyPlan 讀這裡
  const emergencyAvailableCents = (plan = monthlyPlan(), facts = cycleFacts(new Date(), plan.recurring)) => {
    const need = spendNeedNow(plan, facts);
    return emergencyAccountIds().reduce((sum, id) => sum + (facts.balances[id] || 0) - (need[id] || 0), 0);
  };
  // 分配表各列的「狀態」與本期轉帳指示；數字都取自 currentMonthSavingsHealth 算好的 cycleFacts
  // 本期最後一天（下次發薪日前一天），MM/DD
  const cycleLastDay = (next) => {
    const d = new Date(`${next}T00:00:00`);
    d.setDate(d.getDate() - 1);
    return Money.ymd(d).slice(5).replace('-', '/');
  };
  // 轉入後展望一行（首頁「本期轉帳」與分配表狀態共用 Planning.transferOutlook）：目標缺口、目標金額、期限依用途取自同一份分配結果
  //   緊急預備金＝health.emergency；成本目標＝分配列自帶（gapCents／targetCents／months）；緩衝預備金沒有目標金額
  const transferOutlookText = (health, row, inflowCents) => {
    const isEmergency = row.key === 'emergency';
    const hasTarget = isEmergency || Number.isFinite(row.gapCents);
    return Planning.transferOutlook({
      label: row.label, inflowCents, monthlyCents: row.allocatedCents,
      gapCents: !hasTarget ? null : (isEmergency ? health.emergencyGapCents : row.gapCents),
      targetCents: isEmergency ? health.emergency.targetCents : row.targetCents,
      deadlineMonths: isEmergency ? 0 : row.months
    });
  };
  const allocationStatuses = (health) => {
    const f = health.facts;
    const d = config.dashboard;
    const rows = health.allocation.rows;
    const transfers = Planning.transferPlan({ rows, stayAccountIds: f.incomeAccountIds, accounts: f.transferFacts, spendingNeed: spendNeedNow(health.plan, f, rows.find(r => r.key === 'living')?.allocatedCents) });
    const incomeAccounts = new Set(f.incomeAccountIds);
    const statuses = {};
    for (const row of rows) {
      const base = { accountName: accountName(row.accountId), balanceCents: f.balances[row.accountId] || 0, noData: f.noData };
      let facts = base;
      if (row.key === 'fixed') {
        // 各扣款帳戶（含預存與緩衝）的缺額，跟轉帳指示同一份 fixedNeedByAccount
        const lacking = Object.entries(f.fixedNeedByAccount).map(([id, need]) => [id, Math.max(0, need - Math.max(0, f.balances[id] || 0))]).filter(([, lack]) => lack > 0);
        facts = { ...base, dueTotalCents: f.dueTotalCents, paidCents: f.paidCents, unconfirmedCents: f.unconfirmedCents,
          lackCents: lacking.reduce((s, [, lack]) => s + lack, 0), accountName: lacking.length ? lacking.map(([id]) => accountName(id)).join('、') : base.accountName };
      }
      // 同帳戶也付固定支出時，餘額先留給還沒扣的固定支出（分配順序），兩列缺額加總才等於轉帳指示
      // 生活費現金是從生活費帳戶領出來的，餘額合計；要轉錢時仍轉到生活費帳戶
      else if (row.key === 'living') {
        const cashId = d.livingCashAccountId;
        facts = { ...base, accountName: cashId ? `${base.accountName}（含${accountName(cashId)}）` : base.accountName,
          balanceCents: base.balanceCents - (f.fixedNeedByAccount[row.accountId] || 0) + (cashId ? f.balances[cashId] || 0 : 0),
          spentCents: f.livingSpentCents, spareCents: health.allocation.unallocatedCents };
      }
      else facts = { ...base, ...(transfers.rowFacts[row.key] || {}), sharedWithIncome: incomeAccounts.has(row.accountId), outlookOf: (inflowCents) => transferOutlookText(health, row, inflowCents) };
      statuses[row.key] = Planning.allocationStatus(row, f.cycle, facts);
    }
    const mainIncome = f.mainIncome;
    return { cycle: f.cycle, payday: mainIncome ? { name: mainIncome.name || recurringKinds[mainIncome.kind], day: f.cycle.payday } : null, statuses, transfers };
  };
  // 每月計畫的唯一算法：摘要卡、建議分配表都讀這裡的結果
  const currentMonthSavingsHealth = (now = new Date()) => {
    ensureCurrentShape();
    const plan = monthlyPlan();
    const { recurring, expenses, hasRecurringIncome } = plan;
    const plannedIncome = plan.incomeCents;
    const fixedExpense = plan.fixedExpenseCents;
    const balances = getAccountBalances();
    const emergencyAccountId = config.dashboard.emergencyAccountId;
    const facts = cycleFacts(now, recurring);
    // 月界線＝結薪日：本期是 cycle.start（含）到 cycle.next（不含），不是日曆月；實際收支與每日生活費天數都用這一期
    const { incomeCents: actualIncome, expenseCents: actualExpense } = Money.sumLedger(
      ledger.entries.filter(e => e.date && e.date >= facts.cycle.start && e.date < facts.cycle.next));
    const daysInMonth = facts.cycle.totalDays;
    // 滾動儲蓄率：最近幾個完整發薪週期的累計實得，算出真正平均收入與建議儲蓄率（不足兩期時用基準與計畫收入）
    const cycleReportList = Planning.cycleReports({ entries: ledger.entries, items: recurring.items, livingIds: facts.spendAccounts.ids, savingIds: [], cycles: Planning.pastCycles({ entries: ledger.entries, payday: facts.cycle.payday, today: now, count: PLANNING_RULES.habitCycles }) });
    const rolling = Planning.rollingSavings({ reports: cycleReportList });
    const rateUsed = rolling.ready ? rolling.adjustedRate : PLANNING_RULES.savingsRateTarget;
    const rateIncome = rolling.ready ? rolling.avgIncomeCents : plannedIncome;
    const spendNeed = spendNeedNow(plan, facts);
    const emergency = emergencyPlan(plan, emergencyAvailableCents(plan, facts));
    const { targetCents: emergencyTargetCents, balanceCents: emergencyBalanceCents, gapCents: emergencyGapCents } = emergency;
    // 差額顯示目前實況；本期建議提撥固定用期初餘額算（同樣先留本期支出，花掉的錢與需要同步減少，整期穩定）
    const rawEmergencyMonthly = emergencyPlan(plan, emergencyAccountIds().reduce((sum, id) => sum + balanceAtCycleStart(id, facts.cycle, balances, { items: recurring.items }) - (spendNeed[id] || 0), 0)).monthlyCents;
    // 固定儲蓄轉入緊急預備金帳戶時算進緊急預備金；緩衝預備金的搭配帳戶在「必備分配帳戶」自選
    const savingsFlow = recurring.items.find(f => f.type === 'saving');
    const sameAccount = (savingsFlow?.accountId || emergencyAccountId) === emergencyAccountId;
    const savingsAccountId = config.dashboard.savingAccountId || emergencyAccountId;
    const emergencyMonthlyCents = sameAccount ? Math.max(rawEmergencyMonthly, recurring.fixedSavingCents) : rawEmergencyMonthly;
    // 帳戶裡本期還要付支出的錢不能算成目標已存（薪轉帳戶的錢不是旅費）；緊急預備金目標也先保留
    const reserved = { ...spendNeed };
    // 兩個帳戶時目標先放主帳戶、放不下的才留在第二個（與 Planning.moneyMap 同順序）
    let emergencyToReserve = emergencyTargetCents;
    const emergencyIds = emergencyAccountIds();
    emergencyIds.forEach((id, i) => {
      const room = i === emergencyIds.length - 1 ? emergencyToReserve : Math.min(emergencyToReserve, Math.max(0, (balances[id] || 0) - (spendNeed[id] || 0)));
      reserved[id] = (reserved[id] || 0) + room; emergencyToReserve -= room;
    });
    const goals = Planning.poolGoalSavings(selectedGoals(now), balances, reserved);
    const goalMonthlyCents = goals.reduce((s, g) => s + g.monthlyRequiredCents, 0);
    // 應儲蓄＝緊急預備金＋成本目標＋緩衝預備金，合計至少達儲蓄率基準；固定儲蓄轉到其他帳戶時，緩衝預備金至少是那筆金額
    // 固定支出只補扣款帳戶不足的部分（本期全部要扣的＋本期結束應預存的－本期開始時的餘額）；還沒記帳時照每月固定支出。
    // 帳戶已夠而省下的錢在本期分配表列入緩衝預備金（不是變成可花的錢）；建議儲蓄、儲蓄率與習慣仍用每月結構數字
    const fixedRequestedCents = facts.noData ? fixedExpense : Object.values(facts.fixedStartLackByAccount).reduce((s, c) => s + c, 0);
    const fixedFreedCents = Math.max(0, fixedExpense - fixedRequestedCents);
    // 存款分佈（錢在哪裡）：與上面 reserved 同一份需求與順序，生活費需求＝spendNeed 扣掉固定部分；緩衝月額的補缺要用到緩衝餘額，所以先算
    const livingNeedByAccount = Object.fromEntries(Object.entries(spendNeed).map(([id, c]) => [id, Math.max(0, c - (facts.fixedNeedByAccount[id] || 0))]));
    const moneyMap = Planning.moneyMap({
      accounts: config.accountProfiles.map(a => ({ id: a.id, name: a.name, nature: a.nature, liquid: isLiquidNature(a.nature) })),
      balances, fixedNeedByAccount: facts.fixedNeedByAccount, livingNeedByAccount, emergencyAccountId, emergencyExtraAccountId: config.dashboard.emergencyExtraAccountId, emergencyTargetCents, savingAccountId: savingsAccountId,
      bufferNeedByAccount: Object.fromEntries(fixedFloorsNow(recurring).map(f => [f.accountId, f.bufferCents || 0])),
      goalSavedByAccount: goals.reduce((m, g) => { m[g.accountId] = (m[g.accountId] || 0) + g.savedCents; return m; }, {})
    });
    // 緩衝月額（緩衝預備金每月存多少）：
    //   新算法 'derived'＝不定期支出提撥月額＋補到目標存量（目標−緩衝餘額，分 emergencyFillMonths 個月補），至少是存到其他帳戶的固定儲蓄；
    //   提撥資料不足 3 個月（使用者決定 Q1）→ 有滾動儲蓄率就用舊式剩餘，否則 0 並提示；舊算法 'legacy'＝儲蓄率剩餘
    const provision = Planning.irregularProvision({ entries: ledger.entries, today: Money.ymd(now) });
    const fixedSavingOtherCents = sameAccount ? 0 : recurring.fixedSavingCents;
    const legacyMode = config.savingMode === 'legacy';
    const rateRemainderCents = Math.ceil(rateIncome * rateUsed) - emergencyMonthlyCents - goalMonthlyCents;
    const bufferTopUpCents = provision.ready ? Math.ceil(Math.max(0, provision.targetCents - moneyMap.totals.bufferCents) / PLANNING_RULES.emergencyFillMonths) : 0;
    const bufferBasis = legacyMode ? 'rate' : provision.ready ? 'provision' : rolling.ready ? 'rate' : 'none';
    const savingCents = Math.max(fixedSavingOtherCents, bufferBasis === 'provision' ? provision.monthlyCents + bufferTopUpCents : bufferBasis === 'rate' ? rateRemainderCents : 0, 0);
    const recommendedSavingCents = emergencyMonthlyCents + goalMonthlyCents + savingCents;
    // 儲蓄率改由結果推導（只供顯示與對照）；舊算法維持原值
    // 想存的金額可能超過收入（緊急預備金＋目標＋緩衝），比率只算收入存得到的部分，不超過 100%
    // 實際可存率：以最近幾期的保守收入與生活費（中位數）扣固定支出後存得到的，除以該收入；歷史不足時用計畫值
    const savingsBasis = Planning.savingsBasis({ reports: cycleReportList, fixedCents: fixedExpense, plannedIncomeCents: plannedIncome, plannedLivingCents: expenses.livingCents });
    const realistic = Planning.realisticSaving({ wantedCents: recommendedSavingCents, incomeCents: savingsBasis.incomeCents, fixedCents: fixedExpense, livingCents: savingsBasis.livingCents });
    const backtest = Planning.backtestSavings({ reports: cycleReportList });
    const rateDerived = !legacyMode && realistic.rate !== null ? realistic.rate : rateUsed;
    const baseAllocation = Planning.allocateMonthly({
      incomeCents: plannedIncome, livingCents: expenses.livingCents, fixedExpenseCents: fixedRequestedCents,
      emergencyMonthlyCents, savingCents: savingCents + fixedFreedCents, livingAccountId: config.dashboard.livingAccountId, fixedExpenseAccountId: config.dashboard.fixedExpenseAccountId,
      emergencyAccountId, savingsAccountId, goals: goals.filter(g => !g.invalid),
      emergencyExtraAccountId: config.dashboard.emergencyExtraAccountId,
      // 主帳戶還能放多少緊急預備金（期初餘額扣掉本期支出後算）；null＝不設上限
      emergencyMainRoomCents: config.dashboard.emergencyExtraAccountId && config.dashboard.emergencyMainCapCents > 0
        ? Math.max(0, config.dashboard.emergencyMainCapCents - Math.max(0, balanceAtCycleStart(emergencyAccountId, facts.cycle, balances, { items: recurring.items }) - (spendNeed[emergencyAccountId] || 0))) : null
    });
    // 實際額不只看收入（2026-12-11）：收入分不到的用途，先用帳戶裡現有的閒錢補到理想（Planning.topUpAllocation）。
    // 閒錢＝可動用帳戶的「可自由動用」合計－本期還沒轉出去的（那些多半就是這期收入，還躺在薪轉帳戶），同一筆錢不算兩次
    const pendingCents = facts.noData ? 0 : Planning.transferPlan({ rows: baseAllocation.rows, stayAccountIds: facts.incomeAccountIds, accounts: facts.transferFacts, spendingNeed: spendNeedNow(plan, facts, baseAllocation.rows.find(r => r.key === 'living')?.allocatedCents) })
      .transfers.reduce((s, t) => s + t.remainingCents, 0);
    const spareCents = facts.noData ? 0 : Math.max(0, moneyMap.totals.freeCents - pendingCents);
    const allocation = Planning.topUpAllocation(baseAllocation, spareCents);
    // 每日生活費＝分配表給生活費的錢＋分配完沒有用途的錢，跟分配表、生活費狀態是同一個數字
    const spendableCents = (allocation.rows.find(r => r.key === 'living')?.allocatedCents || 0) + allocation.unallocatedCents;
    const assessed = Planning.assessMonthlySavings({ incomeCents: plannedIncome, fixedExpenseCents: fixedExpense, fixedSavingCents: recurring.fixedSavingCents, actualIncomeCents: actualIncome, actualExpenseCents: actualExpense, daysInMonth, recommendedSavingCents, spendableCents, targetRate: rateDerived });
    // 堡壘檢查：收入歸零可撐幾個月＋聯合壓力（失業＋醫療衝擊）；現金池＝緊急＋緩衝＋目標＋可自由動用，與 moneyMap 同一份
    const survival = Planning.survival({ moneyMapTotals: moneyMap.totals, baseMonthlyCents: plan.expenses.emergencyBaseCents });
    const stress = Planning.stressTest({ baseCents: plan.expenses.emergencyBaseCents, provisionMonthlyCents: provision.ready ? provision.monthlyCents : 0, incomeCents: plannedIncome, startCents: survival.allCents, medicalShockCents: provision.ready ? provision.targetCents : 0 });
    // 債務負擔（還款占收入比、信用債務倍數）與收入集中度：固定收入各來源＋近 12 個月沒綁固定項目的浮動收入
    const debt = Planning.debtLoad({ flows: recurring.items.map(f => ({ ...f, monthlyCents: f.grossCents })), incomeCents: plannedIncome, creditDebtCents: moneyMap.totals.debtCents, extraPaymentsCents: mortgageShockExtras(recurring.items) });
    // 補回工時用的實領時薪：第一份有淨額的固定收入，優先用它的月工時（沒填用預設月工時）
    const wageFlow = recurring.items.find(f => f.type === 'income' && f.active !== false && f.netCents > 0);
    const hourlyNetCents = wageFlow ? Math.round(wageFlow.netCents / (Number(wageFlow.income?.monthlyWorkHours) > 0 ? Number(wageFlow.income.monthlyWorkHours) : PLANNING_RULES.defaultMonthlyWorkHours)) : 0;
    const surplusCents = facts.noData ? 0 : Planning.surplusOf(allocation);
    const floating12Cents = Planning.nonFixedIncomeCents({ entries: ledger.entries, items: recurring.items, ...lastYearRange(Money.ymd(now)) });
    const mix = Planning.incomeMix({ fixedIncomes: recurring.items.filter(f => f.type === 'income' && f.active !== false).map(f => ({ label: f.name || f.kind, monthlyCents: Math.max(0, f.netCents || 0) })), floating12Cents });
    return {
      ...assessed, moneyMap, survival, stress, debt, mix, surplusCents, hourlyNetCents, depositAdvice: Planning.depositRateAdvice({ rows: moneyMap.rows, rates: depositRates() }), rolling, savingsBasis, realistic, backtest, rateUsed: rateDerived, provision, rateRemainderCents, bufferBasis, bufferTopUpCents, fixedSavingOtherCents, legacyMode, incomeCents: plannedIncome, hasRecurringIncome, fixedExpenseCents: fixedExpense, expenses, emergency, emergencyBalanceCents, emergencyGapCents,
      // allocation＝補過閒錢的本期分配（狀態、轉帳、每日生活費用）；baseAllocation＝只看收入的每月結構（首頁結論、收入夠不夠用）
      emergencyMonthlyCents, savingCents, savingsAccountId, goals, allocation, baseAllocation, plan, facts, fixedRequestedCents, fixedFreedCents,
      // 應儲蓄的下限（與上面 savingCents 同一規則）：緊急預備金＋成本目標＋存到其他帳戶的固定儲蓄；Planning.requiredIncome 用
      // 新算法的下限還要含緩衝月額（提撥式），收入至少要付得起它；舊算法下限不含，另以 20% 基準補
      savingFloorCents: emergencyMonthlyCents + goalMonthlyCents + (legacyMode ? fixedSavingOtherCents : savingCents),
      // 月度餘裕＝收入扣掉固定支出、生活費與全部應儲蓄（含成本目標），負數表示計畫超支；收入與生活費與實際可存同一基準（有實收用實收）
      monthlyFlexCents: savingsBasis.incomeCents - fixedExpense - savingsBasis.livingCents - recommendedSavingCents
    };
  };
  const recurringSummary = () => { syncStudentLoanFixedExpense(); syncMortgageFixedExpense(); return Money.calcRecurringMonthly(config.recurringCashFlows.filter(flowLinked), config.insuranceRates); };
  const syncWageFromLinkedIncome = () => {
    const flows = config.recurringCashFlows.filter(f => f.type === 'income' && f.active !== false);
    if ((!wageReverseScenario.linkedRecurringFlowId || wageReverseScenario.linkedRecurringFlowId === 'auto') && flows.length) wageReverseScenario.linkedRecurringFlowId = flows[0].id;
    const flow = flows.find(f => f.id === wageReverseScenario.linkedRecurringFlowId);
    if (!flow) return null;
    Object.assign(wageReverseScenario, Money.wageSettingsFromIncome(flow));
    return flow;
  };
  const materializeDueRecurringEntries = (now = new Date()) => {
    ensureCurrentShape();
    const currentYm = Money.ym(now);
    const summary = recurringSummary();
    // 過去月份只補一次（最多回補 maxBackfillMonths 個月）；本月每次都重算，固定項目月中改動才會反映到本月預測
    const startYm = Money.backfillStartYm(config.recurringProjectionThroughMonth, currentYm, PLANNING_RULES.maxBackfillMonths);
    let changed = false;
    // 本月仍適用的預測帳目；其餘本月預測（項目已停用、刪除、取消連動或改成非繳款月）在迴圈後移除
    const keepThisMonth = new Set();
    // 排程（哪天、多少）只來自 Money.flowEvents：與本期應扣、帳戶核對、帳戶最低餘額同一份
    const byId = new Map(ledger.entries.map(e => [e.id, e]));
    const upsert = (entryData) => {
      keepThisMonth.add(entryData.id);
      const existing = byId.get(entryData.id);
      if (existing?.status === 'realized') return;
      if (existing) Object.assign(existing, entryData);
      else { ledger.entries.push(entryData); byId.set(entryData.id, entryData); }
      changed = true;
    };
    for (const ev of Money.flowEvents(summary.items, `${startYm}-01`, Money.ymd(now))) {
      const flow = ev.item;
      const base = { id: ev.id, recurringFlowId: flow.id, date: ev.date, category: null, currency: 'TWD', rateToTWD: 1, incomeSource: null, essential: null, reimbursable: false, status: 'projected' };
      // 租屋補助另外撥款：獨立一筆收入，按撥款日入帳，不跟繳租月綁在一起
      if (ev.subsidy) { upsert({ ...base, type: 'income', account: flow.accountId || config.accountProfiles[0]?.id || null, amountCents: ev.cents, incomeSource: '租屋補助', note: `${flow.name || '租屋'}：租屋補助（預測）` }); continue; }
      if (ev.type === 'saving') { upsert({ ...base, type: 'transfer', account: flow.fromAccountId, fromAccount: flow.fromAccountId, toAccount: flow.accountId, amountCents: ev.cents, note: `${flow.name || '固定儲蓄'}（每月預測轉帳）` }); continue; }
      const isIncome = ev.type === 'income';
      // 租屋不是每月等額：半年／一年繳的房租與電費結算只在到期月入帳；一般固定支出若是兩月／季／半年／年繳，只在繳款月入帳
      const housingDue = flow.housingCalc ? Money.housingDueInMonth(flow.housing, ev.ym) : null;
      const cycle = !isIncome && !housingDue ? Money.flowPayCycle(flow) : 1;
      upsert({
        ...base, type: ev.type, category: isIncome ? null : '固定支出', account: flow.accountId || config.accountProfiles[0]?.id || null,
        amountCents: isIncome ? ev.cents : -ev.cents,
        incomeSource: isIncome ? (recurringKinds[flow.kind] || flow.name || '其他') : null,
        essential: isIncome ? null : flow.essential !== false,
        note: housingDue ? `${flow.name || '租屋'} ${Number(ev.date.slice(8))} 號：${housingDue.parts.map(p => `${p.label} ${Money.formatTWD(p.cents)}`).join('、')}（預測）` : (cycle > 1 ? `${flow.name || '固定支出'}：每月 ${Money.formatTWD(flow.grossCents)} × ${cycle} 個月（預測）` : `${flow.name || recurringKinds[flow.kind] || '固定項目'}（每月預測入帳）`)
      });
    }
    // 只清本月、由固定項目產生、仍是預測的帳目；已入帳的與過去月份一律保留
    for (let i = ledger.entries.length - 1; i >= 0; i -= 1) {
      const e = ledger.entries[i];
      if (e.status === 'projected' && e.recurringFlowId && e.date?.startsWith(currentYm) && !keepThisMonth.has(e.id)) { ledger.entries.splice(i, 1); changed = true; }
    }
    if (config.recurringProjectionThroughMonth !== currentYm) {
      config.recurringProjectionThroughMonth = currentYm;
      changed = true;
    }
    if (changed) IO.markDirty();
    syncInferredTransfers();
  };

  // ---------- 共用小工具 ----------
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const el = (tag, attrs = {}, children = []) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null) continue; // 避免 setAttribute(k, undefined) 被當成屬性存在
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v);
    }
    for (const c of [].concat(children)) if (c) node.appendChild(c);
    return node;
  };
  // 附加子節點的唯一入口：條件式的 null／false 直接略過（原生 append 會把 null 印成「null」文字，浮動收支下曾出現 nullnull）
  const put = (parent, ...kids) => parent.append(...kids.filter(Boolean));
  const empty = () => document.createDocumentFragment();
  // 說明文字的唯一建構處：一行一個短句（每行 ≤40 字，由 tests/long-text.test.mjs 把關），長說明用這個拆開、放進折疊
  const noteLines = (lines) => lines.filter(Boolean).map(text => el('p', { class: 'notice', text }));
  // 「名稱＋細線＋數字」比例列的唯一建構處（同組數字跨項目比較用線長，不用整句話）：
  //   rows＝[{label, value, max?, text}]；線長＝value／max（沒給 max 就用本組最大值），顏色只用變數
  const meterRows = (allRows) => {
    const rows = allRows.filter(Boolean); // 沒有資料的列（例如收入不明的「付得起」）不畫
    const top = Math.max(1, ...rows.map(r => r.max ?? r.value));
    return el('ul', { class: 'period-lines meter-rows' }, rows.map(r => {
      const fill = el('span', { class: 'alloc-fill' });
      fill.style.width = `${Math.min(100, Math.max(1, Math.round(Math.max(0, r.value) / (r.max ?? top) * 100)))}%`; // CSSOM, not a style attribute (CSP)
      return el('li', {}, [
        el('span', { class: 'period-label', text: r.label }),
        el('span', { class: 'alloc-track', 'aria-hidden': 'true' }, [fill]),
        el('span', { class: 'alloc-amt mono', text: r.text })
      ]);
    }));
  };
  // 「一行標題＋折疊的短句清單」的唯一建構處；折疊狀態靠 data-collapse-id 記住，不新增存檔欄位
  const foldNotes = (id, summary, lines) => el('details', { class: 'compact-settings', 'data-collapse-id': id }, [el('summary', { text: summary }), ...noteLines(lines)]);
  // 數字輸入欄位的唯一建構處；className 只決定排版（個人設定 'field'、成本試算 'field estimator-field'）
  const numberField = (label, value, onchange, className) => el('div', { class: className }, [
    el('label', { text: label }),
    el('input', { type: 'number', class: 'mono', value, onchange: (ev) => onchange(Number(ev.target.value)) })
  ]);
  // 目標時間的唯一輸入元件：可填目標年紀／幾年後／年月，一律換算成年月交給 onMonth；選的填法依 modeKey 記在 dashboard.targetInputModes
  const TARGET_MODES = [['age', '目標年紀'], ['years', '幾年後'], ['month', '年月']];
  const targetTimeField = ({ label, modeKey, month, onMonth, defaultMode = 'month', className = 'field' }) => {
    const modes = config.dashboard.targetInputModes;
    const mode = TARGET_MODES.some(([v]) => v === modes[modeKey]) ? modes[modeKey] : defaultMode;
    const now = new Date(), currentAge = syncCurrentAgeFromBirthYear();
    const { years, age } = Planning.describeTargetMonth(month, now, currentAge);
    const yearsText = Math.round(years * 10) / 10;
    const commit = (raw) => {
      const next = Planning.targetMonthFrom(mode, mode === 'month' ? raw : Number(raw), now, currentAge);
      if (Validation.isValidMonth(next)) onMonth(next);
    };
    return el('div', { class: className }, [
      el('label', { text: label }),
      el('div', { class: 'target-time' }, [
        el('select', { 'aria-label': `${label}的填法`, onchange: e => { modes[modeKey] = e.target.value; IO.markDirty(); renderAll(); } },
          TARGET_MODES.map(([v, t]) => el('option', { value: v, text: t, selected: v === mode ? 'selected' : undefined }))),
        mode === 'month'
          ? el('input', { type: 'month', value: month, onchange: e => commit(e.target.value) })
          : el('input', { type: 'number', class: 'mono', min: mode === 'age' ? String(currentAge + 1) : '0.5', step: mode === 'age' ? '1' : '0.5', value: mode === 'age' ? Math.round(age) : yearsText, onchange: e => commit(e.target.value) })
      ]),
      el('small', { class: 'notice', text: `${month.replace('-', ' 年 ')} 月・約 ${Math.round(age)} 歲・${yearsText} 年後` })
    ]);
  };

  // ---------- 全站檢視模式 ----------
  const normalizeViewMode = () => {
    if (!config.ui || typeof config.ui !== 'object') config.ui = {};
    if (!['simple', 'detailed'].includes(config.ui.viewMode)) config.ui.viewMode = 'simple';
    if (!Object.keys(REFERENCE_DATA.twPerCapitaConsumption.groups).includes(config.ui.refGroup)) config.ui.refGroup = 'adult';
    return config.ui.viewMode;
  };

  const applyViewMode = ({ force = false, root = document } = {}) => {
    const mode = normalizeViewMode();
    document.body.dataset.viewMode = mode;
    $$('.view-mode-btn').forEach((button) => {
      const active = button.dataset.viewMode === mode;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    });
    const normalizeSummary = text => String(text || '').trim().replace(/[\d０-９][\d０-９,.，：:％%\-–—/／]*/g, '#').replace(/\s+/g, ' ');
    const detailKey = section => {
      if (section.dataset.collapseId) return `${section.closest('.tab-panel')?.id || 'global'}｜${section.dataset.collapseId}`;
      const parts = [];
      let cursor = section;
      while (cursor) {
        const summary = Array.from(cursor.children).find(child => child.tagName === 'SUMMARY');
        parts.unshift(normalizeSummary(summary?.textContent || '未命名區塊'));
        cursor = cursor.parentElement?.closest('details') || null;
      }
      const panel = section.closest('.tab-panel');
      const nearestId = section.parentElement?.closest('[id]')?.id || '';
      const scenarioScope = panel?.id === 'panel-estimator' ? `｜scenario:${currentScenarioId}` : '';
      return `${panel?.id || section.closest('footer')?.className || 'global'}｜${nearestId}${scenarioScope}｜${parts.join('〉')}`;
    };
    const details = [];
    if (root instanceof Element && root.matches('details') && !root.dataset.collapseBound) details.push(root);
    if (root.querySelectorAll) details.push(...root.querySelectorAll('details:not([data-collapse-bound])'));
    [...new Set(details)].forEach((section) => {
      const key = detailKey(section);
      section.dataset.collapseKey = key;
      section.open = expandedDetailKeys.has(key);
      section.dataset.viewReady = 'true';
      section.dataset.collapseBound = 'true';
      section.addEventListener('toggle', () => {
        if (section.open) expandedDetailKeys.add(key); else expandedDetailKeys.delete(key);
        config.ui.expandedDetails = [...expandedDetailKeys].slice(-100);
        IO.markDirty();
      });
    });
  };

  const initViewMode = () => {
    expandedDetailKeys = new Set(Array.isArray(config.ui?.expandedDetails) ? config.ui.expandedDetails : []);
    $$('.view-mode-btn').forEach((button) => {
      button.addEventListener('click', () => {
        config.ui.viewMode = button.dataset.viewMode;
        applyViewMode({ force: true });
        IO.markDirty();
      });
    });
    $('#open-detailed-mode')?.addEventListener('click', () => {
      config.ui.viewMode = 'detailed';
      applyViewMode({ force: true });
      IO.markDirty();
    });
    applyViewMode({ force: true });
    $("#open-goal-manager")?.addEventListener("click", () => {
      config.ui.viewMode = "detailed";
      config.ui.activeTab = "estimator";
      applyViewMode({ force: true });
      $$(".tab-btn").forEach(b => b.classList.toggle("active", b.dataset.tab === "estimator"));
      $$(".tab-panel").forEach(p => p.classList.toggle("active", p.id === "panel-estimator"));
      $("#scenario-select")?.focus();
      IO.markDirty();
    });
    new MutationObserver((records) => {
      records.forEach((record) => record.addedNodes.forEach((node) => {
        if (node.nodeType === Node.ELEMENT_NODE) applyViewMode({ root: node });
      }));
    }).observe(document.body, { childList: true, subtree: true });
  };

  // ---------- Tab 切換 ----------
  const initTabs = () => {
    const activateTab = tab => {
      const valid = $(`.tab-btn[data-tab="${tab}"]`) ? tab : 'health';
      $$('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === valid));
      $$('.tab-panel').forEach(p => p.classList.toggle('active', p.id === `panel-${valid}`));
      config.ui.activeTab = valid;
    };
    $$('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        activateTab(btn.dataset.tab);
        IO.markDirty();
      });
    });
    activateTab(config.ui.activeTab);
  };

  // ================= 少輸入財務健檢 =================
  const healthMoneyField = (label, key) => el('div', { class: 'field' }, [
    el('label', { text: label }),
    el('input', {
      type: 'number', min: '0', step: '1', value: Money.toYuan(config.quickPlan[key]),
      onchange: (ev) => { config.quickPlan[key] = Math.max(0, Money.toCents(ev.target.value)); IO.markDirty(); renderHealth(); }
    })
  ]);

  // 存花習慣與資產：每期報告（Planning.cycleReports）、分類變化與動用存款（habitInsights）、照實際速度的達成預測（goalForecast）
  const renderHabits = (health, recurring, spendAccounts) => {
    const fmt = Money.formatTWD;
    const today = new Date();
    const { cycle } = health.facts;
    const common = { entries: ledger.entries, items: recurring.items, livingIds: spendAccounts.ids, savingIds: savingsAccountIds(recurring), openingCents: config.accountProfiles.reduce((s, a) => s + (a.initialBalanceCents || 0), 0) };
    const reports = Planning.cycleReports({ ...common, cycles: Planning.pastCycles({ entries: ledger.entries, payday: cycle.payday, today, count: PLANNING_RULES.habitCycles }) });
    const [current] = Planning.cycleReports({ ...common, cycles: [cycle] });
    const habits = Planning.habitInsights({ reports, current, recommendedSavingCents: health.recommendedSavingCents });
    const actualMonthly = Planning.median(reports.slice(0, PLANNING_RULES.livingSuggestCycles).map(r => r.savedCents));
    const forecast = actualMonthly === null ? [] : Planning.goalForecast({
      items: [{ label: '緊急預備金', gapCents: health.emergencyGapCents, plannedMonthlyCents: health.emergencyMonthlyCents },
        ...health.goals.filter(g => !g.invalid).map(g => ({ label: g.label, gapCents: g.gapCents, plannedMonthlyCents: g.monthlyRequiredCents, targetMonth: g.targetMonth }))],
      plannedSavingCents: health.recommendedSavingCents, actualMonthlyCents: actualMonthly, today
    });
    const pct = (r) => r === null ? '—' : `${(r * 100).toFixed(1)}%`;
    const rolling = health.rolling;
    const node = el('details', { class: 'compact-settings home-habits', 'data-collapse-id': 'home-habits' }, [
      el('summary', { text: '存花習慣與資產' }),
      reports.length ? null : el('p', { class: 'notice', text: '還沒有完整一期的記帳；記滿一個發薪週期後開始比較。' }),
      ...habits.lines.map(text => el('p', { class: 'notice habit-line', text })),
      reports.length ? el('p', { class: 'notice', text: habits.streak ? `已連續 ${habits.streak} 期存到建議金額 ${fmt(health.recommendedSavingCents)}` : `上期沒存到建議金額 ${fmt(health.recommendedSavingCents)}（存下 ${fmt(reports[0].savedCents)}）` }) : null,
      rolling.cycles ? el('div', { class: 'summary-block highlight habit-rolling' }, [
        el('h3', { text: `最近 ${rolling.cycles} 期滾動平均（以發薪日為月界線）` }),
        el('p', { class: 'notice', text: `實得收入平均每期 ${fmt(rolling.avgIncomeCents)}` }),
        el('p', { class: 'notice', text: `最低 ${fmt(rolling.minIncomeCents)}～最高 ${fmt(rolling.maxIncomeCents)}` }),
        el('p', { class: 'notice', text: `支出平均 ${fmt(rolling.avgExpenseCents)}（固定＋生活）` }),
        el('p', { class: 'notice', text: `存下平均 ${fmt(rolling.avgSavedCents)}` }),
        ...(rolling.ready ? [
          el('p', { class: 'notice', text: `滾動儲蓄率 ${pct(rolling.rollingRate)}（累計）` }),
          el('p', { class: 'notice', text: `對照基準 ${pct(rolling.targetRate)}，累計${rolling.gapCents < 0 ? '落後' : '超前'} ${fmt(Math.abs(rolling.gapCents))}` }),
          el('p', { class: 'notice', text: `建議儲蓄率調為 ${pct(rolling.adjustedRate)}，分 ${PLANNING_RULES.rollingCatchUpCycles} 期補回` })
        ] : [el('p', { class: 'notice', text: `不足 ${PLANNING_RULES.rollingMinCycles} 期，先用基準 ${pct(rolling.targetRate)}` })])
      ]) : null,
      reports.length ? el('details', { class: 'compact-settings', 'data-collapse-id': 'home-habits-cycles' }, [el('summary', { text: `逐期明細（${reports.length} 期）` }), el('div', { class: 'table-scroll' }, [el('table', { class: 'habit-table' }, [
        el('thead', {}, [el('tr', {}, ['期間', '收入', '支出', '存下', '儲蓄率', '轉進儲蓄', '動用存款', '帳面淨資產'].map(text => el('th', { text })))]),
        el('tbody', {}, reports.map(r => el('tr', {}, [`${r.start.slice(5).replace('-', '/')} 起`, fmt(r.incomeCents), fmt(r.expenseCents), fmt(r.savedCents), pct(r.savingsRate), fmt(r.toSavingsCents), fmt(r.withdrawnCents + r.spentFromSavingsCents), fmt(r.netWorthEndCents)].map(text => el('td', { class: 'mono', text })))))
      ])])]) : null,
      ...forecast.map(i => el('p', { class: 'notice forecast-line', text: i.months === null ? `${i.label}：照近期實際存錢速度存不到（還差 ${fmt(i.gapCents)}）` : `${i.label}：近期每月約 ${fmt(i.paceCents)}，預計 ${i.doneMonth} 達成${i.late ? `，晚於 ${i.targetMonth}` : ''}` })),
      ...noteLines(['存下＝收入－全部支出。', '帳戶間轉帳不算收支。', '從儲蓄帳戶轉回或直接付款，算動用存款。', '帳面淨資產不含投資市價變動。'])
    ]);
    return { node, actions: habits.lines.slice(0, 1) };
  };
  // 收入目標：支應計畫所需的淨收入（Planning.requiredIncome）換算成工時或時薪（workTarget），對照法定基本工資
  // 緩衝月額改由「不規則支出提撥」決定：舊存檔首次載入顯示一次新舊差異，可一鍵切回舊算法（儲蓄率基準）
  // 堡壘檢查：首頁一行＋可展開的明細；全部讀 health.survival／health.stress（Planning 算好的），這裡不另算
  const fmtMonths = (m) => `${(Math.floor(m * 10) / 10).toFixed(1)} 個月`;
  const runwayLine = (health) => {
    const s = health.survival;
    if (!s || s.reserveMonths === null || !health.moneyMap.rows.some(r => r.balanceCents)) return null;
    return el('p', { class: 'home-runway', text: `收入歸零，預備金可撐 ${fmtMonths(s.reserveMonths)}（全部現金 ${fmtMonths(s.allMonths)}）` });
  };
  const fortressSection = (health) => {
    const s = health.survival;
    if (!s || s.reserveMonths === null || !health.moneyMap.rows.some(r => r.balanceCents)) return null;
    const stressRows = health.stress.map(r => {
      const hours = r.survived ? 0 : Planning.makeupHours({ gapCents: r.gapCents, hourlyNetCents: health.hourlyNetCents });
      return el('li', {}, [
        el('span', { text: r.jobLossMonths ? `失業 ${r.jobLossMonths} 個月＋醫療衝擊` : '收入照舊＋醫療衝擊' }),
        el('span', { class: `stack-amt mono${r.survived ? '' : ' neg'}`, text: r.survived ? `撐得過，最低 ${Money.formatTWD(r.minCents)}` : `第 ${r.depletedAt} 個月見底，缺 ${Money.formatTWD(r.gapCents)}${hours ? `（約 ${hours} 小時工時補回）` : ''}` })
      ]);
    });
    const p = health.provision;
    return el('details', { class: 'compact-settings fortress-check', 'data-collapse-id': 'home-fortress' }, [
      el('summary', { text: '堡壘檢查' }),
      el('ul', { class: 'stack-list money-list' }, [
        el('li', {}, [el('span', { text: '只用預備金可撐' }), el('span', { class: 'stack-amt mono', text: fmtMonths(s.reserveMonths) })]),
        el('li', {}, [el('span', { text: '用盡全部現金可撐' }), el('span', { class: 'stack-amt mono', text: fmtMonths(s.allMonths) })]),
        health.surplusCents > 0 ? el('li', { class: 'fortress-surplus' }, [el('span', { text: '超額（可出手）' }), el('span', { class: 'stack-amt mono', text: Money.formatTWD(health.surplusCents) })]) : null
      ]),
      el('p', { class: 'hint', text: '壓力測試：12 個月逐月推算。' }),
      el('ul', { class: 'stack-list money-list' }, stressRows),
      el('ul', { class: 'stack-list money-list fortress-debt' }, [
        el('li', {}, [el('span', { text: '債務還款占收入' }), el('span', { class: 'stack-amt mono', text: health.debt.dti === null ? '—' : `${(health.debt.dti * 100).toFixed(1)}%（每月 ${Money.formatTWD(health.debt.paymentCents)}）` })]),
        ...health.debt.stressed.filter(x => x.extraCents > 0).map(x => el('li', {}, [el('span', { text: '房貸升息後債務還款占收入' }), el('span', { class: 'stack-amt mono', text: x.dti === null ? '—' : `${(x.dti * 100).toFixed(1)}%（多 ${Money.formatTWD(x.extraCents)}）` })])),
        health.debt.creditMultiple ? el('li', {}, [el('span', { text: '信用債務是月收入的' }), el('span', { class: 'stack-amt mono', text: `${health.debt.creditMultiple.toFixed(1)} 倍` })]) : null,
        health.mix.topShare === null ? null : el('li', {}, [el('span', { text: '收入最大來源' }), el('span', { class: 'stack-amt mono', text: `${health.mix.topLabel} ${(health.mix.topShare * 100).toFixed(0)}%` })]),
        health.mix.floatingShare === null ? null : el('li', {}, [el('span', { text: '浮動收入占比' }), el('span', { class: 'stack-amt mono', text: `${(health.mix.floatingShare * 100).toFixed(0)}%` })])
      ]),
      el('p', { class: 'hint', text: p.ready ? `不規則支出提撥每月 ${Money.formatTWD(p.monthlyCents)}，目標存量 ${Money.formatTWD(p.targetCents)}。` : '不規則支出記錄滿 3 個月後，才會算提撥與醫療衝擊。' })
    ]);
  };
  const savingModeNotice = (health) => {
    const legacy = config.savingMode === 'legacy';
    if (!config.savingModeNoticePending && !legacy) return health.bufferBasis === 'none' ? el('p', { class: 'notice', text: '緩衝預備金每月金額：記錄滿 3 個月後自動算出。' }) : null;
    const dismiss = () => { config.savingModeNoticePending = false; IO.markDirty(); renderHealth(); };
    if (legacy) {
      return el('p', { class: 'notice' }, [document.createTextNode('目前使用舊算法（緩衝預備金依儲蓄率基準）。 '),
        el('button', { type: 'button', class: 'btn small', text: '改用新算法（依不規則支出提撥）', onclick: () => { config.savingMode = 'derived'; dismiss(); } })]);
    }
    const oldCents = Math.max(health.fixedSavingOtherCents, health.rateRemainderCents, 0);
    const text = health.bufferBasis === 'provision'
      ? `緩衝預備金月額改依支出提撥：舊算法 ${Money.formatTWD(oldCents)}，新算法 ${Money.formatTWD(health.savingCents)}。`
      : '緩衝預備金月額改依支出提撥；記錄滿 3 個月後算出。';
    return el('p', { class: 'notice', role: 'status' }, [document.createTextNode(`${text} `),
      el('button', { type: 'button', class: 'btn small', text: '知道了', onclick: dismiss }), document.createTextNode(' '),
      el('button', { type: 'button', class: 'btn small', text: '切回舊算法', onclick: () => { config.savingMode = 'legacy'; dismiss(); } })]);
  };

  const renderIncomeTarget = (health, recurring) => {
    const fmt = Money.formatTWD;
    const incomes = recurring.items.filter(f => f.type === 'income');
    // 調整的那份收入：時薪制優先（工時能調），否則取金額最大的
    const pick = [...incomes].sort((a, b) => (b.income?.payBasis === 'hourly') - (a.income?.payBasis === 'hourly') || b.netCents - a.netCents)[0];
    const defaultHours = PLANNING_RULES.defaultMonthlyWorkHours;
    const flow = pick ? { name: pick.name, netCents: pick.netCents, grossCents: pick.grossCents, hourlyRateCents: pick.income?.hourlyRateCents, monthlyWorkHours: pick.income?.monthlyWorkHours }
      : { name: '範例收入', netCents: health.incomeCents, grossCents: health.incomeCents, hourlyRateCents: Math.round(health.incomeCents / defaultHours), monthlyWorkHours: defaultHours };
    const otherNetCents = health.incomeCents - flow.netCents;
    const weeklyMax = Number(config.personalBaseline.maxWeeklyWorkHours) > 0 ? Number(config.personalBaseline.maxWeeklyWorkHours) : PLANNING_RULES.defaultMaxWeeklyWorkHours;
    const maxMonthlyHours = weeklyMax * 52 / 12;
    const wage = Planning.minimumWageOn(Money.ymd(new Date()));
    const minimumHourlyCents = wage.current?.hourlyCents || 0;
    const spendCents = health.fixedExpenseCents + health.expenses.livingCents;
    const req = Planning.requiredIncome({ spendCents, savingFloorCents: health.savingFloorCents, legacy: health.legacyMode });
    const target = (needNetCents) => Planning.workTarget({ needNetCents, otherNetCents, flow, maxMonthlyHours, minimumHourlyCents });
    const weekly = (monthlyHours) => (monthlyHours * 12 / 52).toFixed(1);
    const tiers = [['最低（付得起支出）', req.minimumCents], ['建議（含儲蓄與目標）', req.recommendedCents], ['目前', health.incomeCents]];
    const goalLines = health.goals.filter(g => !g.invalid && g.monthlyRequiredCents > 0).map(g => {
      const extra = req.recommendedCents - Planning.requiredIncome({ spendCents, savingFloorCents: health.savingFloorCents - g.monthlyRequiredCents, legacy: health.legacyMode }).recommendedCents;
      const t = Planning.workTarget({ needNetCents: extra, flow, maxMonthlyHours, minimumHourlyCents });
      const hrs = t.hoursAtRate === null ? '—' : weekly(t.hoursAtRate);
      const wage = t.wageAtHoursCents === null ? '—' : fmt(t.wageAtHoursCents);
      return extra > 0 ? [`${g.label}（${g.targetMonth}前）`, fmt(extra), `${hrs} 小時`, wage] : null;
    }).filter(Boolean);
    const gap = req.recommendedCents - health.incomeCents;
    return el('details', { class: 'compact-settings home-income-target', 'data-collapse-id': 'home-income-target' }, [
      el('summary', { text: '收入目標（工時／時薪）' }),
      el('p', { class: `notice income-verdict${gap > 0 ? ' negative' : ''}`, text: gap > 0 ? `每月淨收入差 ${fmt(gap)}` : '目前收入足夠支應計畫' }),
      meterRows(tiers.map(([label, cents]) => ({ label: label.split('（')[0], value: cents, text: fmt(cents) }))),
      el('div', { class: 'table-scroll' }, [el('table', { class: 'income-target-table' }, [
        el('thead', {}, [el('tr', {}, ['', '每月淨收入', `照目前時薪 ${flow.hourlyRateCents ? fmt(flow.hourlyRateCents) : '—'}：每週工時`, `照目前每週 ${weekly(flow.monthlyWorkHours || 0)} 小時：時薪`].map(text => el('th', { text })))]),
        el('tbody', {}, tiers.map(([label, need]) => {
          const t = target(need);
          const hoursText = t.hoursAtRate === null ? '—' : `${weekly(t.hoursAtRate)} 小時${t.overMax ? `（超過上限 ${weeklyMax}，時薪需 ${fmt(t.wageAtMaxCents)}）` : ''}`;
          return el('tr', {}, [label, fmt(need), hoursText, t.wageAtHoursCents === null ? '—' : fmt(t.wageAtHoursCents)].map(text => el('td', { class: 'mono', text })));
        }))
      ])]),
      goalLines.length ? el('div', { class: 'table-scroll' }, [el('table', { class: 'income-target-table' }, [
        el('thead', {}, [el('tr', {}, ['目標（期限）', '每月多', '每週多工時', '或時薪多'].map(text => el('th', { text })))]),
        el('tbody', {}, goalLines.map(cells => el('tr', {}, cells.map(text => el('td', { class: 'mono', text })))))
      ])]) : null,
      wage.current ? el('p', { class: `notice${flow.hourlyRateCents && flow.hourlyRateCents < minimumHourlyCents ? ' negative' : ''}`, text: `法定基本工資時薪 ${fmt(wage.current.hourlyCents)}（${wage.current.effectiveFrom} 起）${wage.next ? `；${wage.next.effectiveFrom} 起 ${fmt(wage.next.hourlyCents)}` : ''}${flow.hourlyRateCents && flow.hourlyRateCents < minimumHourlyCents ? '。你的時薪低於基本工資，可向雇主或勞工局反映' : ''}` }) : null,
      el('label', { class: 'field' }, [document.createTextNode('每週可工作時數上限 '), el('input', { type: 'number', min: '1', max: '84', value: String(weeklyMax), onchange: e => { config.personalBaseline.maxWeeklyWorkHours = Math.max(1, Math.min(84, Number(e.target.value) || PLANNING_RULES.defaultMaxWeeklyWorkHours)); IO.markDirty(); renderAllocationDashboard(); } })]),
      el('div', {}, noteLines([`調整的是「${flow.name}」，其他收入照舊。`, '淨額換稅前用這份收入目前的比例（勞健保大致隨薪資）。', `上限預設為勞基法每週正常工時 ${REFERENCE_DATA.twLaborStandards.weeklyNormalHours} 小時。`]))
    ]);
  };
  const renderAllocationDashboard = () => {
    const root = $('#allocation-dashboard');
    if (!root) return;
    ensureCurrentShape();
    const q = config.quickPlan;
    const balances = getAccountBalances();
    const savingsHealth = currentMonthSavingsHealth();
    const recurring = recurringSummary();
    const { hasRecurringIncome, goals, allocation, expenses } = savingsHealth;
    const income = savingsHealth.incomeCents;
    const fixedExpense = savingsHealth.fixedExpenseCents;
    const emergencyBalance = savingsHealth.emergencyBalanceCents;
    const emergencyGap = savingsHealth.emergencyGapCents;
    const monthlyFlex = savingsHealth.monthlyFlexCents;
    const progress = allocationStatuses(savingsHealth);
    const { spendAccounts } = savingsHealth.facts;
    const accountSelect = (value, onchange) => el('select', { onchange }, config.accountProfiles.map(a => el('option', { value: a.id, text: a.name, selected: value === a.id ? 'selected' : undefined })));
    const requiredSettings = el('details', { class: 'compact-settings' }, [
      el('summary', { text: '必備分配帳戶' }),
      el('div', { class: 'toolbar' }, [
        // 每個分配用途（含之後新增的）都列出來；已選的成本目標也在這裡，跟「選擇成本目標」存同一個設定
        ...ALLOCATION_PURPOSES.map(p => el('label', {}, [document.createTextNode(`${p.label}　`), accountSelect(config.dashboard[p.field], e => { config.dashboard[p.field] = e.target.value; if (p.key === 'emergency' && config.dashboard.emergencyExtraAccountId === e.target.value) config.dashboard.emergencyExtraAccountId = ''; IO.markDirty(); renderAllocationDashboard(); })])),
        // 緊急預備金可再選第二個帳戶：兩者餘額合計算預備金；每月轉入先補主帳戶，到主帳戶上限才轉第二個
        el('label', { title: '選用：兩個帳戶的餘額合計算緊急預備金；每月轉入先補主帳戶，滿了才轉第二個' }, [document.createTextNode('緊急預備金第二帳戶（選用）　'),
          el('select', { onchange: (e) => { config.dashboard.emergencyExtraAccountId = e.target.value; IO.markDirty(); renderAllocationDashboard(); } }, [
            el('option', { value: '', text: '不使用', selected: config.dashboard.emergencyExtraAccountId ? undefined : 'selected' }),
            ...config.accountProfiles.filter(a => a.id !== config.dashboard.emergencyAccountId).map(a => el('option', { value: a.id, text: a.name, selected: config.dashboard.emergencyExtraAccountId === a.id ? 'selected' : undefined }))])]),
        config.dashboard.emergencyExtraAccountId ? el('label', { title: '主帳戶放滿這個金額，每月轉入改進第二個帳戶' }, [document.createTextNode('主帳戶上限（元，0＝不設）　'),
          el('input', { type: 'number', min: '0', step: '1', class: 'mono', value: String(config.dashboard.emergencyMainCapCents / 100), 'aria-label': '主帳戶緊急預備金上限（元）',
            onchange: (e) => { const yuan = Number(e.target.value); config.dashboard.emergencyMainCapCents = Number.isFinite(yuan) && yuan > 0 ? Money.toCents(yuan) : 0; IO.markDirty(); renderAllocationDashboard(); } })]) : null,
        // 從生活費帳戶領出來的現金：餘額與生活費帳戶合計，支出算生活花費；分配與轉帳仍只到生活費帳戶
        el('label', { title: '從生活費帳戶提領的現金：餘額併入生活費帳戶、支出算生活花費；分配轉帳不含它' }, [document.createTextNode('生活費現金（從生活費帳戶提領）　'),
          el('select', { onchange: e => { config.dashboard.livingCashAccountId = e.target.value; IO.markDirty(); renderAllocationDashboard(); } }, [
            el('option', { value: '', text: '不使用', selected: config.dashboard.livingCashAccountId ? undefined : 'selected' }),
            ...config.accountProfiles.filter(a => a.id !== config.dashboard.livingAccountId).map(a => el('option', { value: a.id, text: a.name, selected: config.dashboard.livingCashAccountId === a.id ? 'selected' : undefined }))
          ])]),
        ...goals.map(g => el('label', {}, [document.createTextNode(`${g.label}（成本目標）　`), accountSelect(g.accountId, e => { config.dashboard.scenarioAccountMap[g.key] = e.target.value; IO.markDirty(); renderAllocationDashboard(); })])),
        el('label', { title: '扣款帳戶除下次要扣的錢，再多留幾個月平均扣款，防金額變動或晚入帳扣款失敗' }, [document.createTextNode('固定支出扣款帳戶緩衝（月）　'),
          el('input', { type: 'number', min: String(PLANNING_RULES.fixedBufferMonths.min), max: String(PLANNING_RULES.fixedBufferMonths.max), step: '1', class: 'mono', value: String(config.dashboard.fixedBufferMonths),
            onchange: e => { const v = Number(e.target.value); const fb = PLANNING_RULES.fixedBufferMonths; config.dashboard.fixedBufferMonths = Number.isInteger(v) && v >= fb.min && v <= fb.max ? v : fb.default; IO.markDirty(); renderAllocationDashboard(); } })])
      ]),
      // 實際生活花費從哪些帳戶算；全部取消勾選＝改回自動
      el('div', { class: 'toolbar living-spend-accounts' }, [
        document.createTextNode(`生活花費計入帳戶（${spendAccounts.auto ? '自動判斷' : '自選'}）　`),
        ...config.accountProfiles.map(a => el('label', {}, [
          el('input', { type: 'checkbox', value: a.id, checked: spendAccounts.ids.has(a.id) ? 'checked' : undefined, disabled: a.id === config.dashboard.livingCashAccountId ? 'disabled' : undefined, title: a.id === config.dashboard.livingCashAccountId ? '生活費現金一定計入' : undefined, onchange: e => { const ids = new Set(spendAccounts.ids); if (e.target.checked) ids.add(a.id); else ids.delete(a.id); config.dashboard.livingSpendAccountIds = [...ids]; IO.markDirty(); renderAllocationDashboard(); } }),
          el('span', {}, [document.createTextNode(` ${a.name}　${spendAccounts.ids.has(a.id) ? '計入' : '不計入'}`), el('small', { class: 'spend-reason', text: a.id === config.dashboard.livingCashAccountId ? '生活費現金一定計入' : (spendAccounts.reasons?.[a.id] || '') })])
        ])),
        spendAccounts.auto ? null : el('button', { type: 'button', class: 'btn small', text: '改回自動', onclick: () => { config.dashboard.livingSpendAccountIds = []; IO.markDirty(); renderAllocationDashboard(); } })
      ])
    ]);
    const optionalGoals = el('details', { class: 'compact-settings' }, [
      el('summary', { text: `選擇成本目標（已選 ${goals.length}）` }),
      ...scenarios.map(s => {
        const selected = !!config.dashboard.scenarioSelections[s.scenarioId];
        const accountId = config.dashboard.scenarioAccountMap[s.scenarioId] || config.accountProfiles[0]?.id;
        const targetMonth = scenarioTargetMonth(s);
        return el('div', { class: 'goal-picker' }, [
          el('label', {}, [el('input', { type: 'checkbox', checked: selected ? 'checked' : undefined, onchange: e => { config.dashboard.scenarioSelections[s.scenarioId] = e.target.checked; if (e.target.checked && !Validation.isValidMonth(config.dashboard.scenarioTargetMonths[s.scenarioId])) config.dashboard.scenarioTargetMonths[s.scenarioId] = targetMonth; IO.markDirty(); renderAllocationDashboard(); } }), document.createTextNode(` ${s.label}`)]),
          selected ? accountSelect(accountId, e => { config.dashboard.scenarioAccountMap[s.scenarioId] = e.target.value; IO.markDirty(); renderAllocationDashboard(); }) : null,
          selected ? targetTimeField({ label: '目標時間', modeKey: s.scenarioId, month: targetMonth, onMonth: m => { config.dashboard.scenarioTargetMonths[s.scenarioId] = m; IO.markDirty(); renderAllocationDashboard(); } }) : null
        ]);
      })
    ]);
    const selectedGoalLists = goals.length ? el('div', { class: 'selected-goals' }, goals.map(goal => {
      const scenario = scenarios.find(s => s.scenarioId === goal.key);
      const items = scenario?.items || scenario?.itemTemplate || [];
      return el('details', { class: 'compact-settings', 'data-collapse-id': `selected-goal-${goal.key}` }, [
        el('summary', { class: goal.invalid ? 'neg' : undefined, text: goal.overdue ? `${goal.label}（${goal.targetMonth} 已過，未納入分配；到「選擇成本目標」改月份）` : (goal.invalid ? goal.label + '（試算錯誤，未納入分配）' : goal.label + '清單・尚需 ' + Money.formatTWD(goal.gapCents)) }),
        items.length ? el('table', {}, [el('tbody', {}, items.map(item => el('tr', {}, [el('td', { text: item.label }), el('td', { class: 'mono', text: Money.formatTWD(item.kind === 'discount' ? -item.amountCents : item.amountCents) })])))]) : el('p', { class: 'notice', text: '此試算為固定公式型，詳細參數請至成本試算頁調整。' })
      ]);
    })) : el('div', { class: 'selected-goals' });
    const studentLoanScenario = scenarios.find(s => s.scenarioId === 'student_loan');
    const studentLoan = studentLoanScenario ? studentLoanPlan(studentLoanScenario) : null;
    const studentLoanSettings = studentLoanScenario ? ensureStudentLoanRepayment(studentLoanScenario) : null;
    const mortgageScenario = scenarios.find(s => s.scenarioId === 'buy_house');
    const mortgage = mortgageScenario ? mortgagePlan(mortgageScenario) : null;
    const mortgageSettings = mortgageScenario ? ensureMortgageSettings(mortgageScenario) : null;
    const sourceDefinitions = [
      { value: 'income', label: '收支｜月收入', amountCents: income, note: hasRecurringIncome ? '多份工作勞健保扣除後粗估合計' : '財務健檢收入' },
      { value: 'fixedExpense', label: '收支｜固定支出', amountCents: fixedExpense, note: '每月固定款項合計' },
      // 收入付完固定支出與生活費後不夠存時要講出實際存得到多少，不能只顯示規劃比率
      { value: 'recommendedSaving', label: '收支｜應儲蓄', amountCents: savingsHealth.recommendedSavingCents, note: `${savingsHealth.realistic.fundedCents < savingsHealth.recommendedSavingCents ? `收入只夠存 ${Money.formatTWD(savingsHealth.realistic.fundedCents)}（收入－固定支出－生活費）・` : ''}${savingsHealth.savingsBasis.ready ? '' : '收入或生活費是估值（還沒有完整一期實收）・'}實際可存率${savingsHealth.realistic.rate === null ? '—' : (savingsHealth.realistic.rate * 100).toFixed(1) + '%'}` },
      { value: 'dailyLiving', label: '收支｜每日生活費', amountCents: savingsHealth.dailyLivingCents, note: `${allocation.unallocatedCents > 0 ? `生活費 ${Money.formatTWD(expenses.livingCents)}＋未分配 ${Money.formatTWD(allocation.unallocatedCents)}` : '生活費預算'}，本月計畫平均；實際剩多少看分配狀態` },
      { value: 'monthlyFlex', label: '收支｜月度餘裕', amountCents: monthlyFlex, note: monthlyFlex < 0 ? '收入不夠付完支出與應儲蓄' : '付完支出、存完應儲蓄後還剩' },
      { value: 'actualSaving', label: '收支｜本期實際儲蓄', amountCents: savingsHealth.actualSavingsCents, note: savingsHealth.health.label },
      { value: 'actualSavingsRate', label: '比率｜本期儲蓄率', valueNumber: savingsHealth.actualSavingsRate, format: 'percent', note: savingsHealth.health.label },
      { value: 'attainmentRate', label: '比率｜儲蓄達成率', valueNumber: savingsHealth.attainmentRate, format: 'percent', note: `應儲蓄 ${Money.formatTWD(savingsHealth.recommendedSavingCents)}` },
      { value: 'emergencyBalance', label: '緊急預備金｜目前餘額', amountCents: emergencyBalance, note: emergencyAccountIds().map(accountName).join('＋') },
      { value: 'emergencyGap', label: `緊急預備金｜距${emergencyPlan().targetMonths}個月差額`, amountCents: emergencyGap, note: emergencyGap > 0 ? '仍需補足' : `已達${emergencyPlan().targetMonths}個月目標` }
    ];
    recurring.items.forEach(flow => sourceDefinitions.push({
      value: `flow:${flow.id}`, label: `固定項目｜${flow.name || recurringKinds[flow.kind] || '未命名'}`,
      amountCents: flow.type === 'income' ? Math.max(0, flow.netCents ?? flow.amountCents ?? 0) : Math.max(0, flow.grossCents ?? flow.amountCents ?? 0),
      note: `每月 ${flow.dayOfMonth || 1} 日・${flow.type === 'income' ? '收入' : (flow.type === 'saving' ? '儲蓄' : '應繳')}`
    }));
    const natureText = natureLabels();
    config.accountProfiles.forEach(account => sourceDefinitions.push({ value: `account:${account.id}`, label: `帳戶｜${account.name}`, amountCents: balances[account.id] || 0, note: natureText[account.nature] || '帳戶餘額' }));
    allocation.rows.forEach(row => {
      sourceDefinitions.push(
        { value: `allocation:${row.key}:needed`, label: `分配｜${row.label}・每月需要`, amountCents: row.requestedCents, note: accountName(row.accountId) },
        { value: `allocation:${row.key}:allocated`, label: `分配｜${row.label}・建議分配`, amountCents: row.allocatedCents, note: row.shortfallCents > 0 ? `尚差 ${Money.formatTWD(row.shortfallCents)}` : '足額' },
        { value: `allocation:${row.key}:shortfall`, label: `分配｜${row.label}・不足額`, amountCents: row.shortfallCents, note: row.shortfallCents > 0 ? '尚未足額' : '已足額' }
      );
    });
    // 狀態卡沿用分配表的判斷；整體狀態取最差的一列，說明列出要處理的用途
    const levelText = { ok: '正常', watch: '留意', short: '不足', none: '尚無資料' };
    const levelRank = { ok: 0, watch: 1, short: 2 };
    const statusRows = allocation.rows.map(row => ({ row, status: progress.statuses[row.key] }));
    const worst = statusRows.reduce((max, s) => Math.max(max, levelRank[s.status.level] ?? 0), 0);
    const flagged = statusRows.filter(s => (levelRank[s.status.level] ?? 0) > 0);
    const noStatusData = statusRows.length > 0 && statusRows.every(s => s.status.level === 'none');
    sourceDefinitions.push({
      value: 'allocationStatus', label: '分配｜整體狀態', format: 'status', level: noStatusData ? 'none' : Object.keys(levelRank)[worst],
      note: noStatusData ? '記帳或填帳戶餘額後開始追蹤' : (flagged.length ? flagged.map(s => `${s.row.label}${s.status.tag || levelText[s.status.level]}`).join('、') : `${statusRows.length} 項分配皆正常`)
    });
    statusRows.forEach(({ row, status }) => sourceDefinitions.push({ value: `allocation:${row.key}:status`, label: `分配｜${row.label}・狀態`, format: 'status', level: status.level, note: status.text }));
    goals.forEach(goal => sourceDefinitions.push(
      { value: `goal:${goal.key}:target`, label: `目標｜${goal.label}・總額`, amountCents: goal.targetCents, note: goal.targetMonth },
      { value: `goal:${goal.key}:saved`, label: `目標｜${goal.label}・已存`, amountCents: goal.savedCents, note: accountName(goal.accountId) },
      { value: `goal:${goal.key}:gap`, label: `目標｜${goal.label}・尚缺`, amountCents: goal.gapCents, note: goal.targetMonth }
    ));
    if (studentLoan) sourceDefinitions.push({ value: 'loan:student:payment', label: '貸款｜學貸月繳', amountCents: studentLoan.dueNowCents || studentLoan.monthlyPaymentCents, note: studentLoan.billedDueCents > 0 ? '依帳單攤還中' : `${studentLoan.repaymentStartAge} 歲起繳` });
    if (mortgage) sourceDefinitions.push(
      { value: 'loan:mortgage:payment', label: '貸款｜房貸目前月繳', amountCents: mortgage.currentPaymentCents, note: `${mortgage.repaymentStartAge} 歲起繳` },
      { value: 'loan:mortgage:normalPayment', label: '貸款｜房貸寬限後月繳', amountCents: mortgage.monthlyPaymentCents, note: '本息平均攤還' }
    );
    const sourceById = Object.fromEntries(sourceDefinitions.map(source => [source.value, source]));
    const formatCardValue = source => source.format === 'status' ? levelText[source.level] : source.format === 'percent'
      ? (source.valueNumber === null || !Number.isFinite(source.valueNumber) ? '尚無資料' : `${(source.valueNumber * 100).toFixed(1)}%`)
      : Money.formatTWD(source.amountCents);
    const summaryCards = config.dashboard.summaryCards.filter(card => card.visible !== false).map(card => {
      const source = sourceById[card.source];
      const negative = source && (source.format === 'status' ? source.level === 'short' : source.format === 'percent' ? source.valueNumber < 0 : source.amountCents < 0);
      const watch = source?.format === 'status' && source.level === 'watch';
      return el('div', { class: `summary-block dashboard-mini-card${negative ? ' negative-card' : ''}${watch ? ' watch-card' : ''}${!source ? ' missing-card' : ''}` }, [
        el('h3', { text: card.label }),
        el('p', { class: `mono dashboard-mini-value${negative ? ' neg' : ''}${watch ? ' watch' : ''}`, text: source ? formatCardValue(source) : '來源不存在' }),
        el('p', { class: 'notice', text: source?.note || '原資料已被刪除，請重新選擇來源' })
      ]);
    });
    const renderSummaryCardSettings = () => {
      const sourceOptions = selected => sourceDefinitions.map(source => el('option', { value: source.value, text: source.label, selected: selected === source.value ? 'selected' : undefined }));
      const refreshSettings = () => { summaryCardSettingsOpen = true; IO.markDirty(); renderAllocationDashboard(); };
      return el('details', {
        class: 'compact-settings editor-only',
        'data-collapse-id': 'summary-card-settings',
        open: summaryCardSettingsOpen ? 'open' : undefined,
        'data-view-ready': 'true',
        ontoggle: e => { summaryCardSettingsOpen = e.currentTarget.open; }
      }, [
        el('summary', { text: `摘要卡設定（顯示 ${summaryCards.length} 張）` }),
        el('p', { class: 'notice', text: '可搭配收支、比率、固定項目、帳戶、分配、目標與貸款；資料變動時自動更新。' }),
        ...config.dashboard.summaryCards.map(card => el('div', { class: 'summary-card-setting-row' }, [
          el('label', { class: 'inline-check' }, [el('input', { type: 'checkbox', checked: card.visible ? 'checked' : undefined, onchange: e => { card.visible = e.target.checked; refreshSettings(); } }), document.createTextNode(' 顯示')]),
          el('input', { type: 'text', value: card.label, 'aria-label': '摘要卡名稱', onchange: e => { card.label = e.target.value.trim() || sourceById[card.source]?.label.split('｜').pop() || '摘要'; refreshSettings(); } }),
          el('select', { 'aria-label': '摘要卡資料來源', disabled: card.builtIn ? 'disabled' : undefined, onchange: e => { card.source = e.target.value; card.label = sourceById[card.source]?.label.split('｜').pop() || card.label; refreshSettings(); } }, sourceOptions(card.source)),
          !card.builtIn ? el('button', { class: 'btn small danger', text: '刪除', onclick: () => { config.dashboard.summaryCards = config.dashboard.summaryCards.filter(item => item.id !== card.id); refreshSettings(); } }) : null
        ])),
        el('button', { class: 'btn small', text: '＋新增摘要卡', onclick: () => { config.dashboard.summaryCards.push({ id: `custom-${Date.now()}`, source: 'monthlyFlex', label: '月度餘裕', visible: true, builtIn: false }); refreshSettings(); } })
      ]);
    };
    const openLoanSettings = (scenarioId) => {
        config.ui.viewMode = 'detailed';
        config.ui.activeTab = 'estimator';
        config.ui.currentScenarioId = scenarioId;
        applyViewMode({ force: true });
        IO.markDirty();
        currentScenarioId = scenarioId;
        $$('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === 'estimator'));
        $$('.tab-panel').forEach(p => p.classList.toggle('active', p.id === 'panel-estimator'));
        $('#scenario-select').value = currentScenarioId; renderEstimator();
        document.querySelector('#panel-estimator')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
    // 貸款情境是內建範本，每個人都有；只有連動成固定支出或選為成本目標時才是「你的貸款」，否則首頁不列金額
    const loanInUse = (scenario, settings) => !!scenario && (!!settings?.includeAsFixedExpense || !!config.dashboard.scenarioSelections[scenario.scenarioId]);
    const showStudentLoan = loanInUse(studentLoanScenario, studentLoanSettings);
    const showMortgage = loanInUse(mortgageScenario, mortgageSettings);
    const loanOverview = el('section', { class: `loan-overview-home${showStudentLoan || showMortgage ? '' : ' editor-only'}` }, [
      el('div', { class: 'section-heading' }, [el('h3', { text: '貸款規劃' }), el('p', { class: 'notice', text: showStudentLoan || showMortgage ? '集中查看房貸與學貸；詳細參數只在成本試算調整。' : '尚未設定貸款。到成本試算勾選「自動納入帳本固定支出」，這裡會顯示月繳與狀態。' })]),
      !showStudentLoan && !showMortgage ? el('div', { class: 'toolbar' }, [
        studentLoanScenario ? el('button', { class: 'btn small', text: '設定學貸', onclick: () => openLoanSettings('student_loan') }) : null,
        mortgageScenario ? el('button', { class: 'btn small', text: '設定房貸', onclick: () => openLoanSettings('buy_house') }) : null
      ]) : null,
      showStudentLoan ? el('div', { class: 'loan-overview-row' }, [el('div', {}, [el('strong', { text: '學貸' }), ...studentLoan.billed.filter(b => b && b.status === 'repaying').map(b => el('div', {}, [
          meterRows([{ label: b.label || '帳單中的貸款', value: b.paidTerms, max: b.termMonths, text: `${b.paidTerms}／${b.termMonths} 期` }]),
          el('p', { class: 'notice', text: `待償還 ${Money.formatTWD(b.balanceCents)}・月繳 ${Money.formatTWD(b.next.paymentCents)}` })
        ])), el('p', { class: 'notice', text: studentLoan.status === 'waiting' ? `${studentLoan.repaymentStartAge} 歲起・月繳 ${Money.formatTWD(studentLoan.monthlyPaymentCents)}` : (studentLoan.status === 'repaying' ? `攤還中・月繳 ${Money.formatTWD(studentLoan.monthlyPaymentCents)}・${studentLoanSettings.includeAsFixedExpense ? '已連動帳本' : '尚未連動'}` : '估算已完成') })]), el('button', { class: 'btn small', text: '設定學貸', onclick: () => openLoanSettings('student_loan') })]) : null,
      showMortgage ? el('div', { class: 'loan-overview-row' }, [el('div', {}, [el('strong', { text: '房貸' }), el('p', { class: 'notice', text: mortgage.status === 'waiting' ? `${mortgage.repaymentStartAge} 歲起・月繳 ${Money.formatTWD(mortgage.currentPaymentCents)}` : (['grace', 'repaying'].includes(mortgage.status) ? `${mortgage.status === 'grace' ? '寬限期' : '攤還中'}・月繳 ${Money.formatTWD(mortgage.currentPaymentCents)}・${mortgageSettings.includeAsFixedExpense ? '已連動帳本' : '尚未連動'}` : '估算已完成') })]), el('button', { class: 'btn small', text: '設定房貸', onclick: () => openLoanSettings('buy_house') })]) : null
    ]);
    // 收入不是來自固定項目時，上面的數字是健檢欄位的估計值（沒改過就是預設範例），要講清楚，不能當成使用者的實際狀況
    const openIncomeSettings = () => { config.ui.viewMode = 'detailed'; applyViewMode({ force: true }); $('.tab-btn[data-tab="ledger"]')?.click(); const personal = $('#personal-settings'); const fold = personal?.closest('details'); if (fold) fold.open = true; personal?.scrollIntoView({ block: 'start' }); };
    const estimateNotice = hasRecurringIncome ? null : el('div', { class: 'estimate-notice editor-only' }, [
      el('p', { text: `收入 ${Money.formatTWD(income)} 是估計值，沒改過就是範例。` }),
      el('p', { class: 'notice', text: '到帳本設定固定收入與支出，這裡就改用你的實際數字。' }),
      el('button', { type: 'button', class: 'btn small', text: '設定收入與支出', onclick: openIncomeSettings })
    ]);
    // 帳戶數字本身有問題時，上面的狀態都建立在錯的餘額上：非信用帳戶出現負餘額（多半漏記收入或期初餘額），
    // 或緊急預備金放在不算可動用資金的帳戶（投資市價會跌、要賣出才拿得到）（2026-10-22 紅隊 #5）
    const accountBalancesNow = getAccountBalances();
    const negativeAccounts = config.accountProfiles.filter(a => a.nature !== 'credit' && (accountBalancesNow[a.id] || 0) < 0);
    const emergencyAccounts = config.accountProfiles.filter(a => emergencyAccountIds().includes(a.id));
    const accountWarnings = [
      ...negativeAccounts.map(a => `${a.name}餘額是 ${Money.formatTWD(accountBalancesNow[a.id])}：可能漏記收入或期初餘額，到「帳戶核對」更新實際餘額`),
      ...emergencyAccounts.filter(a => !isLiquidNature(a.nature)).map(a => `緊急預備金在「${a.name}」（${natureLabels()[a.nature] || a.nature}）：不算可動用資金，急用難變現，建議改放活存`)
    ].filter(Boolean);
    const accountNotice = accountWarnings.length ? el('div', { class: 'estimate-notice editor-only' }, accountWarnings.map(text => el('p', { text }))) : null;
    // 結論模式只給結論與解方（使用者不在乎過程）：一句結論、分配長條、最多 3 件要做的事；計算過程收進「怎麼算的」
    const verdict = Planning.homeVerdict({ allocation: savingsHealth.baseAllocation, emergency: savingsHealth.emergency });
    const { result: healthResult, linkedGoal, noGoal } = healthAssessment();
    const goalLine = healthResult.ok && !noGoal ? `${linkedGoal?.label || '主要目標'}：每月至少準備 ${Money.formatTWD(healthResult.monthlyGoalContribution)}` : null;
    const goalRisks = healthResult.ok ? healthResult.risks.filter(r => r.severity === 'high' && r.code.startsWith('GOAL')).map(r => r.text) : [];
    // 轉帳指示依目的帳戶合併（Planning.transferPlan），不再逐列各說一次；其他解方（確認入帳、控制花費）照列
    const habitsView = renderHabits(savingsHealth, recurring, spendAccounts);
    const incomeView = renderIncomeTarget(savingsHealth, recurring);
    // 主次分開（Planning.transferPlan 的 mustCents／saveCents）：付款缺額不轉會扣款失敗或沒錢花，先列；儲蓄錢夠再轉。
    // 轉帳不跟「要做的事」搶前 3 名，全部列在自己的區塊
    const transfers = savingsHealth.facts.noData ? [] : progress.transfers.transfers;
    // 轉帳資料：來源／目的／金額／用途標籤；租屋繳租日放進標籤，逐筆說明不顯示（結論＋數字就夠）
    // 來源帳戶（Planning.assignSources）：先薪轉帳戶，它可自由動用的錢不夠再從其他帳戶（Planning.moneyMap 的 freeCents）補，付款用先分
    const shortDate = (date) => date.slice(5).replace('-', '/');
    // 每個目的帳戶的理想 vs 實際（緊急預備金分兩帳戶時，差額記在第二個帳戶）：還差的、由現有閒錢補的各標一個小標籤
    const idealGap = {};
    allocation.rows.forEach(r => {
      const parts = r.splits || [{ accountId: r.accountId }];
      const g = (idealGap[parts[parts.length - 1].accountId] ||= { shortCents: 0, savedCents: 0 });
      g.shortCents += r.shortfallCents; g.savedCents += r.fromSavedCents || 0;
    });
    const gapChips = (id) => [idealGap[id]?.savedCents > 0 ? `含閒錢 ${Money.formatTWD(idealGap[id].savedCents)}` : null, idealGap[id]?.shortCents > 0 ? `離理想差 ${Money.formatTWD(idealGap[id].shortCents)}` : null].filter(Boolean);
    const sourced = Planning.assignSources({
      preferredId: savingsHealth.facts.mainIncome?.accountId || '',
      freeById: Object.fromEntries(savingsHealth.moneyMap.rows.map(r => [r.id, r.freeCents])),
      lines: [
        ...transfers.filter(t => t.mustCents > 0).map(t => ({ kind: 'must', toId: t.accountId, cents: t.mustCents,
          // 租屋要寫明繳租日：錢要在這天前到位
          chips: [...t.mustPurposes, ...savingsHealth.facts.rentDue.filter(r => r.accountId === t.accountId).map(r => `${shortDate(r.date)} 繳租`)] })),
        ...transfers.filter(t => t.saveCents > 0).map(t => ({ kind: 'save', toId: t.accountId, cents: t.saveCents, chips: [...t.savePurposes, ...gapChips(t.accountId)] }))
      ]
    }).map(l => ({ ...l, from: l.fromId ? accountName(l.fromId) : '其他帳戶', to: accountName(l.toId) }));
    const mustLines = sourced.filter(l => l.kind === 'must');
    const saveLines = sourced.filter(l => l.kind === 'save');
    // 依來源帳戶分組：一張卡一個來源、一列一個目的地（用途・金額）；付款用排在儲蓄前，儲蓄標明可延後
    const transferGroups = (() => {
      const groups = new Map();
      [...mustLines.map(l => ({ ...l, kind: '付款用' })), ...saveLines.map(l => ({ ...l, kind: '儲蓄・可延到下次發薪' }))].forEach(l => {
        if (!groups.has(l.from)) groups.set(l.from, []);
        groups.get(l.from).push(l);
      });
      return [...groups].map(([from, rows]) => ({ from, rows, totalCents: rows.reduce((sum, r) => sum + r.cents, 0) }));
    })();
    // 總覽（Planning.transferSummary）：應轉總額、理想 vs 實際可分配、來源帳戶可動用的錢夠不夠
    const sourceFree = Object.fromEntries(savingsHealth.moneyMap.rows.map(r => [r.name, r.freeCents]));
    const xs = Planning.transferSummary({ allocation, groups: transferGroups, sourceFreeCents: sourceFree,
      mustCents: mustLines.reduce((s, l) => s + l.cents, 0), saveCents: saveLines.reduce((s, l) => s + l.cents, 0) });
    const transferView = transferGroups.length ? el('div', { class: 'home-transfers' }, [
      el('h3', { text: `本期應轉 ${Money.formatTWD(xs.totalCents)}` }),
      el('p', { class: 'xfer-summary', text: [
        xs.mustCents ? `付款用 ${Money.formatTWD(xs.mustCents)} 先轉` : null,
        xs.saveCents ? `儲蓄 ${Money.formatTWD(xs.saveCents)} 可延到下次發薪` : null,
        // 理想＝各用途想要的；實際＝收入分得到的＋現有閒錢補的（依固定支出→生活費→緊急預備金→儲蓄→目標先後分）
        xs.fromSavedCents ? `其中 ${Money.formatTWD(xs.fromSavedCents)} 用現有閒錢補到理想` : null,
        xs.gapCents ? `理想 ${Money.formatTWD(xs.idealCents)}，實際只能分 ${Money.formatTWD(xs.actualCents)}` : null
      ].filter(Boolean).join('；') }),
      ...xs.lacks.map(l => el('p', { class: 'notice neg', text: `${l.from}可動用 ${Money.formatTWD(l.freeCents)}，不夠轉，差 ${Money.formatTWD(l.lackCents)}` })),
      ...transferGroups.map(g => el('section', { class: 'xfer-group' }, [
        el('header', { class: 'xfer-head' }, [el('span', { text: `從${g.from}轉出` }), el('span', { class: 'mono', text: Money.formatTWD(g.totalCents) })]),
        el('ul', { class: 'xfer-rows' }, g.rows.map(r => el('li', {}, [
          el('span', { class: 'xfer-to', text: r.to }),
          el('span', { class: 'xfer-chips', text: [r.kind, ...r.chips].join('・') }),
          el('span', { class: 'xfer-amt mono', text: Money.formatTWD(r.cents) })
        ])))
      ]))
    ]) : null;
    // 固定扣款帳戶檢核（只提醒、不擋）：每個有本期扣款的帳戶一列；需要的錢與缺額取自 transferPlan，不另算
    const debitChecks = savingsHealth.facts.noData ? [] : progress.transfers.checks;
    const actions = [...accountWarnings, ...verdict.fixes, ...flagged.filter(s => !s.status.transfer).map(s => s.status.action).filter(Boolean), ...goalRisks, ...habitsView.actions].slice(0, 3);
    // 生活費建議值（livingEstimate：只用帳戶核對推算，核對不足就不建議；不用逐筆明細加總），按下才寫入預算
    const living = livingEstimate(recurring, spendAccounts.ids, savingsHealth.facts.cycle.payday, savingsHealth);
    // 各固定支出扣款帳戶的最低餘額（每月預存＋緩衝），與轉帳指示、分配表同一份 Planning.fixedReserve
    const floors = fixedFloorsNow(recurring);
    // 分配圖：一條依比例分段的長條（收入＝100%，含固定支出）＋每段一行「名稱・占比・金額」；只有生活費用強調色，不足用斜線
    const allocTotal = Math.max(1, verdict.segments.reduce((sum, s) => sum + s.cents, 0));
    const pctOf = (cents) => `${Math.round(cents / allocTotal * 100)}%`;
    const stackBar = el('div', { class: 'stack-bar', role: 'img', 'aria-label': verdict.segments.map(s => `${s.label} ${pctOf(s.cents)} ${Money.formatTWD(s.cents)}`).join('、') },
      verdict.segments.map(s => {
        const part = el('span', { class: `stack-seg seg-${s.key}` });
        part.style.flexGrow = String(s.cents); // CSSOM, not a style attribute (CSP)
        return part;
      }));
    const stackList = el('ul', { class: 'stack-list' }, verdict.segments.map(s => el('li', { class: `seg-${s.key}` }, [
      el('span', { class: 'stack-swatch', 'aria-hidden': 'true' }),
      el('span', { class: 'stack-name', text: s.label }),
      el('span', { class: 'stack-pct', text: pctOf(s.cents) }),
      el('span', { class: 'stack-amt mono', text: Money.formatTWD(s.cents) })
    ])));
    const bar = el('div', { class: 'home-stack' }, [stackBar, stackList]);
    // 錢在哪裡：每個帳戶的餘額分成「已預留」與「可自由動用」，不可動用與負債另列；數字來自 savingsHealth.moneyMap（Planning.moneyMap）
    const mm = savingsHealth.moneyMap;
    const mmParts = [
      ['freeCents', '可自由動用'], ['fixedCents', '預留給本期固定支出'], ['livingCents', '預留給本期生活費'],
      ['emergencyCents', '緊急預備金（必備）'], ['bufferCents', '緩衝預備金'], ['goalCents', '目標已存'], ['lockedCents', '不可動用（投資、定存等）']
    ];
    const mmCols = ['fixedCents', 'livingCents', 'emergencyCents', 'bufferCents', 'goalCents', 'freeCents', 'lockedCents'];
    const mmTotal = mmParts.reduce((s, [k]) => s + mm.totals[k], 0);
    // 每個分類在哪些帳戶、各多少（同一份 mm.rows，與下方明細表同源）；只列有金額的帳戶，金額大的在前
    const mmAccounts = (key) => mm.rows.filter(r => r[key] > 0).sort((a, b) => b[key] - a[key]).map(r => `${r.name} ${Money.formatTWD(r[key])}`).join('・');
    const mmName = (label, key) => el('span', { class: 'stack-name' }, [document.createTextNode(label), el('small', { class: 'stack-accounts', text: mmAccounts(key) })]);
    // 各帳戶一張表（扣款檢核＋最低餘額＋存款分佈）：每個帳戶一列，欄位全保留，數字各自取自原來的唯一來源
    //   需留與缺額＝progress.transfers.checks（transferPlan）；下限＝floors（Planning.fixedReserve）；各用途＝mm.rows（Planning.moneyMap）
    const acctIds = [...new Set([...debitChecks.map(t => t.accountId), ...floors.map(f => f.accountId), ...mm.rows.filter(r => r.balanceCents).map(r => r.id)])];
    const dash = (cents, cls = '') => el('td', { class: `mono${cls}`, text: cents ? Money.formatTWD(cents) : '—' });
    const accountsView = acctIds.length ? el('details', { class: 'compact-settings', 'data-collapse-id': 'home-debit-check', open: debitChecks.some(t => t.lackCents > 0) ? 'open' : undefined }, [
      el('summary', { text: debitChecks.some(t => t.lackCents > 0) ? '有帳戶錢不夠扣款（各帳戶明細）' : `各帳戶：扣款檢核、最低餘額、錢在哪裡（緩衝 ${config.dashboard.fixedBufferMonths} 個月）` }),
      el('div', { class: 'table-scroll' }, [el('table', {}, [
        el('thead', {}, [el('tr', {}, ['帳戶', '餘額', '本期需留', '檢核', '下次扣款', '扣款前一天至少', '扣款後至少留', '本期建議多存', '固定支出', '生活費', '緊急金', '緩衝', '目標', '可動用', '不可動用'].map(h => el('th', { text: h })))]),
        el('tbody', {}, acctIds.map(id => {
          const t = debitChecks.find(x => x.accountId === id), f = floors.find(x => x.accountId === id), r = mm.rows.find(x => x.id === id);
          const bal = r ? r.balanceCents : (balances[id] || 0);
          return el('tr', {}, [
            el('td', { text: accountName(id) }),
            el('td', { class: `mono${bal < 0 || (f && bal < f.beforeCents) ? ' neg' : ''}`, text: Money.formatTWD(bal) }),
            t ? el('td', { class: 'mono', text: Money.formatTWD(t.needCents) }) : el('td', { class: 'mono', text: '—' }),
            t ? el('td', { class: `mono${t.lackCents > 0 ? ' neg' : ''}`, text: t.lackCents > 0 ? `差 ${Money.formatTWD(t.lackCents)}` : '夠' }) : el('td', { class: 'mono', text: '—' }),
            f ? el('td', { class: 'mono', text: `${f.nextDate.slice(5).replace('-', '/')}　扣 ${Money.formatTWD(f.debitCents)}${f.rents.map(x => `；${x.name} ${x.date.slice(5).replace('-', '/')}（每月 ${x.payDay} 號）繳 ${Money.formatTWD(x.cents)}`).join('')}` }) : el('td', { class: 'mono', text: '—' }),
            f ? dash(f.beforeCents) : dash(0), f ? dash(f.afterCents) : dash(0),
            dash(savingsHealth.facts.fixedEarlyByAccount[id] || 0),
            ...mmCols.map(k => dash(r ? r[k] : 0))
          ]);
        }))
      ])]),
      foldNotes('home-floors-how', '扣款欄怎麼算', [
        '扣款前一天至少＝這次要扣的整筆＋其他非月繳項目已預存的部分＋緩衝。',
        '扣款後至少留＝扣完後仍要在的預存與緩衝。',
        '年繳、季繳項目每月預存「金額÷週期」，扣款前剛好存滿。',
        '本期建議多存不強制。',
        '進度已達標但離整筆還有差距時，差額平均分到扣款前每一期。'
      ]),
      foldNotes('home-money-map-how', '各用途怎麼分', [
        '每個帳戶的錢依序保留：本期固定支出、本期生活費、緊急預備金、目標、緩衝預備金。',
        '剩下的才是可自由動用。',
        '同一筆錢只算一次，與上面的分配用同一份需求。'
      ]),
      savingsHealth.fixedFreedCents > 0 ? el('p', { class: 'notice', text: `扣款帳戶的錢已夠，本期固定支出只要補 ${Money.formatTWD(savingsHealth.fixedRequestedCents)}，省下的 ${Money.formatTWD(savingsHealth.fixedFreedCents)} 列入儲蓄。` }) : null
    ]) : null;
    const moneyMapView = mm.rows.some(r => r.balanceCents) ? el('div', { class: 'home-money-map' }, [
      el('p', { class: 'home-goal', text: `現有存款 ${Money.formatTWD(mmTotal)}，錢在這些地方` }),
      el('ul', { class: 'stack-list money-list' }, [
        ...mmParts.filter(([k]) => mm.totals[k] || k === 'freeCents').map(([k, label]) => el('li', {}, [
          mmName(label, k), el('span', { class: 'stack-amt mono', text: Money.formatTWD(mm.totals[k]) })])),
        mm.totals.fixedLackCents ? el('li', {}, [mmName('固定支出還缺（帳戶錢不夠）', 'fixedLackCents'), el('span', { class: 'stack-amt mono neg', text: Money.formatTWD(mm.totals.fixedLackCents) })]) : null,
        mm.totals.livingLackCents ? el('li', {}, [mmName('生活費還缺（帳戶錢不夠）', 'livingLackCents'), el('span', { class: 'stack-amt mono neg', text: Money.formatTWD(mm.totals.livingLackCents) })]) : null,
        mm.totals.debtCents ? el('li', {}, [mmName('負債（信用卡等）', 'debtCents'), el('span', { class: 'stack-amt mono neg', text: Money.formatTWD(mm.totals.debtCents) })]) : null
      ]),
      rateAdviceView(savingsHealth.depositAdvice)
    ]) : null;
    // 生活費是唯一能直接調的大項；放開滑桿才重算，拖動時只更新數字
    const livingFloor = expenses.derived ? 0 : q.monthlyEssentialExpenseCents;
    const livingMax = Math.max(livingFloor, income - fixedExpense, expenses.livingCents);
    const livingValue = el('strong', { class: 'mono', text: Money.formatTWD(expenses.livingCents) });
    const setLivingBudget = (cents) => { q.monthlyOtherExpenseCents = Math.max(0, cents - livingFloor); IO.markDirty(); renderHealth(); };
    // 數據對帳：同一件事的兩種算法對不上才顯示（Planning.crossChecks），平常一個字都不佔
    const failedChecks = Planning.crossChecks({ health: savingsHealth, periods: reconcilePeriods(recurring) }).filter(c => !c.ok);
    const suggestedLiving = living.suggestedCents === null ? null : Math.max(livingFloor, living.suggestedCents);
    const em = verdict.emergency;
    // 扣款帳戶不夠：只剩一行「哪個帳戶、缺多少、用在什麼」，逐帳戶表格留在編輯模式
    const lackLines = debitChecks.filter(t => t.lackCents > 0).map(t => `${accountName(t.accountId)} 差 ${Money.formatTWD(t.lackCents)}（${t.purposes.join('、')}）`);
    const debitLine = lackLines.length ? el('p', { class: 'notice neg', text: `扣款帳戶錢不夠：${lackLines.join('、')}` }) : null;
    // 人均對照可選社會人士／在學中（存在 config.ui.refGroup）
    const refGroups = REFERENCE_DATA.twPerCapitaConsumption.groups;
    const refToggle = el('div', { class: 'ref-toggle', role: 'group', 'aria-label': '人均對照' }, Object.entries(refGroups).map(([key, g]) => el('button', {
      type: 'button', class: `btn small${config.ui.refGroup === key ? ' active' : ''}`, 'aria-pressed': String(config.ui.refGroup === key), text: g.label,
      onclick: () => { config.ui.refGroup = key; IO.markDirty(); renderHealth(); }
    })));
    const overview = el('div', { class: `home-overview simple-only level-${verdict.level}` }, [
      hasRecurringIncome ? null : el('p', { class: 'home-sample' }, [document.createTextNode('目前是範例數字 '), el('button', { type: 'button', class: 'btn small', text: '設定我的收支', onclick: openIncomeSettings })]),
      // 1 結論＋要做的事
      el('p', { class: 'home-headline', text: verdict.headline }),
      el('p', { class: 'home-daily', text: `每天可花 ${Money.formatTWD(savingsHealth.dailyLivingCents)}` }),
      runwayLine(savingsHealth),
      savingModeNotice(savingsHealth),
      actions.length ? el('ol', { class: 'home-actions' }, actions.map(text => el('li', { text }))) : (transferView ? null : el('p', { class: 'home-ok', text: '目前不用做任何事' })),
      statusRows.some(s => s.status.tag === '待確認入帳') ? el('p', {}, [el('button', { type: 'button', class: 'btn small', text: '到帳本確認入帳', onclick: () => $('.tab-btn[data-tab="ledger"]')?.click() })]) : null,
      // 2 本期轉帳（含扣款不夠的一行）
      transferView,
      debitLine,
      // 3 分配
      bar,
      // 4 錢在哪裡
      moneyMapView,
      fortressSection(savingsHealth),
      failedChecks.length ? el('p', { class: 'notice neg', text: `數據對不上：${failedChecks.map(c => `${c.label}（差 ${Money.formatTWD(Math.abs(c.diffCents))}）`).join('、')}` }) : null,
      living.duplicates.length ? el('p', { class: 'notice neg', text: `可能重複記帳：${living.duplicates.map(d => `${d.date.slice(5).replace('-', '/')} ${Money.formatTWD(d.cents)}`).join('、')}，與已確認固定帳同額，餘額會重複計算；請刪其中一筆。` }) : null,
      // 5 生活費：預算滑桿、建議、三條對照線
      el('label', { class: 'home-slider' }, [
        el('span', {}, [document.createTextNode(`${allocation.rows.find(r => r.key === 'living').label}預算 `), livingValue]),
        el('input', {
          type: 'range', min: String(livingFloor / 100), max: String(Math.ceil(livingMax / 100)), step: '100', value: String(Math.round(expenses.livingCents / 100)),
          oninput: e => { livingValue.textContent = Money.formatTWD(Money.toCents(e.target.value)); },
          onchange: e => setLivingBudget(Money.toCents(e.target.value))
        })
      ]),
      suggestedLiving === null ? null : el('p', { class: 'home-suggest' }, [
        document.createTextNode(`${living.text} `),
        suggestedLiving === expenses.livingCents ? null : el('button', { type: 'button', class: 'btn small', text: `套用為預算 ${Money.formatTWD(suggestedLiving)}`, onclick: () => setLivingBudget(suggestedLiving) })
      ]),
      living.guide ? meterRows([
        { label: '歷史常態', value: living.guide.typicalPer30Cents, text: Money.formatTWD(living.guide.typicalPer30Cents) },
        living.guide.affordableCents === null ? null : { label: '付得起', value: Math.max(0, living.guide.affordableCents), text: Money.formatTWD(Math.max(0, living.guide.affordableCents)) },
        { label: '人均（不含居住）', value: living.guide.refCents, text: Money.formatTWD(living.guide.refCents) }
      ]) : null,
      living.guide ? refToggle : null
    ]);
    // 編輯模式才看的細節（結論模式不放）：說明句、習慣、收入目標、各表格、怎麼算
    // 來源標示：有實收就寫期數，沒有就明說是計畫值
    const basisIncomeText = savingsHealth.savingsBasis.incomeReal ? `最近 ${savingsHealth.savingsBasis.incomeCycles} 期實收` : '計畫值';
    const basisLivingText = savingsHealth.savingsBasis.livingReal ? '最近的實際支出' : '計畫值';
    const r = savingsHealth.realistic;
    const b = savingsHealth.savingsBasis;
    const detailExtras = el('div', { class: 'home-extras editor-only' }, [
      em.months === null ? null : el('label', { class: 'home-progress' }, [
        el('span', { text: `緊急預備金 ${em.months.toFixed(1)}／${em.targetMonths} 個月` }),
        el('progress', { max: String(em.targetMonths), value: String(Math.min(em.months, em.targetMonths)) })
      ]),
      living.hint ? el('p', { class: 'home-goal', text: living.hint }) : null,
      ...living.guideLines.map(text => el('p', { class: 'home-goal', text })),
      goalLine ? el('p', { class: 'home-goal', text: goalLine }) : null,
      habitsView.node,
      incomeView,
      accountsView,
      el('details', { class: 'compact-settings', 'data-collapse-id': 'home-how' }, [
        el('summary', { text: '怎麼算的' }),
        ...noteLines([
          `收入 ${Money.formatTWD(income)} 依序分給下列用途：`,
          '固定支出、生活費、緊急預備金、目標、緩衝。',
          '不夠分時，後面的先砍，前面的先保住。',
          ...(savingsHealth.legacyMode ? [`儲蓄率 ${(savingsHealth.rateUsed * 100).toFixed(1)}%（舊算法）。`] : [
            '實際可存率＝存得到的 ÷ 保守收入。',
            `① 保守收入 ${Money.formatTWD(r.incomeCents)}（${basisIncomeText}）`,
            `② 固定支出 ${Money.formatTWD(savingsHealth.fixedExpenseCents)}`,
            `③ 生活費 ${Money.formatTWD(b.livingCents)}（${b.livingReal ? '歷史中位數' : '計畫值'}）`,
            `④ 可存上限 ${Money.formatTWD(r.fundableCents)}＝①－②－③，最低 0。`,
            `⑤ 想存的 ${Money.formatTWD(r.wantedCents)}（緊急預備金＋目標＋緩衝）`,
            `⑥ 存得到的 ${Money.formatTWD(r.fundedCents)}＝④與⑤取小。`,
            `⑦ 實際可存率 ${(savingsHealth.rateUsed * 100).toFixed(1)}%＝⑥ ÷ ①。`,
            r.gapCents > 0 ? `想存的比存得到的多 ${Money.formatTWD(r.gapCents)}。` : '想存的金額，收入付得起。',
            b.incomeReal ? '保守收入取平均與中位數較小者。' : '還沒有完整一期實收，先用計畫值。',
            '回測：用較早幾期預測每一期可存額。',
            '當期實際存下的 ≥ 預測，算存到。',
            savingsHealth.backtest.tested > 0 ? `結果：過去 ${savingsHealth.backtest.tested} 期有 ${savingsHealth.backtest.hits} 期存到預測額。` : '結果：歷史不足，無法回測。'
          ]),
          savingsHealth.rolling.ready ? `依最近 ${savingsHealth.rolling.cycles} 期累計實得調整。` : '不足兩期，先用基準。',
          '每天可花＝生活費＋未分配的錢 ÷ 本月天數。'
        ]),
      ])
    ]);
    root.innerHTML = '';
    put(root,
      overview,
      detailExtras,
      ...(estimateNotice ? [estimateNotice] : []),
      ...(accountNotice ? [accountNotice] : []),
      el('div', { class: 'dashboard-summary editor-only' }, summaryCards.length ? summaryCards : [el('p', { class: 'notice', text: '目前未顯示摘要卡；可在摘要卡設定重新勾選。' })]),
      renderSummaryCardSettings(),
      loanOverview,
      el('p', { class: 'notice editor-only allocation-cycle', text: `本期 ${progress.cycle.start.slice(5).replace('-', '/')}～${cycleLastDay(progress.cycle.next)}・第 ${progress.cycle.elapsedDays}／${progress.cycle.totalDays} 天・` + (progress.payday ? `每月 ${progress.payday.day} 日發薪（${progress.payday.name}）` : '尚未設定固定收入，以每月 1 日起算') + '・只計已入帳的帳目' }),
      // 三欄：用途（帳戶小字）／本期分配／狀態；左側色條＝狀態，一眼看出哪列要處理
      el('div', { class: 'table-scroll editor-only' }, [el('table', { class: 'allocation-table' }, [
        el('thead', {}, [el('tr', {}, [el('th', { text: '用途' }), el('th', { text: '實際／理想' }), el('th', { text: '狀態' })])]),
        el('tbody', {}, allocation.rows.map(r => { const st = progress.statuses[r.key]; return el('tr', { class: `allocation-row level-${st.level}` }, [
          el('td', {}, [el('div', { class: 'allocation-label', text: r.label }), el('div', { class: 'allocation-account', text: r.splits ? r.splits.filter(s => s.cents > 0).map(s => `${accountName(s.accountId)} ${Money.formatTWD(s.cents)}`).join('＋') : accountName(r.accountId) }),
            !r.required ? el('div', { class: 'allocation-account', text: `目標 ${Money.formatTWD(r.targetCents)}・已有 ${Money.formatTWD(r.savedCents)}・${r.targetMonth} 前` }) : null]),
          // 實際（大字）＋理想（小字，沒達理想或有用閒錢補時才列）
          el('td', { class: 'mono allocation-amount' }, [document.createTextNode(Money.formatTWD(r.allocatedCents)),
            r.shortfallCents > 0 || r.fromSavedCents > 0 ? el('div', { class: 'allocation-ideal', text: [`理想 ${Money.formatTWD(r.requestedCents)}`, r.fromSavedCents > 0 ? `含閒錢 ${Money.formatTWD(r.fromSavedCents)}` : null].filter(Boolean).join('・') }) : null]),
          el('td', { class: `allocation-status status-${st.level}` }, (st.lines || [st.text]).slice(0, 1).map((line, i) => el('div', { class: i ? 'status-detail' : 'status-headline' }, [i || !st.tag ? null : el('span', { class: `status-tag tag-${st.level}`, text: st.tag }), document.createTextNode(line)])))
        ]); }))
      ])]),
      selectedGoalLists,
      requiredSettings, optionalGoals,
      el('div', { class: 'editor-only' }, [foldNotes('goals-table-how', '這張表怎麼算', ['建議用途會自動重算。', '不會連線或操作真實銀行帳戶。', '目標已存金額取自指定帳戶目前餘額。'])])
    );
  };

  // 健檢結論的唯一算法：首頁結論與健檢表單、編輯模式的結論卡都讀這裡
  const healthAssessment = () => {
    const q = config.quickPlan;
    const planForHealth = monthlyPlan();
    const { expenses: expensesForHealth } = planForHealth;
    const liquidBalances = getAccountBalances();
    const derivedLiquidAssets = liquidAssetsCents(liquidBalances);
    const hasAccountAssets = derivedLiquidAssets > 0 || ledger.entries.length > 0;
    if (!['month', 'age'].includes(q.goalDeadlineMode)) q.goalDeadlineMode = 'month';
    if (!Number.isFinite(q.goalTargetAge) || q.goalTargetAge <= q.currentAge) q.goalTargetAge = Math.min(120, Math.max(q.currentAge + 1, 30));
    // 舊存檔的「希望完成年齡」；新的輸入一律存成 goalTargetMonth（targetTimeField）
    const ageTargetMonth = Planning.targetMonthFrom('age', q.goalTargetAge, new Date(), q.currentAge);
    const effectiveTargetMonth = q.goalDeadlineMode === 'age' ? ageTargetMonth : q.goalTargetMonth;
    if (!['none', 'manual'].includes(q.goalScenarioId) && !scenarios.some(s => s.scenarioId === q.goalScenarioId)) q.goalScenarioId = 'none';
    const linkedGoal = scenarios.find(s => s.scenarioId === q.goalScenarioId);
    const noGoal = q.goalScenarioId === 'none';
    const linkedGoalAmount = linkedGoal ? scenarioTargetCents(linkedGoal) : (noGoal ? 0 : q.goalAmountTodayCents);
    const linkedGoalInvalid = !!linkedGoal && linkedGoalAmount === null;
    // 與首頁進度條同一算法（emergencyPlan 預設的可用餘額）。首訪沒帳戶時曾改用範例的可動用資產 5 萬，編輯模式兩處月數不一致（2026-10-22）
    const emergencyReserveCents = emergencyPlan(planForHealth).balanceCents;
    const effectivePlan = { ...q, monthlyEssentialExpenseCents: expensesForHealth.essentialCents, monthlyOtherExpenseCents: expensesForHealth.otherCents, emergencyBaseCents: expensesForHealth.emergencyBaseCents, goalTargetMonth: effectiveTargetMonth, goalAmountTodayCents: linkedGoalAmount, inflationAnnualRate: linkedGoal ? 0 : config.inflationRates.TW, monthlyNetIncomeCents: planForHealth.incomeCents, liquidAssetsCents: hasAccountAssets ? derivedLiquidAssets : q.liquidAssetsCents, emergencyReserveCents };
    return { planForHealth, derivedLiquidAssets, hasAccountAssets, effectiveTargetMonth, linkedGoal, noGoal, linkedGoalAmount, linkedGoalInvalid, result: Planning.assess(effectivePlan) };
  };

  const renderHealth = () => {
    const form = $('#health-form');
    const resultRoot = $('#health-results');
    if (!form || !resultRoot) return;
    form.innerHTML = '';
    const q = config.quickPlan;
    renderAllocationDashboard();
    const { planForHealth, derivedLiquidAssets, hasAccountAssets, effectiveTargetMonth, linkedGoal, noGoal, linkedGoalAmount, linkedGoalInvalid, result } = healthAssessment();
    const { recurring: recurringForHealth, expenses: expensesForHealth, hasRecurringIncome } = planForHealth;
    const derivedField = (label, cents, note) => el('div', { class: 'field' }, [el('label', { text: label }), el('span', { class: 'mono readonly-value', text: Money.formatTWD(cents) }), el('small', { class: 'notice', text: note })]);
    const goalSourceField = el('div', { class: 'field wide' }, [
      el('label', { text: '主要儲蓄目標來源' }),
      el('select', { onchange: e => { q.goalScenarioId = e.target.value; IO.markDirty(); renderHealth(); } }, [
        el('option', { value: 'none', text: '不設定（只看資金分配）', selected: noGoal ? 'selected' : undefined }),
        el('option', { value: 'manual', text: '自行輸入金額', selected: q.goalScenarioId === 'manual' ? 'selected' : undefined }),
        ...scenarios.map(s => el('option', { value: s.scenarioId, text: `連動成本試算・${s.label}`, selected: q.goalScenarioId === s.scenarioId ? 'selected' : undefined }))
      ]),
      el('small', { class: 'notice', text: linkedGoal ? '直接引用成本試算的目標總額；該頁更新後同步重算，不重複加計通膨。' : (noGoal ? '不另外設目標；首頁資金分配勾選的成本目標照常計算。' : '先填「如果今天完成，總共要花多少」；系統再推算完成月份需要準備的總額。') })
    ]);
    put(form,
      birthYearField(),
      numField('緊急預備金目標（月數）', q.emergencyTargetMonths, (v) => { q.emergencyTargetMonths = Math.max(PLANNING_RULES.emergencyMonths.min, Math.min(PLANNING_RULES.emergencyMonths.max, Math.trunc(v))); IO.markDirty(); renderHealth(); }),
      hasRecurringIncome ? derivedField('每月勞健保扣除後收入粗估', recurringForHealth.incomeCents, '由固定收入自動帶入') : healthMoneyField('每月勞健保扣除後收入粗估（元）', 'monthlyNetIncomeCents'),
      expensesForHealth.derived ? derivedField('每月必要支出', expensesForHealth.essentialCents, '由標為必要的固定支出每月推估自動帶入') : healthMoneyField('每月必要支出（元）', 'monthlyEssentialExpenseCents'),
      !expensesForHealth.derived && config.recurringCashFlows.some(f => f.type === 'expense') ? el('p', { class: 'notice warn', text: '固定支出全停用，首頁暫用這裡手填的數字。啟用後會自動改用固定支出。' }) : empty(),
      healthMoneyField(expensesForHealth.derived ? '固定支出以外的每月生活開銷（元）' : '每月其他支出（元）', 'monthlyOtherExpenseCents'),
      derivedField('緊急預備金計算基數（不扣補助）', expensesForHealth.emergencyBaseCents, expensesForHealth.derived ? '必要固定支出（租屋補助前）＋每月生活開銷；補助可能停發，不拿來降低預備金' : '每月必要支出'),
      hasAccountAssets ? derivedField('可動用資產', derivedLiquidAssets, '由流動性帳戶餘額自動加總；緊急預備金另看指定帳戶') : healthMoneyField('可動用資產（元）', 'liquidAssetsCents'),
      goalSourceField,
      noGoal ? empty() : linkedGoal ? (linkedGoalInvalid ? el('p', { class: 'neg', text: '成本試算目前無法計算，請先修正情境設定。' }) : derivedField('成本試算目標總額', linkedGoalAmount, '由成本試算情境自動更新')) : healthMoneyField('如果今天完成，總共要花多少（元）', 'goalAmountTodayCents'),
      noGoal ? empty() : targetTimeField({ label: '希望完成時間', modeKey: 'quickPlan', defaultMode: q.goalDeadlineMode, month: effectiveTargetMonth,
        onMonth: m => { q.goalTargetMonth = m; q.goalDeadlineMode = 'month'; IO.markDirty(); renderHealth(); } }),
      el('details', {}, [
        el('summary', { text: '進階假設（可選）' }),
        el('div', { class: 'field' }, [el('label', { text: '台灣年通膨率（小數，成本試算共用）' }), el('input', { type: 'number', step: '0.001', value: config.inflationRates.TW, onchange: (e) => { config.inflationRates.TW = Number(e.target.value); IO.markDirty(); renderAll(); } })]),
        el('div', { class: 'field' }, [el('label', { text: '名目年報酬率（小數）' }), el('input', { type: 'number', step: '0.001', value: q.nominalReturnAnnualRate, onchange: (e) => { q.nominalReturnAnnualRate = Number(e.target.value); IO.markDirty(); renderHealth(); } })]),
        el('p', { class: 'notice' }, [document.createTextNode(`預設 ${(REFERENCE_DATA.inflation.TW.annualRate * 100).toFixed(2)}%：${REFERENCE_DATA.inflation.TW.label}（${REFERENCE_DATA.inflation.TW.source}，${REFERENCE_DATA.inflation.TW.observedThrough}）。可手動覆寫。 `), el('a', { href: REFERENCE_DATA.inflation.TW.sourceUrl, target: '_blank', rel: 'noopener', text: '官方來源' })])
      ])
    );
    const allocationNow = currentMonthSavingsHealth();
    resultRoot.innerHTML = '';
    if (!result.ok) {
      resultRoot.append(el('h3', { text: '請修正輸入' }), el('ul', {}, result.errors.map(e => el('li', { class: 'neg', text: e.message }))));
      return;
    }
    const pct = (v) => v === null ? '無法計算' : `${Math.round(v * 100)}%`;
    const [goalYear, goalMonth] = String(effectiveTargetMonth || '').split('-');
    const goalDeadlineLabel = goalYear && goalMonth ? `${goalYear} 年 ${Number(goalMonth)} 月主要儲蓄目標` : '主要儲蓄目標';
    put(resultRoot,
      el('div', { class: 'health-grid' }, [
        // 跟摘要卡「應儲蓄／月度餘裕」不同：這裡是還沒分配儲蓄前，收入扣掉支出最多能存多少
        el('div', { class: 'summary-block highlight' }, [el('h3', { text: '每月最多可存' }), el('p', { class: `mono big${result.monthlySurplus < 0 ? ' neg' : ''}`, text: Money.formatTWD(result.monthlySurplus) }), el('p', { text: `收入扣固定支出與生活費・占收入 ${pct(result.savingsRate)}（目前建議 ${(allocationNow.rateUsed * 100).toFixed(1)}%）` }), el('p', { class: 'notice', text: `＝上方應儲蓄 ${Money.formatTWD(allocationNow.recommendedSavingCents)}＋月度餘裕 ${Money.formatTWD(allocationNow.monthlyFlexCents)}` })]),
        el('div', { class: 'summary-block highlight' }, [el('h3', { text: '緊急預備金' }), el('p', { class: 'mono big', text: result.emergencyMonths === null ? '無法計算' : `${result.emergencyMonths.toFixed(1)} 個月` }), el('p', { text: `距 ${result.emergencyTargetMonths} 個月目標差 ${Money.formatTWD(result.emergencyGap)}` })]),
        noGoal ? null : el('div', { class: 'summary-block highlight' }, [el('h3', { text: linkedGoal ? `${linkedGoal.label}・需準備總額` : goalDeadlineLabel }), el('p', { class: 'mono big', text: Money.formatTWD(result.futureGoal) }), el('p', { class: result.monthsToGoal <= 0 ? 'neg' : undefined, text: result.monthsToGoal <= 0 ? `期限 ${effectiveTargetMonth} 已到或已過：要一次備齊 ${Money.formatTWD(result.monthlyGoalContribution)}，請確認完成月份` : `${linkedGoal ? '直接引用成本試算結果' : '由今天的總花費按通膨推算'}・每月至少準備 ${Money.formatTWD(result.monthlyGoalContribution)}` })]),
        noGoal ? el('div', { class: 'summary-block highlight' }, [el('h3', { text: '主要儲蓄目標' }), el('p', { class: 'mono big', text: '未設定' }), el('p', { text: '可在編輯模式的「進階財務健檢與假設」設定；資金分配勾選的成本目標照常計算' })]) : null,
        el('div', { class: 'summary-block highlight editor-only' }, [el('h3', { text: '實質報酬假設' }), el('p', { class: 'mono big', text: pct(result.realAnnualReturnRate) }), el('p', { text: '由名目報酬扣除通膨影響' })])
      ]),
      noGoal ? empty() : el('h3', { class: 'editor-only', text: '固定情境' }),
      noGoal ? empty() : el('div', { class: 'table-scroll editor-only' }, [el('table', { class: 'scenario-table' }, [
        el('thead', {}, [el('tr', {}, [el('th', { text: '情境' }), el('th', { text: '通膨後目標' }), el('th', { text: '扣緊急預備金後可用' }), el('th', { text: '每月所需' }), el('th', { text: '結果' })])]),
        el('tbody', {}, result.scenarios.map(s => el('tr', {}, [el('td', { text: s.label }), el('td', { class: 'mono', text: Money.formatTWD(s.futureGoalCents) }), el('td', { class: 'mono', text: Money.formatTWD(s.monthlyCapacityCents) }), el('td', { class: 'mono', text: Money.formatTWD(s.monthlyRequiredCents) }), el('td', { class: s.feasible ? '' : 'neg', text: s.feasible ? '可行' : '無法如期' })])))
      ])]),
      el('h3', { text: '主要風險' }),
      result.risks.length ? el('ul', {}, result.risks.map(r => el('li', { class: r.severity === 'high' ? 'neg' : '', text: r.text }))) : el('p', { text: '目前固定檢查未發現高風險；仍須定期更新收入、支出與假設。' })
    );
  };

  let lastRateByCurrency = {}; // session 記憶，不持久化
  let editingFloatingId = null; // 浮動收支表單正在編輯的帳目 id；null＝新增模式
  let editingEntryId = null; // 一般帳目表單正在編輯的帳目 id；null＝新增模式
  const startFloatingEdit = (id) => { editingFloatingId = id; renderFloating(); $('#floating-view')?.scrollIntoView({ block: 'start' }); };
  // 浮動帳目欄位不同，交給浮動收支表單；其他帳目帶回帳本表單
  const startEntryEdit = (entry) => {
    if (entry.floating) { startFloatingEdit(entry.id); return; }
    editingEntryId = entry.id;
    renderLedgerForm();
    renderLedgerList();
    $('#ledger-form').scrollIntoView({ block: 'start' });
  };
  const stopEntryEdit = () => { editingEntryId = null; renderLedgerForm(); renderLedgerList(); };
  // 預測帳目走「確認入帳」；推算轉帳改了會在下次重算被蓋掉，所以兩者不給編輯
  const canEditEntry = (e) => e.status !== 'projected' && !e.inferredFromSnapshot;
  // 前一個月初到下個月底的固定項目排程，供新增帳目「對應固定項目」選擇
  const linkableFlowEvents = (type) => {
    const t = new Date(), ymd = (y, m, d) => Money.ymd(new Date(y, m, d));
    return Planning.linkableFlowEvents({ entries: ledger.entries, items: recurringSummary().items, type,
      from: ymd(t.getFullYear(), t.getMonth() - 1, 1), to: ymd(t.getFullYear(), t.getMonth() + 2, 0) });
  };

  const flowOptionText = ev => `${ev.date} ${ev.item.name || '固定項目'}（${Money.formatTWD(ev.cents)}）${ev.recorded ? `・已記 ${ev.recorded} 筆，再記一筆` : ''}`;

  // ================= 帳本 Tab =================
  const renderLedgerForm = () => {
    ensureCurrentShape();
    const wrap = $('#ledger-form');
    wrap.innerHTML = '';
    const typeSel = el('select', { id: 'f-type' }, [
      el('option', { value: 'expense', text: '支出' }),
      el('option', { value: 'income', text: '收入' }),
      el('option', { value: 'transfer', text: '帳戶轉帳' }),
      el('option', { value: 'wishlist', text: '願望清單' })
    ]);
    const dateInput = el('input', { type: 'date', id: 'f-date', value: localToday() });
    const catSel = el('select', { id: 'f-category' },
      config.categories.map((c) => el('option', { value: c, text: c })));
    const accSel = el('select', { id: 'f-account' },
      config.accountProfiles.map((a) => el('option', { value: a.id, text: `${a.name}（${natureLabels()[a.nature] || a.nature}）` })));
    const toAccSel = el('select', { id: 'f-to-account' },
      config.accountProfiles.map((a) => el('option', { value: a.id, text: `${a.name}（${natureLabels()[a.nature] || a.nature}）` })));
    const amountInput = el('input', { type: 'number', id: 'f-amount', step: '1', placeholder: '金額（原始幣別，支出可留正數，系統自動處理正負號）' });
    const currencySel = el('select', { id: 'f-currency' }, [
      el('option', { value: 'TWD', text: 'TWD 台幣' }),
      el('option', { value: 'EUR', text: 'EUR 歐元' }),
      el('option', { value: 'JPY', text: 'JPY 日圓' }),
      el('option', { value: 'USD', text: 'USD 美元' })
    ]);
    const rateInput = el('input', { type: 'number', id: 'f-rate', step: '0.0001', placeholder: '當下匯率（1 單位 = ? 台幣）' });
    const rateField = el('div', { class: 'field', id: 'f-rate-field' }, [el('label', { text: '台幣匯率' }), rateInput]);
    rateField.style.display = 'none';
    currencySel.addEventListener('change', () => {
      const c = currencySel.value;
      if (c === 'TWD') { rateField.style.display = 'none'; }
      else { rateField.style.display = ''; rateInput.value = lastRateByCurrency[c] || ''; }
    });

    const incomeSourceSel = el('select', { id: 'f-income-source' }, [
      el('option', { value: '薪資', text: '薪資' }),
      el('option', { value: '接案', text: '接案' }),
      el('option', { value: '其他', text: '其他' })
    ]);
    const incomeSourceField = el('div', { class: 'field', id: 'f-income-source-field' }, [el('label', { text: '收入來源' }), incomeSourceSel]);

    const essentialChk = el('label', {}, [
      el('input', { type: 'checkbox', id: 'f-essential', checked: 'checked' }), document.createTextNode(' 必要支出')
    ]);
    const reimbChk = el('label', {}, [
      el('input', { type: 'checkbox', id: 'f-reimb' }), document.createTextNode(' 可報銷')
    ]);
    const noteInput = el('input', { type: 'text', id: 'f-note', placeholder: '備註' });
    const feeInput = el('input', { type: 'number', id: 'f-fee', min: '0', step: '1', placeholder: '手續費（同幣別，另外加收、同帳戶一起扣）' });
    const feeField = el('div', { class: 'field', id: 'f-fee-field' }, [el('label', { text: '手續費' }), feeInput]);
    // 對應固定項目：把這筆當成該月固定收支的實際入帳（取代排程那一筆，不會重複扣），可改金額與日期；不算生活花費
    const flowSel = el('select', { id: 'f-flow' });
    const flowField = el('div', { class: 'field wide', id: 'f-flow-field' }, [el('label', { text: '對應固定項目' }), flowSel]);
    const fillFlowChoices = () => {
      const t = typeSel.value;
      flowSel.innerHTML = '';
      flowSel.append(el('option', { value: '', text: '不對應（一般帳目）' }));
      for (const ev of linkableFlowEvents(t)) flowSel.append(el('option', { value: ev.id, text: flowOptionText(ev) }));
      flowField.style.display = t === 'expense' || t === 'income' ? '' : 'none';
    };
    flowSel.addEventListener('change', () => {
      const ev = linkableFlowEvents(typeSel.value).find(x => x.id === flowSel.value);
      if (!ev) return;
      dateInput.value = ev.date;
      if (ev.accountId) accSel.value = ev.accountId;
      currencySel.value = 'TWD';
      rateField.style.display = 'none';
      const fee = ev.type === 'expense' ? Money.flowFeeCents(ev.item) : 0;
      amountInput.value = ev.recorded ? '' : String((ev.cents - fee) / 100);
      feeInput.value = fee ? String(fee / 100) : '';
    });
    const editing = ledger.entries.find(e => e.id === editingEntryId) || null;
    if (!editing) editingEntryId = null;
    const addBtn = el('button', { class: 'btn primary', text: editing ? '儲存修改' : '新增紀錄', onclick: addEntry });
    const editNote = editing ? el('p', { class: 'notice', role: 'status', text: `正在編輯 ${editing.date} 這筆，改完按「儲存修改」。` }) : null;
    const cancelBtn = editing ? el('button', { type: 'button', class: 'btn', text: '取消', onclick: stopEntryEdit }) : null;

    const catField = el('div', { class: 'field', id: 'f-category-field' }, [el('label', { text: '分類' }), catSel]);
    const accField = el('div', { class: 'field', id: 'f-account-field' }, [el('label', { text: '帳戶' }), accSel]);
    const toAccField = el('div', { class: 'field', id: 'f-to-account-field' }, [el('label', { text: '轉入帳戶' }), toAccSel]);

    typeSel.addEventListener('change', () => {
      const t = typeSel.value;
      catField.style.display = (t === 'income' || t === 'transfer') ? 'none' : '';
      accField.style.display = t === 'wishlist' ? 'none' : '';
      accField.querySelector('label').textContent = t === 'transfer' ? '轉出帳戶' : '帳戶';
      toAccField.style.display = t === 'transfer' ? '' : 'none';
      $('#f-essential-field').style.display = t === 'expense' ? '' : 'none';
      $('#f-reimb-field').style.display = t === 'expense' ? '' : 'none';
      incomeSourceField.style.display = t === 'income' ? '' : 'none';
      feeField.style.display = t === 'expense' ? '' : 'none';
      fillFlowChoices();
    });

    put(wrap,
      el('div', { class: 'field' }, [el('label', { text: '類型' }), typeSel]),
      el('div', { class: 'field' }, [el('label', { text: '日期' }), dateInput]),
      catField, accField, toAccField,
      el('div', { class: 'field' }, [el('label', { text: '幣別' }), currencySel]),
      el('div', { class: 'field' }, [el('label', { text: '金額' }), amountInput]),
      feeField,
      rateField,
      flowField,
      incomeSourceField,
      el('div', { class: 'field', id: 'f-essential-field' }, [essentialChk]),
      el('div', { class: 'field', id: 'f-reimb-field' }, [reimbChk]),
      el('div', { class: 'field wide' }, [el('label', { text: '備註' }), noteInput]),
      editNote, addBtn, cancelBtn
    );
    accField.style.display = '';
    toAccField.style.display = 'none';
    incomeSourceField.style.display = 'none';
    fillFlowChoices();
    if (editing) fillEntryForm(editing);
  };

  // 把舊帳目帶回目前的表單；分類等已從設定移除的值也保留成選項，存檔時不會被悄悄換掉
  const fillEntryForm = (entry) => {
    const pick = (id, value) => {
      const sel = $(id);
      if (!value) return;
      if (![...sel.options].some(o => o.value === value)) sel.append(el('option', { value, text: accountName(value) || value }));
      sel.value = value;
    };
    const typeSel = $('#f-type');
    typeSel.value = entry.type;
    typeSel.dispatchEvent(new Event('change'));
    // 固定項目的實際入帳：類型跟著固定項目，不能改
    typeSel.disabled = !!entry.recurringFlowId;
    if (entry.recurringFlowId) $('#f-flow-field').style.display = 'none';
    $('#f-date').value = entry.date;
    pick('#f-category', entry.category);
    pick('#f-account', entry.type === 'transfer' ? entry.fromAccount : entry.account);
    // 原本沒填的欄位保持沒填：不然下拉選單的第一項會在存檔時被悄悄寫進去
    const keepBlank = (id) => { $(id).prepend(el('option', { value: '', text: '（未指定）' })); $(id).value = ''; };
    if (!entry.category && (entry.type === 'expense' || entry.type === 'wishlist')) keepBlank('#f-category');
    if (!entry.account && (entry.type === 'expense' || entry.type === 'income')) keepBlank('#f-account');
    if (!entry.incomeSource && entry.type === 'income') keepBlank('#f-income-source');
    pick('#f-to-account', entry.toAccount);
    pick('#f-currency', entry.currency || 'TWD');
    pick('#f-income-source', entry.incomeSource);
    $('#f-rate-field').style.display = (entry.currency || 'TWD') === 'TWD' ? 'none' : '';
    $('#f-rate').value = (entry.currency || 'TWD') === 'TWD' ? '' : String(entry.rateToTWD);
    $('#f-amount').value = String(Math.abs(entry.amountCents) / 100);
    $('#f-fee').value = entry.feeCents ? String(entry.feeCents / 100) : '';
    $('#f-essential').checked = entry.type === 'expense' ? !!entry.essential : true;
    $('#f-reimb').checked = entry.reimbursable === true;
    $('#f-note').value = entry.note || '';
  };

  const addEntry = () => {
    const type = $('#f-type').value;
    const rawAmount = Number($('#f-amount').value || 0);
    if (!rawAmount) { alert('請輸入金額'); return; }
    const currency = $('#f-currency').value;
    let rateToTWD = 1;
    if (currency !== 'TWD') {
      rateToTWD = Number($('#f-rate').value || 0);
      if (!rateToTWD) { alert('請輸入這筆的當下匯率'); return; }
      lastRateByCurrency[currency] = rateToTWD;
    }
    const amountYuan = type === 'expense' ? -Math.abs(rawAmount) : Math.abs(rawAmount);
    if (type === 'transfer' && $('#f-account').value === $('#f-to-account').value) { alert('轉出與轉入帳戶不可相同'); return; }
    const rawFee = type === 'expense' ? Number($('#f-fee').value || 0) : 0;
    if (!Number.isFinite(rawFee) || rawFee < 0) { alert('手續費不可為負數'); return; }
    if (!Validation.isValidDate($('#f-date').value)) { alert('請選擇日期'); return; }
    const editing = ledger.entries.find(e => e.id === editingEntryId) || null;
    const linked = editing?.recurringFlowId ? undefined : linkableFlowEvents(type).find(ev => ev.id === $('#f-flow').value);
    if (linked && currency !== 'TWD') { alert('對應固定項目的帳目請用台幣記'); return; }
    const entry = {
      id: linked ? linked.id : createEntryId(),
      ...(linked ? { recurringFlowId: linked.flowId } : {}),
      ...(rawFee ? { feeCents: Money.toCents(rawFee) } : {}),
      date: $('#f-date').value,
      type,
      category: type === 'income' ? null : $('#f-category').value || null,
      account: type === 'wishlist' ? null : $('#f-account').value || null,
      fromAccount: type === 'transfer' ? $('#f-account').value : null,
      toAccount: type === 'transfer' ? $('#f-to-account').value : null,
      currency, rateToTWD,
      amountCents: Money.toCents(amountYuan),
      incomeSource: type === 'income' ? $('#f-income-source').value || null : null,
      essential: type === 'expense' ? $('#f-essential').checked : null,
      reimbursable: type === 'expense' ? $('#f-reimb').checked : null,
      status: type === 'wishlist' ? 'want' : 'realized',
      note: $('#f-note').value
    };
    // 對應固定項目＝取代同 id 的預測帳目（改成這筆實際入帳），不是另加一筆
    if (linked) {
      ledger.entries = ledger.entries.filter(e => e.id !== linked.id);
      entry.category = type === 'income' ? null : '固定支出';
      entry.essential = type === 'expense' ? linked.item.essential !== false : null;
    }
    if (editing) {
      saveEditedEntry(editing, entry, linked);
      return;
    }
    ledger.entries.push(entry);
    syncInferredTransfers();
    IO.markDirty();
    $('#f-amount').value = '';
    $('#f-fee').value = '';
    $('#f-flow').value = '';
    $('#f-note').value = '';
    // 剛對應過的固定項目不能再選：重建選單
    if (linked) renderLedgerForm();
    renderLedger();
  };

  // 存回同一筆（同 id、原位置），表單沒有的欄位照舊；改成對應固定項目時，換成那一筆固定收支的實際入帳
  const saveEditedEntry = (editing, entry, linked) => {
    const { feeCents, ...kept } = editing;
    const next = { ...kept, ...entry, id: linked ? linked.id : editing.id };
    if (editing.type === 'wishlist' && entry.type === 'wishlist') next.status = editing.status;
    ledger.entries = ledger.entries.filter(e => e === editing || e.id !== next.id);
    ledger.entries[ledger.entries.indexOf(editing)] = next;
    editingEntryId = null;
    syncInferredTransfers();
    IO.markDirty();
    renderLedgerForm();
    renderLedger();
  };

  const deleteEntry = (id) => {
    // 使用者刪掉自動推算的轉帳＝不同意這個推算，記下來不再自動補回
    if (ledger.entries.find(e => e.id === id)?.inferredFromSnapshot) ledger.dismissedInferred = [...(ledger.dismissedInferred || []), id];
    ledger.entries = ledger.entries.filter((e) => e.id !== id);
    syncInferredTransfers();
    IO.markDirty();
    // 正在編輯的那筆被刪掉：表單回到新增模式，否則按「儲存修改」會把它加回來
    if (id === editingEntryId) stopEntryEdit();
    renderLedger();
  };
  // 固定項目產生的預測帳目要能確認成已入帳：分配狀態的「已付／已轉入」與帳戶餘額只算已入帳的帳目
  // 實付金額不同時在同一列改金額再確認；刪掉本月預測帳目會在下次重算時再長出來，不能用「刪除後重記」
  const confirmEntry = (id, actualYuan) => {
    const entry = ledger.entries.find((e) => e.id === id);
    if (!entry || entry.status !== 'projected') return;
    const cents = Math.round(Number(actualYuan) * 100);
    if (Number.isFinite(cents) && cents > 0) entry.amountCents = entry.amountCents < 0 ? -cents : cents;
    entry.status = 'realized';
    entry.note = String(entry.note || '').replace(/（[^（）]*預測[^（）]*）$/, '');
    syncInferredTransfers();
    IO.markDirty();
    renderAll();
  };

  const renderLedgerList = () => {
    const body = $('#ledger-table-body');
    body.innerHTML = '';
    const older = $('#ledger-older');
    older.innerHTML = '';
    const sorted = [...ledger.entries].sort((a, b) => (a.date < b.date ? 1 : -1));
    // 只直接列近 3 個月；更舊的按年月收起來，資料累積數年頁面也不變長
    const split = Money.splitRecentMonths(sorted, (e) => e.date, localToday(), 3);
    const entryRow = (e) => {
      const typeLabel = { expense: '支出', income: '收入', wishlist: '願望', transfer: '轉帳' }[e.type];
      const currency = e.currency || 'TWD';
      const twdEquivalent = Money.entryTWDCents(e);
      const amountCell = twdEquivalent !== null && currency !== 'TWD'
        ? el('td', {}, [
            el('div', { class: e.amountCents < 0 ? 'neg mono' : 'mono', text: Money.formatMoney(e.amountCents, currency) }),
            el('div', { class: 'mono notice', text: '≈ ' + Money.formatMoney(twdEquivalent, 'TWD') })
          ])
        : el('td', { class: e.amountCents < 0 ? 'neg mono' : 'mono', text: Money.formatMoney(e.amountCents, currency) });
      return el('tr', { 'data-entry-id': e.id, class: e.id === editingEntryId ? 'editing' : null }, [
        el('td', {}, [document.createTextNode(e.date), e.status === 'projected' ? el('span', { class: 'badge', text: '預測' }) : null]),
        el('td', { text: e.floating ? `浮動${typeLabel}（${e.nature}）` : typeLabel + (e.type === 'income' && e.incomeSource ? `（${e.incomeSource}）` : '') }),
        el('td', { text: e.type === 'transfer' ? `${accountName(e.fromAccount)} → ${accountName(e.toAccount)}` : ([e.category, e.account ? accountName(e.account) : null].filter(Boolean).join('／') || '—') }),
        amountCell,
        el('td', { text: e.type === 'expense' ? (e.essential ? '必要' : '非必要') : '—' }),
        el('td', { text: e.type === 'expense' ? (e.reimbursable ? '可報銷' : '—') : '—' }),
        el('td', { text: [e.note, e.feeCents > 0 ? `含手續費 ${Money.formatMoney(e.feeCents, currency)}` : '', e.recurringFlowId && e.status === 'realized' ? '固定項目實際入帳' : ''].filter(Boolean).join('・') }),
        el('td', {}, [e.status === 'projected' ? el('input', { type: 'number', min: '1', step: '1', class: 'confirm-amount', 'aria-label': '實際金額（元）', value: String(Math.abs(e.amountCents) / 100) }) : null, e.status === 'projected' ? el('button', { class: 'btn small', text: '確認入帳', onclick: (ev) => confirmEntry(e.id, ev.target.parentElement.querySelector('.confirm-amount')?.value) }) : null, canEditEntry(e) ? el('button', { type: 'button', class: 'btn small', text: '編輯', onclick: () => startEntryEdit(e) }) : null, el('button', { class: 'btn small danger', text: '刪除', onclick: () => deleteEntry(e.id) })])
      ]);
    };
    for (const e of split.recent) body.appendChild(entryRow(e));
    const headers = ['日期', '類型', '分類/帳戶', '金額', '必要性', '可報銷', '備註', ''];
    for (const group of split.older) {
      older.appendChild(el('details', { class: 'compact-settings', 'data-collapse-id': `ledger-older-${group.ym}` }, [
        el('summary', { text: `${group.ym}（${group.rows.length} 筆）` }),
        el('div', { class: 'table-scroll' }, [el('table', {}, [
          el('thead', {}, [el('tr', {}, headers.map((h) => el('th', { text: h })))]),
          el('tbody', {}, group.rows.map(entryRow))
        ])])
      ]));
    }
  };

  const renderLedgerSummary = () => {
    const box = $('#ledger-summary');
    box.innerHTML = '';
    const ledgerCheck = Validation.validateLedger(ledger);
    if (!ledgerCheck.valid) {
      box.append(el('h3', { class: 'neg', text: '帳本資料無法安全加總' }), el('ul', {}, ledgerCheck.errors.map(e => el('li', { class: 'neg', text: `${e.path}：${e.message}` }))));
      return;
    }

    const balancesById = getAccountBalances();
    // 總覽與趨勢只算已發生的帳目；預計帳目另在帳本列表顯示，不混進實際金額
    const realized = ledger.entries.filter((e) => e.status !== 'projected');
    const nonEssential = Money.sumLedger(realized.filter((e) => e.essential === false)).expenseCents;
    const reimbursable = Money.sumLedger(realized.filter((e) => e.reimbursable)).expenseCents;
    // 可動用資金＝流動性帳戶餘額（含期初餘額），與首頁健檢同一算法
    const available = liquidAssetsCents(balancesById);
    const savingsHealth = currentMonthSavingsHealth();
    const expenseAverages = Money.calcExpenseAverages(realized);

    const money = (cents, cls = '') => el('td', { class: `mono${cls}${cents < 0 ? ' neg' : ''}`, text: Money.formatTWD(cents) });
    const headRow = (labels) => el('thead', {}, [el('tr', {}, labels.map(h => el('th', { text: h })))]);
    // 以帳戶 id 列出（同名帳戶不會互蓋）；沒指定帳戶的收支不在任何餘額裡，另列一行讓數字對得起來
    const unassigned = Money.sumLedger(realized.filter((e) => !e.account)).netCents;
    const balanceRows = config.accountProfiles.map(a => [a.name, balancesById[a.id] || 0]);
    if (unassigned) balanceRows.push(['沒指定帳戶（未算進任何帳戶）', unassigned]);
    const balanceBlock = el('div', { class: 'summary-block detail-only' }, [
      el('h3', { text: '各帳戶目前餘額' }),
      el('p', { class: 'notice', text: '最近核對或期初餘額，加收入、減支出、加減轉帳。' }),
      el('table', {}, [el('tbody', {}, balanceRows.map(([name, cents]) => el('tr', {}, [el('td', { text: name }), money(cents)])))])
    ]);

    const byMonth = Money.ledgerTotals(realized, (e) => e.date?.slice(0, 7));
    const byYear = Money.ledgerTotals(realized, (e) => e.date?.slice(0, 4));
    const monthBlock = el('div', { class: 'summary-block detail-only' }, [
      el('h3', { text: '月度彙總' }),
      el('p', { class: 'notice', text: '只加總已入帳的逐筆帳目，按日曆月。' }),
      el('p', { class: 'notice', text: '帳戶核對的總收支由餘額推算，兩者可能不同。' }),
      el('div', { class: 'table-scroll' }, [el('table', {}, [headRow(['月份', '收入', '支出', '收支相抵']),
        el('tbody', {}, Object.keys(byMonth).sort().map(m => el('tr', {}, [el('td', { text: m }),
          money(byMonth[m].incomeCents), money(byMonth[m].expenseCents), money(byMonth[m].netCents)])))])])
    ]);
    const years = Object.keys(byYear).sort();
    const annualRows = years.map((year, index) => {
      const row = byYear[year];
      const previous = byYear[years[index - 1]];
      return el('tr', {}, [el('td', { text: year }), money(row.incomeCents), money(row.expenseCents), money(row.netCents),
        previous ? money(row.netCents - previous.netCents) : el('td', { class: 'mono', text: '—' })]);
    });
    const annualBlock = el('details', { class: 'summary-block compact-settings detail-only' }, [el('summary', { text: '年度收支與淨現金流' }),
      annualRows.length ? el('div', { class: 'table-scroll' }, [el('table', {}, [headRow(['年度', '收入', '支出', '淨現金流', '較前期']),
        el('tbody', {}, annualRows)])]) : el('p', { class: 'notice', text: '尚無收支資料。' })]);
    const pick = (key) => Object.fromEntries(Object.entries(byMonth).map(([m, row]) => [m, row[key]]));
    const trendSVG = Money.buildTrendChartSVG(pick('expenseCents'), pick('incomeCents'));

    const trendBlock = el('div', { class: 'summary-block detail-only' }, [
      el('h3', { text: '趨勢總覽（紅色長條＝月支出，綠線＝月收入）' })
    ]);
    const trendChartHolder = el('div', {});
    trendChartHolder.innerHTML = trendSVG;
    trendBlock.appendChild(trendChartHolder);
    const expenseAverageBlock = el('div', { class: 'summary-block detail-only' }, [
      el('h3', { text: `分類花費分析・平均 ${expenseAverages.monthCount} 個月` }),
      foldNotes('ledger-avg-how', '平均怎麼算', ['月份從第一筆到最後一筆支出連續算。', '沒有消費的月份也算進去。', '占比以全部支出為分母。']),
      expenseAverages.rows.length ? el('div', { class: 'table-scroll' }, [el('table', {}, [
        el('thead', {}, [el('tr', {}, [el('th', { text: '分類' }), el('th', { text: '累計花費' }), el('th', { text: '平均每月' }), el('th', { text: '占全部支出' })])]),
        el('tbody', {}, expenseAverages.rows.map(row => el('tr', {}, [el('td', { text: row.label }), el('td', { class: 'mono', text: Money.formatTWD(row.totalCents) }), el('td', { class: 'mono', text: Money.formatTWD(row.monthlyAverageCents) }), el('td', { class: 'mono', text: `${(row.share * 100).toFixed(1)}%` })])))
      ])]) : el('p', { class: 'notice', text: '尚無支出資料。' })
    ]);

    put(box,
      el('div', { class: 'health-grid' }, [
        el('div', { class: 'summary-block highlight' }, [el('h3', { text: '本期實際儲蓄（發薪週期）' }), el('p', { class: 'mono big', text: Money.formatTWD(savingsHealth.actualSavingsCents) })]),
        el('div', { class: 'summary-block highlight' }, [el('h3', { text: '本期儲蓄率' }), el('p', { class: 'mono big', text: savingsHealth.actualSavingsRate === null ? '尚無收入' : `${(savingsHealth.actualSavingsRate * 100).toFixed(1)}%` }), el('p', { class: `notice health-${savingsHealth.health.level}`, text: savingsHealth.health.label })]),
        el('div', { class: 'summary-block highlight' }, [el('h3', { text: '月儲蓄達成率' }), el('p', { class: 'mono big', text: savingsHealth.attainmentRate === null ? '—' : `${Math.max(0, savingsHealth.attainmentRate * 100).toFixed(0)}%` }), el('p', { class: 'notice', text: `應儲蓄 ${Money.formatTWD(savingsHealth.recommendedSavingCents)}` })])
      ]),
      el('div', { class: 'summary-block highlight' }, [
        el('h3', { text: '總覽' }),
        el('p', {}, [document.createTextNode('可動用資金：'), el('span', { class: 'mono big', text: Money.formatTWD(available) })]),
        el('p', {}, [document.createTextNode('非必要支出總額：'), el('span', { class: 'mono', text: Money.formatTWD(nonEssential) })]),
        el('p', {}, [document.createTextNode('可報銷總額：'), el('span', { class: 'mono', text: Money.formatTWD(reimbursable) })])
      ]),
      expenseAverageBlock,
      balanceBlock,
      monthBlock,
      annualBlock,
      trendBlock
    );
  };

  // 活存利率（2026-12-11）：只收可動用、非信用卡、有填利率的帳戶，交給 Planning.depositRateAdvice；利率由使用者自填，不內建銀行表
  const depositRates = () => Object.fromEntries(config.accountProfiles
    .filter(a => a.nature !== 'credit' && isLiquidNature(a.nature) && Number.isFinite(a.ratePct))
    .map(a => [a.id, { ratePct: a.ratePct, capCents: a.rateCapCents || 0, abovePct: a.rateAbovePct }]));
  // 利率建議：一年多賺不到 100 元或只有一個帳戶填利率就不顯示
  const rateAdviceView = (advice) => advice && advice.show ? el('div', { class: 'rate-advice' }, [
    el('p', { class: 'home-goal', text: `照活存利率重新放，一年利息多約 ${Money.formatTWD(advice.gainCents)}（${Money.formatTWD(advice.nowCents)} → ${Money.formatTWD(advice.bestCents)}）` }),
    el('ul', { class: 'stack-list' }, advice.moves.map(m => el('li', {}, [
      el('span', { class: 'stack-name', text: `${m.fromName} → ${m.toName}` }), el('span', { class: 'stack-amt mono', text: Money.formatTWD(m.amountCents) })]))),
    advice.reserveMovedCents > 0 ? el('p', { class: 'notice', text: `其中 ${Money.formatTWD(advice.reserveMovedCents)} 是緊急／緩衝預備金，搬完記得到設定改對應帳戶。` }) : null,
    foldNotes('home-rate-advice-how', '利率怎麼比', [
      '只用你在帳戶管理填的活存利率，沒填的帳戶不動。',
      '本期固定支出、生活費、目標已存的錢留在原帳戶。',
      '可自由動用、緩衝、緊急預備金依利率由高到低放，優惠上限以上用「超過上限的利率」。',
      '利息以一年、單利估算，未扣稅。'
    ])
  ]) : null;
  const renderPersonalSettings = () => {
    const box = $('#personal-settings');
    if (!box) return;
    ensureCurrentShape();
    box.innerHTML = '';
    const numField = (label, value, onchange) => numberField(label, value, onchange, 'field');
    // 利率欄空白＝沒填（undefined），不當成 0%，免得把沒填的帳戶當成最低利率而建議搬走
    const rateField = (label, value, set) => el('div', { class: 'field' }, [el('label', { text: label }), el('input', { type: 'number', step: '0.01', min: '0', max: '20', class: 'mono', value: Number.isFinite(value) ? value : '', onchange: (ev) => {
      const v = ev.target.value === '' ? undefined : Number(ev.target.value);
      set(Number.isFinite(v) ? Math.min(20, Math.max(0, v)) : undefined); IO.markDirty(); renderAll();
    } })]);
    const accountRows = config.accountProfiles.map((account) => {
      const used = ledger.entries.some(e => e.account === account.id || e.account === account.name || e.fromAccount === account.id || e.toAccount === account.id) || config.recurringCashFlows.some(f => f.accountId === account.id || f.fromAccountId === account.id);
      return el('div', { class: 'toolbar account-row' }, [
        el('div', { class: 'field' }, [el('label', { text: '帳戶名稱' }), el('input', { value: account.name, onchange: (ev) => { const name = ev.target.value.trim(); if (name) { account.name = name; IO.markDirty(); renderLedgerForm(); renderLedger(); } } })]),
        el('div', { class: 'field' }, [el('label', { text: '性質' }), el('select', { onchange: (ev) => { account.nature = ev.target.value; IO.markDirty(); renderAll(); } }, Object.entries(natureLabels()).map(([value, text]) => el('option', { value, text, selected: account.nature === value ? 'selected' : undefined })))]),
        numField('起始餘額（元）', Money.toYuan(account.initialBalanceCents || 0), (v) => { account.initialBalanceCents = Money.toCents(v); IO.markDirty(); renderLedger(); }),
        ...(account.nature !== 'credit' && isLiquidNature(account.nature) ? [
          rateField('活存年利率（%）', account.ratePct, (v) => { account.ratePct = v; }),
          ...(Number.isFinite(account.ratePct) ? [
            numField('優惠上限（元，0＝不限）', Money.toYuan(account.rateCapCents || 0), (v) => { account.rateCapCents = Money.toCents(Math.max(0, v || 0)); IO.markDirty(); renderAll(); }),
            ...(account.rateCapCents > 0 ? [rateField('超過上限的利率（%）', account.rateAbovePct, (v) => { account.rateAbovePct = v; })] : [])
          ] : [])
        ] : []),
        el('label', {}, [el('input', { type: 'checkbox', checked: account.linkRecurring !== false ? 'checked' : undefined, onchange: (ev) => { account.linkRecurring = ev.target.checked; materializeDueRecurringEntries(); IO.markDirty(); renderAll(); } }), document.createTextNode(' 連動固定收支')]),
        el('button', { class: 'btn small danger', text: used ? '已有紀錄' : '刪除', disabled: used ? 'disabled' : undefined, onclick: () => { config.accountProfiles = config.accountProfiles.filter(a => a.id !== account.id); IO.markDirty(); renderPersonalSettings(); renderLedgerForm(); renderLedger(); } })
      ]);
    });
    const accountManager = el('details', {}, [
      el('summary', { text: '帳戶管理（名稱、性質、起始餘額）' }),
      ...accountRows,
      el('button', { class: 'btn small', text: '＋新增帳戶', onclick: () => { config.accountProfiles.push({ id: createEntryId(), name: `新帳戶 ${config.accountProfiles.length + 1}`, nature: 'checking', initialBalanceCents: 0 }); IO.markDirty(); renderPersonalSettings(); renderLedgerForm(); renderLedger(); } }),
      el('details', { class: 'flow-sub' }, [
        el('summary', { text: '自訂帳戶性質' }),
        ...(config.customAccountNatures || []).map((n) => {
          const inUse = config.accountProfiles.some(a => a.nature === n.id);
          return el('div', { class: 'toolbar' }, [
            el('div', { class: 'field' }, [el('label', { text: '性質名稱' }), el('input', { value: n.label || '', placeholder: '例如：旅遊基金', onchange: (ev) => { n.label = ev.target.value.trim(); IO.markDirty(); renderAll(); } })]),
            el('label', {}, [el('input', { type: 'checkbox', checked: n.liquid !== false ? 'checked' : undefined, onchange: (ev) => { n.liquid = ev.target.checked; IO.markDirty(); renderAll(); } }), document.createTextNode(' 算可動用資金')]),
            el('button', { class: 'btn small danger', text: inUse ? '使用中' : '刪除', disabled: inUse ? 'disabled' : undefined, onclick: () => { config.customAccountNatures = config.customAccountNatures.filter(x => x.id !== n.id); IO.markDirty(); renderPersonalSettings(); } })
          ]);
        }),
        el('button', { class: 'btn small', text: '＋自訂性質', onclick: () => { if (!Array.isArray(config.customAccountNatures)) config.customAccountNatures = []; config.customAccountNatures.push({ id: `custom-${createEntryId()}`, label: '', liquid: true }); IO.markDirty(); renderPersonalSettings(); } })
      ]),
      foldNotes('settings-accounts-how', '帳戶規則', ['收支都會計入指定帳戶。', '已有交易的帳戶不能刪除。', '關閉「連動固定收支」的帳戶，不出現在固定項目選單。', '掛在它上面的固定項目，不計入每月總額。'])
    ]);
    // 收入的 amountCents／monthlyWorkHours 由計薪方式推得後寫回，帳本、健檢與工時反推都沿用同一數字
    const syncIncomeFlow = (flow) => {
      if (flow.type === 'expense' && flow.housing) {
        flow.amountCents = Money.calcHousing(flow.housing).monthlyCents;
        const payDay = Money.calcHousing(flow.housing).payDay; // 繳租日：自訂的號數，沒填沿用起租日
        if (payDay) flow.dayOfMonth = payDay;
        return;
      }
      if (flow.type !== 'income') return;
      const income = Money.deriveIncome(flow);
      flow.amountCents = income.grossCents;
      flow.monthlyWorkHours = income.monthlyWorkHours;
    };
    const saveFlow = () => { config.recurringCashFlows.forEach(syncIncomeFlow); materializeDueRecurringEntries(); IO.markDirty(); renderPersonalSettings(); renderLedger(); };
    const flowTypeSelect = (flow) => el('div', { class: 'field' }, [el('label', { text: '類型' }), el('select', { onchange: (ev) => { flow.type = ev.target.value; flow.kind = flow.type === 'income' ? 'salary' : (flow.type === 'saving' ? 'fixed_saving' : 'fixed_expense'); saveFlow(); } }, [el('option', { value: 'income', text: '固定收入', selected: flow.type === 'income' ? 'selected' : undefined }), el('option', { value: 'expense', text: '固定支出', selected: flow.type === 'expense' ? 'selected' : undefined }), el('option', { value: 'saving', text: '固定儲蓄', selected: flow.type === 'saving' ? 'selected' : undefined })])]);
    const accountSelect = (flow, label) => el('div', { class: 'field' }, [el('label', { text: label }), el('select', { onchange: (ev) => { flow.accountId = ev.target.value; saveFlow(); } }, config.accountProfiles.filter(a => a.linkRecurring !== false || a.id === flow.accountId).map(a => el('option', { value: a.id, text: a.linkRecurring === false ? `${a.name}（未連動）` : a.name, selected: flow.accountId === a.id ? 'selected' : undefined, disabled: flow.type === 'saving' && a.id === flow.fromAccountId ? 'disabled' : undefined })))]);
    // 大字、附單位與說明的數字欄位，給收入卡片用（長者也能一眼看懂要填什麼）
    const incomeField = (label, unit, value, onchange, hint, step = 'any') => el('div', { class: 'field income-field' }, [
      el('label', { text: label }),
      el('div', { class: 'input-unit' }, [
        el('input', { type: 'number', inputmode: 'decimal', min: '0', step, class: 'mono', value, onchange: (ev) => { const v = Number(ev.target.value); if (!(v >= 0)) return alert('請輸入 0 或以上的數字'); onchange(step === '1' ? Math.round(v) : v); } }),
        el('span', { text: unit })
      ]),
      hint ? el('small', { text: hint }) : null
    ]);
    const payBasisOptions = {
      monthly: { label: '固定月薪', hint: '每月領差不多的薪水', kind: 'salary' },
      hourly: { label: '按時薪計算', hint: '時薪固定，每月工時不同', kind: 'part_time' },
      per_case: { label: '按件接案', hint: '每月接的案件數不同', kind: 'freelance' }
    };
    const switchPayBasis = (flow, basis) => {
      const prev = Money.deriveIncome(flow);
      // 收入分類仍是預設值時跟著換，使用者自己改過就不動
      if (flow.kind === payBasisOptions[prev.payBasis].kind) flow.kind = payBasisOptions[basis].kind;
      flow.payBasis = basis;
      if (!(flow.hourlyRateCents > 0)) flow.hourlyRateCents = prev.hourlyRateCents;
      if (basis === 'per_case') {
        if (!(flow.hoursPerCase > 0)) flow.hoursPerCase = 1;
        if (!(flow.caseCount >= 0)) flow.caseCount = 1;
        if (!flow.caseFeeMode) flow.caseFeeMode = 'hourly';
      }
      if (basis === 'monthly' && prev.payBasis !== 'monthly') flow.amountCents = prev.grossCents;
      // 時薪與接案收入每月變動，但勞健保依固定的投保級距扣，切換時預設改成固定級距
      if (basis !== 'monthly' && flow.insuredSalaryFollowsGross !== false) {
        flow.insuredSalaryFollowsGross = false;
        if (!(flow.insuredSalaryCents > 0)) flow.insuredSalaryCents = prev.grossCents;
      }
      saveFlow();
    };
    // 每個固定項目收合成一行重點（名稱、方式、每月金額），要改才展開；展開狀態由 data-collapse-id 記住
    const flowCard = (flow, summaryChildren, body) => {
      const linked = flowLinked(flow);
      return el('details', { class: 'card flow-card', 'data-collapse-id': `flow-${flow.id}` }, [
        el('summary', { class: 'flow-summary' }, [...summaryChildren, linked ? null : el('span', { class: 'flow-tag warn', text: '帳戶未連動・不計入' })]),
        el('div', { class: 'flow-body' }, [linked ? null : el('p', { class: 'linked-note', text: '指定帳戶已關閉「連動固定收支」，本項目不計入月總額與預測；請改選帳戶或重新開啟。' }), ...body])
      ]);
    };
    const openFlowCard = (id) => { expandedDetailKeys.add(`panel-ledger｜flow-${id}`); };
    const rentCycleNames = { 1: '每月', 2: '每兩個月', 3: '每季', 6: '每半年', 12: '每年' };
    const dateField = (label, value, onchange) => el('div', { class: 'field' }, [el('label', { text: label }), el('input', { type: 'date', value: value || '', onchange: (ev) => onchange(ev.target.value) })]);
    const housingFeePresets = ['管理費', '網路費', '水費', '清潔費', '其他'];
    const housingCard = (flow) => {
      const h = flow.housing;
      if (!Array.isArray(h.fees)) h.fees = [];
      if (!h.electricity || typeof h.electricity !== 'object') h.electricity = { enabled: false };
      if (!h.subsidy || typeof h.subsidy !== 'object') h.subsidy = { enabled: false };
      const sub = h.subsidy;
      const monthField = (label, value, onchange) => el('div', { class: 'field' }, [el('label', { text: label }), el('input', { type: 'month', value: value || '', onchange: (ev) => onchange(Validation.isValidMonth(ev.target.value) ? ev.target.value : '') })]);
      const e = h.electricity;
      const r = Money.calcHousing(h);
      const yuan = (cents) => Money.formatTWD(cents);
      const kwh = (v) => `${Math.round(v).toLocaleString()} 度`;
      const schedule = Money.housingPaymentSchedule(h, localToday(), 6);
      const next = schedule[0];
      const elecBody = e.enabled ? [
        el('div', { class: 'toolbar' }, [
          numField('每度電費（元）', Money.toYuan(e.rateCentsPerKwh || 0), (v) => { e.rateCentsPerKwh = Math.max(0, Math.round(v * 100)); saveFlow(); }),
          dateField('上次結清日（抄表日）', e.lastReadingDate, (v) => { e.lastReadingDate = v; saveFlow(); }),
          numField('上次結清度數', e.lastReading || 0, (v) => { e.lastReading = Math.max(0, v); saveFlow(); }),
          numField('目前電表度數', e.currentReading || 0, (v) => { e.currentReading = Math.max(0, v); if (!e.currentReadingDate) e.currentReadingDate = localToday(); saveFlow(); }),
          dateField('抄表日', e.currentReadingDate, (v) => { e.currentReadingDate = v; saveFlow(); }),
          !r.electricity.measured ? numField('沒抄表時：每月約幾度', e.fallbackMonthlyKwh || 0, (v) => { e.fallbackMonthlyKwh = Math.max(0, v); saveFlow(); }) : null
        ]),
        el('p', { class: 'flow-result' }, [
          r.electricity.measured ? document.createTextNode(`已用 ${kwh(r.electricity.usedKwh)}／${r.electricity.days} 天（約 ${yuan(r.electricity.usedSoFarCents)}）；`) : null,
          document.createTextNode(`每月平均 ${kwh(r.electricity.monthlyKwh)} ≈ ${yuan(r.electricity.monthlyCents)}`),
          r.electricity.nextSettleDate ? document.createTextNode(`；預計 ${r.electricity.nextSettleDate} 隨房租結清 ${kwh(r.electricity.projectedKwh)}，約 ${yuan(r.electricity.projectedBillCents)}`) : null
        ])
      ] : [];
      const feeRows = h.fees.map((fee, i) => el('div', { class: 'toolbar fee-row' }, [
        el('div', { class: 'field' }, [el('label', { text: '費用名稱' }), el('input', { value: fee.name || '', onchange: (ev) => { fee.name = ev.target.value.trim(); saveFlow(); } })]),
        numField('每月金額（元）', Money.toYuan(fee.amountCents || 0), (v) => { fee.amountCents = Money.toCents(Math.max(0, v)); saveFlow(); }),
        el('label', {}, [el('input', { type: 'checkbox', checked: fee.perPerson ? 'checked' : undefined, onchange: (ev) => { fee.perPerson = ev.target.checked; saveFlow(); } }), document.createTextNode(' 每人一份')]),
        el('span', { class: 'mono', text: `＝${yuan(r.fees[i].monthlyCents)}／月` }),
        el('button', { class: 'btn small danger', text: '刪除', onclick: () => { h.fees.splice(i, 1); saveFlow(); } })
      ]));
      return flowCard(flow, [
        el('span', { class: 'flow-name', text: flow.name || '租屋' }),
        el('span', { class: 'flow-tag', text: `${rentCycleNames[r.cycle]}繳・${r.payDay ? `${r.payDay} 號` : '未填繳租日'}` }),
        el('span', { class: 'flow-amount negative mono', text: flow.active === false ? '未啟用' : `－${yuan(r.monthlyCents)}／月` }),
        next ? el('span', { class: 'flow-next', text: `下次 ${next.date} 繳 ${yuan(next.cents)}` }) : null
      ], [
        el('div', { class: 'toolbar' }, [
          el('label', {}, [el('input', { type: 'checkbox', checked: flow.active !== false ? 'checked' : undefined, onchange: (ev) => { flow.active = ev.target.checked; saveFlow(); } }), document.createTextNode(' 啟用')]),
          el('div', { class: 'field' }, [el('label', { text: '名稱' }), el('input', { value: flow.name || '', onchange: (ev) => { flow.name = ev.target.value.trim(); saveFlow(); } })]),
          numField('月租（元）', Money.toYuan(h.rentCents || 0), (v) => { h.rentCents = Money.toCents(Math.max(0, v)); saveFlow(); }),
          el('div', { class: 'field' }, [el('label', { text: '繳租方式' }), el('select', { onchange: (ev) => { h.payCycleMonths = Number(ev.target.value); saveFlow(); } }, Money.RENT_CYCLES.map(n => el('option', { value: n, text: `${rentCycleNames[n]}繳`, selected: r.cycle === n ? 'selected' : undefined })))]),
          numField('押金（元，退租時退回，不算支出）', Money.toYuan(h.depositCents || 0), (v) => { h.depositCents = Money.toCents(Math.max(0, v)); saveFlow(); }),
          dateField('簽約起租日（第一個繳租月）', h.contractStart, (v) => { h.contractStart = v; saveFlow(); }),
          numField('繳租日（每月幾號，空白＝同起租日）', h.payDay || '', (v) => { h.payDay = v >= 1 && v <= 31 ? Math.trunc(v) : undefined; saveFlow(); }),
          dateField('上次實際繳租日（可空，空白＝依排程推估）', h.lastPaidDate, (v) => { h.lastPaidDate = v; saveFlow(); }),
          dateField('租約到期日（可空）', h.contractEnd, (v) => { h.contractEnd = v; saveFlow(); }),
          numField('同住人數', r.occupants, (v) => { h.occupants = Math.max(1, Math.trunc(v)); saveFlow(); })
        ]),
        el('div', { class: 'flow-result' }, [
          el('p', { text: `每月平均 ${yuan(r.monthlyCents)} ＝ 房租 ${yuan(r.rentCents)} ＋ 費用 ${yuan(r.feesCents)} ＋ 電費 ${yuan(r.electricity.monthlyCents)}` + (r.subsidyCents ? ` － 租屋補助 ${yuan(r.subsidyCents)}` : '') }),
          // 住宅押金上限 2 個月租金（租賃住宅市場發展及管理條例第 7 條）；只提醒不阻擋，營業用租賃不受限
          r.deposit && h.rentCents > 0 && r.deposit.cents > h.rentCents * 2 ? el('div', {}, noteLines(['押金超過 2 個月租金，高於住宅法定上限。', '依租賃住宅市場發展及管理條例第 7 條；營業用不受限。'])) : null,
          r.deposit ? el('div', {}, noteLines([`押金 ${yuan(r.deposit.cents)}：${r.deposit.paidOn ? `${r.deposit.paidOn} ` : ''}入住時另付，${r.deposit.refundOn ? `${r.deposit.refundOn} ` : ''}退租時退回。`, '是暫付款，不算租金也不算支出。', '不進每月平均與每次繳款金額。'])) : null,
          el('p', { class: 'mono', text: `上次繳租${r.lastPaid ? `${r.lastPaid.date}${r.lastPaid.estimated ? '（依排程推估）' : ''}` : '無'}　／下次應繳 ${next ? next.date : '無'}` }),
          el('div', {}, noteLines(['房租、其他費用、電費同一天繳。', `每次 ＝ (房租＋其他費用) × ${r.cycle} 個月＋該期電費。`, `繳租日在到期日前；最後一期不足 ${r.cycle} 個月，只收到到期為止的月數。`])),
          schedule.length
            ? el('div', { class: 'pay-schedule' }, schedule.map(p => el('span', { class: 'pay-chip mono', text: `${p.date}　${yuan(p.cents)}` })))
            : el('p', { class: 'notice', text: h.contractStart ? '租約期間內已無繳款日。' : '填入簽約起租日，就會列出接下來的繳款日。' })
        ]),
        el('details', { class: 'flow-sub' }, [
          el('summary', { text: `電費${e.enabled ? `：每月約 ${yuan(r.electricity.monthlyCents)}` : '（未計入）'}` }),
          el('label', {}, [el('input', { type: 'checkbox', checked: e.enabled ? 'checked' : undefined, onchange: (ev) => { e.enabled = ev.target.checked; saveFlow(); } }), document.createTextNode(' 計入電費（依電表度數推估）')]),
          ...elecBody
        ]),
        el('details', { class: 'flow-sub' }, [
          el('summary', { text: !sub.enabled ? '租屋補助（未申請）' : sub.includeInCalc === false ? '租屋補助：已填寫，未納入計算' : `租屋補助：${r.subsidyCents ? `本月 ＋${yuan(r.subsidyCents)}` : '本月不在核定期間'}` }),
          el('label', {}, [el('input', { type: 'checkbox', checked: sub.enabled ? 'checked' : undefined, onchange: (ev) => { sub.enabled = ev.target.checked; if (sub.enabled && !sub.startMonth) sub.startMonth = localToday().slice(0, 7); if (sub.enabled && sub.includeInCalc === undefined) sub.includeInCalc = true; saveFlow(); } }), document.createTextNode(' 有領租屋補助')]),
          sub.enabled ? el('label', {}, [el('input', { type: 'checkbox', checked: sub.includeInCalc !== false ? 'checked' : undefined, onchange: (ev) => { sub.includeInCalc = ev.target.checked; saveFlow(); } }), document.createTextNode(' 納入計算（扣入每月平均並記入帳本）')]) : null,
          sub.enabled ? el('div', { class: 'toolbar' }, [
            numField('每月補助（元）', Money.toYuan(sub.amountCents || 0), (v) => { sub.amountCents = Money.toCents(Math.max(0, v)); saveFlow(); }),
            monthField('核定起始月', sub.startMonth, (v) => { sub.startMonth = v; saveFlow(); }),
            monthField('核定結束月（可空）', sub.endMonth, (v) => { sub.endMonth = v; saveFlow(); }),
            numField('每月幾號撥款', sub.dayOfMonth || 1, (v) => { sub.dayOfMonth = Math.min(31, Math.max(1, Math.trunc(v))); saveFlow(); })
          ]) : null,
          sub.enabled ? el('div', {}, noteLines(['補助撥到自己的帳戶，不從房租扣。', '金額與期間依核定通知填寫。', '到期續辦後更新結束月。'])) : null
        ]),
        el('details', { class: 'flow-sub' }, [
          el('summary', { text: `其他費用${h.fees.length ? `：每月 ${yuan(r.feesCents)}` : '（管理費、網路費…）'}` }),
          ...feeRows,
          el('div', { class: 'toolbar' }, housingFeePresets.map(name => el('button', { class: 'btn small', text: `＋${name}`, onclick: () => { h.fees.push({ id: createEntryId(), name: name === '其他' ? '' : name, amountCents: 0, perPerson: false }); saveFlow(); } })))
        ]),
        el('div', { class: 'toolbar' }, [
          accountSelect(flow, '扣款帳戶'),
          el('button', { class: 'btn small danger', text: '刪除租屋', onclick: () => { config.recurringCashFlows = config.recurringCashFlows.filter(f => f.id !== flow.id); IO.markDirty(); renderPersonalSettings(); } })
        ])
      ]);
    };
    const incomeCard = (flow) => {
      const summaryItem = recurringSummary().items.find(x => x.id === flow.id);
      const income = Money.deriveIncome(flow);
      const basis = income.payBasis;
      const yuan = (cents) => Money.formatTWD(cents);
      const hoursText = (h) => `${Math.round(h).toLocaleString()} 小時`;
      const basisPicker = el('div', { class: 'basis-picker', role: 'radiogroup', 'aria-label': '計薪方式' }, Object.entries(payBasisOptions).map(([value, opt]) => el('label', { class: `basis-option${basis === value ? ' active' : ''}` }, [
        el('input', { type: 'radio', name: `pay-basis-${flow.id}`, value, checked: basis === value ? 'checked' : undefined, onchange: () => switchPayBasis(flow, value) }),
        el('strong', { text: opt.label }),
        el('span', { text: opt.hint })
      ])));
      const basisFields = basis === 'hourly' ? [
        incomeField('時薪', '元／小時', Money.toYuan(flow.hourlyRateCents || 0), (v) => { flow.hourlyRateCents = Money.toCents(v); saveFlow(); }),
        incomeField('這個月工作時數', '小時', flow.monthlyWorkHours || 0, (v) => { flow.monthlyWorkHours = v; saveFlow(); }, '每月更新', '1')
      ] : basis === 'per_case' ? [
        incomeField('這個月接幾件', '件', flow.caseCount || 0, (v) => { flow.caseCount = v; saveFlow(); }, '每月更新', '1'),
        incomeField('每件大約花幾小時', '小時', flow.hoursPerCase || 1, (v) => { if (!(v > 0)) return alert('每件時數必須大於 0'); flow.hoursPerCase = v; saveFlow(); }, null, '1'),
        el('div', { class: 'field income-field' }, [
          el('label', { text: '案件怎麼計價' }),
          el('select', { onchange: (ev) => { flow.caseFeeMode = ev.target.value; if (flow.caseFeeMode === 'fixed' && !(flow.caseFeeCents > 0)) flow.caseFeeCents = income.caseFeeCents; saveFlow(); } }, [
            el('option', { value: 'hourly', text: '按案件時薪 × 時數', selected: flow.caseFeeMode !== 'fixed' ? 'selected' : undefined }),
            el('option', { value: 'fixed', text: '每件固定價格', selected: flow.caseFeeMode === 'fixed' ? 'selected' : undefined })
          ])
        ]),
        flow.caseFeeMode === 'fixed'
          ? incomeField('每件報酬', '元／件', Money.toYuan(flow.caseFeeCents || 0), (v) => { flow.caseFeeCents = Money.toCents(v); saveFlow(); }, '稅前')
          : incomeField('案件時薪', '元／小時', Money.toYuan(flow.hourlyRateCents || 0), (v) => { flow.hourlyRateCents = Money.toCents(v); saveFlow(); })
      ] : [
        incomeField('每月薪資（稅前）', '元', Money.toYuan(flow.amountCents || 0), (v) => { flow.amountCents = Money.toCents(v); saveFlow(); }, null),
        incomeField('每月大約工作時數', '小時', flow.monthlyWorkHours || PLANNING_RULES.defaultMonthlyWorkHours, (v) => { if (!(v > 0)) return alert('月工時必須大於 0'); flow.monthlyWorkHours = v; saveFlow(); }, '換算時薪用', '1')
      ];
      const formula = basis === 'hourly'
        ? `時薪 ${yuan(income.hourlyRateCents)} × ${hoursText(income.monthlyWorkHours)} ＝ 本月稅前 ${yuan(income.grossCents)}`
        : basis === 'per_case'
          ? `每件 ${yuan(income.caseFeeCents)}` + (flow.caseFeeMode === 'fixed' ? '' : `（${yuan(income.hourlyRateCents)} × ${hoursText(income.hoursPerCase)}）`) + ` × ${Math.round(income.caseCount).toLocaleString()} 件 ＝ 本月稅前 ${yuan(income.grossCents)}`
          : `月薪 ${yuan(income.grossCents)} ÷ ${hoursText(income.monthlyWorkHours)} ＝ 時薪約 ${yuan(income.hourlyRateCents)}`;
      const payroll = summaryItem?.payroll;
      const result = el('div', { class: 'income-result', 'aria-live': 'polite' }, [
        el('p', { class: 'income-formula', text: formula }),
        summaryItem ? el('p', { class: 'income-net' }, [
          document.createTextNode('每月實際入帳約 '),
          el('strong', { class: 'mono', text: yuan(summaryItem.netCents) })
        ]) : el('p', { class: flow.active !== false && basis !== 'monthly' ? 'income-net neg' : 'income-net', text: flow.active !== false && basis !== 'monthly' && !(income.grossCents > 0)
          ? (basis === 'per_case' ? '這個月接案數或每件報酬是 0，本月收入算 0、不計入每月收入；接案後記得更新' : '這個月工作時數或時薪是 0，本月收入算 0 元、不計入每月收入；排班後記得更新')
          : '目前不計入每月收入' }),
        payroll && payroll.laborFee + payroll.healthFee > 0 ? el('p', { class: 'income-sub', text: `已扣勞保 ${yuan(payroll.laborFee)}、健保 ${yuan(payroll.healthFee)}（依投保薪資 ${yuan(payroll.insuredSalaryCents)}）` }) : null,
        basis !== 'monthly' && income.monthlyWorkHours > 0 ? el('p', { class: 'income-sub', text: `本月共工作 ${hoursText(income.monthlyWorkHours)}，實際時薪 ${yuan(income.hourlyRateCents)}` }) : null
      ]);
      const fixedBracket = flow.insuredSalaryFollowsGross === false;
      const insurance = el('div', { class: 'flow-sub' }, [
        el('label', { class: 'big-check' }, [el('input', { type: 'checkbox', checked: flow.applyInsurance ? 'checked' : undefined, onchange: (ev) => { flow.applyInsurance = ev.target.checked; saveFlow(); } }), document.createTextNode(' 從薪水扣勞健保')]),
        flow.applyInsurance ? el('div', { class: 'bracket-choice' }, [
          el('label', { class: 'big-check' }, [el('input', { type: 'radio', name: `bracket-${flow.id}`, checked: fixedBracket ? 'checked' : undefined, onchange: () => { flow.insuredSalaryFollowsGross = false; if (!(flow.insuredSalaryCents > 0)) flow.insuredSalaryCents = income.grossCents; saveFlow(); } }), document.createTextNode(' 固定投保級距')]),
          el('label', { class: 'big-check' }, [el('input', { type: 'radio', name: `bracket-${flow.id}`, checked: fixedBracket ? undefined : 'checked', onchange: () => { flow.insuredSalaryFollowsGross = true; saveFlow(); } }), document.createTextNode(' 跟著收入變動')]),
          fixedBracket ? incomeField('投保薪資級距', '元', Money.toYuan(flow.insuredSalaryCents || income.grossCents), (v) => { flow.insuredSalaryCents = Money.toCents(v); saveFlow(); }, '薪資單上的投保薪資') : null
        ]) : null,
        el('p', { class: 'income-hint', text: flow.applyInsurance
          ? '勞健保依投保級距扣，不隨當月收入變動。'
          : (basis === 'per_case' ? '接案多自行在工會投保，不從案件款扣。' : '不扣時，入帳 ＝ 稅前收入。') })
      ]);
      return flowCard(flow, [
        el('span', { class: 'flow-name', text: flow.name || recurringKinds[flow.kind] || '收入' }),
        el('span', { class: 'flow-tag', text: payBasisOptions[basis].label }),
        el('span', { class: summaryItem || flow.active === false ? 'flow-amount positive mono' : 'flow-amount neg mono', text: flow.active === false ? '未啟用' : (summaryItem ? `＋${yuan(summaryItem.netCents)}／月` : '本月 0 元・待更新') })
      ], [
        el('div', { class: 'toolbar' }, [
          el('label', {}, [el('input', { type: 'checkbox', checked: flow.active !== false ? 'checked' : undefined, onchange: (ev) => { flow.active = ev.target.checked; saveFlow(); } }), document.createTextNode(' 啟用')]),
          el('div', { class: 'field' }, [el('label', { text: '收入名稱' }), el('input', { value: flow.name || '', placeholder: '例如：超商兼職', onchange: (ev) => { flow.name = ev.target.value.trim(); saveFlow(); } })]),
          flowTypeSelect(flow)
        ]),
        basisPicker,
        el('div', { class: 'income-fields' }, basisFields),
        result,
        insurance,
        el('details', { class: 'flow-sub' }, [
          el('summary', { text: '入帳日期、帳戶與分類' }),
          el('div', { class: 'toolbar' }, [
            numField('每月幾號入帳', flow.dayOfMonth || 1, (v) => { flow.dayOfMonth = Math.min(31, Math.max(1, Math.trunc(v))); saveFlow(); }),
            accountSelect(flow, '入帳帳戶'),
            el('div', { class: 'field' }, [el('label', { text: '收入分類（記帳用）' }), el('select', { onchange: (ev) => { flow.kind = ev.target.value; saveFlow(); } }, Object.entries(recurringKinds).filter(([k]) => k !== 'fixed_expense').map(([value, text]) => el('option', { value, text, selected: flow.kind === value ? 'selected' : undefined })))])
          ])
        ]),
        el('button', { class: 'btn small danger', text: '刪除這份收入', onclick: () => { config.recurringCashFlows = config.recurringCashFlows.filter(f => f.id !== flow.id); IO.markDirty(); renderPersonalSettings(); } })
      ]);
    };
    const flowRows = config.recurringCashFlows.map(flow => {
      if (flow.type === 'income') return incomeCard(flow);
      if (flow.type === 'expense' && flow.housing) return housingCard(flow);
      const isSaving = flow.type === 'saving';
      // 學貸／房貸由貸款設定管理，固定每月繳；其他固定支出可跟房租一樣選繳款週期
      const canCycle = flow.type === 'expense' && !flow.systemManaged;
      const cycle = canCycle ? Money.flowPayCycle(flow) : 1;
      return flowCard(flow, [
        el('span', { class: 'flow-name', text: flow.name || (isSaving ? '固定儲蓄' : '固定支出') }),
        el('span', { class: 'flow-tag', text: isSaving ? `每月轉存 ${flow.dayOfMonth || 1} 日` : `${rentCycleNames[cycle]}扣款 ${flow.dayOfMonth || 1} 日${cycle > 1 ? `・每次 ${Money.formatTWD(Money.flowPerPaymentCents(flow) - Money.flowFeeCents(flow))}` : ''}${Money.flowFeeCents(flow) ? `・手續費 ${Money.formatTWD(Money.flowFeeCents(flow))}` : ''}` }),
        el('span', { class: `flow-amount mono${isSaving ? '' : ' negative'}`, text: flow.active === false ? (flow.repairNote ? '已暫停・待確認' : '未啟用') : `${isSaving ? '' : '－'}${Money.formatTWD(flow.amountCents || 0)}／月` })
      ], [
        el('div', { class: 'toolbar' }, [
          el('label', {}, [el('input', { type: 'checkbox', checked: flow.active !== false ? 'checked' : undefined, disabled: flow.systemManaged ? 'disabled' : undefined, onchange: (ev) => { flow.active = ev.target.checked; if (flow.active) delete flow.repairNote; saveFlow(); } }), document.createTextNode(flow.systemManaged ? ' 依年齡自動啟用' : ' 啟用')]),
          el('div', { class: 'field' }, [el('label', { text: '名稱' }), el('input', { value: flow.name || '', disabled: flow.systemManaged ? 'disabled' : undefined, onchange: (ev) => { flow.name = ev.target.value.trim(); saveFlow(); } })]),
          flowTypeSelect(flow),
          numField(isSaving ? '每月儲蓄（元）' : (cycle > 1 ? `每月金額（元，每次繳 ${cycle} 個月）` : '每月金額（元）'), Money.toYuan(flow.amountCents || 0), (v) => { flow.amountCents = Money.toCents(Math.abs(v)); saveFlow(); }),
          canCycle ? numField('每次手續費（元，另外加收）', Money.toYuan(flow.feeCents || 0), (v) => { flow.feeCents = Money.toCents(Math.abs(v)); saveFlow(); }) : null,
          canCycle ? el('div', { class: 'field' }, [el('label', { text: '繳款方式' }), el('select', { onchange: (ev) => { flow.payCycleMonths = Number(ev.target.value); if (flow.payCycleMonths > 1 && !Validation.isValidMonth(flow.payStartMonth)) flow.payStartMonth = localToday().slice(0, 7); saveFlow(); } }, Money.RENT_CYCLES.map(n => el('option', { value: n, text: `${rentCycleNames[n]}繳`, selected: cycle === n ? 'selected' : undefined })))]) : null,
          canCycle && cycle > 1 ? el('div', { class: 'field' }, [el('label', { text: '首次繳款月份' }), el('input', { type: 'month', value: flow.payStartMonth || '', onchange: (ev) => { if (Validation.isValidMonth(ev.target.value)) { flow.payStartMonth = ev.target.value; saveFlow(); } } })]) : null,
          numField(isSaving ? '轉存日' : '扣款日', flow.dayOfMonth || 1, (v) => { flow.dayOfMonth = Math.min(31, Math.max(1, Math.trunc(v))); saveFlow(); }),
          isSaving ? el('div', { class: 'field' }, [el('label', { text: '轉出帳戶' }), el('select', { onchange: (ev) => { flow.fromAccountId = ev.target.value; saveFlow(); } }, config.accountProfiles.filter(a => a.linkRecurring !== false || a.id === flow.fromAccountId).map(a => el('option', { value: a.id, text: a.linkRecurring === false ? `${a.name}（未連動）` : a.name, selected: flow.fromAccountId === a.id ? 'selected' : undefined, disabled: a.id === flow.accountId ? 'disabled' : undefined })))]) : null,
          accountSelect(flow, isSaving ? '儲蓄帳戶' : '扣款帳戶')
        ]),
        isSaving ? el('p', { class: flow.repairNote ? 'linked-note neg' : 'linked-note', text: flow.repairNote || '固定儲蓄會建立帳戶間轉帳，不列入收入或支出。' }) : el('label', {}, [el('input', { type: 'checkbox', checked: flow.essential !== false ? 'checked' : undefined, onchange: (ev) => { flow.essential = ev.target.checked; saveFlow(); } }), document.createTextNode(' 必要固定支出')]),
        isSaving || flow.type !== 'expense' ? null : el('label', {}, [el('input', { type: 'checkbox', 'data-flow-debt': '1', checked: flow.debt === true ? 'checked' : undefined, onchange: (ev) => { flow.debt = ev.target.checked; saveFlow(); } }), document.createTextNode(' 債務還款（算進負債比）')]),
        el('button', { class: 'btn small danger', text: flow.systemManaged ? `由${flow.systemManaged === 'mortgage' ? '房貸' : '學貸'}設定管理` : '刪除固定項目', disabled: flow.systemManaged ? 'disabled' : undefined, onclick: () => { config.recurringCashFlows = config.recurringCashFlows.filter(f => f.id !== flow.id); IO.markDirty(); renderPersonalSettings(); } })
      ]);
    });
    const monthly = recurringSummary();
    const binding = IO.getBindingInfo();
    const fileBindingManager = el('details', {}, [
      el('summary', { text: '保存與工作區檔案綁定' }),
      el('div', { class: 'toolbar file-binding-row' }, [
        el('span', { class: 'file-binding-name', text: binding.name ? `目前綁定：${binding.name}` : '目前未綁定實體檔案' }),
        el('button', { class: 'btn small', text: binding.name ? '改綁其他檔案' : '綁定／建立工作區檔案', disabled: binding.supported ? undefined : 'disabled', onclick: async () => {
          try { await IO.bindWorkspaceFile(); renderPersonalSettings(); }
          catch (err) { if (err.name !== 'AbortError') alert(err.message); }
        } }),
        binding.name ? el('button', { class: 'btn small', text: '立即同步', onclick: async () => { await IO.saveBoundFile({ requestPermission: true }); } }) : null,
        binding.name ? el('button', { class: 'btn small danger', text: '解除綁定', onclick: async () => { await IO.unbindWorkspaceFile(); renderPersonalSettings(); } }) : null
      ]),
      foldNotes('settings-save-how', '保存怎麼運作', binding.supported ? ['每次修改立即存到瀏覽器，並同步綁定的 JSON。', '離開頁面前會再存一次。', '權限失效時，按「立即同步」重新授權。'] : ['這個瀏覽器不能綁定檔案。', '每次修改仍會存到瀏覽器本機。', '請定期用 JSON 匯出備份。'])
    ]);
    const recurringManager = el('details', {}, [
      el('summary', { text: '每月固定出入帳（正職／兼職／接案／固定支出）' }),
      el('div', { class: 'health-grid' }, [
        el('div', { class: 'summary-block' }, [el('h3', { text: '每月固定收入' }), el('p', { class: 'mono big', text: Money.formatTWD(monthly.incomeCents) })]),
        el('div', { class: 'summary-block' }, [el('h3', { text: '每月固定支出' }), el('p', { class: 'mono big', text: Money.formatTWD(monthly.essentialExpenseCents + monthly.otherExpenseCents) })]),
        el('div', { class: 'summary-block' }, [el('h3', { text: '每月固定儲蓄' }), el('p', { class: 'mono big', text: Money.formatTWD(monthly.fixedSavingCents) })]),
        el('div', { class: 'summary-block' }, [el('h3', { text: '每月固定淨現金流' }), el('p', { class: 'mono big', text: Money.formatTWD(monthly.incomeCents - monthly.essentialExpenseCents - monthly.otherExpenseCents) })])
      ]),
      ...flowRows,
      el('div', { class: 'toolbar' }, [
        ...[['monthly', '＋月薪收入', '正職薪水'], ['hourly', '＋時薪兼職', '兼職'], ['per_case', '＋接案收入', '接案']].map(([basis, text, name]) => el('button', { class: 'btn small', text, onclick: () => {
          const base = { id: createEntryId(), name, type: 'income', kind: payBasisOptions[basis].kind, payBasis: basis, amountCents: 0, dayOfMonth: 5, accountId: config.accountProfiles[0]?.id, monthlyWorkHours: basis === 'monthly' ? PLANNING_RULES.defaultMonthlyWorkHours : 0, applyInsurance: basis !== 'per_case', insuredSalaryFollowsGross: basis === 'monthly', insuredSalaryCents: 0, active: true };
          openFlowCard(base.id);
          config.recurringCashFlows.push(basis === 'monthly' ? base : { ...base, hourlyRateCents: 0, ...(basis === 'per_case' ? { caseCount: 0, hoursPerCase: 1, caseFeeMode: 'hourly' } : {}) });
          IO.markDirty(); renderPersonalSettings();
        } })),
        el('button', { class: 'btn small', text: '＋租屋（房租／電費／管理費）', onclick: () => {
          const id = createEntryId();
          config.recurringCashFlows.push({ id, name: '租屋', type: 'expense', kind: 'rent', amountCents: 0, dayOfMonth: 1, accountId: config.accountProfiles[0]?.id, essential: true, active: true, housing: { rentCents: 0, payCycleMonths: 1, contractStart: localToday(), contractEnd: '', occupants: 1, fees: [], electricity: { enabled: false, rateCentsPerKwh: 0, lastReading: 0, lastReadingDate: '', currentReading: 0, currentReadingDate: '', fallbackMonthlyKwh: 0 } } });
          openFlowCard(id); IO.markDirty(); renderPersonalSettings();
        } }),
        el('button', { class: 'btn small', text: '＋新增固定支出', onclick: () => { config.recurringCashFlows.push({ id: createEntryId(), name: '新固定支出', type: 'expense', kind: 'fixed_expense', amountCents: 0, dayOfMonth: 1, accountId: config.accountProfiles[0]?.id, essential: true, active: true }); IO.markDirty(); renderPersonalSettings(); } }),
        el('button', { class: 'btn small', text: '＋新增固定儲蓄', onclick: () => { const from = config.accountProfiles[0]?.id; const to = ensureSavingsAccount(from); config.recurringCashFlows.push({ id: createEntryId(), name: '固定儲蓄', type: 'saving', kind: 'fixed_saving', amountCents: 0, dayOfMonth: 6, fromAccountId: from, accountId: to, active: true }); IO.markDirty(); renderPersonalSettings(); renderLedgerForm(); } })
      ]),
      foldNotes('settings-recurring-how', '固定項目怎麼入帳', ['到設定日期後，當月自動建一次帳目。', '同一項目同月不會重複。', '每項收入可獨立選擇是否扣勞健保。'])
    ]);
    put(box,
      fileBindingManager,
      recurringManager,
      accountManager,
      el('details', {}, [
        el('summary', { text: '個人參數設定（勞健保費率與存款能力）' }),
        el('div', { class: 'toolbar' }, [
          recurringSummary().items.length
            ? el('div', { class: 'field' }, [el('label', { text: '每月可存（自動：收入－固定支出－生活開銷）' }), el('span', { class: 'mono', text: Money.formatTWD(monthlyPlan().savingsCapacityCents) })])
            : numField('每月可存（尚未設定固定出入帳）', Money.toYuan(config.personalBaseline.monthlySavingsCapacityCents), (v) => { config.personalBaseline.monthlySavingsCapacityCents = Money.toCents(v); IO.markDirty(); renderAll(); }),
          numField('勞保＋就保費率', config.insuranceRates.laborInsuranceRate, (v) => { config.insuranceRates.laborInsuranceRate = v; IO.markDirty(); renderAll(); }),
          numField('勞保個人負擔比例', config.insuranceRates.laborInsurancePersonalShare, (v) => { config.insuranceRates.laborInsurancePersonalShare = v; IO.markDirty(); renderAll(); }),
          numField('健保費率', config.insuranceRates.healthInsuranceRate, (v) => { config.insuranceRates.healthInsuranceRate = v; IO.markDirty(); renderAll(); }),
          numField('健保個人負擔比例', config.insuranceRates.healthInsurancePersonalShare, (v) => { config.insuranceRates.healthInsurancePersonalShare = v; IO.markDirty(); renderAll(); })
        ]),
        el('p', { class: 'notice' }, [
          document.createTextNode(`預設：${REFERENCE_DATA.twLaborInsurance.source}。${REFERENCE_DATA.twHealthInsurance.source}。`),
          el('a', { href: REFERENCE_DATA.twLaborInsurance.sourceUrl, target: '_blank', rel: 'noopener', text: '勞保局' }), document.createTextNode('　'),
          el('a', { href: REFERENCE_DATA.twHealthInsurance.sourceUrl, target: '_blank', rel: 'noopener', text: '健保署' })
        ])
      ])
    );
  };

  // ================= 帳戶核對模式 =================
  // 不逐筆記帳：定期填各帳戶餘額，依固定出入帳計畫推算每段期間用掉多少（計算在 snapshots.js）。
  // 兩種記帳方式並存；ledgerDefaultView 決定開啟帳本時先看哪一種，切換只影響這次瀏覽。
  let ledgerView = null;
  let pendingSnapshotDelete = null;
  let periodWindow = 3; // 各期比較的滾動窗口：最近幾期（0＝全部累計）
  let snapshotMessage = '';
  let summaryMonth = null; // 月收支顯示哪個月；null＝最新一期的月份
  const localToday = () => Money.ymd(new Date());
  // 「近一年」[from, to)：含今天、不含去年同一天與未來；浮動收支合計與收入結構共用
  function lastYearRange(today) {
    const [y, m, d] = today.split('-').map(Number);
    return { from: Money.ymd(new Date(y - 1, m - 1, d + 1)), to: Money.ymd(new Date(y, m - 1, d + 1)) };
  }
  const renderSnapshots = () => {
    const box = $('#ledger-view');
    if (!box) return;
    if (!['snapshot', 'entries'].includes(config.ui.ledgerDefaultView)) config.ui.ledgerDefaultView = 'entries';
    if (!ledgerView) ledgerView = config.ui.ledgerDefaultView;
    if (!Array.isArray(ledger.snapshots)) ledger.snapshots = [];
    $('#entries-view').style.display = ledgerView === 'entries' ? '' : 'none';
    box.innerHTML = '';
    const viewBtn = (view, text) => el('button', {
      class: `btn small${ledgerView === view ? ' primary' : ''}`, text, 'aria-pressed': String(ledgerView === view),
      onclick: () => { ledgerView = view; renderSnapshots(); }
    });
    box.append(el('div', { class: 'toolbar' }, [
      viewBtn('snapshot', '帳戶核對'), viewBtn('entries', '逐筆記帳'),
      el('div', { class: 'field' }, [el('label', { text: '開啟帳本時先顯示' }), el('select', {
        onchange: (ev) => { config.ui.ledgerDefaultView = ev.target.value; IO.markDirty(); }
      }, [['snapshot', '帳戶核對'], ['entries', '逐筆記帳']].map(([value, text]) =>
        el('option', { value, text, selected: config.ui.ledgerDefaultView === value ? 'selected' : undefined })))])
    ]));
    if (ledgerView !== 'snapshot') return;

    const accounts = config.accountProfiles;
    const sorted = [...ledger.snapshots].sort((a, b) => a.date.localeCompare(b.date));
    const nameOf = (id) => accounts.find(a => a.id === id)?.name || id;
    const inputs = {}, openingInputs = {}, openingBoxes = {}, prevCells = {};
    const floorById = Object.fromEntries(fixedFloorsNow().map(f => [f.accountId, f]));
    const dateInput = el('input', { type: 'date', value: localToday() });
    const noteInput = el('input', { type: 'text', placeholder: '想到再寫，例如：繳了年度保險' });
    const status = el('p', { class: 'notice', text: snapshotMessage });
    snapshotMessage = '';
    const saveBtn = el('button', { class: 'btn primary', text: '儲存核對', onclick: () => saveForm() });
    put(box,
      el('h3', { text: '記下各帳戶目前的數字' }),
      el('p', { class: 'notice', text: '不用記每一筆花費：照網銀或存摺上的餘額填，沒變的帳戶直接沿用上次的數字。' }),
      el('div', { class: 'field' }, [el('label', { text: '核對日期' }), dateInput]),
      el('div', { class: 'table-scroll' }, [el('table', {}, [
        el('thead', {}, [el('tr', {}, [el('th', { text: '帳戶' }), el('th', { text: '上次' }), el('th', { text: '這次餘額（元）' })])]),
        el('tbody', {}, accounts.map(a => {
          inputs[a.id] = el('input', { type: 'number', step: '1', class: 'mono' });
          // 以前沒填過的帳戶：可填它一開始有多少，沒填就不計入該期（推算在 Snapshots.periods）。第一次核對沒有「上一期」，不用填
          openingInputs[a.id] = el('input', { type: 'number', step: '1', class: 'mono', placeholder: '新開戶填 0；空白不計' });
          openingBoxes[a.id] = el('div', {}, [el('small', { text: '期初餘額（選填）' }), openingInputs[a.id]]);
          prevCells[a.id] = el('td', { class: 'mono' });
          // 有固定扣款的帳戶才有下限（Planning.accountFloors）；填的餘額低於下限只標紅提醒，不擋儲存
          const floor = floorById[a.id];
          const hint = el('small', { class: 'mono', text: floor ? `扣款前一天至少 ${Money.formatTWD(floor.beforeCents)}` : '' });
          if (floor) {
            const mark = () => hint.classList.toggle('neg', inputs[a.id].value !== '' && Money.toCents(Number(inputs[a.id].value)) < floor.beforeCents);
            inputs[a.id].addEventListener('input', mark);
            inputs[a.id].addEventListener('change', mark);
          }
          return el('tr', {}, [el('td', {}, [document.createTextNode(a.name), ...(floor ? [document.createElement('br'), hint] : [])]), prevCells[a.id], el('td', {}, [inputs[a.id], openingBoxes[a.id]])]);
        }))
      ])]),
      el('div', { class: 'field' }, [el('label', { text: '備註（可空白）' }), noteInput]),
      saveBtn,
      status
    );
    // 依日期帶入表單：使用者打過字的欄位保留，其餘換成該日期的紀錄（或之前最近一次的數字）
    let formData = null, pendingOverwrite = null;
    const fill = (input, value) => { if (!input.dataset.dirty) input.value = value; };
    const loadForm = () => {
      formData = Snapshots.formState(ledger.snapshots, dateInput.value);
      pendingOverwrite = null; saveBtn.textContent = '儲存核對';
      const yuan = (cents) => cents === undefined ? '' : Money.toYuan(cents);
      for (const a of accounts) {
        const prev = formData.previous?.balances?.[a.id];
        prevCells[a.id].textContent = prev === undefined ? '—' : Money.formatTWD(prev);
        fill(inputs[a.id], yuan(formData.balances[a.id]));
        fill(openingInputs[a.id], yuan(formData.openings[a.id]));
        openingBoxes[a.id].hidden = !formData.opens(a.id);
        inputs[a.id].dispatchEvent(new Event('change'));
      }
      fill(noteInput, formData.note);
      if (formData.existing) status.textContent = `${dateInput.value} 已有核對紀錄，下面是它原本的內容。`;
      else if (status.textContent.includes('已有核對紀錄')) status.textContent = '';
    };
    function saveForm() {
        const balances = {}, openings = {};
        const cents = (input) => input.value === '' ? undefined : Money.toCents(Number(input.value));
        for (const a of accounts) {
          balances[a.id] = cents(inputs[a.id]);
          if (!formData.opens(a.id)) continue;
          openings[a.id] = cents(openingInputs[a.id]);
          if (openings[a.id] !== undefined && balances[a.id] === undefined) { status.textContent = `${a.name} 填了期初餘額，也要填這次餘額。`; return; }
        }
        if (!dateInput.value || !Object.values(balances).some(v => v !== undefined)) { status.textContent = '請填日期和至少一個帳戶的餘額。'; return; }
        const same = formData.existing;
        const { next, changes } = Snapshots.buildRecord(same, { date: dateInput.value, balances, openings, note: noteInput.value }, createEntryId);
        const candidate = same ? ledger.snapshots.map(s => s === same ? next : s) : [...ledger.snapshots, next];
        const errors = Snapshots.validate(candidate);
        if (errors.length) { status.textContent = errors[0]; return; }
        if (changes.length && pendingOverwrite !== JSON.stringify(next)) {
          pendingOverwrite = JSON.stringify(next);
          const show = (v) => v === undefined || v === '' ? '空白' : typeof v === 'number' ? Money.formatTWD(v) : v;
          const label = (c) => c.field === 'note' ? '備註' : `${nameOf(c.id)}${c.field === 'openings' ? '期初' : ''}`;
          status.textContent = `會覆蓋 ${next.date} 的紀錄：${changes.map(c => `${label(c)} ${show(c.from)} → ${show(c.to)}`).join('；')}。再按一次才儲存。`;
          saveBtn.textContent = '確定覆蓋';
          return;
        }
        ledger.snapshots = candidate;
        // 核對改了：重算推算轉帳；被改掉的核對留下的刪除記錄也一併失效（id 含核對 id，同一次核對重填要重新推算）
        ledger.dismissedInferred = (ledger.dismissedInferred || []).filter(d => !d.startsWith(`inferred-${next.id}-`));
        syncInferredTransfers();
        const added = ledger.entries.filter(e => e.inferredFromSnapshot === next.id).length;
        snapshotMessage = `${same ? `已更新 ${next.date} 的核對。` : `已儲存 ${next.date} 的核對。`}${added ? `推算出 ${added} 筆沒記的帳戶轉帳，已自動記入帳本。` : ''}`;
        IO.markDirty();
        renderLedger();
    }
    for (const input of [...Object.values(inputs), ...Object.values(openingInputs), noteInput])
      input.addEventListener('input', () => { input.dataset.dirty = '1'; pendingOverwrite = null; saveBtn.textContent = '儲存核對'; });
    dateInput.addEventListener('change', loadForm);
    loadForm();

    // 必須傳算好的固定項目（recurringSummary().items）：原始設定沒有換算後的金額，固定支出會被算成 0
    // 傳 ledger.entries 才會自動對帳（total.unrecordedCents：餘額變化與排程＋手記帳目的差額）
    const periods = reconcilePeriods();
    if (!periods.length) {
      box.append(el('p', { class: 'notice', text: '再核對一次之後，就能看到這段期間用掉多少。' }));
    } else {
      const outflowText = (cents) => cents < 0 ? `多出 ${Money.formatTWD(-cents)}` : Money.formatTWD(cents);
      const p = periods[0], t = p.total;
      const assets = Snapshots.assetSeries(ledger.snapshots);
      const recurring = recurringSummary();
      const living = livingEstimate(recurring, livingSpendAccountIds(recurring).ids, currentPayCycle(new Date(), recurring).cycle.payday);
      const essentialCents = recurring.items.some(f => f.type === 'expense') ? recurring.essentialExpenseCents : 0;
      if (living.source) box.append(el('p', { class: 'notice', text: `${living.text}；必要固定支出每月 ${Money.formatTWD(essentialCents)}。` }));
      if (assets.length >= 2) {
        // 總資產折線：用 createElementNS 畫（不經 innerHTML），數值只來自 assetSeries
        const NS = 'http://www.w3.org/2000/svg', w = 400, h = 140, pad = 16;
        const svg = (tag, attrs) => { const n = document.createElementNS(NS, tag); Object.entries(attrs).forEach(([k, v]) => n.setAttribute(k, String(v))); return n; };
        const vals = assets.map(a => a.totalCents), lo = Math.min(...vals), hi = Math.max(...vals), span = Math.max(1, hi - lo);
        const xy = assets.map((a, i) => [pad + i * (w - pad * 2) / (assets.length - 1), h - pad - (a.totalCents - lo) * (h - pad * 2) / span]);
        const chart = svg('svg', { viewBox: `0 0 ${w} ${h}`, role: 'img', 'aria-label': assets.map(a => `${a.date} ${Money.formatTWD(a.totalCents)}`).join('、') });
        chart.append(svg('polyline', { points: xy.map(p => p.join(',')).join(' '), fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }));
        xy.forEach(([x, y], i) => chart.append(svg('circle', { cx: x, cy: y, r: 3, fill: assets[i].trend === 'down' ? '#c0392b' : 'currentColor' })));
        const lastPt = assets[assets.length - 1];
        box.append(el('div', { class: 'summary-block' }, [el('h3', { text: `總資產曲線（目前 ${Money.formatTWD(lastPt.totalCents)}）` }), chart,
          el('p', { class: 'notice', text: `最近一期資產${lastPt.changeCents < 0 ? '減少' : '增加'} ${Money.formatTWD(Math.abs(lastPt.changeCents))}${lastPt.trend ? `・${{ up: '進步', down: '退步', flat: '持平' }[lastPt.trend]}` : ''}（紅點＝退步）` })]));
      }
      const months = [...new Set(periods.map(x => x.to.slice(0, 7)))];
      const month = Snapshots.monthSummary(periods, months.includes(summaryMonth) ? summaryMonth : months[0]);
      // 期間太短就換算每 30 天會把單日花費放大很多，不顯示
      const per30Text = t.outflowPer30Cents === null ? '期間不到 14 天，不換算每 30 天' : `換算每 30 天 ${outflowText(t.outflowPer30Cents)}`;
      const card = (title, value, note) => el('div', { class: 'summary-block highlight' }, [el('h3', { text: title }), el('p', { class: 'mono big', text: value }), el('p', { class: 'notice', text: note })]);
      put(box,
        el('h3', { text: `${month.ym} 總收支` }),
        el('label', { class: 'field' }, [document.createTextNode('月份'), el('select', { onchange: (ev) => { summaryMonth = ev.target.value; renderSnapshots(); } },
          months.map(ym => el('option', { value: ym, text: ym, selected: ym === month.ym ? 'selected' : undefined })))]),
        el('div', { class: 'health-grid' }, [
          card('收入', Money.formatTWD(month.incomeCents), '固定出入帳＋手記收入'),
          card('支出', outflowText(month.spentCents), `固定 ${Money.formatTWD(month.fixedCents)}・其他 ${outflowText(month.otherCents)}`),
          card('收支相抵', Money.formatTWD(month.netCents), month.netCents < 0 ? '支出大於收入' : '收入不小於支出')
        ]),
        el('p', { class: 'notice', text: `涵蓋 ${month.from} → ${month.to}` }),
        el('p', { class: 'notice', text: '跨月的期間算在結束月。最後核對日之後還沒算到。' }),
        el('h3', { text: `最近一期：${p.from} → ${p.to}（${p.days} 天）` }),
        el('div', { class: 'health-grid' }, [
          card('推算支出', outflowText(t.spentCents), per30Text),
          card('期間收入', Money.formatTWD(t.incomeCents), `固定支出（計畫）${Money.formatTWD(t.fixedOutCents)}${t.floatingOutCents ? `・浮動支出 ${Money.formatTWD(t.floatingOutCents)}` : ''}・生活花費約 ${outflowText(t.livingCents)}`),
          card('計入帳戶餘額變動', Money.formatTWD(t.changeCents), t.transferCents ? `含和其他帳戶的轉帳 ${Money.formatTWD(t.transferCents)}` : '＝收入−支出')
        ]),
        foldNotes('recon-used-how', '「支出」怎麼算', [
          '支出＝期初＋收入（固定出入帳＋手記）＋轉帳淨額−期末，是推算值，不是逐筆明細。',
          '記帳的互轉（含轉到不計入帳戶）不算花費；一減一增會自動推算記入。',
          '沒記、也配不出另一邊的互轉，會讓個別帳戶一邊多花、一邊多存；加總不受影響。',
          '沒記的利息、退款、收入會讓支出偏低，甚至變成「多出」。',
          '新帳戶沒填期初就不計入。漏填的帳戶，下次填了會銜接。',
          '支出、收入只算計入的帳戶。支出＝固定＋浮動＋生活。原因見下方。'
        ]),
        (() => {
          const rows = (t.issues || []).map(i => Snapshots.explainIssue(i, Money.formatTWD, nameOf)).filter(Boolean);
          return el('div', { class: 'summary-block' }, [el('h3', { text: '為什麼對不上帳' }),
            rows.length ? el('div', { class: 'table-scroll' }, [el('table', {}, [
              el('thead', {}, [el('tr', {}, ['狀況', '帳戶', '金額', '怎麼做'].map(h => el('th', { text: h })))]),
              el('tbody', {}, rows.map(r => el('tr', {}, [el('td', { text: `${r.mark || '・'} ${r.label}` }), el('td', { text: r.who }), el('td', { class: 'mono', text: r.amt }), el('td', { text: r.fix })])))])])
              : el('p', { class: 'notice', text: '✓ 這一期對得上，沒有缺漏。' })]);
        })(),
        el('details', {}, [el('summary', { text: '各帳戶明細（已扣掉有記帳的轉帳；沒記又配不出的互轉仍僅供參考）' }), el('div', { class: 'table-scroll' }, [el('table', {}, [
          el('thead', {}, [el('tr', {}, ['帳戶', '期初', '收入', '轉帳', '期末', '推算支出'].map(h => el('th', { text: h })))]),
          el('tbody', {}, p.accounts.map(a => el('tr', {}, [el('td', { text: `${nameOf(a.id)}${a.inScope ? '' : '（不計入）'}${a.bridged ? `（從 ${a.since} 銜接）` : ''}` }),
            ...[a.startCents, a.incomeCents, a.transferCents, a.endCents].map(v => el('td', { class: 'mono', text: Money.formatTWD(v) })),
            el('td', { class: 'mono', text: outflowText(a.spentCents) })])))
        ])])]),
        el('h3', { text: '各期比較' }),
        ...(() => {
          const periodSplit = Money.splitRecentMonths(periods, x => x.to, localToday(), 3);
          // 每期一列：期間、細線（長度＝該期推算支出，相對本頁最大一期）、總資產變化；有少記才多一行提醒
          const maxOutflow = Math.max(1, ...periods.map(x => Math.abs(x.total.spentCents || 0)));
          const periodLines = (list) => el('ul', { class: 'period-lines' }, list.map(x => {
            const pt = assets.find(a => a.date === x.to) || {};
            const fill = el('span', { class: 'alloc-fill' });
            fill.style.width = `${Math.max(1, Math.round(Math.abs(x.total.spentCents || 0) / maxOutflow * 100))}%`; // CSSOM, not a style attribute (CSP)
            const change = pt.changeCents === null || pt.changeCents === undefined ? '—' : Money.formatTWD(pt.changeCents);
            return el('li', {}, [
              el('span', { class: 'period-label', text: `${x.from.slice(5)}→${x.to.slice(5)}` }),
              el('span', { class: 'alloc-track', 'aria-hidden': 'true' }, [fill]),
              el('span', { class: `alloc-amt mono${pt.changeCents < 0 ? ' neg' : ''}`, text: change }),
              x.total.unrecordedCents ? el('small', { class: 'period-flag neg', text: `${x.total.unrecordedCents < 0 ? '支出' : '收入'}少記 ${Money.formatTWD(Math.abs(x.total.unrecordedCents))}` }) : null
            ]);
          }));
          const periodTable = (list) => el('div', { class: 'table-scroll' }, [el('table', {}, [
          el('thead', {}, [el('tr', {}, ['期間', '天數', '推算支出', '其中固定支出', '浮動收支', '生活花費', '每 30 天', '對帳', '總資產變化', '每 30 天', '比前一期', '備註'].map(h => el('th', { text: h })))]),
          el('tbody', {}, list.map(x => {
            const pt = assets.find(a => a.date === x.to) || {};
            const per30 = (cents) => Snapshots.per30Of(cents, x.days);
            return el('tr', {}, [el('td', { text: `${x.from} → ${x.to}` }), el('td', { class: 'mono', text: String(x.days) }),
              el('td', { class: 'mono', text: outflowText(x.total.spentCents) }),
              el('td', { class: 'mono', text: Money.formatTWD(x.total.fixedOutCents) }),
              el('td', { class: 'mono', text: x.total.floatingInCents || x.total.floatingOutCents ? `+${Money.formatTWD(x.total.floatingInCents)}／−${Money.formatTWD(x.total.floatingOutCents)}` : '—' }),
              el('td', { class: 'mono', text: outflowText(x.total.livingCents) }),
              el('td', { class: 'mono', text: per30(x.total.livingCents) === null ? '—' : outflowText(per30(x.total.livingCents)) }),
              el('td', { class: `mono${x.total.unrecordedCents ? ' neg' : ''}`, text: !x.total.unrecordedCents ? '對得上' : `${x.total.unrecordedCents < 0 ? '支出' : '收入'}少記 ${Money.formatTWD(Math.abs(x.total.unrecordedCents))}` }),
              el('td', { class: `mono${pt.changeCents < 0 ? ' neg' : ''}`, text: pt.changeCents === null || pt.changeCents === undefined ? '—' : Money.formatTWD(pt.changeCents) }),
              el('td', { class: `mono${pt.changePer30Cents < 0 ? ' neg' : ''}`, text: pt.changePer30Cents === null || pt.changePer30Cents === undefined ? '—' : Money.formatTWD(pt.changePer30Cents) }),
              el('td', { class: pt.trend === 'down' ? 'neg' : '', text: { up: '進步', down: '退步', flat: '持平' }[pt.trend] || '—' }),
              el('td', { text: x.note })]);
          }))
        ])]);
          // 預設只看滾動平均：核對日不固定，按天數加權換成每 30 天；支出＝固定支出＋生活花費，兩者都列出
          const roll = Snapshots.rollingAverage(periods, periodWindow || undefined, assets);
          const short = roll && roll.days < Snapshots.MIN_PER30_DAYS;
          const shown = !roll ? null : short
            ? { spent: roll.spentCents, fixed: roll.fixedCents, living: roll.livingCents, floating: roll.floatingCents, asset: roll.assetChangeCents }
            : { spent: roll.outflowPer30Cents, fixed: roll.fixedPer30Cents, living: roll.livingPer30Cents, floating: roll.floatingPer30Cents, asset: roll.assetChangePer30Cents };
          const rollView = roll ? el('div', { class: 'summary-block highlight period-rolling' }, [
            el('label', { class: 'field' }, [document.createTextNode('平均範圍 '), el('select', { onchange: (ev) => { periodWindow = Number(ev.target.value); renderSnapshots(); } },
              [[2, '最近 2 期'], [3, '最近 3 期'], [6, '最近 6 期'], [0, '全部累計']].map(([v, t]) => el('option', { value: String(v), text: t, selected: periodWindow === v ? 'selected' : undefined })))]),
            el('p', { class: 'notice', text: `${roll.from} → ${roll.to}，共 ${roll.periods} 期、${roll.days} 天，${short ? '不到 14 天，只列實際金額：' : '每 30 天平均：'}` }),
            el('p', { class: 'mono big', text: `支出 ${outflowText(shown.spent)}` }),
            el('p', { class: 'notice', text: `固定支出 ${Money.formatTWD(shown.fixed)}` }),
            el('p', { class: 'notice', text: `＋生活花費 ${outflowText(shown.living)}` }),
            shown.floating ? el('p', { class: 'notice', text: `浮動支出 ${Money.formatTWD(shown.floating)}（固定＋浮動＋生活＝支出）` }) : null,
            el('p', { class: 'notice', text: shown.asset === null ? '總資產變化資料不足' : `總資產${short ? '' : '每 30 天'}變化 ${Money.formatTWD(shown.asset)}` }),
            roll.unrecordedCents ? el('p', { class: 'notice neg', text: `各期對不上帳合計 ${Money.formatTWD(roll.unrecordedCents)}（不互抵）` }) : null
          ]) : null;
          return [rollView, el('details', { class: 'compact-settings', 'data-collapse-id': 'periods-each' }, [el('summary', { text: `逐期明細（${periods.length} 期）` }), periodLines(periodSplit.recent), ...periodSplit.older.map(g => el('details', { class: 'compact-settings', 'data-collapse-id': `periods-older-${g.ym}` }, [el('summary', { text: `${g.ym}（${g.rows.length} 期）` }), periodLines(g.rows)])), el('details', { class: 'compact-settings', 'data-collapse-id': 'periods-full-table' }, [el('summary', { text: '完整欄位表' }), periodTable(periods)])])];
        })(),
        foldNotes('recon-formula-how', '生活花費怎麼算', [
          '生活花費＝推算支出－固定支出－浮動支出。',
          '固定支出依排程，非月繳只算繳款月。',
          '浮動收支另列，不算生活花費。'
        ]),
        foldNotes('recon-match-how', '對帳怎麼算', [
          '對帳＝餘額變化，比對固定出入帳排程與逐筆帳目。',
          '手記的同金額固定收支會配對掉，不會重複扣。',
          '總資產＝每次核對的帳戶合計，漏填的沿用上次。',
          '「比前一期」比較每 30 天的資產變化。'
        ])
      );
    }
    if (sorted.length) {
      const logSplit = Money.splitRecentMonths([...sorted].reverse(), s => s.date, localToday(), 3);
      const logRow = (s) => el('div', { class: 'toolbar' }, [
          el('span', { text: `${s.date}　合計 ${Money.formatTWD(Object.values(s.balances).reduce((a, b) => a + b, 0))}${s.note ? `　${s.note}` : ''}` }),
          el('button', { class: 'btn small danger', text: pendingSnapshotDelete === s.id ? '確定刪除' : '刪除', onclick: () => {
            if (pendingSnapshotDelete !== s.id) { pendingSnapshotDelete = s.id; renderSnapshots(); return; }
            ledger.snapshots = ledger.snapshots.filter(x => x.id !== s.id);
            syncInferredTransfers();
            pendingSnapshotDelete = null; IO.markDirty(); renderLedger();
          } })
        ]);
      box.append(el('details', {}, [el('summary', { text: `核對紀錄（${sorted.length} 筆）` }),
        ...logSplit.recent.map(logRow),
        ...logSplit.older.map(g => el('details', { class: 'compact-settings', 'data-collapse-id': `snapshots-older-${g.ym}` }, [el('summary', { text: `${g.ym}（${g.rows.length} 筆）` }), ...g.rows.map(logRow)]))]));
    }
  };

  // 浮動收支：金額、時間不固定的收入或支出（接案、偶發大筆消費）。存成帳目（floating＋nature），
  // 所以帳戶餘額與核對對帳自動計入；規劃與生活花費的排除規則在 Planning.isLivingSpend／fixedEntryMatch
  const renderFloating = () => {
    const box = $('#floating-view');
    if (!box) return;
    box.innerHTML = '';
    const typeSel = el('select', { 'aria-label': '浮動收支類型' }, [el('option', { value: 'income', text: '收入' }), el('option', { value: 'expense', text: '支出' })]);
    const natureSel = el('select', { 'aria-label': '性質' });
    const fillNatures = () => { natureSel.innerHTML = ''; FLOATING_NATURES[typeSel.value].forEach(n => natureSel.append(el('option', { value: n, text: n }))); };
    const dateInput = el('input', { type: 'date', value: localToday(), 'aria-label': '日期' });
    const amountInput = el('input', { type: 'number', min: '1', step: '1', placeholder: '台幣金額', 'aria-label': '金額（元）' });
    const accSel = el('select', { 'aria-label': '綁定帳戶' }, config.accountProfiles.map(a => el('option', { value: a.id, text: a.name })));
    // 對應固定項目：使用者從下拉選單自選某一期（預設＝登記日所在月份，可另選：例如 1 月初才付 12 月的帳）的固定收支，
    // 選好一格會多出下一格；每選一筆就登記那一筆的實際入帳，同時算已繳款。日期保留實際付款日
    // 只選一筆時金額、帳戶可改；選兩筆以上各用固定項目自己的日期、金額與帳戶
    const picked = [];
    const flowList = el('div', { class: 'flow-picks' });
    const flowField = el('div', { class: 'field wide' }, [el('label', { text: '對應固定項目（選用）' }), flowList]);
    const periodInput = el('input', { type: 'month', value: localToday().slice(0, 7), 'aria-label': '固定項目期別' });
    const periodField = el('div', { class: 'field' }, [el('label', { text: '固定項目期別' }), periodInput]);
    const monthEvents = () => {
      const [y, m] = periodInput.value.split('-').map(Number);
      if (!y || !m) return [];
      return Planning.linkableFlowEvents({ entries: ledger.entries, items: recurringSummary().items, type: typeSel.value, from: `${periodInput.value}-01`, to: Money.ymd(new Date(y, m, 0)) });
    };
    const chosenEvents = () => monthEvents().filter(ev => picked.includes(ev.id));
    const pickFlow = (slot, id) => {
      if (id) picked[slot] = id; else picked.splice(slot, 1);
      fillFlows();
      flowList.querySelectorAll('select')[slot]?.focus();
      if (picked.length !== 1) return;
      const one = chosenEvents()[0];
      if (one.accountId && !editing) accSel.value = one.accountId;
      // 已填的金額是實際數字，不用排程金額蓋掉
      if (!amountInput.value && !one.recorded) amountInput.value = String(one.cents / 100);
    };
    const fillFlows = () => {
      const evs = monthEvents();
      picked.splice(0, picked.length, ...picked.filter(id => evs.some(ev => ev.id === id)));
      flowList.innerHTML = '';
      // 已選的各一格，還有沒選的就多一格
      const slots = Math.max(1, Math.min(picked.length + 1, evs.length));
      for (let slot = 0; slot < slots; slot += 1) {
        const free = evs.filter(ev => ev.id === picked[slot] || !picked.includes(ev.id));
        const sel = el('select', { 'aria-label': `對應固定項目 ${slot + 1}` }, [
          el('option', { value: '', text: slot ? '不再加' : '不對應（一般浮動收支）' }),
          ...free.map(ev => el('option', { value: ev.id, text: flowOptionText(ev) }))
        ]);
        sel.value = picked[slot] || '';
        sel.addEventListener('change', () => pickFlow(slot, sel.value));
        flowList.append(sel);
      }
      amountInput.disabled = picked.length > 1;
      // 期別與對應清單一律顯示（整組隱藏會讓人以為功能不見了）；沒得選時說明原因
      if (!evs.length) {
        const hasItems = recurringSummary().items.some(item => item.type === typeSel.value);
        if (!hasItems) flowList.append(el('p', { class: 'notice', text: `沒有${typeSel.value === 'income' ? '收入' : '支出'}類固定項目，請到個人設定新增。` }));
      }
    };
    periodInput.addEventListener('change', () => { picked.length = 0; fillFlows(); });
    dateInput.addEventListener('change', () => { periodInput.value = dateInput.value.slice(0, 7); fillFlows(); });
    typeSel.addEventListener('change', () => { picked.length = 0; fillNatures(); fillFlows(); });
    fillNatures();
    fillFlows();
    const noteInput = el('input', { type: 'text', placeholder: '備註（例如案名、買了什麼）', 'aria-label': '備註' });
    const status = el('p', { class: 'notice', role: 'status' });
    // 編輯已送出的紀錄：帶回表單、存回同一筆（同 id），不是刪掉重記；被刪掉的帳目自動退回新增模式
    const editing = editingFloatingId ? ledger.entries.find(e => e.id === editingFloatingId && e.floating) : null;
    if (!editing) editingFloatingId = null;
    if (editing) {
      typeSel.value = editing.type;
      fillNatures();
      if (![...natureSel.options].some(o => o.value === editing.nature)) natureSel.append(el('option', { value: editing.nature, text: editing.nature }));
      natureSel.value = editing.nature;
      dateInput.value = editing.date;
      periodInput.value = editing.date.slice(0, 7);
      amountInput.value = String(Math.abs(editing.amountCents) / 100);
      accSel.value = editing.account;
      noteInput.value = editing.note || '';
      // Old entries are edited with the same current fields as new ones, including the recurring-flow link
      fillFlows();
      status.textContent = `正在編輯 ${editing.date} 這筆，改完按「儲存修改」。`;
    }
    const cancelEdit = () => { editingFloatingId = null; renderFloating(); };
    const add = () => {
      const chosen = chosenEvents();
      const yuan = chosen.length > 1 ? 0 : Number(amountInput.value);
      // 0.001 passes "> 0" but rounds to 0 cents; an unbound entry never reaches balances or reconcile
      if (chosen.length <= 1 && (!Number.isFinite(yuan) || Money.toCents(yuan) <= 0)) { status.textContent = '請輸入大於 0 的金額。'; return; }
      // With several picks each takes its scheduled amount, which would repeat one already recorded
      if (chosen.length > 1 && chosen.some(ev => ev.recorded)) { status.textContent = '已記過的項目請單獨選，填這次實際的金額。'; return; }
      if (!Validation.isValidDate(dateInput.value)) { status.textContent = '請選擇日期。'; return; }
      if (!accSel.value) { status.textContent = '請先在個人設定新增帳戶，浮動收支要綁定帳戶才算得進餘額與核對。'; return; }
      const type = typeSel.value;
      const linked = chosen[0];
      const finish = () => {
        editingFloatingId = null;
        // 浮動帳目也改變帳戶餘額，快照推算的轉帳要跟著重算（與帳本表單、刪除同一做法）
        syncInferredTransfers();
        IO.markDirty();
        renderLedger();
      };
      if (linked) {
        // 與帳本表單的「對應固定項目」同一做法：取代同 id 的預測帳目，不另加浮動帳目（否則固定支出與浮動各算一次）；
        // 編輯中的舊浮動帳目一併換掉，同一筆錢不會記兩次
        const solo = chosen.length === 1;
        ledger.entries = ledger.entries.filter(e => !chosen.some(ev => ev.id === e.id) && e.id !== editing?.id);
        for (const ev of chosen) {
          const cents = solo ? Money.toCents(yuan) : ev.cents;
          ledger.entries.push({
            id: ev.id, recurringFlowId: ev.flowId, date: solo ? dateInput.value : ev.date, type,
            category: type === 'income' ? null : '固定支出', account: solo ? accSel.value : (ev.accountId || accSel.value), currency: 'TWD', rateToTWD: 1,
            amountCents: type === 'expense' ? -cents : cents,
            incomeSource: null, essential: type === 'expense' ? ev.item.essential !== false : null, reimbursable: type === 'expense' ? false : null,
            status: 'realized', note: noteInput.value.trim()
          });
        }
        finish();
        return;
      }
      if (editing) {
        Object.assign(editing, { type, nature: natureSel.value, date: dateInput.value, account: accSel.value,
          amountCents: Money.toCents(type === 'expense' ? -yuan : yuan), essential: type === 'expense' ? false : null,
          reimbursable: type === 'expense' ? false : null, note: noteInput.value.trim() });
        finish();
        return;
      }
      ledger.entries.push({
        id: createEntryId(), date: dateInput.value, type, floating: true, nature: natureSel.value,
        category: null, account: accSel.value, currency: 'TWD', rateToTWD: 1,
        amountCents: Money.toCents(type === 'expense' ? -yuan : yuan),
        incomeSource: null, essential: type === 'expense' ? false : null, reimbursable: type === 'expense' ? false : null,
        status: 'realized', note: noteInput.value.trim()
      });
      finish();
    };
    const today = localToday(), monthStart = `${today.slice(0, 7)}-01`;
    const { from: yearAgo, to: tomorrow } = lastYearRange(today);
    const month = Planning.floatingSummary(ledger.entries, monthStart, tomorrow);
    const year = Planning.floatingSummary(ledger.entries, yearAgo, tomorrow);
    const signed = (type, cents) => `${type === 'income' ? '+' : '−'}${Money.formatTWD(cents)}`;
    const list = ledger.entries.filter(e => e.floating).sort((a, b) => b.date.localeCompare(a.date));
    const actuals = Planning.recurringActuals({ entries: ledger.entries, items: recurringSummary().items });
    // 只改使用者按下的那一項；本月預測帳目由重算跟著更新，已入帳的不動
    const applyActual = (id, cents) => {
      const flow = config.recurringCashFlows.find(f => f.id === id);
      if (!flow) return;
      flow.amountCents = cents;
      IO.markDirty();
      renderAll();
    };
    const applyButton = (row, label, cents) => el('button', { type: 'button', class: 'btn small', disabled: cents === Math.abs(row.item.amountCents || 0) ? 'disabled' : undefined,
      text: `改用${label}（每月 ${Money.formatTWD(cents)}）`, onclick: () => applyActual(row.item.id, cents) });
    const actualsView = actuals.length ? el('div', {}, [
      el('h4', { text: '固定收支：實際與設定' }),
      el('p', { class: 'notice', text: '表中是每次實付含手續費（近 12 期）；按鈕是每月金額。' }),
      el('div', { class: 'table-scroll' }, [el('table', {}, [
        el('thead', {}, [el('tr', {}, ['固定項目', '期數', '最近一期', '平均', '中位數', '目前設定', '回修'].map(h => el('th', { text: h })))]),
        el('tbody', {}, actuals.map(row => el('tr', { 'data-flow-id': row.item.id }, [
          el('td', { text: row.item.name || recurringKinds[row.item.kind] || '固定項目' }),
          el('td', { class: 'mono', text: String(row.count) }),
          el('td', { class: 'mono', text: `${row.latest.ym}　${Money.formatTWD(row.latest.cents)}` }),
          el('td', { class: 'mono', text: Money.formatTWD(row.avgCents) }),
          el('td', { class: 'mono', text: Money.formatTWD(row.medianCents) }),
          el('td', { class: 'mono', text: row.currentCents === null ? '依租屋設定' : Money.formatTWD(row.currentCents) }),
          el('td', {}, row.avgAmountCents === null ? [el('span', { class: 'notice', text: '金額由設定算出，請到個人設定調整' })]
            : [applyButton(row, '平均', row.avgAmountCents), applyButton(row, '中位數', row.medianAmountCents)])
        ])))
      ])])
    ]) : null;
    // 區塊標題由外層摺疊的 summary 提供（index.html），這裡不再放同名 h3
    put(box,
      foldNotes('ledger-floating-how', '浮動收支怎麼算', ['金額或時間不固定的收支記在這裡，例如接案、旅遊、禮金。', '會算進帳戶餘額與帳戶核對。', '不算每月計畫收入，支出也不算生活花費。', '選了「對應固定項目」，這筆就是該項固定收支的實際入帳，算已繳款，不再算浮動。']),
      el('div', {}, [
        el('div', { class: 'field' }, [el('label', { text: '類型' }), typeSel]),
        periodField,
        flowField,
        el('div', { class: 'field' }, [el('label', { text: '性質' }), natureSel]),
        el('div', { class: 'field' }, [el('label', { text: '日期' }), dateInput]),
        el('div', { class: 'field' }, [el('label', { text: '金額' }), amountInput]),
        el('div', { class: 'field' }, [el('label', { text: '綁定帳戶' }), accSel]),
        el('div', { class: 'field wide' }, [el('label', { text: '備註' }), noteInput]),
        el('button', { class: 'btn primary', text: editing ? '儲存修改' : '新增浮動收支', onclick: add }),
        editing ? el('button', { type: 'button', class: 'btn', text: '取消編輯', onclick: cancelEdit }) : null
      ]),
      status,
      actualsView,
      el('div', { class: 'health-grid' }, [
        el('div', { class: 'summary-block highlight' }, [el('h3', { text: '本月浮動收支' }), el('p', { class: `mono big${month.netCents < 0 ? ' neg' : ''}`, text: Money.formatTWD(month.netCents) }),
          el('p', { class: 'notice', text: `收入 ${Money.formatTWD(month.inCents)}、支出 ${Money.formatTWD(month.outCents)}` })]),
        el('div', { class: 'summary-block highlight' }, [el('h3', { text: '近 12 個月' }), el('p', { class: `mono big${year.netCents < 0 ? ' neg' : ''}`, text: Money.formatTWD(year.netCents) }),
          el('p', { class: 'notice', text: `收入 ${Money.formatTWD(year.inCents)}（平均每月 ${Money.formatTWD(Math.round(year.inCents / 12))}）、支出 ${Money.formatTWD(year.outCents)}` })])
      ]),
      year.rows.length ? el('div', { class: 'table-scroll' }, [el('table', {}, [
        el('thead', {}, [el('tr', {}, ['性質', '本月', '近 12 個月', '筆數'].map(h => el('th', { text: h })))]),
        el('tbody', {}, year.rows.map(r => {
          const m = month.rows.find(x => x.type === r.type && x.nature === r.nature);
          return el('tr', {}, [el('td', { text: `${r.type === 'income' ? '收入' : '支出'}｜${r.nature}` }),
            el('td', { class: 'mono', text: m ? signed(r.type, m.cents) : '—' }),
            el('td', { class: `mono${r.type === 'expense' ? ' neg' : ''}`, text: signed(r.type, r.cents) }),
            el('td', { class: 'mono', text: String(r.count) })]);
        }))
      ])]) : null,
      list.length ? el('details', {}, [el('summary', { text: `浮動收支明細（${list.length} 筆）` }), el('div', { class: 'table-scroll' }, [el('table', {}, [
        el('thead', {}, [el('tr', {}, ['日期', '性質', '帳戶', '金額', '備註', ''].map(h => el('th', { text: h })))]),
        el('tbody', {}, list.map(e => el('tr', { 'data-entry-id': e.id, class: e.id === editingFloatingId ? 'editing' : null }, [el('td', { text: e.date }),
          el('td', { text: `${e.type === 'income' ? '收入' : '支出'}｜${e.nature}` }), el('td', { text: accountName(e.account) }),
          el('td', { class: e.amountCents < 0 ? 'neg mono' : 'mono', text: Money.formatTWD(Money.entryTWDCents(e) ?? 0) }),
          el('td', { text: e.note || '' }),
          el('td', {}, [el('button', { type: 'button', class: 'btn small', text: '編輯', onclick: () => startFloatingEdit(e.id) }), el('button', { class: 'btn small danger', text: '刪除', onclick: () => deleteEntry(e.id) })])])))
      ])])]) : null
    );
  };

  const renderLedger = () => {
    renderSnapshots();
    renderFloating();
    renderLedgerList();
    renderLedgerSummary();
    renderHealth();
  };

  const renderAll = () => {
    renderLedger();
    renderEstimator();
    renderWageReverse();
    renderPersonalSettings();
  };

  // ================= 成本試算 Tab =================
  const currentScenario = () => scenarios.find((s) => s.scenarioId === currentScenarioId);

  const renderScenarioSelector = () => {
    const sel = $('#scenario-select');
    config.ui.currentScenarioId = currentScenarioId;
    sel.innerHTML = '';
    scenarios.forEach((s) => sel.appendChild(el('option', { value: s.scenarioId, text: s.label })));
    sel.value = currentScenarioId;
    const comparisonToggle = $('#compare-toggle');
    const comparisonAvailable = ['buy_house', 'self_build'].includes(currentScenarioId);
    comparisonToggle.closest('label').hidden = !comparisonAvailable;
    if (!comparisonAvailable && compareMode) { compareMode = false; comparisonToggle.checked = false; }
    $('#delete-scenario').disabled = currentScenario()?.custom !== true;
    sel.onchange = () => { currentScenarioId = sel.value; config.ui.currentScenarioId = currentScenarioId; IO.markDirty(); renderScenarioSelector(); renderEstimator(); };
  };

  // 自動提示：呼叫工時反推引擎正式函式（唯一計算來源，不另寫簡化公式）+ 存款版估算
  const renderAchievabilityBlock = (amountCents, currency = 'TWD', rateToTWD = 1) => {
    if (!amountCents || amountCents <= 0) return null;
    syncWageFromLinkedIncome();
    const capacity = monthlyPlan().savingsCapacityCents;
    const hint = Money.calcAchievabilityHint(amountCents, currency, rateToTWD, wageReverseScenario, config, capacity);
    const lines = [
      el('p', { class: 'notice' }, [
        document.createTextNode(`以目前連動時薪換算，約需工作 ${hint.hoursNeeded.toLocaleString()} 小時　`),
        el('button', {
          class: 'btn small', text: '帶入工時反推',
          onclick: () => {
            wageReverseScenario.targetAmountCents = hint.twd;
            wageReverseScenario.currency = 'TWD'; wageReverseScenario.rateToTWD = 1;
            config.ui.activeTab = 'wage';
            IO.markDirty();
            $$('.tab-btn').forEach((b) => b.classList.remove('active'));
            $$('.tab-panel').forEach((p) => p.classList.remove('active'));
            $('.tab-btn[data-tab="wage"]').classList.add('active');
            $('#panel-wage').classList.add('active');
            renderWageReverse();
          }
        })
      ]),
      hint.monthsViaSaving !== null
        ? el('p', { class: 'notice', text: `以每月可存 ${Money.formatTWD(capacity)} 估算，約需 ${hint.monthsViaSaving} 個月，預計 ${hint.ageAtCompletion} 歲可達成` })
        : el('p', { class: 'notice', text: '尚未設定每月可存金額，無法估算存款版達成時間。' })
    ];
    return el('div', { class: 'achievability' }, lines);
  };

  const renderMortgageRepaymentBlock = (scenario) => {
    const settings = ensureMortgageSettings(scenario);
    const principal = mortgagePrincipal(scenario, settings);
    const plan = mortgagePlan(scenario);
    const rateShocks = PLANNING_RULES.stressCases.loanRateShocks.map(shock => ({ shock, plan: Money.calcMortgageRepayment(principal, { ...settings, annualRate: settings.annualRate + shock }, config.personalBaseline.currentAge) }));
    const housePrice = Math.max(0, scenario.items.find(i => i.label === '房價')?.amountCents || 0);
    const ltv = housePrice > 0 ? principal / housePrice : null;
    const neededDownPayment = Math.max(0, housePrice - principal);
    // 已存自備款＝首頁此目標從搭配帳戶分得的金額；未勾選此目標時視為 0
    const downPaymentSaved = Math.min(neededDownPayment, currentMonthSavingsHealth().goals.find(g => g.key === scenario.scenarioId)?.savedCents || 0);
    const downPaymentGap = Math.max(0, neededDownPayment - downPaymentSaved);
    const cashFlowWithoutMortgage = Money.calcRecurringMonthly(config.recurringCashFlows.filter(f => f.id !== 'system-mortgage-repayment' && flowLinked(f)), config.insuranceRates);
    const beforeMortgage = cashFlowWithoutMortgage.incomeCents - cashFlowWithoutMortgage.essentialExpenseCents - cashFlowWithoutMortgage.otherExpenseCents - cashFlowWithoutMortgage.fixedSavingCents;
    const afterPayment = beforeMortgage - plan.currentPaymentCents;
    const burdenRate = cashFlowWithoutMortgage.incomeCents > 0 ? plan.currentPaymentCents / cashFlowWithoutMortgage.incomeCents : null;
    const reserve = plan.currentPaymentCents * Math.max(0, Math.trunc(settings.reserveMonths || 0));
    const restricted = settings.loanPosition !== 'first_home';
    const refresh = () => { syncMortgageFixedExpense(); IO.markDirty(); materializeDueRecurringEntries(); renderEstimator(); renderPersonalSettings(); renderLedger(); };
    const accountOptions = config.accountProfiles.map(a => el('option', { value: a.id, text: a.name, selected: settings.accountId === a.id ? 'selected' : undefined }));
    return el('section', { class: 'estimator-section student-loan-plan mortgage-plan' }, [
      el('div', { class: 'section-heading' }, [el('h3', { text: '房貸還款設定' }), el('p', { class: 'notice', text: `依目前年齡 ${config.personalBaseline.currentAge} 歲自動判斷・公開資料檢索日 ${REFERENCE_DATA.twMortgage.retrievedAt}` })]),
      el('ol', { class: 'setup-steps' }, [el('li', { text: '確認貸款本金' }), el('li', { text: '輸入銀行利率、年限與寬限期' }), el('li', { text: '檢查壓力結果並納入固定支出' })]),
      el('div', { class: 'estimator-field-grid' }, [
        el('label', { class: 'field estimator-field' }, [el('span', { text: '貸款本金來源' }), el('select', { onchange: e => { settings.principalMode = e.target.value; refresh(); } }, [
          el('option', { value: 'estimated', text: `沿用成本試算貸款・${Money.formatTWD(scenario.loanAmountCents)}`, selected: settings.principalMode === 'estimated' ? 'selected' : undefined }),
          el('option', { value: 'manual', text: '使用銀行目前未償本金', selected: settings.principalMode === 'manual' ? 'selected' : undefined })
        ])]),
        settings.principalMode === 'manual' ? numField('銀行目前未償本金（元）', Money.toYuan(settings.manualPrincipalCents), v => { settings.manualPrincipalCents = Money.toCents(Math.max(0, v)); refresh(); }) : null,
        numField('預計購屋／開始繳款年齡', settings.purchaseAge, v => { settings.purchaseAge = Math.max(0, v); refresh(); }),
        numField('銀行核定年利率（小數）', settings.annualRate, v => { settings.annualRate = Math.max(0, v); refresh(); }),
        numField('貸款總年限', settings.termYears, v => { settings.termYears = Math.max(1, v); refresh(); }),
        numField('只繳息寬限年數', settings.graceYears, v => { settings.graceYears = Math.max(0, Math.min(v, settings.termYears - 1 / 12)); refresh(); })
      ]),
      el('label', { class: 'student-loan-toggle' }, [el('input', { type: 'checkbox', checked: settings.includeAsFixedExpense ? 'checked' : undefined, onchange: e => { settings.includeAsFixedExpense = e.target.checked; refresh(); } }), el('span', {}, [el('strong', { text: '自動納入帳本固定支出' }), el('small', { text: '到達購屋年齡後自動啟用；寬限期只列利息，之後自動改為本息月繳。' })])]),
      el('div', { class: 'health-grid student-loan-summary' }, [
        el('div', { class: 'summary-block' }, [el('h3', { text: '貸款成數' }), el('p', { class: 'mono big', text: ltv === null ? '—' : `${(ltv * 100).toFixed(1)}%` }), el('p', { class: 'notice', text: `自備款 ${Money.formatTWD(neededDownPayment)}，已存 ${Money.formatTWD(downPaymentSaved)}（首頁此目標帳戶），尚差 ${Money.formatTWD(downPaymentGap)}` })]),
        plan.graceMonths > 0 ? el('div', { class: 'summary-block' }, [el('h3', { text: '寬限期月繳' }), el('p', { class: 'mono big', text: Money.formatTWD(plan.interestOnlyPaymentCents) }), el('p', { class: 'notice', text: '只繳息、不減少本金' })]) : null,
        el('div', { class: 'summary-block highlight' }, [el('h3', { text: '寬限後本息月繳' }), el('p', { class: 'mono big', text: Money.formatTWD(plan.monthlyPaymentCents) })]),
        el('div', { class: 'summary-block' }, [el('h3', { text: '總利息' }), el('p', { class: 'mono big', text: Money.formatTWD(plan.totalInterestCents) }), el('p', { class: 'notice', text: `總還款 ${Money.formatTWD(plan.totalRepaymentCents)}` })]),
        el('div', { class: 'summary-block' }, [el('h3', { text: '房貸還款預備金' }), el('p', { class: 'mono big', text: Money.formatTWD(reserve) }), el('p', { class: 'notice', text: `${settings.reserveMonths} 個月目前月繳` })]),
        el('div', { class: 'summary-block' }, [el('h3', { text: '月繳後固定現金流' }), el('p', { class: `mono big${afterPayment < 0 ? ' neg' : ''}`, text: cashFlowWithoutMortgage.incomeCents > 0 ? Money.formatTWD(afterPayment) : '尚無固定收入' }), el('p', { class: 'notice', text: burdenRate === null ? '請先在帳本設定固定收入' : `月繳占固定收入 ${(burdenRate * 100).toFixed(1)}%` })])
      ]),
      el('div', { class: 'mortgage-stress' }, [
        el('strong', { text: '升息壓力測試' }),
        el('span', { text: `目前 ${(settings.annualRate * 100).toFixed(2)}%：${Money.formatTWD(plan.monthlyPaymentCents)}` }),
        ...rateShocks.map(r => el('span', { text: `升 ${Number((r.shock * 100).toFixed(2))}%：${Money.formatTWD(r.plan.monthlyPaymentCents)}` }))
      ]),
      el('details', { class: 'compact-settings' }, [el('summary', { text: '進階設定：房貸戶數、扣款帳戶與還款預備金' }), el('div', { class: 'estimator-field-grid' }, [
        el('label', { class: 'field estimator-field' }, [el('span', { text: '房貸情況' }), el('select', { onchange: e => { settings.loanPosition = e.target.value; if (settings.loanPosition !== 'first_home') settings.graceYears = 0; refresh(); } }, [
          el('option', { value: 'first_home', text: '名下無自用住宅／首購', selected: settings.loanPosition === 'first_home' ? 'selected' : undefined }),
          el('option', { value: 'existing_no_mortgage', text: '名下有房、目前無房貸', selected: settings.loanPosition === 'existing_no_mortgage' ? 'selected' : undefined }),
          el('option', { value: 'second_mortgage', text: '名下已有 1 戶房貸', selected: settings.loanPosition === 'second_mortgage' ? 'selected' : undefined }),
          el('option', { value: 'third_plus', text: '名下已有 2 戶以上房貸', selected: settings.loanPosition === 'third_plus' ? 'selected' : undefined })
        ])]),
        numField('每月扣款日', settings.paymentDay, v => { settings.paymentDay = Math.min(31, Math.max(1, Math.trunc(v))); refresh(); }),
        numField('還款預備金月數', settings.reserveMonths, v => { settings.reserveMonths = Math.max(0, Math.trunc(v)); refresh(); }),
        el('label', { class: 'field estimator-field' }, [el('span', { text: '固定支出扣款帳戶' }), el('select', { onchange: e => { settings.accountId = e.target.value; refresh(); } }, accountOptions)])
      ]), restricted ? el('p', { class: 'savings-issues', text: '房貸情況受央行成數與寬限期限制；已將寬限期歸零，實際以銀行與央行規定為準。' }) : null]),
      el('p', { class: 'notice' }, [document.createTextNode(`${REFERENCE_DATA.twMortgage.source}。${REFERENCE_DATA.twMortgage.note} `), el('a', { href: REFERENCE_DATA.twMortgage.regulationUrl, target: '_blank', rel: 'noopener', text: '查看央行最新規定' })])
    ]);
  };

  // 旅費設定：目的地決定貨幣與通膨率；換目的地時，用舊貨幣輸入的項目先按舊匯率換成台幣，金額意義才不會跑掉
  const renderTripSettings = (scenario, result) => {
    const trip = scenario.trip;
    const currency = scenario.currency || 'TWD';
    const refresh = () => { IO.markDirty(); renderEstimator(); };
    const changeDestination = (key) => {
      const r = Money.switchTripDestination(scenario, key);
      if (!r.ok) alert(r.reason);
      refresh();
    };
    const intField = (label, value, max, set) => numField(label, value, v => { set(Math.min(max, Math.max(1, Math.trunc(v) || 1))); refresh(); });
    const nights = Math.max(0, trip.days - 1);
    return el('section', { class: 'estimator-section trip-settings' }, [
      el('div', { class: 'estimator-field-grid' }, [
        el('label', { class: 'field estimator-field' }, [el('span', { text: '目的地' }), el('select', { id: 'trip-destination', onchange: e => changeDestination(e.target.value) },
          Object.entries(TRIP_DESTINATIONS).map(([k, d]) => el('option', { value: k, text: `${d.label}（${d.currency}）`, selected: trip.destination === k ? 'selected' : undefined })))]),
        intField('天數', trip.days, TRIP_LIMITS.maxDays, v => { trip.days = v; }),
        intField('人數', trip.people, TRIP_LIMITS.maxPeople, v => { trip.people = v; }),
        currency !== 'TWD' ? el('div', { class: 'field estimator-field' }, [
          el('label', { text: `匯率：1 ${currency} ＝ ? 元` }),
          el('input', { type: 'number', id: 'trip-rate', step: '0.0001', min: '0', class: 'mono', value: scenario.rateToTWD > 0 ? scenario.rateToTWD : '', placeholder: '例如 0.2', onchange: e => { scenario.rateToTWD = Math.max(0, Number(e.target.value) || 0); refresh(); } })
        ]) : null
      ]),
      el('p', { class: 'notice' }, [document.createTextNode(`${trip.days} 天 ${nights} 晚、${trip.people} 人。`),
        document.createTextNode('項目可選「每人」「每天」「每晚」計算，數量自動依天數與人數算。'),
        currency !== 'TWD' ? el('span', {}, [document.createTextNode(`項目可用台幣或 ${currency} 輸入；匯率請查`), el('a', { href: FX_RATE_SOURCE.url, target: '_blank', rel: 'noopener', text: FX_RATE_SOURCE.label }), document.createTextNode('（換現金看「現金賣出」，刷卡看「即期賣出」再加海外刷卡手續費）。')]) : null,
        TRIP_DESTINATIONS[trip.destination]?.inflationKey ? null : document.createTextNode('此目的地沒有內建的官方通膨預測，總額不套用通膨。')]),
      result && trip.people > 1 ? el('p', { text: `每人平均 ${Money.formatTWD(Math.round((scenario.applyInflation ? result.inflated : result.total) / trip.people))}` }) : null
    ]);
  };

  // 清單型與期別型共用；跟首頁「選擇成本目標」的目標時間是同一個設定
  const scenarioTargetField = (scenario) => targetTimeField({
    label: scenario.applyInflation ? '目標時間（與首頁此目標同一設定，通膨換算到這時候）' : '目標時間（與首頁此目標同一設定）',
    modeKey: scenario.scenarioId, month: scenarioTargetMonth(scenario),
    onMonth: m => { config.dashboard.scenarioTargetMonths[scenario.scenarioId] = m; IO.markDirty(); renderEstimator(); }
  });
  const renderOneTimeScenario = (scenario) => {
    const root = $('#estimator-body');
    // 旅費缺匯率時換算不了台幣：仍顯示設定與項目讓使用者補上，結果區留空（錯誤訊息由 renderEstimator 顯示）
    let result = null;
    try { result = calcScenario(scenario); } catch (err) { if (!scenario.trip) throw err; }
    const isTrip = Boolean(scenario.trip);
    const localCurrency = scenario.currency || 'TWD';

    const itemRows = scenario.items.map((item, idx) => el('tr', {}, [
      el('td', {}, [el('input', {
        type: 'text', value: item.label, class: 'mono',
        onchange: (ev) => { item.label = ev.target.value.trim() || item.label; ev.target.value = item.label; IO.markDirty(); }
      })]),
      el('td', {}, [el('select', { onchange: (ev) => { item.kind = ev.target.value; IO.markDirty(); renderEstimator(); } }, [
        el('option', { value: 'cost', text: '成本', selected: (item.kind || 'cost') === 'cost' ? 'selected' : undefined }),
        el('option', { value: 'discount', text: '折扣／減免', selected: item.kind === 'discount' ? 'selected' : undefined })
      ])]),
      isTrip ? el('td', {}, [el('select', { class: 'trip-basis', onchange: (ev) => { item.basis = ev.target.value; IO.markDirty(); renderEstimator(); } },
        Object.entries(TRIP_BASES).map(([k, b]) => el('option', { value: k, text: b.label, selected: (item.basis || 'trip') === k ? 'selected' : undefined })))]) : null,
      isTrip && localCurrency !== 'TWD' ? el('td', {}, [el('select', { class: 'trip-currency', onchange: (ev) => { item.currency = ev.target.value; IO.markDirty(); renderEstimator(); } },
        ['TWD', localCurrency].map(c => el('option', { value: c, text: c, selected: (item.currency || 'TWD') === c ? 'selected' : undefined })))]) : null,
      el('td', {}, [el('input', {
        type: 'number', value: Money.toYuan(item.amountCents), class: 'mono',
        onchange: (ev) => { item.amountCents = Math.max(0, Money.toCents(ev.target.value)); IO.markDirty(); renderEstimator(); }
      })]),
      isTrip ? el('td', { class: 'mono trip-subtotal', text: result ? `${result.lines[idx].kind === 'discount' ? '－' : ''}${Money.formatTWD(result.lines[idx].twdCents)}` : '—' }) : null,
      el('td', {}, [el('button', {
        class: 'btn small danger', text: '刪除',
        onclick: () => { scenario.items.splice(idx, 1); IO.markDirty(); renderEstimator(); }
      })])
    ]));
    root.innerHTML = '';
    const targetForHint = result && (result.gap !== null ? result.gap : (scenario.applyInflation ? result.inflated : result.total));
    const headers = ['項目', '類型', ...(isTrip ? ['計算方式'] : []), ...(isTrip && localCurrency !== 'TWD' ? ['幣別'] : []), isTrip ? '單價' : '金額（元）', ...(isTrip ? ['小計（台幣）'] : []), ''];
    // 原生 append 會把 null 印成文字「null」，先濾掉不顯示的區塊
    put(root, ...[
      scenario.scenarioId === 'buy_house' ? renderMortgageRepaymentBlock(scenario) : null,
      isTrip ? renderTripSettings(scenario, result) : null,
      el('div', { class: 'table-scroll editor-only' }, [el('table', { class: 'items-table estimator-items-table' }, [
        el('thead', {}, [el('tr', {}, headers.map(text => el('th', { text })))]),
        el('tbody', {}, itemRows)
      ])]),
      el('button', {
        class: 'btn small editor-only', text: '＋新增項目',
        onclick: () => { scenario.items.push(isTrip ? { label: '新項目', kind: 'cost', basis: 'trip', currency: 'TWD', amountCents: 0 } : { label: '新項目', kind: 'cost', amountCents: 0 }); IO.markDirty(); renderEstimator(); }
      }),
      scenario.currentSavedCents !== undefined ? el('div', { class: 'field editor-only' }, [
        el('label', { text: '目前已存金額（元）' }),
        el('input', {
          type: 'number', value: Money.toYuan(scenario.currentSavedCents),
          onchange: (ev) => { scenario.currentSavedCents = Money.toCents(ev.target.value); IO.markDirty(); renderEstimator(); }
        })
      ]) : empty(),
      result && el('div', { class: 'result-block' }, [
        el('p', {}, [document.createTextNode('總額：'), el('span', { class: 'mono big', text: Money.formatTWD(result.total) })]),
        scenarioTargetField(scenario),
        scenario.applyInflation ? el('p', {}, [document.createTextNode('通膨後總額：'), el('span', { class: 'mono big', text: Money.formatTWD(result.inflated) })]) : null,
        scenario.applyInflation ? inflationSourceNote(scenario.inflationKey) : null,
        result.afterLoan !== null ? el('p', {}, [document.createTextNode('貸後金額：'), el('span', { class: 'mono', text: Money.formatTWD(result.afterLoan) })]) : null,
        result.inflatedAfterLoan !== null ? el('p', {}, [document.createTextNode('通膨後貸後金額：'), el('span', { class: 'mono', text: Money.formatTWD(result.inflatedAfterLoan) })]) : null,
        result.gap !== null ? el('p', {}, [document.createTextNode('與目前已存差額：'), el('span', { class: result.gap > 0 ? 'mono neg' : 'mono', text: Money.formatTWD(result.gap) })]) : null,
        el('details', {}, [
          el('summary', { text: '顯示算式' }),
          el('pre', { class: 'formula', text: result.formulaText })
        ])
      ]),
      result && renderAchievabilityBlock(targetForHint)
    ].filter(Boolean));
  };

  // Loans the bank already collects: entered from the bill, followed by date. The summary above covers the rest.
  const renderBilledStudentLoans = (repayment, plan, refresh) => {
    const ref = REFERENCE_DATA.twStudentLoan;
    const dateText = (s) => { const [y, m, d] = s.split('-').map(Number); return `${y - 1911}/${m}/${d}`; };
    const field = (label, input) => el('label', { class: 'field estimator-field' }, [el('span', { text: label }), input]);
    const rows = repayment.billedLoans.map((loan, i) => {
      const b = plan.billed[i];
      return el('div', { class: 'billed-loan' }, [
        b ? el('div', { class: 'health-grid student-loan-summary' }, [
          el('div', { class: 'summary-block' }, [el('h3', { text: b.label || `帳單中的貸款 ${i + 1}` }), el('p', { class: 'mono big', text: `已繳 ${b.paidTerms}／${b.termMonths} 期` }), el('p', { class: 'notice', text: `剩 ${b.remainingTerms} 期・末期 ${dateText(b.lastDueDate)}` })]),
          el('div', { class: 'summary-block highlight' }, [el('h3', { text: '待償還餘額' }), el('p', { class: 'mono big', text: Money.formatTWD(b.balanceCents) }), el('p', { class: 'notice', text: '依帳單規則推算，可能與臺銀差幾元；以臺銀帳單為準' })]),
          b.next ? el('div', { class: 'summary-block' }, [el('h3', { text: `下期 ${dateText(b.next.dueDate)}（第 ${b.next.term} 期）` }), el('p', { class: 'mono big', text: Money.formatTWD(b.next.paymentCents) }), el('p', { class: 'notice', text: `本金 ${Money.formatTWD(b.next.principalCents)}＋利息 ${Money.formatTWD(b.next.interestCents)}` })]) : null
        ]) : null,
        el('div', { class: 'estimator-field-grid' }, [
          field('名稱', el('input', { type: 'text', value: loan.label || '', onchange: e => { loan.label = e.target.value.trim(); refresh(); } })),
          numberField('貸款本金（元）', Money.toYuan(loan.principalCents || 0), v => { loan.principalCents = Money.toCents(Math.max(0, v)); refresh(); }, 'field estimator-field'),
          field('第 1 期扣款日', el('input', { type: 'date', value: loan.firstDueDate || '', onchange: e => { loan.firstDueDate = e.target.value; refresh(); } })),
          numberField('總期數（月）', loan.termMonths, v => { loan.termMonths = Math.max(1, Math.trunc(v)); refresh(); }, 'field estimator-field'),
          numberField('涵蓋前幾個已借學期', loan.semesters, v => { loan.semesters = Math.max(0, Math.trunc(v)); refresh(); }, 'field estimator-field'),
          el('button', { class: 'btn small', text: '移除這筆', onclick: () => { repayment.billedLoans.splice(i, 1); refresh(); } })
        ])
      ]);
    });
    return el('details', { class: 'compact-settings billed-student-loans', open: repayment.billedLoans.length ? 'open' : undefined }, [
      el('summary', { text: repayment.billedLoans.length ? `已在扣款的貸款（依帳單）・${repayment.billedLoans.length} 筆` : '已經開始被扣款？依帳單輸入' }),
      el('div', {}, noteLines(['銀行已在扣款的貸款另列一筆。', '依帳單日期推算已繳／剩餘期數與餘額。', '「涵蓋前幾個已借學期」的學期，不再列入上方畢業後的估算。'])),
      ...rows,
      el('button', { class: 'btn small', text: '新增一筆', onclick: () => { repayment.billedLoans.push({ label: '', principalCents: 0, firstDueDate: '', termMonths: 12, semesters: 1 }); refresh(); } }),
      el('p', { class: 'notice', text: `利率：${ref.effectiveFrom} 前 ${(ref.previousBorrowerAnnualRate * 100).toFixed(3)}%，之後 ${(ref.borrowerAnnualRate * 100).toFixed(3)}%。${ref.rateChangeSource}。` })
    ]);
  };
  const renderStudentLoanRepaymentBlock = (scenario, result) => {
    const repayment = ensureStudentLoanRepayment(scenario);
    const plan = studentLoanPlan(scenario);
    const statusText = plan.status === 'waiting' ? `尚未起繳；預計 ${plan.repaymentStartAge} 歲開始` : (plan.status === 'repaying' ? `目前在攤還期${repayment.includeAsFixedExpense ? '，已自動納入固定支出' : '，請勾選納入固定支出'}` : `依年齡估算已於 ${plan.repaymentEndAge} 歲完成`);
    const cashFlowWithoutLoan = Money.calcRecurringMonthly(config.recurringCashFlows.filter(f => f.id !== 'system-student-loan-repayment' && flowLinked(f)), config.insuranceRates);
    const availableBeforeLoan = cashFlowWithoutLoan.incomeCents - cashFlowWithoutLoan.essentialExpenseCents - cashFlowWithoutLoan.otherExpenseCents - cashFlowWithoutLoan.fixedSavingCents;
    const afterPayment = availableBeforeLoan - plan.monthlyPaymentCents;
    const burdenRate = cashFlowWithoutLoan.incomeCents > 0 ? plan.monthlyPaymentCents / cashFlowWithoutLoan.incomeCents : null;
    const reserveCents = plan.monthlyPaymentCents * Math.max(0, Math.trunc(repayment.reserveMonths || 0));
    const refresh = () => { syncStudentLoanFixedExpense(); IO.markDirty(); materializeDueRecurringEntries(); renderEstimator(); renderPersonalSettings(); renderLedger(); };
    const accountOptions = config.accountProfiles.map(a => el('option', { value: a.id, text: a.name, selected: repayment.accountId === a.id ? 'selected' : undefined }));
    return el('section', { class: 'estimator-section student-loan-plan' }, [
      el('div', { class: 'section-heading' }, [el('h3', { text: '學貸還款設定' }), el('p', { class: 'notice', text: `依目前年齡 ${config.personalBaseline.currentAge} 歲自動判斷・制度基準日 ${REFERENCE_DATA.twStudentLoan.effectiveFrom}` })]),
      el('ol', { class: 'setup-steps' }, [el('li', { text: '確認計算本金' }), el('li', { text: '確認畢業年齡與攤還方案' }), el('li', { text: '勾選納入帳本固定支出' })]),
      el('div', { class: 'estimator-field-grid' }, [
        el('label', { class: 'field estimator-field' }, [el('span', { text: '計算本金來源' }), el('select', { onchange: e => { repayment.principalMode = e.target.value; refresh(); } }, [
          el('option', { value: 'estimated', text: `依下方學期估算・${Money.formatTWD(result.grandTotal)}`, selected: repayment.principalMode === 'estimated' ? 'selected' : undefined }),
          el('option', { value: 'manual', text: '使用銀行目前未償本金', selected: repayment.principalMode === 'manual' ? 'selected' : undefined })
        ])]),
        repayment.principalMode === 'manual' ? numField('銀行目前未償本金（元）', Money.toYuan(repayment.manualPrincipalCents), v => { repayment.manualPrincipalCents = Money.toCents(Math.max(0, v)); refresh(); }) : null,
        numField('預計畢業年齡', repayment.graduationAge, v => { repayment.graduationAge = Math.max(0, Math.round(v * 2) / 2); refresh(); }),
        el('label', { class: 'field estimator-field' }, [el('span', { text: '攤還年限方案' }), el('select', { onchange: e => { repayment.termPlan = e.target.value; refresh(); } }, [
          el('option', { value: 'standard', text: `一般・每貸 1 學期還 ${REFERENCE_DATA.twStudentLoan.yearsPerBorrowedSemester} 年`, selected: repayment.termPlan === 'standard' ? 'selected' : undefined }),
          el('option', { value: 'extended', text: `專案延長・${REFERENCE_DATA.twStudentLoan.extendedTermMultiplier} 倍（須銀行同意）`, selected: repayment.termPlan === 'extended' ? 'selected' : undefined }),
          el('option', { value: 'low_income', text: `低／中低收入戶・${REFERENCE_DATA.twStudentLoan.lowIncomeTermMultiplier} 倍`, selected: repayment.termPlan === 'low_income' ? 'selected' : undefined })
        ])])
      ]),
      el('label', { class: 'student-loan-toggle' }, [el('input', { type: 'checkbox', checked: repayment.includeAsFixedExpense ? 'checked' : undefined, onchange: e => { repayment.includeAsFixedExpense = e.target.checked; refresh(); } }), el('span', {}, [el('strong', { text: '自動納入帳本固定支出' }), el('small', { text: '到達起繳年齡後自動啟用，完成攤還年齡後自動停止。' })])]),
      el('div', { class: 'health-grid student-loan-summary' }, [
        el('div', { class: 'summary-block' }, [el('h3', { text: '計算本金' }), el('p', { class: 'mono big', text: Money.formatTWD(plan.principalCents) })]),
        el('div', { class: 'summary-block highlight' }, [el('h3', { text: '預計月繳' }), el('p', { class: 'mono big', text: Money.formatTWD(plan.monthlyPaymentCents) })]),
        el('div', { class: 'summary-block' }, [el('h3', { text: '預計攤還年限' }), el('p', { class: 'mono big', text: `${plan.termYears} 年・${plan.termMonths} 期` })]),
        el('div', { class: 'summary-block' }, [el('h3', { text: '預計還款總額' }), el('p', { class: 'mono big', text: Money.formatTWD(plan.totalRepaymentCents) }), el('p', { class: 'notice', text: `其中估計利息 ${Money.formatTWD(plan.totalInterestCents)}` })]),
        el('div', { class: 'summary-block' }, [el('h3', { text: '學貸還款預備金' }), el('p', { class: 'mono big', text: Money.formatTWD(reserveCents) }), el('p', { class: 'notice', text: `${repayment.reserveMonths} 個月月繳` })]),
        el('div', { class: 'summary-block' }, [el('h3', { text: '月繳後固定現金流' }), el('p', { class: `mono big${afterPayment < 0 ? ' neg' : ''}`, text: cashFlowWithoutLoan.incomeCents > 0 ? Money.formatTWD(afterPayment) : '尚無固定收入' }), el('p', { class: 'notice', text: burdenRate === null ? '請先在帳本設定固定收入' : `月繳占固定收入 ${(burdenRate * 100).toFixed(1)}%` })]),
        el('div', { class: 'summary-block' }, [el('h3', { text: '年齡對應狀態' }), el('p', { text: statusText })])
      ]),
      renderBilledStudentLoans(repayment, plan, refresh),
      plan.leaveSemesters > 0 ? el('div', { class: 'notice student-loan-leave' }, [
        el('p', { text: `休學共 ${plan.leaveSemesters} 學期：預計畢業年齡已自動延後 ${plan.leaveSemesters * REFERENCE_DATA.twStudentLoan.semesterYears} 年。` }),
        ...plan.runs.map(r => {
          const missed = plan.missedNotice.find(x => x.startIdx === r.startIdx);
          const from = `${loanAgeText(r.startAge)}起休學${r.military ? '（服義務役）' : ''}`;
          if (r.returnAge === null) return el('p', { text: `${from}、未復學：${loanAgeText(r.deadlineAge)}起開始攤還。` });
          if (r.inTime) {
            const extraText = (missed?.extraCents || 0) > 0 ? `，整筆多付約 ${Money.formatTWD(missed.extraCents)}` : '，總額不變但在學期間就要開始繳';
            return el('p', { class: 'student-loan-deadline' }, [el('strong', { text: `${from}，${loanAgeText(r.returnAge)}復學` }), document.createTextNode(`：${loanAgeText(r.deadlineAge)}前帶註冊證明通知銀行；錯過會每月被扣約 ${Money.formatTWD(missed?.monthlyPaymentCents || 0)}${extraText}。`)]);
          }
          const why = r.canNotifyInTime ? '已設定錯過通知期限，' : `休學滿 ${REFERENCE_DATA.twStudentLoan.leaveRepaymentDelayYears} 年才復學，`;
          return el('p', {}, [el('strong', { text: `${from}，${loanAgeText(r.returnAge)}復學` }), document.createTextNode(`：${why}銀行自 ${loanAgeText(r.deadlineAge)}起扣款，到 ${loanAgeText(r.collectUntilAge)}辦妥異動才停（已計入下方時間表）。`)]);
        }),
        el('table', { class: 'student-loan-timeline' }, [el('tbody', {}, plan.timeline.filter(t => t.paidCents > 0 || t.kind === 'final').map(t => el('tr', {}, [
          el('td', { text: `${loanAgeText(t.fromAge)}～${loanAgeText(t.toAge)}` }),
          el('td', { text: { collecting: '銀行扣款（本金＋利息）', interest_only: '異動後暫停，自付利息', final: '畢業後合併攤還' }[t.kind] }),
          el('td', { class: 'mono', text: `每月 ${Money.formatTWD(t.monthlyPaymentCents)}` })
        ])))]),
        el('p', { text: `${REFERENCE_DATA.twStudentLoan.leaveDeferralNote}（查證日 ${REFERENCE_DATA.twStudentLoan.leaveRetrievedAt}）` })
      ]) : null,
      el('details', { class: 'compact-settings' }, [el('summary', { text: '進階設定：利率、寬限期、扣款帳戶與還款預備金' }), el('div', { class: 'estimator-field-grid' }, [
        numField('畢業後寬限年數', repayment.graceYears, v => { repayment.graceYears = Math.max(0, v); refresh(); }),
        el('label', { class: 'field estimator-field' }, [el('span', { text: '休學異動後到畢業前的利息（復學展延後政府付，以銀行為準）' }), el('select', { onchange: e => { repayment.interestAfterNotice = e.target.value; refresh(); } }, [
          el('option', { value: 'government', text: '政府付', selected: repayment.interestAfterNotice !== 'student' ? 'selected' : undefined }),
          el('option', { value: 'student', text: '自己付（供比較）', selected: repayment.interestAfterNotice === 'student' ? 'selected' : undefined })
        ])]),
        el('label', { class: 'field estimator-field' }, [el('span', { text: '合併後攤還年限' }), el('select', { onchange: e => { repayment.mergedTerm = e.target.value; refresh(); } }, [
          el('option', { value: 'deduct_paid', text: '扣掉已被扣款的月數（已向銀行確認）', selected: repayment.mergedTerm !== 'full_term' ? 'selected' : undefined }),
          el('option', { value: 'full_term', text: '全部學期重算（舊算法，供比較）', selected: repayment.mergedTerm === 'full_term' ? 'selected' : undefined })
        ])]),
        numField('學生負擔年利率（小數）', repayment.annualRate, v => { repayment.annualRate = Math.max(0, v); refresh(); }),
        numField('每月扣款日', repayment.paymentDay, v => { repayment.paymentDay = Math.min(31, Math.max(1, Math.trunc(v))); refresh(); }),
        numField('還款預備金月數', repayment.reserveMonths, v => { repayment.reserveMonths = Math.max(0, Math.trunc(v)); refresh(); }),
        el('label', { class: 'field estimator-field' }, [el('span', { text: '固定支出扣款帳戶' }), el('select', { onchange: e => { repayment.accountId = e.target.value; refresh(); } }, accountOptions)])
      ])]),
      el('p', { class: 'notice' }, [document.createTextNode(`${REFERENCE_DATA.twStudentLoan.source}。${REFERENCE_DATA.twStudentLoan.note} `), el('a', { href: REFERENCE_DATA.twStudentLoan.sourceUrl, target: '_blank', rel: 'noopener', text: '查看教育部法規' })])
    ]);
  };

  const renderPeriodScenario = (scenario) => {
    const root = $('#estimator-body');
    const isStudentLoan = scenario.scenarioId === 'student_loan';
    if (isStudentLoan) ensureStudentLoanRepayment(scenario); // migrate old leave marks before computing
    const result = calcScenario(scenario);
    // A leave gap delays graduation by one semester, so graduationAge moves with every gap added or removed.
    const loanRef = REFERENCE_DATA.twStudentLoan;
    const afterChange = () => { if (isStudentLoan) syncStudentLoanFixedExpense(); IO.markDirty(); renderEstimator(); };
    const shiftGraduation = (gaps) => { if (isStudentLoan) scenario.repayment.graduationAge = Math.max(0, scenario.repayment.graduationAge + gaps * loanRef.semesterYears); };
    const addLeaveGaps = (at, count) => { scenario.periods.splice(at, 0, ...Array.from({ length: count }, leaveGap)); shiftGraduation(count); afterChange(); };
    const removeLeaveGaps = (at, count) => { scenario.periods.splice(at, count); shiftGraduation(-count); afterChange(); };
    const insertLeaveAfter = (idx) => addLeaveGaps(idx + 1, 1);
    const removePeriod = (idx) => { scenario.periods.splice(idx, 1); afterChange(); };
    // Consecutive gaps form one leave shown as one card; its settings live on the first gap.
    const leaveRunLength = (idx) => { let end = idx; while (scenario.periods[end]?.isLeaveOfAbsence) end += 1; return end - idx; };
    const isLeaveRunStart = (idx) => !!scenario.periods[idx]?.isLeaveOfAbsence && !scenario.periods[idx - 1]?.isLeaveOfAbsence;
    const leaveYearsText = (gaps) => `${gaps} 學期・${gaps * loanRef.semesterYears} 年`;
    const setLeave = (idx, key, value) => { scenario.periods[idx][key] = value; syncStudentLoanFixedExpense(); IO.markDirty(); renderEstimator(); };
    const runs = isStudentLoan ? studentLoanPlan(scenario).runs : [];
    const leaveControls = (idx) => {
      const run = runs.find(r => r.startIdx === idx);
      if (!run) return null;
      const p = scenario.periods[idx];
      return el('div', { class: 'estimator-field-grid leave-settings' }, [
        el('label', { class: 'field estimator-field' }, [el('span', { text: '休學原因' }), el('select', { onchange: e => setLeave(idx, 'leaveReason', e.target.value) }, [
          el('option', { value: 'general', text: `一般休學（休學滿 ${loanRef.leaveRepaymentDelayYears} 年起算）`, selected: p.leaveReason !== 'military' ? 'selected' : undefined }),
          el('option', { value: 'military', text: `服義務役（退伍滿 ${loanRef.leaveRepaymentDelayYears} 年起算）`, selected: p.leaveReason === 'military' ? 'selected' : undefined })
        ])]),
        run.canNotifyInTime ? el('label', { class: 'field estimator-field' }, [el('span', { text: `復學後在 ${loanAgeText(run.deadlineAge)}前通知承貸銀行？` }), el('select', { onchange: e => setLeave(idx, 'bankNotice', e.target.value) }, [
          el('option', { value: 'on_time', text: '會在期限前通知', selected: p.bankNotice !== 'late' ? 'selected' : undefined }),
          el('option', { value: 'late', text: '錯過期限（試算被扣款）', selected: p.bankNotice === 'late' ? 'selected' : undefined })
        ])]) : null,
        run.returnAge !== null && !run.inTime
          ? numberField(run.canNotifyInTime ? '錯過期限後幾個月辦妥異動' : '復學後幾個月辦妥異動', run.lateNoticeMonths, v => setLeave(idx, 'lateNoticeMonths', Math.max(0, Math.trunc(v))), 'field estimator-field')
          : null
      ]);
    };
    root.innerHTML = '';
    put(root,
      el('div', { class: 'editor-only' }, [foldNotes('estimator-periods-how', '期別怎麼用', isStudentLoan
        ? ['每期套用同一組項目範本，個別期別可覆寫單一項目金額。', '休學：用學期卡片上的「此學期後休學」插入。', '再用＋／−調整學期數。', '休學不佔年級、不計學費，復學後接續下一學期。']
        : ['此情境為期別型，每期套用同一組項目範本。', '個別期別可覆寫單一項目金額。'])]),
      scenario.scenarioId === 'student_loan' ? renderStudentLoanRepaymentBlock(scenario, result) : empty(),
      el('details', { class: 'estimator-section editor-only' }, [
        el('summary', { text: '編輯共用欄目' }),
        el('div', { class: 'table-scroll' }, [el('table', { class: 'estimator-items-table' }, [el('tbody', {}, scenario.itemTemplate.map((item, itemIndex) => el('tr', {}, [
          el('td', {}, [el('input', { value: item.label, onchange: e => { const old = item.label; item.label = e.target.value.trim() || old; scenario.periods.forEach(p => { if (p.overrides && Object.prototype.hasOwnProperty.call(p.overrides, old)) { p.overrides[item.label] = p.overrides[old]; delete p.overrides[old]; } }); IO.markDirty(); renderEstimator(); } })]),
          el('td', {}, [el('input', { type: 'number', value: Money.toYuan(item.amountCents), onchange: e => { item.amountCents = Money.toCents(e.target.value); IO.markDirty(); renderEstimator(); } })]),
          el('td', {}, [el('button', { class: 'btn small danger', text: '刪除', onclick: () => { scenario.itemTemplate.splice(itemIndex, 1); IO.markDirty(); renderEstimator(); } })])
        ])))])]),
        el('button', { class: 'btn small', text: '＋新增欄目', onclick: () => { scenario.itemTemplate.push({ label: '新欄目', amountCents: 0 }); IO.markDirty(); renderEstimator(); } })
      ]),
      ...result.periods.map((p, idx) => {
        if (p.isLeaveOfAbsence) {
          if (!isLeaveRunStart(idx)) return empty();
          const gaps = leaveRunLength(idx);
          return el('div', { class: 'period-block editor-only leave' }, [
            el('h4', {}, [
              el('span', { text: `休學 ${leaveYearsText(gaps)}` }),
              el('button', { class: 'btn small', text: '−', 'aria-label': '少休一學期', onclick: () => removeLeaveGaps(idx + gaps - 1, 1) }),
              el('button', { class: 'btn small', text: '＋', 'aria-label': '多休一學期', onclick: () => addLeaveGaps(idx + gaps, 1) }),
              el('button', { class: 'btn small danger', text: '取消休學', onclick: () => removeLeaveGaps(idx, gaps) })
            ]),
            isStudentLoan ? leaveControls(idx) : null
          ]);
        }
        return el('div', { class: 'period-block editor-only' }, [
          el('h4', {}, [
            el('input', { value: p.label, onchange: e => { scenario.periods[idx].label = e.target.value.trim() || p.label; IO.markDirty(); renderEstimator(); } }),
            isStudentLoan && !scenario.periods[idx + 1]?.isLeaveOfAbsence
              ? el('button', { class: 'btn small', text: '此學期後休學', onclick: () => insertLeaveAfter(idx) })
              : null,
            el('button', { class: 'btn small danger', text: '刪除此期', onclick: () => removePeriod(idx) })
          ]),
          el('div', { class: 'table-scroll' }, [el('table', {}, [el('tbody', {}, p.items.map((i) => el('tr', {}, [
            el('td', { text: i.label }), el('td', { class: 'mono', text: Money.formatTWD(i.amountCents) })
          ])))])]),
          el('p', {}, [document.createTextNode('本期小計：'), el('span', { class: 'mono', text: Money.formatTWD(p.total) })])
        ]);
      }),
      el('button', { class: 'btn small editor-only', text: '＋新增期別', onclick: () => { scenario.periods.push({ label: `新期別 ${scenario.periods.length + 1}`, overrides: {} }); IO.markDirty(); renderEstimator(); } }),
      el('div', { class: 'result-block' }, [
        el('p', {}, [document.createTextNode('全期合計：'), el('span', { class: 'mono big', text: Money.formatTWD(result.grandTotal) })]),
        scenarioTargetField(scenario)
      ]),
      renderAchievabilityBlock(result.grandTotal)
    );
  };

  const numField = (label, value, onchange) => numberField(label, value, onchange, 'field estimator-field');
  // 養老金與 FIRE 以退休年齡計算：三種填法換算回整數歲
  const retireAgeField = (scenario) => targetTimeField({
    label: '預計退休時間', modeKey: scenario.scenarioId, defaultMode: 'age', className: 'field estimator-field',
    month: Planning.targetMonthFrom('age', scenario.retireAge, new Date(), syncCurrentAgeFromBirthYear()),
    onMonth: m => { scenario.retireAge = Math.round(Planning.describeTargetMonth(m, new Date(), syncCurrentAgeFromBirthYear()).age); IO.markDirty(); renderEstimator(); }
  });

  const renderRetirementFundScenario = (scenario) => {
    const root = $('#estimator-body');
    const result = calcScenario(scenario);
    root.innerHTML = '';
    put(root,
      el('div', { class: 'estimator-field-grid' }, [
        el('div', { class: 'field estimator-field' }, [el('label', { text: '目前年齡（由出生年份推算）' }), el('span', { class: 'mono readonly-value', text: `${scenario.currentAge} 歲` })]),
        retireAgeField(scenario),
        numField('預計身故年齡', scenario.deathAge, (v) => { scenario.deathAge = v; IO.markDirty(); renderEstimator(); }),
        numField('每月生活費（元）', Money.toYuan(scenario.monthlyLivingCostCents), (v) => { scenario.monthlyLivingCostCents = Money.toCents(v); IO.markDirty(); renderEstimator(); }),
        numField('目前已存金額（元）', Money.toYuan(scenario.currentSavedCents || 0), (v) => { scenario.currentSavedCents = Money.toCents(v); IO.markDirty(); renderEstimator(); })
      ]),
      el('div', { class: 'result-block' }, [
        el('p', {}, [document.createTextNode('退休後年數：'), el('span', { class: 'mono', text: result.retirementYears + ' 年' })]),
        el('p', {}, [document.createTextNode('養老所需總額：'), el('span', { class: 'mono big', text: Money.formatTWD(result.inflated) })]),
        el('p', {}, [document.createTextNode('與目前已存差額：'), el('span', { class: result.gap > 0 ? 'mono neg' : 'mono', text: Money.formatTWD(result.gap) })]),
        el('details', {}, [el('summary', { text: '顯示算式' }), el('pre', { class: 'formula', text: result.formulaText })])
      ]),
      renderAchievabilityBlock(result.gap)
    );
  };

  const renderFireScenario = (scenario) => {
    const root = $('#estimator-body');
    let result;
    try { result = calcScenario(scenario); }
    catch (err) { root.innerHTML = ''; root.append(el('p', { class: 'neg', text: err.message })); return; }
    const linked = scenario.linkLedger !== false;
    const src = linked ? fireLinkSources() : {};
    const shown = (label, text, note) => el('div', { class: 'field estimator-field' }, [el('label', { text: label }), el('span', { class: 'mono readonly-value', text }), el('small', { class: 'notice', text: note })]);
    const moneyInput = (label, key) => numField(`${label}（元）`, Money.toYuan(scenario[key] || 0), (v) => { scenario[key] = Money.toCents(v); IO.markDirty(); renderEstimator(); });
    const linkedMoney = (label, key, isLinked, note) => isLinked ? shown(label, Money.formatTWD(scenario[key] || 0), note) : moneyInput(label, key);
    root.innerHTML = '';
    put(root,
      el('label', { class: 'field' }, [el('input', { type: 'checkbox', checked: linked ? 'checked' : undefined, onchange: (ev) => { scenario.linkLedger = ev.target.checked; IO.markDirty(); renderEstimator(); } }), document.createTextNode(' 與帳本、首頁連動（月薪、月支出、已存資產、其他目標、緊急預備金）')]),
      el('div', { class: 'estimator-field-grid' }, [
        shown('目前年齡（由出生年份推算）', `${scenario.startAge} 歲`, '個人參數的出生年份'),
        retireAgeField(scenario),
        numField('預期壽命', scenario.deathAge, (v) => { scenario.deathAge = v; IO.markDirty(); renderEstimator(); }),
        linkedMoney('目前月薪', 'currentMonthlySalaryCents', src.salary, '固定收入（勞健保扣除後）'),
        linkedMoney('目前月支出', 'currentMonthlyExpenseCents', src.expense, '固定支出＋每月生活開銷'),
        numField('退休後月支出（元，退休當年的物價）',Money.toYuan(scenario.retirementMonthlyExpenseCents), (v) => { scenario.retirementMonthlyExpenseCents = Money.toCents(v); IO.markDirty(); renderEstimator(); }),
        numField('退休後年化報酬率（小數）', scenario.postRetirementAnnualReturnRate, (v) => { scenario.postRetirementAnnualReturnRate = v; IO.markDirty(); renderEstimator(); }),
        numField('退休後通膨率（小數）', scenario.retirementInflationAnnualRate ?? 0, (v) => { scenario.retirementInflationAnnualRate = Math.max(0, Math.min(0.20, v)); IO.markDirty(); renderEstimator(); }),
        linkedMoney('目前已存總額', 'totalSavedCents', src.saved, '流動性帳戶餘額加總'),
        linkedMoney('其他目標總額', 'otherGoalsCents', linked, '首頁勾選的其他成本目標'),
        linked ? shown('緊急預備金', Money.formatTWD(scenario.emergencyFundCents || 0), '首頁緊急預備金目標（不扣補助）')
          : numField('緊急預備金（目前月支出 × 月數）', scenario.emergencyFundMonths, (v) => { scenario.emergencyFundMonths = Math.max(0, Math.min(120, v)); scenario.followHome = false; IO.markDirty(); renderEstimator(); }),
        numField('假設薪資年成長率（小數）', scenario.assumedSalaryGrowthRate, (v) => { scenario.assumedSalaryGrowthRate = v; IO.markDirty(); renderEstimator(); }),
        ...(scenario.assumedSalaryGrowthRate > Money.SALARY_GROWTH_WARN_RATE ? [el('p', { class: 'notice warn', text: `年成長 ${(scenario.assumedSalaryGrowthRate * 100).toFixed(0)}% 遠高於長期 2～4%，月薪目標會失真。想填 0.03？` })] : []),
        numField('退休前名目年報酬率（小數）', scenario.preRetirementAnnualReturnRate || 0, (v) => { scenario.preRetirementAnnualReturnRate = v; IO.markDirty(); renderEstimator(); }),
        numField('投保薪資（元，供勞健保換算）', Money.toYuan(scenario.insuredSalaryCents), (v) => { scenario.insuredSalaryCents = Money.toCents(v); IO.markDirty(); renderEstimator(); })
      ]),
      el('div', { class: 'estimator-option-grid' }, [
        src.salary ? empty() : el('label', { class: 'field estimator-field' }, [
          el('span', { text: '薪資基準' }),
          el('select', {
            onchange: (ev) => { scenario.salaryType = ev.target.value; IO.markDirty(); renderEstimator(); }
          }, [
            el('option', { value: 'gross', text: '稅前（毛薪）', selected: scenario.salaryType === 'gross' ? 'selected' : undefined }),
            el('option', { value: 'net', text: '稅後（淨薪）', selected: scenario.salaryType === 'net' ? 'selected' : undefined })
          ])
        ]),
        el('label', { class: 'field estimator-field' }, [
          el('span', { text: '反推模式' }),
          el('select', {
            onchange: (ev) => { scenario.retireAgeSolveMode = ev.target.value; IO.markDirty(); renderEstimator(); }
          }, [
            el('option', { value: 'given_age', text: '已知退休年齡→算應有月薪', selected: scenario.retireAgeSolveMode === 'given_age' ? 'selected' : undefined }),
            el('option', { value: 'given_growth_rate', text: '已知薪資成長率→反推退休年齡', selected: scenario.retireAgeSolveMode === 'given_growth_rate' ? 'selected' : undefined })
          ])
        ]),
        el('label', { class: 'field estimator-field' }, [
          el('span', { text: '退休資金模型' }),
          el('select', { onchange: (ev) => { scenario.retirementFundingModel = ev.target.value; IO.markDirty(); renderEstimator(); } }, [
            el('option', { value: 'perpetuity', text: '永續提領（本金不耗盡）', selected: (scenario.retirementFundingModel || 'perpetuity') === 'perpetuity' ? 'selected' : undefined }),
            el('option', { value: 'finite', text: '有限壽命（算至預期壽命）', selected: scenario.retirementFundingModel === 'finite' ? 'selected' : undefined })
          ])
        ]),
      ]),
      el('div', { class: 'result-block' }, [
        el('p', {}, [document.createTextNode('退休資產目標：'), el('span', { class: 'mono big', text: Money.formatTWD(result.retirementAssetTarget) })]),
        el('p', {}, [document.createTextNode('退休前總需求資金：'), el('span', { class: 'mono', text: Money.formatTWD(result.totalNeededBeforeRetire) })]),
        el('p', {}, [document.createTextNode('尚欠總資金缺口：'), el('span', { class: 'mono neg', text: Money.formatTWD(result.totalFundingGap) })]),
        el('p', {}, [document.createTextNode('往後應有平均月薪：'), el('span', { class: 'mono big', text: Money.formatTWD(result.requiredAvgMonthlySalary) })]),
        el('p', {}, [document.createTextNode('明年應有月薪目標（依你設定的成長率）：'), el('span', { class: 'mono', text: Money.formatTWD(result.nextYearTargetSalary) })]),
        scenario.retireAgeSolveMode === 'given_growth_rate' ? el('p', {}, [
          document.createTextNode('以此薪資成長率反推，預計可退休年齡：'),
          el('span', { class: 'mono big', text: result.solvedRetireAge ? result.solvedRetireAge + ' 歲' : '70 歲前無法達成（請調整假設）' })
        ]) : empty(),
        el('details', {}, [el('summary', { text: '顯示算式' }), el('pre', { class: 'formula', text: result.formulaText })])
      ])
    );
  };

  const renderCompare = () => {
    const root = $('#estimator-body');
    const house = scenarios.find((s) => s.scenarioId === 'buy_house');
    const build = scenarios.find((s) => s.scenarioId === 'self_build');
    if (!house || !build) { root.textContent = '找不到買房或買地自建情境可供比較。'; return; }
    const rh = calcScenario(house);
    const rb = calcScenario(build);
    root.innerHTML = '';
    root.append(el('table', { class: 'compare-table' }, [
      el('thead', {}, [el('tr', {}, [el('th', { text: '項目' }), el('th', { text: house.label }), el('th', { text: build.label })])]),
      el('tbody', {}, [
        el('tr', {}, [el('td', { text: '總額' }), el('td', { class: 'mono', text: Money.formatTWD(rh.total) }), el('td', { class: 'mono', text: Money.formatTWD(rb.total) })]),
        el('tr', {}, [el('td', { text: '通膨後總額' }), el('td', { class: 'mono', text: Money.formatTWD(rh.inflated) }), el('td', { class: 'mono', text: Money.formatTWD(rb.inflated) })]),
        el('tr', {}, [el('td', { text: '貸後金額' }), el('td', { class: 'mono', text: Money.formatTWD(rh.afterLoan) }), el('td', { class: 'mono', text: Money.formatTWD(rb.afterLoan) })]),
        el('tr', {}, [el('td', { text: '通膨後貸後金額' }), el('td', { class: 'mono', text: Money.formatTWD(rh.inflatedAfterLoan) }), el('td', { class: 'mono', text: Money.formatTWD(rb.inflatedAfterLoan) })])
      ])
    ]));
  };

  const renderEstimator = () => {
    if (compareMode) { renderCompare(); renderAllocationDashboard(); return; }
    const scenario = currentScenario();
    if (!scenario) return;
    const type = Money.getScenarioType(scenario);
    if (type === 'periods') renderPeriodScenario(scenario);
    else if (type === 'retirement_fund') renderRetirementFundScenario(scenario);
    else if (type === 'fire') renderFireScenario(scenario);
    else renderOneTimeScenario(scenario);
    // 情境允許暫時不合法地保存（見 restoreWorkspace），所以要在這裡明確告知哪些欄位還要修正
    const issues = Validation.validateScenario(scenario).errors;
    if (issues.length) $('#estimator-body').prepend(el('p', { class: 'neg', text: `此情境有欄位需要修正，試算結果可能不正確：${issues.map(e => e.message).join('；')}` }));
    renderAllocationDashboard();
    if (config.quickPlan.goalScenarioId === scenario.scenarioId) renderHealth();
  };

  const offerScenarioForAllocation = (scenario) => {
    ensureCurrentShape();
    if (!confirm(`是否立即將「${scenario.label}」加入首頁本月資金分配？`)) return;
    config.dashboard.scenarioSelections[scenario.scenarioId] = true;
    config.dashboard.scenarioAccountMap[scenario.scenarioId] = config.dashboard.livingAccountId || config.accountProfiles[0]?.id || "";
    config.dashboard.scenarioTargetMonths[scenario.scenarioId] = config.quickPlan.goalTargetMonth;
  };

  const initEstimatorControls = () => {
    renderScenarioSelector();
    $('#compare-toggle').addEventListener('change', (ev) => { compareMode = ev.target.checked; renderEstimator(); });
    $('#new-scenario').addEventListener('click', () => {
      const label = prompt('新情境名稱', '自訂成本試算')?.trim();
      if (!label) return;
      const scenario = { schemaVersion: 2, scenarioId: `custom-${Date.now()}`, label, custom: true, currency: 'TWD', rateToTWD: 1, calcType: 'items', applyInflation: false, inflationKey: 'TW', currentSavedCents: 0, loanAmountCents: 0, items: [{ label: '新項目', kind: 'cost', amountCents: 0 }] };
      scenarios.push(scenario); offerScenarioForAllocation(scenario); currentScenarioId = scenario.scenarioId; compareMode = false;
      renderScenarioSelector(); renderEstimator(); renderHealth(); IO.markDirty();
    });
    $('#duplicate-scenario').addEventListener('click', () => {
      const source = currentScenario();
      if (!source) return;
      const copy = structuredClone(source);
      copy.scenarioId = `custom-${Date.now()}`; copy.label = `${source.label}・副本`; copy.custom = true;
      delete copy.mortgage; delete copy.repayment;
      scenarios.push(copy); offerScenarioForAllocation(copy); currentScenarioId = copy.scenarioId; compareMode = false;
      renderScenarioSelector(); renderEstimator(); renderHealth(); IO.markDirty();
    });
    $('#rename-scenario').addEventListener('click', () => {
      const scenario = currentScenario();
      if (!scenario) return;
      const label = prompt('情境名稱', scenario.label)?.trim();
      if (!label) return;
      scenario.label = label; renderScenarioSelector(); renderEstimator(); renderHealth(); IO.markDirty();
    });
    $('#delete-scenario').addEventListener('click', () => {
      const scenario = currentScenario();
      if (!scenario?.custom) return;
      if (!confirm(`確定刪除「${scenario.label}」？`)) return;
      scenarios = scenarios.filter(item => item.scenarioId !== scenario.scenarioId);
      delete config.dashboard.scenarioSelections[scenario.scenarioId];
      delete config.dashboard.scenarioAccountMap[scenario.scenarioId];
      delete config.dashboard.scenarioTargetMonths[scenario.scenarioId];
      if (config.quickPlan.goalScenarioId === scenario.scenarioId) config.quickPlan.goalScenarioId = 'none';
      currentScenarioId = scenarios[0]?.scenarioId; compareMode = false;
      renderScenarioSelector(); renderEstimator(); renderHealth(); IO.markDirty();
    });
  };

  // ================= 工時反推 Tab =================
  const renderWageReverse = () => {
    const root = $('#wage-body');
    if (!root) return;
    const s = wageReverseScenario;
    const incomeFlows = config.recurringCashFlows.filter(f => f.type === 'income' && f.active !== false);
    if ((!s.linkedRecurringFlowId || s.linkedRecurringFlowId === 'auto') && incomeFlows.length) s.linkedRecurringFlowId = incomeFlows[0].id;
    else if (!incomeFlows.length && s.linkedRecurringFlowId === 'auto') s.linkedRecurringFlowId = 'custom';
    let linkedFlow = incomeFlows.find(f => f.id === s.linkedRecurringFlowId);
    if (s.linkedRecurringFlowId !== 'custom' && !linkedFlow) s.linkedRecurringFlowId = 'custom';
    linkedFlow = syncWageFromLinkedIncome();
    if (!Number.isFinite(s.grossMonthlySalaryCents)) s.grossMonthlySalaryCents = s.insuredSalaryCents || 0;
    if (!Number.isFinite(s.monthlyWorkHours) || s.monthlyWorkHours <= 0) s.monthlyWorkHours = PLANNING_RULES.defaultMonthlyWorkHours;
    if (s.insuredSalaryFollowsGross === undefined) s.insuredSalaryFollowsGross = false;
    if (s.insuredSalaryFollowsGross) s.insuredSalaryCents = s.grossMonthlySalaryCents;
    const payroll = Money.calcPayroll(s.grossMonthlySalaryCents, s.monthlyWorkHours, s.insuredSalaryCents, config.insuranceRates);
    s.baseRateCentsPerHour = payroll.hourlyRateCents;
    const result = Money.calcWageReverse(s, config);

    root.innerHTML = '';
    put(root,
      el('div', { class: 'card wage-source-card' }, [
        el('div', { class: 'section-heading' }, [el('div', {}, [el('h3', { text: '收入來源與時薪' })])]),
        el('div', { class: 'field source-field' }, [
          el('label', { text: '使用收入來源' }),
          el('select', { onchange: e => { s.linkedRecurringFlowId = e.target.value; IO.markDirty(); renderWageReverse(); } }, [
            ...incomeFlows.map(f => el('option', { value: f.id, text: `${f.name || recurringKinds[f.kind]}・${Money.formatTWD(f.amountCents)}`, selected: s.linkedRecurringFlowId === f.id ? 'selected' : undefined })),
            el('option', { value: 'custom', text: '自訂收入', selected: s.linkedRecurringFlowId === 'custom' ? 'selected' : undefined })
          ])
        ]),
        linkedFlow ? el('p', { class: 'linked-note', text: `已連動「${linkedFlow.name || recurringKinds[linkedFlow.kind]}」的收入與勞健保設定。` }) : el('div', { class: 'toolbar' }, [
          el('div', { class: 'field' }, [el('label', { text: '月總工資（稅前）' }), el('input', { type: 'number', value: Money.toYuan(s.grossMonthlySalaryCents), onchange: (ev) => { const v = Money.toCents(ev.target.value); if (!(v > 0)) return alert('月總工資必須大於 0'); s.grossMonthlySalaryCents = v; IO.markDirty(); renderWageReverse(); } })]),
          el('div', { class: 'field' }, [el('label', { text: '每月工作時數' }), el('input', { type: 'number', step: '0.5', value: s.monthlyWorkHours, onchange: (ev) => { const v = Number(ev.target.value); if (!(v > 0)) return alert('月工時必須大於 0'); s.monthlyWorkHours = v; IO.markDirty(); renderWageReverse(); } })]),
          el('label', {}, [el('input', { type: 'checkbox', checked: s.insuredSalaryFollowsGross ? 'checked' : undefined, onchange: (ev) => { s.insuredSalaryFollowsGross = ev.target.checked; IO.markDirty(); renderWageReverse(); } }), document.createTextNode(' 投保薪資同月總工資')]),
          !s.insuredSalaryFollowsGross ? el('div', { class: 'field' }, [el('label', { text: '投保薪資' }), el('input', { type: 'number', value: Money.toYuan(s.insuredSalaryCents), onchange: (ev) => { s.insuredSalaryCents = Money.toCents(ev.target.value); IO.markDirty(); renderWageReverse(); } })]) : null
        ]),
        el('div', { class: 'health-grid' }, [
          el('div', { class: 'summary-block' }, [el('h3', { text: '自動回算時薪' }), el('p', { class: 'mono big', text: Money.formatTWD(payroll.hourlyRateCents) })]),
          el('div', { class: 'summary-block' }, [el('h3', { text: '勞保自付' }), el('p', { class: 'mono big', text: Money.formatTWD(payroll.laborFee) })]),
          el('div', { class: 'summary-block' }, [el('h3', { text: '健保自付' }), el('p', { class: 'mono big', text: Money.formatTWD(payroll.healthFee) })]),
          el('div', { class: 'summary-block' }, [el('h3', { text: '勞健保扣除後粗估' }), el('p', { class: 'mono big', text: Money.formatTWD(payroll.net) })])
        ]),
        el('p', { class: 'notice', text: '時薪 ＝ 月總工資 ÷ 月工時' })
      ]),
      el('div', { class: 'toolbar editor-only' }, [
        el('div', { class: 'field' }, [
          el('label', { text: '目標金額' }),
          el('input', {
            type: 'number', class: 'mono', value: Money.toYuan(s.targetAmountCents),
            onchange: (ev) => { s.targetAmountCents = Money.toCents(ev.target.value); IO.markDirty(); renderWageReverse(); }
          })
        ]),
        el('div', { class: 'field' }, [
          el('label', { text: '幣別' }),
          el('select', {
            onchange: (ev) => { s.currency = ev.target.value; IO.markDirty(); renderWageReverse(); }
          }, ['TWD', 'EUR', 'JPY', 'USD'].map((c) => el('option', { value: c, text: c, selected: s.currency === c ? 'selected' : undefined })))
        ]),
        s.currency !== 'TWD' ? el('div', { class: 'field' }, [
          el('label', { text: '台幣匯率' }),
          el('input', {
            type: 'number', step: '0.0001', class: 'mono', value: s.rateToTWD,
            onchange: (ev) => { s.rateToTWD = Number(ev.target.value); IO.markDirty(); renderWageReverse(); }
          })
        ]) : null,
        el('div', { class: 'field' }, [
          el('label', { text: '時薪（由上方自動計算）' }),
          el('input', {
            type: 'number', class: 'mono', value: Money.toYuan(s.baseRateCentsPerHour), readonly: 'readonly'
          })
        ]),
        el('label', {}, [
          el('input', {
            type: 'checkbox', checked: s.applyInsurance ? 'checked' : undefined, disabled: linkedFlow ? 'disabled' : undefined,
            onchange: (ev) => { s.applyInsurance = ev.target.checked; IO.markDirty(); renderWageReverse(); }
          }),
          document.createTextNode(linkedFlow ? ' 沿用收入來源的勞健保設定' : ' 此收入扣除勞健保')
        ])
      ]),
      s.applyInsurance && !linkedFlow ? el('div', { class: 'field editor-only' }, [
        el('label', { text: '投保薪資（元）' }),
        el('input', {
          type: 'number', class: 'mono', value: Money.toYuan(s.insuredSalaryCents),
          onchange: (ev) => { s.insuredSalaryCents = Money.toCents(ev.target.value); IO.markDirty(); renderWageReverse(); }
        })
      ]) : empty(),
      el('div', { class: 'result-block' }, [
        el('p', {}, [document.createTextNode('換算成台幣目標：'), el('span', { class: 'mono', text: Money.formatTWD(result.targetTWD) })]),
        s.applyInsurance ? el('p', {}, [document.createTextNode('墊高勞健保後的實際目標：'), el('span', { class: 'mono', text: Money.formatTWD(result.effectiveTarget) })]) : null,
        el('p', {}, [document.createTextNode('週末班時數：'), el('span', { class: 'mono big', text: result.baseUnits.toLocaleString() + ' 小時' })])
      ]),
      el('div', { class: 'card wage-detail-card' }, [
        el('h3', { text: '換算路徑（半日班）' }),
        el('table', {}, [el('tbody', {}, result.chain.map((step) => el('tr', {}, [
          el('td', { text: step.label }), el('td', { class: 'mono', text: step.rounded.toLocaleString() })
        ])))])
      ]),
      result.altChain ? el('div', { class: 'card wage-detail-card' }, [
        el('h3', { text: '換算路徑（整日班）' }),
        el('table', {}, [el('tbody', {}, result.altChain.map((step) => el('tr', {}, [
          el('td', { text: step.label }), el('td', { class: 'mono', text: step.rounded.toLocaleString() })
        ])))])
      ]) : empty()
    );
  };

  // ================= 匯入 / 匯出 =================
  const initIO = () => {
    $('#choose-storage-location').addEventListener('click', async () => {
      try {
        const filename = await IO.bindWorkspaceFile();
        renderPersonalSettings();
        alert(`已綁定並保存至 ${filename}`);
      } catch (err) {
        if (err.name !== 'AbortError') alert(err.message);
      }
    });
    // 只匯出完整工作區，格式與自動保存、綁定檔案同一份（IO.exportWorkspace）；舊的單獨匯出檔仍可匯入
    $('#export-workspace').addEventListener('click', () => IO.exportWorkspace());
    // 手動保存：結果由 IO 的狀態列顯示（成功時本機與綁定檔案時間、失敗時原因）
    $('#save-now').addEventListener('click', () => IO.saveNow());
    $('#restore-workspace').addEventListener('click', async () => {
      try {
        const previous = await IO.loadPreviousWorkspace();
        if (!previous) { alert('目前尚無可回復的滾動版本'); return; }
        if (!confirm(`確定回復到 ${new Date(previous.savedAt).toLocaleString('zh-Hant-TW')} 的版本？`)) return;
        if (!restoreWorkspace(previous)) { alert('歷史版本資料驗證失敗，未進行還原'); return; }
        materializeDueRecurringEntries(); renderScenarioSelector(); renderAll(); renderLedgerForm(); IO.markDirty(); alert('已回復上一版本');
      } catch (err) { alert(`無法回復版本：${err.message}`); }
    });

    $('#import-file').addEventListener('change', async (ev) => {
      const file = ev.target.files[0];
      if (!file) return;
      try {
        const data = await IO.importJsonFile(file, { expectedSchemaVersion: 2 });
        if (data.config && data.ledger && data.scenarios) {
          if (!restoreWorkspace(data)) throw new Error('完整工作區格式不正確');
          materializeDueRecurringEntries(); renderScenarioSelector(); renderAll(); renderLedgerForm(); IO.markDirty(); alert('完整工作區已匯入並保存至瀏覽器本機資料');
        }
        else if (data.entries) {
          const checked = Validation.validateImported(data, 'ledger');
          if (!checked.valid) throw new Error('帳本驗證失敗：\n' + checked.errors.map(e => `${e.path} ${e.message}`).join('\n'));
          ledger = data; ensureCurrentShape(); renderLedger(); IO.markDirty(); alert('帳本資料已匯入並保存至瀏覽器本機資料');
        }
        else if (data.scenarios) {
          const checked = Validation.validateScenarios(data);
          if (!checked.valid) throw new Error('情境驗證失敗：\n' + checked.errors.map(e => `${e.path} ${e.message}`).join('\n'));
          scenarios = data.scenarios.map(Validation.normalizeScenario); currentScenarioId = scenarios[0]?.scenarioId;
          Validation.repairWorkspace({ config, scenarios }, DEFAULT_CONFIG); renderScenarioSelector(); renderEstimator(); IO.markDirty(); alert('成本試算情境已匯入並保存至瀏覽器本機資料');
        }
        else if (data.conversionChain) {
          const checked = Validation.validateWage(data);
          if (!checked.valid) throw new Error('工時設定驗證失敗：\n' + checked.errors.map(e => `${e.path} ${e.message}`).join('\n'));
          wageReverseScenario = data; renderWageReverse(); IO.markDirty(); alert('工時反推設定已匯入並保存至瀏覽器本機資料');
        }
        else if (data.categories) {
          if (!data.quickPlan) data.quickPlan = structuredClone(DEFAULT_CONFIG.quickPlan);
          const checked = Validation.validateQuickPlan(data.quickPlan);
          if (!checked.valid) throw new Error('設定驗證失敗：\n' + checked.errors.map(e => e.message).join('\n'));
          if (!Array.isArray(data.recurringCashFlows)) data.recurringCashFlows = [];
          const recurringChecked = Validation.validateRecurringFlows(data.recurringCashFlows);
          if (!recurringChecked.valid) throw new Error('固定出入帳驗證失敗：\n' + recurringChecked.errors.map(e => `${e.path} ${e.message}`).join('\n'));
          config = migrateConfig(data); materializeDueRecurringEntries(); renderHealth(); renderLedgerForm(); renderLedger(); renderPersonalSettings(); IO.markDirty(); alert('設定檔已匯入並保存至瀏覽器本機資料');
        }
        else { alert('無法辨識這份 JSON 的內容類型'); }
      } catch (err) {
        alert(err.message);
      }
      ev.target.value = '';
    });
  };

  // 輸入框按 Enter 就確認並保存：移開焦點會觸發瀏覽器原生的 change（只觸發一次，各瀏覽器一致）。
  // 中文輸入法選字時的 Enter（isComposing）不能攔，否則選不了字。
  const initEnterToCommit = () => {
    document.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Enter' || ev.isComposing || ev.keyCode === 229) return;
      const t = ev.target;
      if (!(t instanceof HTMLInputElement) || ['button', 'submit', 'checkbox', 'radio', 'file'].includes(t.type)) return;
      ev.preventDefault();
      t.blur();
    });
  };

  const init = () => {
    IO.configurePersistence(workspaceSnapshot, updateStorageStatus);
    initEnterToCommit();
    const saved = IO.loadWorkspace();
    // 瀏覽器裡沒有資料、或驗證失敗以預設值開啟時，開啟時不自動寫綁定檔案（不能用預設值蓋掉檔案裡的真實資料）
    const restored = !!saved && restoreWorkspace(saved);
    if (saved && !restored) {
      // 不能靜默改用預設值：下一次自動保存就會覆寫使用者原本的資料
      // 每次失敗另存一份（帶時間），不蓋掉前一次；只留最近 3 份。存不進去（配額滿）要照實說，不能說已另存
      const rejectedPrefix = 'finance-tools.workspace.rejected';
      const rejectedKey = `${rejectedPrefix}.${Date.now()}`;
      let backedUp = true;
      try {
        localStorage.setItem(rejectedKey, JSON.stringify(saved));
        const old = Object.keys(localStorage).filter(k => k.startsWith(`${rejectedPrefix}.`)).sort();
        old.slice(0, Math.max(0, old.length - 3)).forEach(k => localStorage.removeItem(k));
      } catch { backedUp = false; }
      const detail = lastRestoreErrors.slice(0, 5).map(e => `${e.path} ${e.message}`).join('\n');
      const saveNote = backedUp ? `原始資料已另存（${rejectedKey}）。` : '瀏覽器空間不足，原始資料沒有另存；請務必下載備份。';
      if (confirm(`驗證失敗，暫用預設值：\n${detail}\n\n${saveNote}下載備份？`)) IO.exportJson(saved, 'finance_tools_workspace_rejected');
    }
    syncCurrentAgeFromBirthYear();
    IO.initializeFileBinding({ sync: restored }).then(() => renderPersonalSettings());
    IO.requestPersistentStorage();
    initTabs();
    materializeDueRecurringEntries();
    renderHealth();
    renderLedgerForm();
    renderLedger();
    renderPersonalSettings();
    initEstimatorControls();
    renderEstimator();
    renderWageReverse();
    initViewMode();
    initIO();
  };

  return { init };
})();

document.addEventListener('DOMContentLoaded', App.init);