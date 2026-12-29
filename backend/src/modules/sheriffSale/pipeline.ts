import { createConcurrencyLimiter } from '../../shared/concurrency';
import { NJCounty } from '../../shared/nj';
import { buildListingSnapshot, ListingSnapshot } from './ingest/buildListingSnapshot';
import { ListingSyncResult, syncListing } from './ingest/syncListing';
import { FieldWarning } from './parse/listingSchema';
import { CountyListing, parseCountyListings } from './parse/parseCountyListings';
import { parseListingSnapshot } from './parse/parseListingSnapshot';
import { getCountyListingsHtml } from './scrape/getCountyListingsHtml';
import { getListingDetailsHtml, ListingRedirectedError } from './scrape/getListingDetailsHtml';
import { NewJerseySheriffSaleHttpClient } from './scrape/newJerseySheriffSaleHttpClient';
import { todaysArchiveDate } from './scrape/saveHtmlToS3';

// Module-level so every county in the run shares one cap on in-flight listing fetches.
export const LISTING_CONCURRENCY = 8;
const limitListing = createConcurrencyLimiter(LISTING_CONCURRENCY);

/** How many times one county run searches its county again for regenerated property IDs. */
export const MAX_PROPERTY_ID_REFRESHES = 3;

export type ListingFieldWarning = FieldWarning & { county: NJCounty; propertyId: number };

export type ScrapeListingResult = { snapshot: ListingSnapshot; warnings: ListingFieldWarning[] };

export type CountyParseSummary = {
  county: NJCounty;
  found: number;
  parsed: number;
  failedListings: number;
  inserted: number;
  updated: number;
  unchanged: number;
  failedWrites: number;
  fieldWarnings: number;
};

/** Where the latest search lists a listing. `ambiguous` means its sheriff number is listed, but no one row is its own. */
export type CurrentPropertyId =
  | { status: 'found'; propertyId: number }
  | { status: 'notListed' }
  | { status: 'ambiguous'; rows: number };

/** A county run's current property IDs, which the site regenerates every 10 minutes or so. */
export type CountyPropertyIds = {
  /** Counts completed refreshes, so a listing redirected on IDs that have since been refreshed just retries. */
  generation: () => number;
  /** Finds the listing's property ID on the latest search. A listing without a sheriff number keeps its own ID. */
  current: (listing: CountyListing) => CurrentPropertyId;
  /**
   * Searches the county again for its current property IDs. Listings redirected on the same IDs share one search, and
   * a listing redirected on IDs that have since been refreshed resolves true without searching. Resolves false when
   * the search fails, or once the run has refreshed `MAX_PROPERTY_ID_REFRESHES` times.
   */
  refresh: (staleGeneration: number) => Promise<boolean>;
};

/** Groups the page's rows by sheriff number. A sheriff sale of several properties lists each one in its own row. */
const groupBySheriffId = (listings: CountyListing[]): Map<string, CountyListing[]> => {
  const groups = new Map<string, CountyListing[]>();

  listings.forEach((listing) => {
    if (listing.sheriffId !== undefined) {
      groups.set(listing.sheriffId, [...(groups.get(listing.sheriffId) ?? []), listing]);
    }
  });

  return groups;
};

const normaliseAddress = (address: string | undefined) => address?.replace(/\s+/g, ' ').trim().toUpperCase();

/**
 * Tracks a county's property IDs through the run. A listing keeps its sheriff number when the site regenerates its
 * property ID, so a refreshed search finds the listing's new ID by its sheriff number, and by its address too when
 * several properties share that number.
 */
