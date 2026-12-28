import { isAxiosError } from 'axios';
import { NJCounty } from '../../../shared/nj';
import { searchCounty } from './getCountyListingsHtml';
import { saveHtmlToS3 } from './saveHtmlToS3';
import { NewJerseySheriffSaleHttpClient, SessionRejectedError } from './newJerseySheriffSaleHttpClient';

export type GetListingDetailsHtmlArgs = {
  county: NJCounty;
  propertyId: number;
};

const requestListingDetailsHtml = async (client: NewJerseySheriffSaleHttpClient, propertyId: number) => {
  console.log(`Getting html for propertyId ${propertyId}...`);

  try {
    return await client.get<string>('/Sales/SaleDetails', {
      params: {
        PropertyId: propertyId.toString(),
      },
      maxRedirects: 0,
    });
  } catch (error) {
    const errorResponse = isAxiosError(error) ? error.response : undefined;

    if (errorResponse && errorResponse.status >= 300 && errorResponse.status < 400) {
      const location = errorResponse.headers['location'] ?? '(no location)';

      throw new SessionRejectedError(`Session rejected for propertyId ${propertyId}: redirected to ${location}`, {
        cause: error,
      });
    }

    throw error;
  }
};

/**
 * Fetches a listing's details page with the client's session, which must belong to the listing's county.
 * Returns and archives the HTML as served.
 *
 * The site expires a session a minute or two after the county search, and a county whose listings wait long in the
 * shared limiter outlives it. A rejected request renews the session by searching the county again, then retries once.
 */
export const getListingDetailsHtml = async (
  client: NewJerseySheriffSaleHttpClient,
  { county, propertyId }: GetListingDetailsHtmlArgs,
): Promise<string> => {
  await client.settled();
  const generation = client.sessionGeneration;

  let response;
  try {
    // The site redirects to its home or error page when the session isn't on this listing's county, or has expired.
    response = await requestListingDetailsHtml(client, propertyId);
  } catch (error) {
    if (!(error instanceof SessionRejectedError)) {
      throw error;
    }

    const renewed = await client.renewSession(generation, async () => {
      console.warn(`Session rejected for ${county} County; renewing it with a new county search`);
      await searchCounty(client, county);
    });

    if (!renewed) {
      throw error;
    }

    response = await requestListingDetailsHtml(client, propertyId);
  }

  if (typeof response.data !== 'string' || !response.data) {
    throw new Error(`Empty listing details response for propertyId ${propertyId} (status ${response.status})`);
  }

  const html = response.data;

  // Archived before parsing so unparseable HTML is still kept; the archive is best-effort.
  try {
    await saveHtmlToS3({ html, keyPrefix: 'listing-html-files', keySuffix: `property-id-${propertyId}.html` });
  } catch (error) {
    console.error(`Failed to save html for propertyId ${propertyId} to S3`, error);
  }

  return html;
};
