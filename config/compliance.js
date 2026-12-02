'use strict';
// Compliance-controlled text. PLACEHOLDERS: replace with language approved by your company's compliance team
// before go-live. The exact consent text shown is stored with each lead as proof of consent.
module.exports = {
  // Shown next to the (unchecked, optional) consent box at signup.
  contactConsentText: process.env.CONTACT_CONSENT_TEXT ||
    '[PLACEHOLDER - compliance to supply] By checking this box, I agree to be contacted by [Loan Officer Name], ' +
    '[Company], about financing by phone call and text message, including by automated means, at the number ' +
    'provided. Consent is not a condition of using RentIQ or of any purchase. Message and data rates may apply. ' +
    'Reply STOP to opt out.',

  // Shown in the page footer (name, company, NMLS IDs, Equal Housing Opportunity, state licensing).
  footerHtml: process.env.FOOTER_HTML ||
    '[PLACEHOLDER] Loan Officer Name, NMLS #000000 | Company Name, NMLS #000000 | Equal Housing Opportunity',

  privacyPolicyUrl: process.env.PRIVACY_POLICY_URL || '',
};
