## Context

`validateListingDetails` read the free text only when the upset row was blank or wasn't an amount. The figures below come from prod on 2026-12-29 (read-only), running `extractUpsetAmount` on the stored `description` of every listing with an `upsetAmount`. `Property Note` and `Property Details` aren't stored, so they aren't covered.

| Pages                                       | Listings | Match to the cent | Median stored/notice |
| ------------------------------------------- | -------- | ----------------- | -------------------- |
| Bergen, Essex, Passaic, Union (no judgment) | 837      | 2                 | 0.914                |
| Monmouth, no judgment                       | 30       | 0                 | 0.917                |
| Monmouth, with a judgment                   | 170      | 170               | 1.000                |
| Morris, no judgment                         | 139      | 128               | 1.000                |
| Hudson, with a judgment and an upset row    | 219      | 214               | 1.000                |

Where Monmouth and Morris match, there was no upset row and the stored figure already came from the notice.

What the row holds in the four counties:

- The Passaic and legacy Salem fixtures label it `Approx. Upset*`, and the page's footnote reads "*Excludes Judgment Interest and Sheriff Fees."
- About 150 Bergen notices say "The approximate amount due on this execution is $X", where $X equals the row to the cent, and state a different, usually higher, upset price.
- Union CH-26002231's row equals the judgment its notice cites, and CH-26001827's equals its "principal amount due".

## Goals / Non-Goals

**Goals:** store the upset price a notice states where the row holds something else, and never take another amount for it.

**Non-Goals:**

- Running a backfill.
- Storing the row's figure as `judgment`. It looks like one, but no label says so.
- Correcting Camden, which publishes no notice text to check its row against.
- Repairing misprinted figures (`$693, 000.00`).

## Decisions

### D1: The rule depends on whether the page states a judgment, not on the county

The notice replaces the row only when the page's judgment row is missing or blank. That covers the four counties, and the older Monmouth, Morris and Salem pages that had the same row, which a replay would read.

A page that states a judgment has an upset row that means what it says. Hudson's (`Good Faith Upset*`) matches its notice on 214 of 219 listings, and it is maintained separately: listing 20044099's row is $715,800 against a notice of $593,000 that calls itself "subject to increase". Cape May's `Minimum Bid` is also kept.

Alternatives:

- Every county. Rejected: it would replace Hudson's and Cape May's separate figures with ones that may be older.
- A county list. Rejected: it misses the older pages of other counties, and goes stale when a county changes its layout.
- The row's label. Rejected: the label is lost when `cleanPropertyKey` maps it, and only Passaic's and Salem's are in the repo to check.

A row updated after an adjournment would make the notice the stale source. The four counties show no sign of that: the median ratio is 0.917 with no adjournments and 0.904 with five or more, where updated rows would push it up.

### D2: A price over 5 times off the row is not used, and warns

Among well-formed prices the notice ranged from 0.33 to 2.98 times the row, apart from one at 0.02. Low ones can be real: two Bergen listings share a $1,979,098.72 row, and their notices ask $650,000 and $40,000 for separate properties. The figures cut short by a misprint (`$693, 000.00`, `$561 ,005.09`, `UPSET PRICE: $100.00`) were all below 0.002.

The bound is 5 rather than 10, because a dropped digit in a price that is 1.09 times the row gives 0.109, which a bound of 10 would accept. The cost is the $40,000 listing, which keeps its row and warns.

An accepted replacement doesn't warn, since it happens on nearly every listing in the four counties. A row of `$0.00` gives nothing to compare with, so the notice is used.

### D3: A malformed first figure ends the search

The extractor looked for the first well-formed figure, so it skipped a misprint and took what came next. Three stored listings were affected:

| Listing               | Notice          | Taken instead       |
| --------------------- | --------------- | ------------------- |
| Monmouth FOR-26000419 | `$416,686.236`  | $1,792.94, a tax    |
| Essex F-26004104      | `$2,712.107.94` | $4,820.80, a tax    |
| Essex F-26004894      | `$445,00.00`    | $620,000.00, a lien |

The lien is within D2's bound, so the bound alone wouldn't catch it. The extractor now finds where the first figure starts, and returns it only if it is well formed there. No other stored listing's extracted figure changes. Passaic F-26000302 (`$373,2000.00` against a row of $340,013.52) already extracted nothing, and keeps its row.

## Risks / Trade-offs

- [A notice price is wrong but within 5 times the row] → It is stored without a warning. The row it replaces was wrong on nearly every listing.
- [A `Property Note` or `Property Details` states another figure after an upset phrase] → They're read before `Description`, as for pages with no row, and D2's bound applies.
- [One day reports many updated listings] → Expected once, on the first scrape after deploy.

## Migration Plan

Merging deploys the parser, and current listings are corrected on the next daily run. Older listings need `replay:archive` over their snapshot dates, which writes to prod and is left for the owner to decide. `syncListing` only applies a snapshot at least as new as the stored one, so the range must include each listing's latest archived day.

Rollback: revert the merge. The next scrape restores the row's figure on current listings.
