## 1. Parser

- [x] 1.1 In `parse/extractUpsetAmount.ts`, return nothing when the first figure after the upset phrase is malformed (D3); test with the archived Monmouth, Essex and Passaic texts
- [x] 1.2 In `parse/listingSchema.ts`, let the notice's upset price replace the upset row on a page that states no judgment (D1), within 5 times the row, else keep the row and warn (D2); test with the legacy Salem fixture and stored texts
- [x] 1.3 Update the legacy Salem content hash in `ingest/buildListingSnapshot.test.ts`, which changes on purpose

## 2. Specs

- [x] 2.1 Limit the "Upset row wins" scenario in `fix-archive-replay-findings` to a page that states a judgment

## 3. Verify

- [x] 3.1 Run `npx vp check`, `npm run build` and `npm run test` from the repo root
- [ ] 3.2 After deploy, compare stored `upsetAmount` with the notice in Bergen, Essex, Passaic and Union: the median ratio is 1.0 for listings scraped since
- [ ] 3.3 Decide whether to replay the archive for listings no longer scraped