export const createCountyPropertyIds = (
  client: NewJerseySheriffSaleHttpClient,
  county: NJCounty,
  listings: CountyListing[],
): CountyPropertyIds => {
  let generation = 0;
  const firstSearch = groupBySheriffId(listings);
  let latestSearch = firstSearch;
  let refreshes = 0;
  let refreshing: Promise<boolean> | undefined;

  const current = (listing: CountyListing): CurrentPropertyId => {
    if (generation === 0 || listing.sheriffId === undefined) {
      return { status: 'found', propertyId: listing.propertyId };
    }

    const rows = latestSearch.get(listing.sheriffId);

    if (!rows) {
      return { status: 'notListed' };
    }

    // A number that was shared on the first search can be down to one row, which may be another property's.
    const isShared = rows.length > 1 || (firstSearch.get(listing.sheriffId)?.length ?? 0) > 1;
    const address = normaliseAddress(listing.address);
    const matches = isShared
      ? rows.filter((row) => address !== undefined && normaliseAddress(row.address) === address)
      : rows;

    return matches.length === 1
      ? { status: 'found', propertyId: matches[0].propertyId }
      : { status: 'ambiguous', rows: rows.length };
  };

  const refresh = (staleGeneration: number): Promise<boolean> => {
    if (staleGeneration < generation) {
      return Promise.resolve(true);
    }

    if (refreshing) {
      return refreshing;
    }

    if (refreshes >= MAX_PROPERTY_ID_REFRESHES) {
      return Promise.resolve(false);
    }

    refreshes++;
    const refreshNumber = refreshes;

    refreshing = (async () => {
      console.warn(`A ${county} County listing redirected; searching the county again for its current property IDs`);

      try {
        const html = await getCountyListingsHtml(client, county, { refresh: refreshNumber });
        latestSearch = groupBySheriffId(await parseCountyListings(html));
      } catch (error) {
        console.error(`Failed to refresh the property IDs of ${county} County`, error);

        return false;
      }

      generation++;

      return true;
    })().finally(() => {
      refreshing = undefined;
    });

    return refreshing;
  };

  return { generation: () => generation, current, refresh };
};

const currentPropertyIdOrThrow = (
  county: NJCounty,
  listing: CountyListing,
  propertyIds: CountyPropertyIds,
  options?: ErrorOptions,
): number => {
  const current = propertyIds.current(listing);

  switch (current.status) {
    case 'found':
      return current.propertyId;
    case 'notListed':
      throw new Error(`Listing ${listing.sheriffId} is no longer on the ${county} County listings page`, options);
    case 'ambiguous':
      throw new Error(
        `Listing ${listing.sheriffId} can't be matched to one row of the ${county} County listings page ` +
          `(rows with its sheriff number: ${current.rows}, address: ${listing.address ?? 'blank'})`,
        options,
      );
  }
};

/**
 * Fetches the listing's details page under its current property ID. A redirect usually means the site has regenerated
 * the county's property IDs since the search, so the county is searched again and the listing is fetched once more
 * under its new ID. Rejects with the redirect when the listing has no sheriff number to find it by, or when its ID
 * didn't change.
 */
const fetchListingDetailsHtml = async (
  client: NewJerseySheriffSaleHttpClient,
  county: NJCounty,
  listing: CountyListing,
  propertyIds: CountyPropertyIds | undefined,
): Promise<{ html: string; propertyId: number }> => {
  const generation = propertyIds?.generation() ?? 0;
  const propertyId = propertyIds ? currentPropertyIdOrThrow(county, listing, propertyIds) : listing.propertyId;

  try {
    return { html: await getListingDetailsHtml(client, { propertyId }), propertyId };
  } catch (error) {
    if (!(error instanceof ListingRedirectedError) || !propertyIds || listing.sheriffId === undefined) {
      throw error;
    }

    if (!(await propertyIds.refresh(generation))) {
      throw error;
    }

    const refreshedPropertyId = currentPropertyIdOrThrow(county, listing, propertyIds, { cause: error });

    if (refreshedPropertyId === propertyId) {
      throw error;
    }

    return {
      html: await getListingDetailsHtml(client, { propertyId: refreshedPropertyId }),
      propertyId: refreshedPropertyId,
    };
  }
};

/**
 * Fetches and parses a listing's details page into a snapshot dated with the day it's archived under, the same
 * snapshot an archive replay of that page builds. The snapshot carries the property ID the page was fetched under.
 * Rejects a page with no recognised layout or no sheriff number, which fails just this listing; any other bad field,
 * a missing address included, is a warning.
 */
export const scrapeListing = async (
  client: NewJerseySheriffSaleHttpClient,
  county: NJCounty,
  listing: CountyListing,
  propertyIds?: CountyPropertyIds,
): Promise<ScrapeListingResult> => {
  const { html: listingDetailsHtml, propertyId } = await fetchListingDetailsHtml(client, county, listing, propertyIds);
  const snapshotDate = todaysArchiveDate();

  const page = parseListingSnapshot(listingDetailsHtml);

  if (page.layout === 'unrecognised') {
    throw new Error(`Listing details layout not recognised for propertyId ${propertyId}`);
  }

  const { snapshot, warnings } = buildListingSnapshot({ page, county, propertyId, snapshotDate });

  if (!snapshot.listing.sheriffId) {
    throw new Error(`Listing propertyId ${propertyId} has no sheriff number`);
  }

  return { snapshot, warnings: warnings.map((warning) => ({ ...warning, county, propertyId })) };
};

