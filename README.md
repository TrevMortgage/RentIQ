# USDA Area Checker (North Carolina)

Checks whether an address falls in a USDA Rural Development **eligible area** (Single Family Housing).
This checks property location only. It is not a loan or income eligibility check.

## How it works
1. **Boundaries:** USDA's ineligible-area polygons are downloaded from USDA's own live map service
   (`rdgdwe.sc.egov.usda.gov/.../Eligibility/MapServer/4`, the data behind eligibility.sc.egov.usda.gov)
   and cached in `data/`. The server refreshes them every 24h and keeps the old copy if a refresh fails.
2. **Geocoding:** the address is converted to coordinates with the free US Census geocoder.
3. **Check:** a local point-in-polygon test plus the distance to the nearest boundary.

Result statuses:
| status | meaning |
|---|---|
| `eligible` | outside every ineligible polygon and at least `NEAR_BOUNDARY_M` (default 250 m) from a boundary |
| `ineligible` | inside an ineligible polygon and at least 250 m from a boundary |
| `near_boundary` | within 250 m of a boundary. Geocoding error could flip it, so verify on the USDA site |
| `check_match` | the geocoder matched a different address (house number, street, or direction differs) |
| `not_found` / `out_of_coverage` | no match, or the point is outside NC |

## Run
```bash
npm start                 # http://localhost:3000  (Node 18+, no dependencies)
npm run verify            # compares local results with USDA's server on 400 random/boundary points
npm run batch -- in.csv > out.csv   # CSV with an "address" column
npm run refresh-data      # force re-download of USDA boundaries
```
Behind an HTTP proxy, set `NODE_USE_ENV_PROXY=1` (Node 22.21+).

## Known limitations
- The Census geocoder interpolates along streets, can't find some rural addresses, and fuzzy-matches.
  For production, swap `lib/geocode.js` for a rooftop geocoder (Smarty, Google, Geocodio).
- USDA's latest boundary edit in NC is dated 2023-07-25. USDA also publishes a separate
  "PROPOSED IELG 2020" layer; if that becomes official, the refresh picks it up only if USDA
  moves it into layer 4. Watch for USDA announcements.
- The footer needs your name, NMLS ID, and Equal Housing Opportunity statement, approved by compliance.
