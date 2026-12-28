import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { ListingSnapshot } from './ingest/buildListingSnapshot';
import { syncListing } from './ingest/syncListing';
import { CountyListing, parseCountyListings } from './parse/parseCountyListings';
import { parseListingSnapshot } from './parse/parseListingSnapshot';
import {
  LISTING_CONCURRENCY,
  MAX_PROPERTY_ID_REFRESHES,
  newJerseySheriffSaleCountyParser,
  saveListing,
  scrapeListing,
} from './pipeline';
import { getCountyListingsHtml } from './scrape/getCountyListingsHtml';
import { getListingDetailsHtml, ListingRedirectedError } from './scrape/getListingDetailsHtml';
import { NewJerseySheriffSaleHttpClient } from './scrape/newJerseySheriffSaleHttpClient';
import { todaysArchiveDate } from './scrape/saveHtmlToS3';

// The database client is never loaded: syncListing is mocked and everything else here is pure.
vi.mock('@sheriff-sale/database', () => ({}));
vi.mock('./ingest/syncListing', () => ({ syncListing: vi.fn() }));

vi.mock('./scrape/newJerseySheriffSaleHttpClient', () => ({ NewJerseySheriffSaleHttpClient: vi.fn() }));
vi.mock('./scrape/getCountyListingsHtml', () => ({ getCountyListingsHtml: vi.fn() }));
vi.mock('./scrape/getListingDetailsHtml', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./scrape/getListingDetailsHtml')>()),
  getListingDetailsHtml: vi.fn(),
}));
vi.mock('./parse/parseCountyListings', () => ({ parseCountyListings: vi.fn() }));
vi.mock('./parse/parseListingSnapshot', () => ({ parseListingSnapshot: vi.fn() }));

vi.mock('./scrape/saveHtmlToS3', () => ({ todaysArchiveDate: vi.fn() }));

const stages = {
  getCountyListingsHtml: vi.mocked(getCountyListingsHtml),
  getListingDetailsHtml: vi.mocked(getListingDetailsHtml),
  parseCountyListings: vi.mocked(parseCountyListings),
  parseListingSnapshot: vi.mocked(parseListingSnapshot),
};
const sync = vi.mocked(syncListing);

const range = (start: number, count: number) => Array.from({ length: count }, (_, i) => start + i);

/** County listing rows for the property IDs, each with sheriff number `S-<id>`. */
const listings = (propertyIds: number[]): CountyListing[] =>
  propertyIds.map((propertyId) => ({ propertyId, sheriffId: `S-${propertyId}` }));

const parsedPage = (sheriffId = 'F-1') => ({
  layout: 'current' as const,
  listing: { sheriffId, address: '1 MAIN STREET\nTRENTON NJ 08608' },
  statusHistory: [{ status: 'Scheduled', date: '1/1/2026' }],
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);

  vi.mocked(todaysArchiveDate).mockReturnValue('2026-10-18');
  stages.getCountyListingsHtml.mockResolvedValue('county-html');
  stages.getListingDetailsHtml.mockImplementation(async (_client, { propertyId }) => `listing-${propertyId}`);
  stages.parseListingSnapshot.mockImplementation((html) => parsedPage(`F-${html.replace('listing-', '')}`));
  sync.mockResolvedValue({ listing: 'inserted', statusInserted: 1, statusExtended: 0 });
});

