'use strict';
const test = require('node:test');
const assert = require('node:assert');
const U = require('../lib/underwrite');

const close = (a, b, tol = 0.01) => assert.ok(Math.abs(a - b) <= tol, `${a} != ${b}`);

test('monthly P&I matches standard amortization', () => {
  // $200k, 6%, 30y => $1,199.10 (textbook value)
  close(U.monthlyPI(200000, 6, 30), 1199.10);
  close(U.monthlyPI(200000, 6, 30, true), 1000);
  close(U.monthlyPI(120000, 0, 10), 1000);
});

const deal = {
  price: 200000, downPct: 25, ratePct: 6, termYears: 30, pointsPct: 0, closingCostPct: 3, rehab: 10000,
  taxesYr: 2400, insuranceYr: 1200, hoaMo: 0,
  ltr: { rentMo: 1800, vacancyPct: 5, mgmtPct: 10, maintenancePct: 5, capexPct: 5 },
  str: { grossRevenueYr: 36000, platformFeePct: 3, cleaningYr: 3600, utilitiesMo: 300, furnishing: 12000, lenderHaircutPct: 75 },
  coliving: { rooms: 4, rentPerRoomMo: 700, occupancyPct: 90, platformFeePct: 12, utilitiesMo: 400 },
};

test('financing and lender DSCR (gross rent / PITIA)', () => {
  const r = U.analyze(deal);
  close(r.financing.loan, 150000);
  const pi = U.monthlyPI(150000, 6, 30); // 899.33
  close(r.financing.pitia, pi + 200 + 100);
  close(r.financing.cashToClose, 50000 + 6000 + 10000);
  close(r.ltr.lenderDscr, 1800 / (pi + 300), 1e-6);
});

test('long-term cash flow by hand', () => {
  const r = U.analyze(deal).ltr;
  // EGI 1710; opex: tax 200 + ins 100 + mgmt 180 + maint 90 + capex 90 = 660 ; NOI 1050
  close(r.egiMo, 1710);
  close(r.opexMo, 660);
  close(r.noiMo, 1050);
  close(r.cashFlowMo, 1050 - U.monthlyPI(150000, 6, 30));
  close(r.capRatePct, (1050 * 12 * 100) / 210000);
});

test('short-term uses haircut for DSCR and adds furnishing to cash invested', () => {
  const r = U.analyze(deal).str;
  close(r.grossMo, 3000);
  close(r.qualifyingIncomeMo, 2250);
  close(r.totalCashInvested, 66000 + 12000);
});

test('co-living defaults DSCR to long-term market rent', () => {
  const r = U.analyze(deal).coliving;
  close(r.grossMo, 2800);
  close(r.vacancyMo, 280);
  close(r.qualifyingIncomeMo, 1800);
  const r2 = U.analyze({ ...deal, coliving: { ...deal.coliving, lenderUsesRoomIncome: true, lenderHaircutPct: 75 } }).coliving;
  close(r2.qualifyingIncomeMo, 2520 * 0.75);
});

test('no rate entered => no debt-dependent figures, never a silent 0% loan', () => {
  const r = U.analyze({ ...deal, ratePct: null });
  assert.strictEqual(r.financing.pi, null);
  assert.strictEqual(r.ltr.cashFlowMo, null);
  assert.strictEqual(r.ltr.lenderDscr, null);
  assert.strictEqual(r.ltr.cashOnCashPct, null);
  close(r.ltr.noiMo, 1050); // NOI and cap rate don't depend on financing
  assert.strictEqual(U.DEFAULTS.ratePct, null);
  assert.strictEqual(U.DEFAULTS.pointsPct, null);
});

test('loan balance and IRR helpers', () => {
  close(U.balanceAfter(200000, 6, 30, false, 0), 200000);
  close(U.balanceAfter(200000, 6, 30, false, 360), 0, 0.5);
  // after 5 years of $200k @6%/30y, balance ~ $186,108.71
  close(U.balanceAfter(200000, 6, 30, false, 60), 186108.71, 1);
  close(U.balanceAfter(200000, 6, 30, true, 60), 200000);
  close(U.irr([-100, 110]), 10, 1e-6);
  close(U.irr([-1000, 100, 100, 1100]), 10, 1e-6);
});

