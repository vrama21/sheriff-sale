## Why

In Bergen, Essex, Passaic and Union, the stored `upsetAmount` is about 9% below the upset price the listing's own notice states: the median stored/notice ratio is 0.914, 0.914, 0.911 and 0.922, and only 2 of the 837 stored listings with both figures match to the cent. The upset row those counties publish isn't the upset price. It is the amount due on the execution, before interest and fees. Separately, when a notice misprints its upset price, the parser skips the misprint and takes the next amount, which is a tax or a lien.

## What Changes

- When a page states no judgment, the upset price in its notice replaces the figure in its upset row.
- A notice price more than 5 times larger or smaller than the row is not used. The row is kept, with a field warning.
- A page that states a judgment as well keeps its upset row, as now.
- `extractUpsetAmount` stops at the first figure after the upset phrase. If that figure is malformed, the text states no upset price.
- **Stored data**: affected listings get a new content hash, so each is reported as updated once, on its next scrape. Listings no longer scraped keep the old figure unless the archive is replayed. That replay isn't part of this change.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `listing-validation`: new requirements say when the notice's upset price replaces the upset row, when it's too far from the row to use, and that a malformed figure ends the search.

## Impact

- `backend/src/modules/sheriffSale/parse/`: `listingSchema.ts`, `extractUpsetAmount.ts` and their tests.
- `openspec/changes/fix-archive-replay-findings`: its "Upset row wins" scenario now applies to a page that states a judgment.
- No schema, migration, infra or frontend change.
