import { parseCountyListings } from './parseCountyListings';

/** Reads each listing's property ID from a county listings page, skipping rows without a details link. */
export const parseCountyPropertyIds = async (countyListingHtml: string): Promise<number[]> =>
  (await parseCountyListings(countyListingHtml)).map(({ propertyId }) => propertyId);
