import { parse } from 'node-html-parser';

/** A row of a county's listings page: the listing's details link and its sheriff number. */
export type CountyListing = {
  propertyId: number;
  /** The Sheriff # column. Undefined when the cell is blank. */
  sheriffId: string | undefined;
};

/**
 * Reads each listing's property ID and sheriff number from a county listings page, skipping rows without a details
 * link. The site regenerates a county's property IDs every few minutes; the sheriff number stays the same.
 */
export const parseCountyListings = async (countyListingHtml: string): Promise<CountyListing[]> => {
  const root = parse(countyListingHtml);

  const listingsTableDiv = root.querySelectorAll('table').at(-1);

  if (!listingsTableDiv) {
    throw new Error('County listings layout not recognised: no listings table');
  }

  const listingTableRows = listingsTableDiv.querySelectorAll('tr').slice(1);

  return listingTableRows.flatMap((listingTableRow) => {
    const cells = listingTableRow.querySelectorAll('td');

    // A row without a details link has no property ID.
    const listingHref = cells[0]?.querySelector('a')?.getAttribute('href');
    const propertyId = listingHref?.match(/\d+/)?.[0];

    if (!propertyId) {
      return [];
    }

    const sheriffId = cells[1]?.textContent.trim() || undefined;

    return [{ propertyId: Number(propertyId), sheriffId }];
  });
};
