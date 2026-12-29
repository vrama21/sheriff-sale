## ADDED Requirements

### Requirement: A notice's upset price replaces an upset row on a page that states no judgment

When a page's judgment row is missing or blank, its upset row is a dollar amount, and its free text (`Property Details`, `Property Note`, then `Description`) states an upset price, `upsetAmount` SHALL be the free text's price, without a warning. When the page states a judgment, `upsetAmount` SHALL be the row's amount.

#### Scenario: Row excludes interest and fees

- **WHEN** a Salem page has `Approx. Upset*: $275,983.46`, no judgment row, and a `Description` of `Approximate Upset $292,458.61. The upset amount may be subject to further Orders of additional sums.`
- **THEN** `upsetAmount` is `292458.61`, and no warning names `upsetAmount`

#### Scenario: Zero row

- **WHEN** a page with no judgment row has an upset row of `$0.00` and a `Description` containing `APPROX UPSET PRICE IS $609,000.00`
- **THEN** `upsetAmount` is `609000`, and no warning is recorded for it

#### Scenario: Page that states a judgment

- **WHEN** a Hudson page has a judgment of `$514,114.49`, an upset row of `$715,800.00`, and a `Description` containing `APPROXIMATE UPSET AMOUNT: $593,000.00`
- **THEN** `upsetAmount` is `715800`, and no warning is recorded for it

### Requirement: A notice price far from the upset row is not used

When the free text's price would replace a non-zero upset row but is more than 5 times larger or smaller than it, `upsetAmount` SHALL be the row's amount, and a warning SHALL name `upsetAmount`, the free text's price and the row's amount.

#### Scenario: Notice price cut short

- **WHEN** a page with no judgment row has an upset row of `$643,921.51` and a `Description` containing `APPROX UPSET PRICE IS $693, 000.00`
- **THEN** `upsetAmount` is `643921.51`, and a warning names `upsetAmount`, `$693` and `$643,921.51`

### Requirement: A malformed figure is not skipped for a later one

When the first figure after a text's upset phrase is malformed, that text SHALL be treated as stating no upset price. A later figure in it SHALL NOT be taken.

#### Scenario: Tax after a misprinted upset price

- **WHEN** a Monmouth page has no upset row, and its `Description` reads `Approximate Upset Price is $416,686.236 for the Sheriff's Sale … 2026 4th quarter taxes due 11/1/2026, $1,792.94 OPEN`
- **THEN** `upsetAmount` is NULL

#### Scenario: Lien after a misprinted upset price

- **WHEN** a page with no judgment row has an upset row of `$350,050.00` and a `Description` of `UPSET AT SALE: $445,00.00. OCCUPANCY: OWNER OCCUPIED PRIOR LIENS: US BANK, NA $620,000.00`
- **THEN** `upsetAmount` is `350050`
