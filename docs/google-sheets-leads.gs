/**
 * RentIQ -> Google Sheets lead log.
 *
 * Setup (5 minutes):
 *  1. Create a Google Sheet (e.g. "RentIQ Leads").
 *  2. Extensions > Apps Script. Replace the code with this file. Set SECRET below to a long random string.
 *  3. Deploy > New deployment > type "Web app". Execute as: Me. Who has access: Anyone. Deploy and authorize.
 *  4. Copy the Web app URL. In Render, set:
 *       LEAD_WEBHOOK_URL = <that URL>?secret=<SECRET>
 *  Each new signup / returning lead / financing request is appended as a row on the matching tab.
 */
const SECRET = 'CHANGE-ME-to-a-long-random-string';

function doPost(e) {
  if (!e || !e.parameter || e.parameter.secret !== SECRET) {
    return ContentService.createTextOutput('forbidden');
  }
  const p = JSON.parse(e.postData.contents);
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const isFinance = p.event === 'finance.requested';
  const tabName = isFinance ? 'Financing requests' : 'Signups';
  const sheet = ss.getSheetByName(tabName) || ss.insertSheet(tabName);

  const d = p.details || {};
  const s = p.summary || {};
  const cf = (x) => (x && x.cashFlowMo != null ? Math.round(x.cashFlowMo) : '');
  const dscr = (x) => (x && x.lenderDscr != null ? Number(x.lenderDscr).toFixed(2) : '');
  const row = isFinance
    ? [p.at, p.name, p.email, p.phone, p.contactConsent ? 'Yes' : 'No', p.strategy, p.address, s.price,
       cf(s.ltr), dscr(s.ltr), cf(s.str), dscr(s.str), cf(s.coliving), dscr(s.coliving),
       d.experience, d.timeline, d.preapproved, d.bestTime, d.notes]
    : [p.at, p.event, p.name, p.email, p.phone, p.contactConsent ? 'Yes' : 'No', p.source];
  const header = isFinance
    ? ['When', 'Name', 'Email', 'Phone', 'Call/text OK', 'Strategy', 'Property', 'Price',
       'LTR cash flow/mo', 'LTR DSCR', 'STR cash flow/mo', 'STR DSCR', 'Co-living cash flow/mo', 'Co-living DSCR',
       'Experience', 'Timeline', 'Financing lined up', 'Best time', 'Notes']
    : ['When', 'Event', 'Name', 'Email', 'Phone', 'Call/text OK', 'Source'];
  if (sheet.getLastRow() === 0) sheet.appendRow(header);
  // Prefix values that look like formulas so the sheet never executes user input.
  sheet.appendRow(row.map((v) => (typeof v === 'string' && /^[=+\-@]/.test(v) ? "'" + v : v)));
  return ContentService.createTextOutput('ok');
}
