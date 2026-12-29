import { describe, expect, it } from 'vite-plus/test';
import { parseCountyListings } from './parseCountyListings';
import { readFixture } from '../__fixtures__/stubClientAdapter';

describe('parseCountyListings', () => {
  it("reads each listing's property ID, sheriff number and address from the county listings page", async () => {
    await expect(parseCountyListings(readFixture('countyListingsPassaic.html'))).resolves.toEqual([
      { propertyId: 2195502430, sheriffId: 'F-23001318', address: '8 Floyd Drive Totowa NJ 07512' },
      { propertyId: 2195503103, sheriffId: 'F-26000584', address: '25 Caroline Avenue Clifton NJ 07011' },
      { propertyId: 2195503233, sheriffId: 'F-26000788', address: '38 MACOPIN Terrace West Milford NJ 07480' },
    ]);
  });

  it('leaves a blank sheriff number or address undefined, and skips a row without a details link', async () => {
    const html = `
      <table><tr><td><h1>County, NJ - Foreclosure Sales Listing</h1></td></tr></table>
      <table>
        <tr><th></th><th>Sheriff #</th><th>Address</th></tr>
        <tr><td></td><td>No sales found</td></tr>
        <tr><td><a href="/Sales/SaleDetails?PropertyId=101">View Details</a></td><td> </td><td> </td></tr>
      </table>`;

    await expect(parseCountyListings(html)).resolves.toEqual([
      { propertyId: 101, sheriffId: undefined, address: undefined },
    ]);
  });

  it('reads the address of each property that shares a sheriff number', async () => {
    const listings = await parseCountyListings(readFixture('countyListingsSalemSharedSheriffNumber.html'));

    expect(listings).toHaveLength(26);
    expect(listings.filter(({ sheriffId }) => sheriffId === 'F-26000318')).toEqual([
      { propertyId: 2321232446, sheriffId: 'F-26000318', address: '247 Buck Road Pittsgrove NJ 08318' },
      { propertyId: 2321232447, sheriffId: 'F-26000318', address: '288 Route 40 Upper Pittsgrove NJ 08318' },
      { propertyId: 2321232448, sheriffId: 'F-26000318', address: '290 Route 40 Upper Pittsgrove NJ 08318' },
    ]);
  });

  it('finds the address by its column header on a page that lists it before the plaintiff', async () => {
    const listings = await parseCountyListings(readFixture('countyListingsHudsonAddressColumn.html'));

    expect(listings).toHaveLength(66);
    expect(listings[0]).toEqual({
      propertyId: 2321242054,
      sheriffId: '20050620',
      address: '75 HARMON STREET JERSEY CITY NJ 07304',
    });
  });

  it('rejects a page with no listings table', async () => {
    await expect(parseCountyListings('<html><body>Maintenance</body></html>')).rejects.toThrow(
      'County listings layout not recognised: no listings table',
    );
  });
});