describe('scrapeListing', () => {
  it("builds the snapshot for the listing's county and property ID, dated with today's archive date", async () => {
    const { snapshot, warnings } = await scrapeListing({} as NewJerseySheriffSaleHttpClient, 'Atlantic', {
      propertyId: 2195502430,
      sheriffId: undefined,
    });

    expect(stages.parseListingSnapshot).toHaveBeenCalledWith('listing-2195502430');
    expect(snapshot).toMatchObject({
      listing: {
        county: 'Atlantic',
        propertyId: 2195502430,
        sheriffId: 'F-2195502430',
        street: '1 Main Street',
        city: 'Trenton',
        state: 'NJ',
      },
      statusHistory: [{ status: 'Scheduled', date: '2026-01-01' }],
      snapshotDate: '2026-10-18',
      contentHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(warnings).toEqual([]);
  });

  it('tags each field warning with the county and property ID', async () => {
    stages.parseListingSnapshot.mockReturnValue({
      ...parsedPage(),
      listing: { ...parsedPage().listing, upsetAmount: 'TBD' },
    });

    const { snapshot, warnings } = await scrapeListing({} as NewJerseySheriffSaleHttpClient, 'Bergen', {
      propertyId: 7,
      sheriffId: undefined,
    });

    expect(snapshot.listing.upsetAmount).toBeNull();
    expect(warnings).toEqual([
      { field: 'upsetAmount', value: 'TBD', reason: 'not a dollar amount', county: 'Bergen', propertyId: 7 },
    ]);
  });

  it('builds a page without an address, with a null address and a warning', async () => {
    stages.parseListingSnapshot.mockReturnValue({ ...parsedPage(), listing: { sheriffId: 'F-1' } });

    const { snapshot, warnings } = await scrapeListing({} as NewJerseySheriffSaleHttpClient, 'Atlantic', {
      propertyId: 7,
      sheriffId: undefined,
    });

    expect(snapshot.listing).toMatchObject({ sheriffId: 'F-1', address: null, street: null, state: 'NJ' });
    expect(warnings).toEqual([
      { field: 'address', value: '', reason: 'missing or blank', county: 'Atlantic', propertyId: 7 },
    ]);
  });

  it('rejects a page with no recognised layout', async () => {
    stages.parseListingSnapshot.mockReturnValue({ layout: 'unrecognised' });

    await expect(
      scrapeListing({} as NewJerseySheriffSaleHttpClient, 'Atlantic', { propertyId: 7, sheriffId: undefined }),
    ).rejects.toThrow('Listing details layout not recognised for propertyId 7');
  });

  it('rejects a page without a sheriff number', async () => {
    stages.parseListingSnapshot.mockReturnValue(parsedPage(' \r '));

    await expect(
      scrapeListing({} as NewJerseySheriffSaleHttpClient, 'Atlantic', { propertyId: 7, sheriffId: undefined }),
    ).rejects.toThrow('Listing propertyId 7 has no sheriff number');
  });
});

describe('saveListing', () => {
  it('syncs the snapshot through the shared sync and resolves its result', async () => {
    const snapshot = { listing: { county: 'Bergen', sheriffId: 'F-1', propertyId: 1 } } as ListingSnapshot;
    sync.mockResolvedValueOnce({ listing: 'updated', statusInserted: 2, statusExtended: 1 });

    await expect(saveListing(snapshot)).resolves.toEqual({ listing: 'updated', statusInserted: 2, statusExtended: 1 });
    expect(sync).toHaveBeenCalledWith(snapshot);
  });
});

describe('newJerseySheriffSaleCountyParser', () => {
  it('skips a listing that fails to parse and saves the rest', async () => {
    stages.parseCountyListings.mockResolvedValue(listings([1, 2, 3]));
    stages.parseListingSnapshot.mockImplementation((html) => {
      if (html === 'listing-2') {
        throw new TypeError("Cannot read properties of undefined (reading 'querySelectorAll')");
      }

      return parsedPage();
    });

    const summary = await newJerseySheriffSaleCountyParser('Atlantic');

    expect(summary).toEqual({
      county: 'Atlantic',
      found: 3,
      parsed: 2,
      failedListings: 1,
      inserted: 2,
      updated: 0,
      unchanged: 0,
      failedWrites: 0,
      fieldWarnings: 0,
    });
    expect(sync).toHaveBeenCalledTimes(2);
    expect(console.error).toHaveBeenCalledWith(
      'Failed to parse listing propertyId 2 in Atlantic County',
      expect.any(TypeError),
    );
  });

  it('counts listings inserted, updated and unchanged', async () => {
    stages.parseCountyListings.mockResolvedValue(listings([1, 2, 3, 4]));
    sync
      .mockResolvedValueOnce({ listing: 'inserted', statusInserted: 1, statusExtended: 0 })
      .mockResolvedValueOnce({ listing: 'updated', statusInserted: 0, statusExtended: 1 })
      .mockResolvedValueOnce({ listing: 'unchanged', statusInserted: 0, statusExtended: 1 })
      .mockResolvedValueOnce({ listing: 'unchanged', statusInserted: 0, statusExtended: 0 });

    const summary = await newJerseySheriffSaleCountyParser('Bergen');

    expect(summary).toMatchObject({ inserted: 1, updated: 1, unchanged: 2, failedWrites: 0 });
  });

  it('counts a page with no recognised layout as a failed listing and does not sync it', async () => {
    stages.parseCountyListings.mockResolvedValue(listings([1, 2]));
    stages.parseListingSnapshot.mockImplementation((html) =>
      html === 'listing-2' ? { layout: 'unrecognised' } : parsedPage(),
    );

    const summary = await newJerseySheriffSaleCountyParser('Burlington');

    expect(summary).toMatchObject({ parsed: 1, failedListings: 1, inserted: 1 });
    expect(sync).toHaveBeenCalledTimes(1);
  });

  it('rejects when every listing fails to fetch or parse', async () => {
    stages.parseCountyListings.mockResolvedValue(listings([1, 2]));
    stages.getListingDetailsHtml.mockRejectedValue(new Error('getaddrinfo EBUSY'));

    await expect(newJerseySheriffSaleCountyParser('Camden')).rejects.toThrow(
      'All 2 listings in Camden County failed to parse.',
    );
    expect(sync).not.toHaveBeenCalled();
  });

  it('writes the listings that parsed, then rejects when fewer than half of them parsed', async () => {
    stages.parseCountyListings.mockResolvedValue(listings(range(1, 100)));
    stages.parseListingSnapshot.mockImplementation((html) => {
      const propertyId = Number(html.replace('listing-', ''));

      return propertyId <= 22 ? parsedPage(`F-${propertyId}`) : { layout: 'unrecognised' };
    });

    await expect(newJerseySheriffSaleCountyParser('Morris')).rejects.toThrow(
      'Only 22 of 100 listings in Morris County parsed, fewer than half.',
    );
    expect(sync).toHaveBeenCalledTimes(22);
  });

  it('resolves when exactly half of the listings parse', async () => {
    stages.parseCountyListings.mockResolvedValue(listings(range(1, 10)));
    stages.getListingDetailsHtml.mockImplementation(async (_client, { propertyId }) => {
      if (propertyId > 5) {
        throw new Error('Session rejected');
      }

      return `listing-${propertyId}`;
    });

    await expect(newJerseySheriffSaleCountyParser('Ocean')).resolves.toMatchObject({
      found: 10,
      parsed: 5,
      failedListings: 5,
      inserted: 5,
    });
  });

  it('rejects when every database write fails', async () => {
    stages.parseCountyListings.mockResolvedValue(listings([1, 2]));
    sync.mockRejectedValue(new Error('connection refused'));

    await expect(newJerseySheriffSaleCountyParser('Essex')).rejects.toThrow(
      'All 2 listing writes in Essex County failed.',
    );
  });

  it('logs a failed write with its property ID', async () => {
    stages.parseCountyListings.mockResolvedValue(listings([1]));
    const syncError = new Error('deadlock detected');
    sync.mockRejectedValueOnce(syncError);

    await expect(newJerseySheriffSaleCountyParser('Gloucester')).rejects.toThrow(
      'All 1 listing writes in Gloucester County failed.',
    );

    expect(console.error).toHaveBeenCalledWith('Failed to save listing propertyId 1 in Gloucester County', syncError);
  });

  it('resolves when only some database writes fail', async () => {
    stages.parseCountyListings.mockResolvedValue(listings([1, 2]));
    sync.mockRejectedValueOnce(new Error('value too long'));

    const summary = await newJerseySheriffSaleCountyParser('Hudson');

    expect(summary.inserted).toBe(1);
    expect(summary.failedWrites).toBe(1);
  });

  it('resolves with nothing to write when the county has no listings', async () => {
    stages.parseCountyListings.mockResolvedValue(listings([]));

    const summary = await newJerseySheriffSaleCountyParser('Salem');

    expect(summary).toEqual({
      county: 'Salem',
      found: 0,
      parsed: 0,
      failedListings: 0,
      inserted: 0,
      updated: 0,
      unchanged: 0,
      failedWrites: 0,
      fieldWarnings: 0,
    });
    expect(stages.getListingDetailsHtml).not.toHaveBeenCalled();
  });

  it('rejects when the county listings page cannot be fetched', async () => {
    stages.getCountyListingsHtml.mockRejectedValueOnce(new Error('Request failed with status code 503'));

    await expect(newJerseySheriffSaleCountyParser('Union')).rejects.toThrow('503');
  });

  it('caps in-flight listing fetches across counties running in parallel', async () => {
    let active = 0;
    let maxActive = 0;

    stages.parseCountyListings
      .mockResolvedValueOnce(listings(range(1, 20)))
      .mockResolvedValueOnce(listings(range(101, 20)));
    stages.getListingDetailsHtml.mockImplementation(async (_client, { propertyId }) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active--;

      return `listing-${propertyId}`;
    });

    const [morris, passaic] = await Promise.all([
      newJerseySheriffSaleCountyParser('Morris'),
      newJerseySheriffSaleCountyParser('Passaic'),
    ]);

    expect(maxActive).toBe(LISTING_CONCURRENCY);
    expect(stages.getListingDetailsHtml).toHaveBeenCalledTimes(40);
    expect(morris.parsed + passaic.parsed).toBe(40);
  });

  it('gives each county its own client and fetches its details with that client', async () => {
    stages.parseCountyListings.mockResolvedValueOnce(listings([1, 2])).mockResolvedValueOnce(listings([101, 102]));

    await Promise.all([newJerseySheriffSaleCountyParser('Gloucester'), newJerseySheriffSaleCountyParser('Passaic')]);

    expect(NewJerseySheriffSaleHttpClient).toHaveBeenCalledTimes(2);

    const [gloucesterClient, passaicClient] = stages.getCountyListingsHtml.mock.calls.map(([client]) => client);
    const detailsClientsByPropertyId = new Map(
      stages.getListingDetailsHtml.mock.calls.map(([client, { propertyId }]) => [propertyId, client]),
    );

    expect(gloucesterClient).not.toBe(passaicClient);
    expect(stages.getCountyListingsHtml.mock.calls.map(([, county]) => county)).toEqual(['Gloucester', 'Passaic']);
    expect(detailsClientsByPropertyId.get(1)).toBe(gloucesterClient);
    expect(detailsClientsByPropertyId.get(2)).toBe(gloucesterClient);
    expect(detailsClientsByPropertyId.get(101)).toBe(passaicClient);
    expect(detailsClientsByPropertyId.get(102)).toBe(passaicClient);
  });

  it('syncs each listing under the county it was scraped for', async () => {
    stages.parseCountyListings.mockResolvedValueOnce(listings([1])).mockResolvedValueOnce(listings([101]));

    await Promise.all([newJerseySheriffSaleCountyParser('Gloucester'), newJerseySheriffSaleCountyParser('Passaic')]);

    const countiesByPropertyId = new Map(sync.mock.calls.map(([{ listing }]) => [listing.propertyId, listing.county]));

    expect(countiesByPropertyId).toEqual(
      new Map([
        [1, 'Gloucester'],
        [101, 'Passaic'],
      ]),
    );
  });

  it('does not parse a listing whose session was rejected', async () => {
    stages.parseCountyListings.mockResolvedValue(listings([1, 2]));
    stages.getListingDetailsHtml.mockImplementation(async (_client, { propertyId }) => {
      if (propertyId === 2) {
        throw new Error('Session rejected for propertyId 2: redirected to /');
      }

      return `listing-${propertyId}`;
    });

    const summary = await newJerseySheriffSaleCountyParser('Passaic');

    expect(summary.failedListings).toBe(1);
    expect(stages.parseListingSnapshot).toHaveBeenCalledTimes(1);
    expect(stages.parseListingSnapshot).toHaveBeenCalledWith('listing-1');
    expect(console.error).toHaveBeenCalledWith(
      'Failed to parse listing propertyId 2 in Passaic County',
      expect.objectContaining({ message: 'Session rejected for propertyId 2: redirected to /' }),
    );
  });

  it('saves a listing with a field coerced to null, and counts and logs the warning', async () => {
    stages.parseCountyListings.mockResolvedValue(listings([7]));
    stages.parseListingSnapshot.mockReturnValue({
      ...parsedPage(),
      listing: { ...parsedPage().listing, upsetAmount: 'TBD' },
    });

    const summary = await newJerseySheriffSaleCountyParser('Bergen');

    expect(summary).toMatchObject({ inserted: 1, fieldWarnings: 1 });
    expect(sync).toHaveBeenCalledWith(
      expect.objectContaining({ listing: expect.objectContaining({ upsetAmount: null }) }),
    );
    expect(console.warn).toHaveBeenCalledWith(
      'Field warning for listing propertyId 7 in Bergen County: upsetAmount "TBD" is not a dollar amount',
    );
  });

  it('syncs the valid status-history rows and warns about the one it skips', async () => {
    stages.parseCountyListings.mockResolvedValue(listings([1]));
    stages.parseListingSnapshot.mockReturnValue({
      ...parsedPage(),
      statusHistory: [
        { status: 'Scheduled', date: '3/2/2021' },
        { status: 'Adjourned', date: '4/30/3021' },
        { status: 'Sold', date: '5/4/2021' },
      ],
    });

    const summary = await newJerseySheriffSaleCountyParser('Hunterdon');

    expect(summary.fieldWarnings).toBe(1);
    expect(sync.mock.calls[0][0].statusHistory).toEqual([
      { status: 'Scheduled', date: '2021-03-02' },
      { status: 'Sold', date: '2021-05-04' },
    ]);
  });

  it('sums the field warnings of every listing in the county, without failing the run', async () => {
    stages.parseCountyListings.mockResolvedValue(listings(range(1, 10)));
    stages.parseListingSnapshot.mockImplementation((html) => {
      const page = parsedPage(`F-${html}`);

      return ['listing-2', 'listing-5', 'listing-9'].includes(html)
        ? { ...page, listing: { ...page.listing, saleDate: '2/30/2024' } }
        : page;
    });

    const summary = await newJerseySheriffSaleCountyParser('Camden');

    expect(summary).toMatchObject({ found: 10, parsed: 10, inserted: 10, failedWrites: 0, fieldWarnings: 3 });
    expect(console.warn).toHaveBeenCalledTimes(3);
  });

  describe('when the site regenerates the property IDs', () => {
    const redirected = (propertyId: number) =>
      new ListingRedirectedError(
        `Listing details for propertyId ${propertyId} redirected to /Home/Index?aspxerrorpath=/Sales/SaleDetails`,
      );

    /**
     * Plays the site: search n of the run serves `idsBySearch[n]` (the last list once they run out) for sheriff numbers
     * S-1, S-2, …, and right after each search the site regenerates the IDs, so only the next search's IDs load.
     */
    const regeneratingSite = (idsBySearch: number[][]) => {
      let searches = 0;
      const idsOf = (search: number) => idsBySearch[Math.min(search, idsBySearch.length - 1)];

      stages.getCountyListingsHtml.mockImplementation(async () => `county-html-${searches++}`);
      stages.parseCountyListings.mockImplementation(async (html) =>
        idsOf(Number(html.replace('county-html-', ''))).map((propertyId, index) => ({
          propertyId,
          sheriffId: `S-${index + 1}`,
        })),
      );
      stages.getListingDetailsHtml.mockImplementation(async (_client, { propertyId }) => {
        if (!idsOf(searches).includes(propertyId)) {
          throw redirected(propertyId);
        }

        return `listing-${propertyId}`;
      });
    };

    it('searches the county again and fetches each redirected listing under its new property ID', async () => {
      regeneratingSite([range(1, 20), range(101, 20)]);

      const summary = await newJerseySheriffSaleCountyParser('Camden');

      expect(summary).toMatchObject({ found: 20, parsed: 20, failedListings: 0 });
      expect(stages.getCountyListingsHtml.mock.calls.map(([, county, options]) => [county, options])).toEqual([
        ['Camden', undefined],
        ['Camden', { refresh: 1 }],
      ]);
      expect(sync.mock.calls.map(([{ listing }]) => listing.propertyId).sort((a, b) => a - b)).toEqual(range(101, 20));
      expect(console.warn).toHaveBeenCalledWith(
        'A Camden County listing redirected; searching the county again for its current property IDs',
      );
    });

    it('fails a listing whose property ID is the same after the refresh, without searching again for it', async () => {
      regeneratingSite([[1, 2]]);
      stages.getListingDetailsHtml.mockImplementation(async (_client, { propertyId }) => {
        if (propertyId === 2) {
          throw redirected(2);
        }

        return `listing-${propertyId}`;
      });

      const summary = await newJerseySheriffSaleCountyParser('Morris');

      expect(summary).toMatchObject({ parsed: 1, failedListings: 1 });
      expect(stages.getCountyListingsHtml).toHaveBeenCalledTimes(2);
      expect(stages.getListingDetailsHtml).toHaveBeenCalledTimes(2);
      expect(console.error).toHaveBeenCalledWith(
        'Failed to parse listing propertyId 2 in Morris County',
        expect.objectContaining({ name: 'ListingRedirectedError' }),
      );
    });

    it('fails a listing that the refreshed listings page no longer lists', async () => {
      regeneratingSite([
        [1, 2],
        [11, 12],
      ]);
      stages.parseCountyListings.mockImplementation(async (html) =>
        html === 'county-html-0'
          ? [
              { propertyId: 1, sheriffId: 'S-1' },
              { propertyId: 2, sheriffId: 'S-2' },
            ]
          : [{ propertyId: 11, sheriffId: 'S-1' }],
      );

      const summary = await newJerseySheriffSaleCountyParser('Passaic');

      expect(summary).toMatchObject({ parsed: 1, failedListings: 1 });
      expect(console.error).toHaveBeenCalledWith(
        'Failed to parse listing propertyId 2 in Passaic County',
        expect.objectContaining({ message: 'Listing S-2 is no longer on the Passaic County listings page' }),
      );
    });

    it(`searches again at most ${MAX_PROPERTY_ID_REFRESHES} times in one county run`, async () => {
      // Every search's IDs are replaced before any details request goes out. Each listing retries once, so it takes
      // many waves of listings to use up the refreshes.
      let searches = 0;
      stages.getCountyListingsHtml.mockImplementation(async () => `county-html-${searches++}`);
      stages.parseCountyListings.mockImplementation(async (html) => {
        const search = Number(html.replace('county-html-', ''));

        return range(1, 100).map((index) => ({ propertyId: search * 1000 + index, sheriffId: `S-${index}` }));
      });
      stages.getListingDetailsHtml.mockImplementation(async (_client, { propertyId }) => {
        throw redirected(propertyId);
      });

      await expect(newJerseySheriffSaleCountyParser('Middlesex')).rejects.toThrow(
        'All 100 listings in Middlesex County failed to parse.',
      );
      expect(stages.getCountyListingsHtml).toHaveBeenCalledTimes(1 + MAX_PROPERTY_ID_REFRESHES);
    });

    it('does not search again for a redirected listing without a sheriff number', async () => {
      stages.parseCountyListings.mockResolvedValue([
        { propertyId: 1, sheriffId: 'S-1' },
        { propertyId: 2, sheriffId: undefined },
      ]);
      stages.getListingDetailsHtml.mockImplementation(async (_client, { propertyId }) => {
        if (propertyId === 2) {
          throw redirected(2);
        }

        return `listing-${propertyId}`;
      });

      const summary = await newJerseySheriffSaleCountyParser('Union');

      expect(summary).toMatchObject({ parsed: 1, failedListings: 1 });
      expect(stages.getCountyListingsHtml).toHaveBeenCalledTimes(1);
    });

    it('fails the redirected listings with the redirect when the refreshing search fails', async () => {
      regeneratingSite([
        [1, 2],
        [11, 12],
      ]);
      const searchError = new Error('Request failed with status code 503');
      stages.getCountyListingsHtml.mockResolvedValueOnce('county-html-0').mockRejectedValueOnce(searchError);
      stages.getListingDetailsHtml.mockImplementation(async (_client, { propertyId }) => {
        throw redirected(propertyId);
      });

      await expect(newJerseySheriffSaleCountyParser('Essex')).rejects.toThrow(
        'All 2 listings in Essex County failed to parse.',
      );
      expect(console.error).toHaveBeenCalledWith('Failed to refresh the property IDs of Essex County', searchError);
      expect(console.error).toHaveBeenCalledWith(
        'Failed to parse listing propertyId 1 in Essex County',
        expect.objectContaining({ name: 'ListingRedirectedError' }),
      );
    });
  });
});