/** Syncs the listing and its status history in one transaction; see syncListing. */
export const saveListing = async (snapshot: ListingSnapshot): Promise<ListingSyncResult> => {
  const { county, propertyId, sheriffId } = snapshot.listing;

  console.log(`Syncing Listing ${sheriffId} in ${county} County (propertyId ${propertyId}) ...`);
  const result = await syncListing(snapshot);
  console.log(
    `Synced Listing ${sheriffId} in ${county} County: ${result.listing}, ` +
      `${result.statusInserted} status rows inserted, ${result.statusExtended} extended`,
  );

  return result;
};

export const newJerseySheriffSaleCountyParser = async (county: NJCounty): Promise<CountyParseSummary> => {
  console.log(`Parsing ${county} County...`);

  // The site scopes a session to one county, so each county run gets its own client and session.
  const client = new NewJerseySheriffSaleHttpClient();

  const countyListingsHtml = await getCountyListingsHtml(client, county);

  const countyListings = await parseCountyListings(countyListingsHtml);
  const propertyIds = countyListings.map(({ propertyId }) => propertyId);
  const currentPropertyIds = createCountyPropertyIds(client, county, countyListings);

  console.log(`Found ${propertyIds.length} listings in ${county} County`);

  console.log(`Parsing ${propertyIds.length} listings in ${county} County...`);

  const scrapeResults = await Promise.allSettled(
    countyListings.map((listing) => limitListing(() => scrapeListing(client, county, listing, currentPropertyIds))),
  );

  const scrapedListings: ListingSnapshot[] = [];
  let fieldWarnings = 0;

  scrapeResults.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      const { snapshot, warnings } = result.value;

      warnings.forEach(({ field, value, reason }) =>
        console.warn(
          `Field warning for listing propertyId ${propertyIds[index]} in ${county} County: ` +
            `${field} ${JSON.stringify(value)} is ${reason}`,
        ),
      );
      fieldWarnings += warnings.length;
      scrapedListings.push(snapshot);
    } else {
      console.error(`Failed to parse listing propertyId ${propertyIds[index]} in ${county} County`, result.reason);
    }
  });

  console.log(`Parsed ${scrapedListings.length} listings in ${county} County`);

  if (propertyIds.length > 0 && scrapedListings.length === 0) {
    throw new Error(`All ${propertyIds.length} listings in ${county} County failed to parse.`);
  }

  const saveResults = await Promise.allSettled(scrapedListings.map((scrapedListing) => saveListing(scrapedListing)));

  const outcomes = { inserted: 0, updated: 0, unchanged: 0 };
  let failedWrites = 0;

  saveResults.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      outcomes[result.value.listing]++;
    } else {
      failedWrites++;
      console.error(
        `Failed to save listing propertyId ${scrapedListings[index].listing.propertyId} in ${county} County`,
        result.reason,
      );
    }
  });

  if (saveResults.length > 0 && failedWrites === saveResults.length) {
    throw new Error(`All ${saveResults.length} listing writes in ${county} County failed.`);
  }

  // A partial breakage, such as the site serving its home page for most listings, fails the run too; the listings
  // that did parse are written first.
  if (scrapedListings.length < propertyIds.length / 2) {
    throw new Error(
      `Only ${scrapedListings.length} of ${propertyIds.length} listings in ${county} County parsed, fewer than half.`,
    );
  }

  const summary: CountyParseSummary = {
    county,
    found: propertyIds.length,
    parsed: scrapedListings.length,
    failedListings: propertyIds.length - scrapedListings.length,
    ...outcomes,
    failedWrites,
    fieldWarnings,
  };

  console.log(
    `Synced ${county} County: found ${summary.found}, parsed ${summary.parsed}, failed ${summary.failedListings}, ` +
      `inserted ${summary.inserted}, updated ${summary.updated}, unchanged ${summary.unchanged}, ` +
      `failed writes ${summary.failedWrites}, field warnings ${summary.fieldWarnings}`,
  );

  return summary;
};
