import { parse } from 'node-html-parser';

/** A row of a county's listings page: the listing's details link, sheriff number and address. */
export type CountyListing = {
  propertyId: number;
  /** The Sheriff # column. Undefined when the cell is blank. */
  sheriffId: string | undefined;
  /** The Address column. Undefined when the cell is blank or the page has no such column. */
  address: string | undefined;
};

/**
 * Reads each listing's property ID, sheriff number and address from a county listings page, skipping rows without a
 * details link. The site regenerates a county's property IDs every few minutes; the sheriff number stays the same. One
 * sheriff sale can cover several properties, each listed in its own row under the same sheriff number.
 */
export const parseCountyListings = async (countyListingHtml: string): Promise<CountyListing[]> => {
  const root = parse(countyListingHtml);

  const listingsTableDiv = root.querySelectorAll('table').at(-1);

  if (!listingsTableDiv) {
    throw new Error('County listings layout not recognised: no listings table');
  }

  const [headerRow, ...listingTableRows] = listingsTableDiv.querySelectorAll('tr');

  // The columns after Sheriff # differ by county: some add a Status column, and Hudson puts Address before Plaintiff.
  const addressColumn =
    headerRow?.querySelectorAll('th').findIndex((header) => header.textContent.trim() === 'Address') ?? -1;

  return listingTableRows.flatMap((listingTableRow) => {
    const cells = listingTableRow.querySelectorAll('td');

    // A row without a details link has no property ID.
    const listingHref = cells[0]?.querySelector('a')?.getAttribute('href');
    const propertyId = listingHref?.match(/\d+/)?.[0];

    if (!propertyId) {
      return [];
    }

    const sheriffId = cells[1]?.textContent.trim() || undefined;

    const address = cells[addressColumn]?.textContent.trim() || undefined;

    return [{ propertyId: Number(propertyId), sheriffId, address }];
  });
};
