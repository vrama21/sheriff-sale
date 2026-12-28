import { NJCounty } from '../../../shared/nj';
import { NJSheriffSaleCountyIdMap } from './njSheriffSaleCountyIdMap';
import { countySlug } from './countySlug';
import { saveHtmlToS3 } from './saveHtmlToS3';
import { NewJerseySheriffSaleHttpClient } from './newJerseySheriffSaleHttpClient';

export type GetCountyListingsHtmlOptions = {
  /**
   * Counts the run's searches of this county after the first, which refresh its property IDs. A refreshed page is
   * archived under its own key (`camden-county-refresh-1.html`) so the first page of the day is kept.
   */
  refresh?: number;
};

/**
 * Searches the county's listings, which also points the client's session at this county.
 * Returns and archives the HTML as served.
 */
export const getCountyListingsHtml = async (
  client: NewJerseySheriffSaleHttpClient,
  county: NJCounty,
  { refresh }: GetCountyListingsHtmlOptions = {},
): Promise<string> => {
  const countyId = NJSheriffSaleCountyIdMap[county];

  console.log(`Getting html for ${county} county...`);
  const response = await client.get<string>('Sales/SalesSearch', {
    params: {
      countyId,
    },
  });
  console.log(`Got html for ${county} county`);

  if (typeof response.data !== 'string' || !response.data) {
    throw new Error(`Empty county listings response for ${county} County (status ${response.status})`);
  }

  const html = response.data;
  const keySuffix = refresh
    ? `${countySlug(county)}-county-refresh-${refresh}.html`
    : `${countySlug(county)}-county.html`;

  try {
    await saveHtmlToS3({ html, keyPrefix: 'county-html-files', keySuffix });
  } catch (error) {
    console.error(`Failed to save html for ${county} County to S3`, error);
  }

  return html;
};
