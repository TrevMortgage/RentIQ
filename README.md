# RentIQ

Investor underwriting for a single property: long-term, short-term (Airbnb/VRBO), and co-living (rent by the room),
side by side, with cash flow, cash-on-cash, cap rate, and lender-style DSCR.

## Data
- **RentCast** (`RENTCAST_API_KEY`): property facts, value estimate, long-term rent estimate, comps.
  About 3 API calls per new address; results are cached in `data/cache/` for 30 days.
- **Short-term revenue**: entered by the user for now (from AirDNA Rentalizer, PriceLabs, local comps).
  Do not scrape AirDNA/Airbnb/VRBO; their terms prohibit it.
- **Co-living**: user assumptions (no public PadSplit data feed).
- **USDA eligible-area checker**: `/usda` (see `lib/checker.js`, `scripts/verify.js`).

## Accounts & lead capture (needs `DATABASE_URL`)
- Plans: Free (1 analysis a month; the first works without an account), Starter, Investor, and Pro. See "Subscriptions" below.
- Call/text consent is a separate, optional, unchecked box. The exact consent text shown is stored with the lead. Text lives in `config/compliance.js` (placeholders until compliance approves).
- Leads: `/admin` (user `admin`, password `ADMIN_PASSWORD`), CSV export, and optional `LEAD_WEBHOOK_URL` (Google Sheets script in `docs/google-sheets-leads.gs`).
- The app never shows a rate: rate and points are blank until the user enters their own.

## Run
```bash
RENTCAST_API_KEY=... npm start     # http://localhost:3000   (Node 18+, no dependencies)
npm test                           # underwriting engine tests
```
Behind an HTTP proxy, add `NODE_USE_ENV_PROXY=1` (Node 22.21+).

## Underwriting notes
- Lender DSCR = qualifying gross monthly income / PITIA (not NOI-based), matching how DSCR lenders size loans.
  STR counts a configurable % of projected revenue (default 75%). Co-living defaults to long-term market rent.
- Price defaults to RentCast's AVM; users should enter the real asking/offer price (AVMs miss land and condition).
- Taxes come from the county record when RentCast has it; otherwise a 0.9% placeholder.

## Investor tools (Dec 2026)

- **Strategy comparison**: long-term, short-term, and co-living side by side; click one for the full breakdown.
- **Investor metrics** (`RentIQ.invest()` in `lib/underwrite.js`): rent-to-price, GRM, expense ratio, break-even occupancy, break-even rent/revenue, and max offer price for a cash-flow and DSCR target.
- **Hold-period projection**: equity, cumulative cash flow, IRR, equity multiple. The growth rates are the user's assumptions.
- **Flood zone**: `GET /api/flood?lat=&lng=` queries FEMA NFHL (no key). If FEMA can't be reached it returns "unavailable".
- **ZIP market trends**: `GET /api/market?zip=` calls RentCast `/markets`. That's 1 API call per new ZIP, cached 30 days. Only signed-in users can load it once accounts are on.
- **Map** of the subject property and its comps (Leaflet + OpenStreetMap tiles).

## Total ROI and taxes

`RentIQ.invest()` also returns `totalRoi.year1`: cash flow, loan paydown, appreciation, and tax savings, each as $ and as % of cash invested. The projection adds depreciation, tax savings, and IRR with tax benefits. That IRR is net of depreciation recapture (up to 25%) and of suspended losses released at sale; capital-gains tax is not modeled. Recovery periods are 27.5 years, 39 years for short-term rentals (average stay of 7 days or less), and 5 years for furnishings. The defaults (24% bracket, 80% building share, losses not deductible) can be edited.

## Search and AI discoverability

- `<head>`: title, description, canonical, Open Graph and Twitter tags, `og.jpg`, favicon, and JSON-LD (`WebApplication` + `FAQPage`).
- Static, crawlable sections with formulas and a worked example ("How RentIQ calculates returns" and an 8-question FAQ).
- `robots.txt` (search and AI crawlers allowed; `/api` and `/admin` blocked), `sitemap.xml`, and `llms.txt`.
- Leaflet loads only when a map is needed, which keeps the landing page light.
- Regenerate `og.jpg` / `apple-touch-icon.png` after a brand change (Playwright screenshot of an HTML card).

## Property facts and rent cross-check

Public-record facts (beds, baths, sq ft) are often stale: additions, finished bonus rooms, and basements are frequently missing. RentCast's value and rent estimates use these facts to choose comps, so a 4-bed, 3,500 sf home recorded as 3 bed, 2,500 sf gets estimates that are too low.

