// RentIQ underwriting engine. Pure functions, no dependencies; runs in Node and the browser.
// All money in dollars; rates/percents as plain numbers (7.5 = 7.5%).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RentIQ = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const pct = (x) => (Number(x) || 0) / 100;
  const num = (x) => Number(x) || 0;

  // Monthly principal & interest. interestOnly => interest-only payment.
  function monthlyPI(loan, ratePct, years, interestOnly) {
    const r = pct(ratePct) / 12;
    if (loan <= 0) return 0;
    if (interestOnly) return loan * r;
    const n = num(years) * 12;
    if (r === 0) return loan / n;
    return (loan * r) / (1 - Math.pow(1 + r, -n));
  }

  // Shared deal inputs -> purchase/financing figures used by every strategy.
  function financing(d) {
    const price = num(d.price);
    const loan = price * (1 - pct(d.downPct));
    // No rate entered => no debt figures. The app never supplies a rate; the user must enter their own.
    const hasRate = d.ratePct !== null && d.ratePct !== undefined && d.ratePct !== '' && isFinite(Number(d.ratePct));
    const pi = hasRate ? monthlyPI(loan, d.ratePct, d.termYears || 30, d.interestOnly) : null;
    const taxesMo = num(d.taxesYr) / 12;
    const insuranceMo = num(d.insuranceYr) / 12;
    const hoaMo = num(d.hoaMo);
    const cashToClose =
      price * pct(d.downPct) + price * pct(d.closingCostPct) + loan * pct(d.pointsPct) + num(d.rehab);
    return { price, loan, pi, hasRate, taxesMo, insuranceMo, hoaMo,
      pitia: hasRate ? pi + taxesMo + insuranceMo + hoaMo : null, cashToClose };
  }

  // Common result builder. lines = monthly operating expense lines (excluding debt service).
  function summarize(name, f, d, grossMo, vacancyMo, lines, extraCash, qualifyingMo, notes) {
    const egiMo = grossMo - vacancyMo;
    const opexMo = Object.values(lines).reduce((a, b) => a + b, 0);
    const noiMo = egiMo - opexMo;
    const cashFlowMo = f.hasRate ? noiMo - f.pi : null;
    const totalCash = f.cashToClose + extraCash;
    const costBasis = f.price + num(d.rehab) + extraCash;
    return {
      strategy: name,
      grossMo, vacancyMo, egiMo, opexMo, expenseLines: lines, noiMo,
      debtServiceMo: f.pi, cashFlowMo, cashFlowYr: cashFlowMo * 12,
      totalCashInvested: totalCash,
      capRatePct: costBasis > 0 ? (noiMo * 12 * 100) / costBasis : null,
      cashOnCashPct: f.hasRate && totalCash > 0 ? (cashFlowMo * 12 * 100) / totalCash : null,
      // Lender-style DSCR: qualifying gross income / PITIA (not NOI-based).
      qualifyingIncomeMo: qualifyingMo,
      lenderDscr: f.hasRate && f.pitia > 0 ? qualifyingMo / f.pitia : null,
      pitiaMo: f.pitia,
      notes,
    };
  }

  function fixedLines(f, d) {
    return { taxes: f.taxesMo, insurance: f.insuranceMo, hoa: f.hoaMo };
  }

  function longTerm(d, f = financing(d)) {
    const L = d.ltr || {};
    const rent = num(L.rentMo);
    const lines = {
      ...fixedLines(f, d),
      management: rent * pct(L.mgmtPct),
      maintenance: rent * pct(L.maintenancePct),
      capex: rent * pct(L.capexPct),
      utilities: num(L.utilitiesMo),
    };
    return summarize('Long-term', f, d, rent, rent * pct(L.vacancyPct), lines, 0, rent,
      ['Lender DSCR uses 100% of market rent; most DSCR lenders use the appraiser\'s rent schedule (Form 1007).']);
  }

  function shortTerm(d, f = financing(d)) {
    const S = d.str || {};
    const grossMo = num(S.grossRevenueYr) / 12; // gross booking revenue incl. cleaning fees collected
    const lines = {
      ...fixedLines(f, d),
      extraStrInsurance: num(S.extraInsuranceYr) / 12,
      platformFees: grossMo * pct(S.platformFeePct),
      management: grossMo * pct(S.mgmtPct),
      cleaning: num(S.cleaningYr) / 12,
      utilitiesAndInternet: num(S.utilitiesMo),
      supplies: grossMo * pct(S.suppliesPct),
      maintenance: grossMo * pct(S.maintenancePct),
      capex: grossMo * pct(S.capexPct),
      licensesAndTaxes: num(S.permitsYr) / 12,
    };
    const qualifying = grossMo * pct(S.lenderHaircutPct ?? 75);
    return summarize('Short-term', f, d, grossMo, 0, lines, num(S.furnishing), qualifying, [
      'Revenue is an estimate; occupancy is already reflected in annual revenue.',
      `Lender DSCR counts ${S.lenderHaircutPct ?? 75}% of projected gross revenue (typical STR DSCR haircut; varies by lender).`,
      'Confirm short-term rentals are legal for this address (city/county zoning, HOA).',
    ]);
  }

  function coLiving(d, f = financing(d)) {
    const C = d.coliving || {};
    const rooms = num(C.rooms);
    const grossMo = rooms * num(C.rentPerRoomMo);
    const vacancyMo = grossMo * (1 - pct(C.occupancyPct ?? 100));
    const collected = grossMo - vacancyMo;
    const lines = {
      ...fixedLines(f, d),
      platformFee: collected * pct(C.platformFeePct),
      management: collected * pct(C.mgmtPct),
      utilitiesAndInternet: num(C.utilitiesMo),
      cleaningAndSupplies: num(C.cleaningMo),
      maintenance: collected * pct(C.maintenancePct),
      capex: collected * pct(C.capexPct),
    };
    const useRoomIncome = !!C.lenderUsesRoomIncome;
    const qualifying = useRoomIncome ? collected * pct(C.lenderHaircutPct ?? 75) : num((d.ltr || {}).rentMo);
    return summarize('Co-living', f, d, grossMo, vacancyMo, lines, num(C.furnishing) + num(C.conversionCost), qualifying, [
      'Room rents and occupancy are your assumptions; there is no public PadSplit data feed.',
      useRoomIncome
        ? `Lender DSCR counts ${C.lenderHaircutPct ?? 75}% of room income (few DSCR lenders allow this; confirm).`
        : 'Lender DSCR uses long-term market rent, since most DSCR lenders will not count room-by-room income.',
      'Check local rooming-house / occupancy rules before converting.',
    ]);
  }

  function analyze(d) {
    const f = financing(d);
    return { financing: f, ltr: longTerm(d, f), str: shortTerm(d, f), coliving: coLiving(d, f) };
  }

  const RUN = { ltr: longTerm, str: shortTerm, coliving: coLiving };

  // Returns a copy of the deal with the strategy's income set to `grossMo` (monthly gross potential income).
  function withIncome(d, s, grossMo) {
    const c = JSON.parse(JSON.stringify(d));
    if (s === 'ltr') c.ltr = { ...c.ltr, rentMo: grossMo };
    if (s === 'str') c.str = { ...c.str, grossRevenueYr: grossMo * 12 };
    if (s === 'coliving') c.coliving = { ...c.coliving, rentPerRoomMo: num(c.coliving.rooms) > 0 ? grossMo / num(c.coliving.rooms) : 0 };
    return c;
  }

  // Smallest x in [lo, hi] with ok(x) true, assuming ok is monotone increasing in x. null if never true.
  function solveUp(ok, lo, hi) {
    if (!ok(hi)) return null;
    if (ok(lo)) return lo;
    for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2; if (ok(m)) hi = m; else lo = m; }
    return hi;
  }

  // Remaining loan balance after k monthly payments.
  function balanceAfter(loan, ratePct, years, interestOnly, k) {
    if (loan <= 0) return 0;
    if (interestOnly) return loan;
    const r = pct(ratePct) / 12, n = num(years) * 12;
    if (k >= n) return 0;
    if (r === 0) return loan - (loan / n) * k;
    const g = Math.pow(1 + r, k);
    return loan * g - monthlyPI(loan, ratePct, years, false) * (g - 1) / r;
  }

  function irr(flows) {
    const npv = (r) => flows.reduce((a, c, t) => a + c / Math.pow(1 + r, t), 0);
    let lo = -0.99, hi = 1;
    if (npv(lo) * npv(hi) > 0) return null;
    for (let i = 0; i < 100; i++) { const m = (lo + hi) / 2; if (npv(lo) * npv(m) <= 0) hi = m; else lo = m; }
    return ((lo + hi) / 2) * 100;
  }

  const GROWTH = { years: 10, appreciationPct: 3, rentGrowthPct: 3, expenseGrowthPct: 3, sellingCostPct: 6 };

  // Investor view of one strategy: ratios, break-even income, max offer price, and a hold/sell projection.
  // Needs the user's own rate for anything involving debt; those fields are null otherwise.
  function invest(d, s, opts = {}) {
    const g = { ...GROWTH, ...(d.growth || {}), ...opts };
    const f = financing(d);
    const x = RUN[s](d, f);
    const price = f.price;
    const grossYr = x.grossMo * 12;
    const out = {
      rentToPricePct: price > 0 && x.grossMo > 0 ? (x.grossMo / price) * 100 : null,
      grm: grossYr > 0 ? price / grossYr : null,
      expenseRatioPct: x.egiMo > 0 ? (x.opexMo / x.egiMo) * 100 : null,
      breakEvenOccupancyPct: f.hasRate && x.grossMo > 0 ? ((x.opexMo + f.pi) / x.grossMo) * 100 : null,
      breakEvenIncomeMo: null, maxOffer: null, projection: null,
    };
    if (!f.hasRate) return out;

    const cf = (dd) => RUN[s](dd).cashFlowMo;
    out.breakEvenIncomeMo = solveUp((m) => cf(withIncome(d, s, m)) >= 0, 0, Math.max(50000, x.grossMo * 10));

    // Highest price that still meets the targets (cash flow >= target and lender DSCR >= target).
    const tCf = num(g.targetCashFlowMo ?? 0), tDscr = num(g.targetDscr ?? 1.0);
    if (x.grossMo > 0) {
      const meets = (p) => { const r = RUN[s]({ ...d, price: p }); return r.cashFlowMo >= tCf && r.lenderDscr >= tDscr; };
      // meets() is decreasing in price, so search on negative price.
      const p = solveUp((neg) => meets(-neg), -Math.max(price * 5, x.grossMo * 600), 0);
      out.maxOffer = p == null ? null : { price: -p, targetCashFlowMo: tCf, targetDscr: tDscr };
    }

    // Projection: income and operating expenses grow yearly; debt service is fixed.
    const years = Math.max(1, Math.min(30, Math.round(num(g.years))));
    const rows = [];
    const flows = [-x.totalCashInvested];
    let incomeYr = x.egiMo * 12, opexYr = x.opexMo * 12;
    const debtYr = f.pi * 12;
    const basis = price + num(d.rehab);
    let cumCash = 0;
    for (let y = 1; y <= years; y++) {
      if (y > 1) { incomeYr *= 1 + pct(g.rentGrowthPct); opexYr *= 1 + pct(g.expenseGrowthPct); }
      const cashFlowYr = incomeYr - opexYr - debtYr;
      cumCash += cashFlowYr;
      const value = basis * Math.pow(1 + pct(g.appreciationPct), y);
      const loanBal = balanceAfter(f.loan, d.ratePct, d.termYears || 30, d.interestOnly, y * 12);
      const saleNet = value * (1 - pct(g.sellingCostPct)) - loanBal;
      rows.push({ year: y, noiYr: incomeYr - opexYr, cashFlowYr, value, loanBal, equity: value - loanBal, cumCash, saleNet });
      flows.push(cashFlowYr + (y === years ? saleNet : 0));
    }
    const last = rows[rows.length - 1];
    const profit = last.cumCash + last.saleNet - x.totalCashInvested;
    out.projection = {
      assumptions: { ...g, years }, rows,
      irrPct: irr(flows),
      totalProfit: profit,
      equityMultiple: x.totalCashInvested > 0 ? (last.cumCash + last.saleNet) / x.totalCashInvested : null,
    };
    return out;
  }

  // Editable starting assumptions. Deliberately NO interest rate or points: the user enters their own
  // so the app never presents loan pricing (compliance requirement).
  const DEFAULTS = {
    downPct: 25, ratePct: null, termYears: 30, interestOnly: false, pointsPct: null, closingCostPct: 3,
    rehab: 0, insuranceYr: 1500, hoaMo: 0,
    ltr: { vacancyPct: 5, mgmtPct: 8, maintenancePct: 5, capexPct: 5, utilitiesMo: 0 },
    str: { grossRevenueYr: 0, platformFeePct: 3, mgmtPct: 0, cleaningYr: 0, utilitiesMo: 350, suppliesPct: 3,
      maintenancePct: 5, capexPct: 5, extraInsuranceYr: 800, permitsYr: 0, furnishing: 15000, lenderHaircutPct: 75 },
    coliving: { rooms: 4, rentPerRoomMo: 700, occupancyPct: 90, platformFeePct: 12, mgmtPct: 0, utilitiesMo: 400,
      cleaningMo: 100, maintenancePct: 8, capexPct: 5, furnishing: 4000, conversionCost: 0,
      lenderUsesRoomIncome: false, lenderHaircutPct: 75 },
  };

  return { analyze, financing, longTerm, shortTerm, coLiving, monthlyPI, invest, balanceAfter, irr, GROWTH, DEFAULTS };
});
