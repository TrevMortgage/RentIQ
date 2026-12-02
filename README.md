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
