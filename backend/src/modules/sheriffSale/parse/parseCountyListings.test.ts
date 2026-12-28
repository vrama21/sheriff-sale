import { describe, expect, it } from 'vite-plus/test';
import { parseCountyListings } from './parseCountyListings';
import { readFixture } from '../__fixtures__/stubClientAdapter';

describe('parseCountyListings', () => {
  it("reads each listing's property ID and sheriff number from the county listings page", async () => {
    await expect(parseCountyListings(readFixture('countyListingsPassaic.html'))).resolves.toEqual([
      { propertyId: 2195502430, sheriffId: 'F-23001318' },
      { propertyId: 2195503103, sheriffId: 'F-26000584' },
      { propertyId: 2195503233, sheriffId: 'F-26000788' },
    ]);
  });

  it('leaves the sheriff number undefined when its cell is blank, and skips a row without a details link', async () => {
    const html = `
      <table><tr><td><h1>County, NJ - Foreclosure Sales Listing</h1></td></tr></table>
      <table>
        <tr><th></th><th>Sheriff #</th></tr>
        <tr><td></td><td>No sales found</td></tr>
        <tr><td><a href="/Sales/SaleDetails?PropertyId=101">View Details</a></td><td> </td></tr>
      </table>`;

    await expect(parseCountyListings(html)).resolves.toEqual([{ propertyId: 101, sheriffId: undefined }]);
  });

  it('rejects a page with no listings table', async () => {
    await expect(parseCountyListings('<html><body>Maintenance</body></html>')).rejects.toThrow(
      'County listings layout not recognised: no listings table',
    );
  });
});