- **Correct details.** Users can fix beds, baths, heated sq ft, and type. `/api/property?address=…&beds=&baths=&sqft=&type=` re-runs both RentCast estimates with those attributes (2 new API calls; cached after that). The UI shows what the public record said.
- **Rent cross-check** (`/api/rentcheck`), loaded after every lookup:
  - *Nearby rental listings*: one RentCast `/listings/rental/long-term` call (6-mile radius, cached), filtered to the same kind of home within ±25% sq ft and ±1 bedroom, seen within 12 months, and weighted by distance, recency, and size. The rent is a weighted rent per sq ft times the subject's sq ft. If fewer than 3 similar listings are found, no estimate is shown. Every comp is listed.
  - *HUD Small Area Fair Market Rent* by ZIP and bedroom count. HUD sets it near the 40th percentile of gross rent (including utilities), so it serves as a floor, not as market rent. Set `HUD_API_TOKEN` (free at https://www.huduser.gov/portal/dataset/fmr-api.html) to turn it on. The county comes from the Census geocoder, which needs no key.
  - A warning appears when the listing comps and the automated estimate differ by 12% or more.
- **Rent accuracy test** at `/admin/backtest` (admin login). Paste properties with known recent leases (`address, beds, baths, sqft, rent`, up to 25 per run). It reports, for each source, the median miss, the average bias (negative means the source runs low), and the share within 5% and within 10%. Uses about 4 RentCast calls per new property.
- **County record (NC)** at `/api/county`, loaded after every NC lookup. It's free public data with no key.
  - The statewide NC OneMap parcel layer gives tax value, year built, use code, acreage, and last sale for every county.
  - Union County also gives heated living area, quality, and condition. When RentCast's sq ft differs from the county's by more than 10%, a "Use county sq ft" button re-runs the estimates.
  - Mecklenburg publishes no beds, baths, or sq ft through any public service; Polaris shows them only to people. Neither does the statewide layer.
  - Records are matched by house number within 250 m, so a geocoded point that falls on a neighbor's lot doesn't return the neighbor's record. Owner names are never requested.
  - To add a county: find its CAMA layer with living area and join on the parcel number, as `lib/county.js` does for Union.

## Subscriptions (Stripe)

| Plan | Monthly | Annual (11 months' price) | Analyses / month (annual) | Airbnb estimates | Market trends, PDF | Saved deals |
|---|---|---|---|---|---|---|
| Free | $0 | — | 1 | — | — | 1 |
| Starter | $6.99 | $76.99 | 5 (6) | — | ✓ | 15 |
| Investor | $19.99 | $219 | 25 (30) | 5 (once `STR_LIVE=1`) | ✓ | Unlimited |
| Pro | $49 | $539 | 75 (85) | 20 (once `STR_LIVE=1`) | ✓, with logo | Unlimited |

Plans are defined in `lib/plans.js`.

**Metering.** One analysis is one property per monthly window. Re-opening or correcting a property already analyzed that month is free. Free plans use calendar months (UTC). Paid plans reset on the subscription's billing day, every month even on annual plans. Signed out, a browser gets 1 analysis a month. That analysis counts toward the account if the visitor signs up in the same browser that month. Anti-abuse caps, configurable in env: `ANON_ANALYSES_PER_IP` (default 3 a month) and `SIGNUPS_PER_IP` (default 3 per 30 days). `OWNER_EMAILS` gives unlimited access to you and your staff only; never give it to agents or referral partners (RESPA Section 8).

**Stripe setup**
1. In Stripe test mode, create products Starter, Investor, and Pro. Give each a monthly and a yearly recurring price at the amounts above. Set each price's **lookup key** to `starter_month`, `starter_year`, `investor_month`, `investor_year`, `pro_month`, or `pro_year`. The app finds prices by lookup key, so no price IDs go in env.
2. Webhook: add endpoint `https://rentiqapp.com/api/stripe/webhook` with events `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`, and `invoice.payment_failed`.
3. Billing portal (Settings → Billing → Customer portal): allow cancel (at period end), update payment method, view invoices, and switch plans between the six prices.
4. In Render, set `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`. A restricted key works with write access to Checkout Sessions, Customers, and Customer portal, plus read access to Prices and Subscriptions.
5. Optional: `STRIPE_AUTOMATIC_TAX=1` (after setting up Stripe Tax) and `STRIPE_REQUIRE_TOS=1` (after adding your Terms URL in Stripe's public details).

**Raising a price later** (e.g. Investor to $24.99 when STR goes live): create the new price in Stripe and choose "transfer lookup key" from the old price. New checkouts get the new price; existing subscribers keep theirs. That's how founding-member pricing works. Then update the display price in `lib/plans.js`.

The webhook re-reads each subscription from Stripe, so out-of-order events are harmless. It de-duplicates by event ID, and Stripe retries if processing fails. Card data never touches this server.

## Sign-in (email links)

Signing up creates the account and signs that browser in (180-day cookie). Signing in on another device uses a one-time emailed link that expires in 20 minutes; there are no passwords. An unauthenticated signup with an email that already exists never signs in or changes that account: it emails the owner a link instead.

- `RESEND_API_KEY` and `MAIL_FROM` (e.g. `RentIQ <signin@rentiqapp.com>`): required for sign-in emails. The sending domain must be verified in Resend (it gives you DNS records to add).
- `APP_URL` (default `https://rentiqapp.com`): base URL for links in emails. Links are never built from the request's Host header.
- `MAIL_DEV_LOG=1`: local testing only; prints emails to the server log instead of sending.