test('invest(): ratios, break-even, max offer, projection', () => {
  const v = U.invest(deal, 'ltr', { years: 5 });
  close(v.rentToPricePct, 0.9);
  close(v.grm, 200000 / 21600);
  // break-even rent makes cash flow exactly zero
  const be = v.breakEvenIncomeMo;
  const d2 = JSON.parse(JSON.stringify(deal)); d2.ltr.rentMo = be;
  close(U.longTerm(d2).cashFlowMo, 0, 0.01);
  // max offer: at that price cash flow >= 0 and DSCR >= 1; slightly above, it fails
  const p = v.maxOffer.price;
  const at = U.longTerm({ ...deal, price: p });
  assert.ok(at.cashFlowMo >= -0.01 && at.lenderDscr >= 1 - 1e-6);
  const above = U.longTerm({ ...deal, price: p + 1000 });
  assert.ok(above.cashFlowMo < 0 || above.lenderDscr < 1);
  assert.equal(v.projection.rows.length, 5);
  const y1 = v.projection.rows[0];
  close(y1.cashFlowYr, U.longTerm(deal).cashFlowMo * 12, 0.01);
  close(y1.loanBal, U.balanceAfter(150000, 6, 30, false, 12));
  assert.ok(v.projection.irrPct > 0 && v.projection.irrPct < 40);
});

test('invest() withholds debt figures when no rate is entered', () => {
  const v = U.invest({ ...deal, ratePct: null }, 'ltr');
  assert.equal(v.breakEvenIncomeMo, null);
  assert.equal(v.maxOffer, null);
  assert.equal(v.projection, null);
  assert.ok(v.grm > 0);
});

test('total ROI: year-1 parts and tax savings', () => {
  const d = { ...deal, tax: { bracketPct: 24, buildingPct: 80, lossesUsable: false }, growth: { years: 5, appreciationPct: 3 } };
  const v = U.invest(d, 'ltr');
  const y1 = v.totalRoi.year1;
  const lt = U.longTerm(d);
  close(y1.cashFlow, lt.cashFlowMo * 12);
  close(y1.principal, 150000 - U.balanceAfter(150000, 6, 30, false, 12));
  close(y1.appreciation, 210000 * 0.03);           // basis = price + rehab
  // depreciation: ((200000 + 6000 closing) * 0.8 + 10000 rehab) / 27.5
  const dep = (206000 * 0.8 + 10000) / 27.5;
  const interest = U.monthlyPI(150000, 6, 30) * 12 - y1.principal;
  const taxable = lt.noiMo * 12 - interest;        // positive but smaller than depreciation
  assert.ok(taxable > 0 && taxable < dep);
  // Losses not usable: depreciation can only shelter the rental's own taxable income.
  close(y1.taxSavings, taxable * 0.24);
  close(y1.total, y1.cashFlow + y1.principal + y1.appreciation + y1.taxSavings);
  close(y1.pct.total, y1.total * 100 / lt.totalCashInvested);
  assert.ok(v.projection.irrWithTaxPct > v.projection.irrPct);
  close(v.projection.recaptureTax, dep * 5 * 0.24);
});

test('tax: losses are not usable by default; STR uses 39-year recovery', () => {
  const losing = { ...deal, ltr: { ...deal.ltr, rentMo: 1300 }, tax: { bracketPct: 32, buildingPct: 80 } };
  const v = U.invest(losing, 'ltr');
  // Rental shows a loss before depreciation, so with losses not usable there is no tax saving.
  assert.ok(U.longTerm(losing).noiMo * 12 - (U.monthlyPI(150000, 6, 30) * 12 - v.totalRoi.year1.principal) < 0);
  close(v.totalRoi.year1.taxSavings, 0);
  const usable = U.invest({ ...losing, tax: { ...losing.tax, lossesUsable: true } }, 'ltr');
  close(usable.totalRoi.year1.taxSavings, ((206000 * 0.8 + 10000) / 27.5) * 0.32);
  const str = U.invest({ ...deal, tax: { bracketPct: 24, buildingPct: 80, lossesUsable: true } }, 'str');
  assert.equal(str.projection.tax.recoveryYears, 39);
  close(str.projection.rows[0].depreciationYr, (206000 * 0.8 + 10000) / 39 + 12000 / 5);
  close(U.invest({ ...deal, tax: { bracketPct: 0 } }, 'ltr').totalRoi.year1.taxSavings, 0);
});
