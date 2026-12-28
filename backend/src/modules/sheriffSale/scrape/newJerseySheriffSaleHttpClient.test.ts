import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { getCountyListingsHtml } from './getCountyListingsHtml';
import { getListingDetailsHtml } from './getListingDetailsHtml';
import { MAX_SESSION_RENEWALS, NewJerseySheriffSaleHttpClient } from './newJerseySheriffSaleHttpClient';
import { saveHtmlToS3 } from './saveHtmlToS3';
import { StubRequest, StubResponse, stubClientAdapter } from '../__fixtures__/stubClientAdapter';

vi.mock('./saveHtmlToS3', () => ({ saveHtmlToS3: vi.fn() }));

const mockedSaveHtmlToS3 = vi.mocked(saveHtmlToS3);

/** Plays the site: a county search sets that county's session cookie, and details pages need a session. */
const civilview =
  (sessionIdsByCountyId: Record<string, string>) =>
  ({ url, params, cookie }: StubRequest): StubResponse => {
    if (url === 'Sales/SalesSearch') {
      const sessionId = sessionIdsByCountyId[params?.countyId as string];

      return {
        status: 200,
        data: '<table></table>',
        headers: { 'set-cookie': [`ASP.NET_SessionId=${sessionId}; path=/; HttpOnly; SameSite=Lax`] },
      };
    }

    if (!cookie) {
      return { status: 302, data: '<html>home</html>', headers: { location: '/' } };
    }

    return { status: 200, data: '<div class="sale-detail-item"></div>' };
  };

/**
 * Plays the site as it behaves since November 2026: each search starts a new session, and the site sends a details
 * request on an expired session to its error page.
 */
const expiringCivilview = () => {
  const expired = new Set<string>();
  let expireAll = false;
  const site = {
    searches: 0,
    expire: (sessionId: string) => expired.add(sessionId),
    expireEverySession: () => {
      expireAll = true;
    },
    respond: ({ url, cookie }: StubRequest): StubResponse => {
      if (url === 'Sales/SalesSearch') {
        site.searches++;

        return {
          status: 200,
          data: '<table></table>',
          headers: { 'set-cookie': [`ASP.NET_SessionId=session-${site.searches}; path=/; HttpOnly; SameSite=Lax`] },
        };
      }

      const sessionId = cookie?.replace('ASP.NET_SessionId=', '');

      if (!sessionId || expireAll || expired.has(sessionId)) {
        return {
          status: 302,
          data: '<html>error</html>',
          headers: { location: '/Home/Index?aspxerrorpath=/Sales/SaleDetails' },
        };
      }

      return { status: 200, data: '<div class="sale-detail-item"></div>' };
    },
  };

  return site;
};

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  mockedSaveHtmlToS3.mockReset();
  mockedSaveHtmlToS3.mockResolvedValue(undefined);
});

describe('NewJerseySheriffSaleHttpClient', () => {
  it('sends the session from its county search on every details request', async () => {
    const client = new NewJerseySheriffSaleHttpClient();
    const requests = stubClientAdapter(client, civilview({ '17': 'passaic-session' }));

    await getCountyListingsHtml(client, 'Passaic');
    await getListingDetailsHtml(client, { county: 'Passaic', propertyId: 1 });
    await getListingDetailsHtml(client, { county: 'Passaic', propertyId: 2 });

    expect(requests.map(({ url, params, cookie }) => ({ url, params, cookie }))).toEqual([
      { url: 'Sales/SalesSearch', params: { countyId: '17' }, cookie: undefined },
      { url: '/Sales/SaleDetails', params: { PropertyId: '1' }, cookie: 'ASP.NET_SessionId=passaic-session' },
      { url: '/Sales/SaleDetails', params: { PropertyId: '2' }, cookie: 'ASP.NET_SessionId=passaic-session' },
    ]);
  });

  it('keeps a separate session per client when counties run in parallel', async () => {
    const respond = civilview({ '17': 'passaic-session', '19': 'gloucester-session' });
    const passaicClient = new NewJerseySheriffSaleHttpClient();
    const gloucesterClient = new NewJerseySheriffSaleHttpClient();
    const passaicRequests = stubClientAdapter(passaicClient, respond);
    const gloucesterRequests = stubClientAdapter(gloucesterClient, respond);

    await Promise.all([
      getCountyListingsHtml(passaicClient, 'Passaic'),
      getCountyListingsHtml(gloucesterClient, 'Gloucester'),
    ]);
    await Promise.all([
      getListingDetailsHtml(passaicClient, { county: 'Passaic', propertyId: 1 }),
      getListingDetailsHtml(gloucesterClient, { county: 'Gloucester', propertyId: 101 }),
      getListingDetailsHtml(passaicClient, { county: 'Passaic', propertyId: 2 }),
    ]);

    expect(passaicClient.aspSessionId).toBe('passaic-session');
    expect(gloucesterClient.aspSessionId).toBe('gloucester-session');
    expect(passaicRequests.slice(1).map(({ cookie }) => cookie)).toEqual([
      'ASP.NET_SessionId=passaic-session',
      'ASP.NET_SessionId=passaic-session',
    ]);
    expect(gloucesterRequests.slice(1).map(({ cookie }) => cookie)).toEqual(['ASP.NET_SessionId=gloucester-session']);
  });

  it('renews a session it has none of with a county search, instead of following the redirect', async () => {
    const client = new NewJerseySheriffSaleHttpClient();
    const requests = stubClientAdapter(client, civilview({ '17': 'passaic-session' }));

    await expect(getListingDetailsHtml(client, { county: 'Passaic', propertyId: 7 })).resolves.toBe(
      '<div class="sale-detail-item"></div>',
    );
    expect(requests.map(({ url, cookie, maxRedirects }) => ({ url, cookie, maxRedirects }))).toEqual([
      { url: '/Sales/SaleDetails', cookie: undefined, maxRedirects: 0 },
      { url: 'Sales/SalesSearch', cookie: undefined, maxRedirects: undefined },
      { url: '/Sales/SaleDetails', cookie: 'ASP.NET_SessionId=passaic-session', maxRedirects: 0 },
    ]);
    expect(mockedSaveHtmlToS3).toHaveBeenCalledTimes(1);
  });

  it('renews an expired session once for every request rejected on it, and retries each request', async () => {
    const site = expiringCivilview();
    const client = new NewJerseySheriffSaleHttpClient();
    const requests = stubClientAdapter(client, site.respond);

    await getCountyListingsHtml(client, 'Passaic');
    site.expire('session-1');

    const pages = await Promise.all(
      [1, 2, 3].map((propertyId) => getListingDetailsHtml(client, { county: 'Passaic', propertyId })),
    );

    expect(pages).toEqual(Array(3).fill('<div class="sale-detail-item"></div>'));
    expect(requests.filter(({ url }) => url === 'Sales/SalesSearch')).toHaveLength(2);
    expect(requests.slice(-3).map(({ cookie }) => cookie)).toEqual(Array(3).fill('ASP.NET_SessionId=session-2'));
    expect(client.aspSessionId).toBe('session-2');
  });

  it('retries without searching again when the session was renewed after the request went out', async () => {
    const site = expiringCivilview();
    const client = new NewJerseySheriffSaleHttpClient();
    const requests = stubClientAdapter(client, site.respond);

    await getCountyListingsHtml(client, 'Passaic');
    site.expire('session-1');
    await getListingDetailsHtml(client, { county: 'Passaic', propertyId: 1 });

    // Rejected on session-1 after the first request already renewed it.
    await expect(client.renewSession(0, () => Promise.reject(new Error('searched again')))).resolves.toBe(true);
    expect(requests.filter(({ url }) => url === 'Sales/SalesSearch')).toHaveLength(2);
  });

  it('fails the listing with the session error when the renewed session is rejected too', async () => {
    const site = expiringCivilview();
    const client = new NewJerseySheriffSaleHttpClient();
    const requests = stubClientAdapter(client, site.respond);
    site.expireEverySession();

    await getCountyListingsHtml(client, 'Passaic');

    await expect(getListingDetailsHtml(client, { county: 'Passaic', propertyId: 7 })).rejects.toThrow(
      'Session rejected for propertyId 7: redirected to /Home/Index?aspxerrorpath=/Sales/SaleDetails',
    );
    expect(requests.map(({ url }) => url)).toEqual([
      'Sales/SalesSearch',
      '/Sales/SaleDetails',
      'Sales/SalesSearch',
      '/Sales/SaleDetails',
    ]);
  });

  it(`stops renewing after ${MAX_SESSION_RENEWALS} renewals and lets rejected listings fail`, async () => {
    const site = expiringCivilview();
    const client = new NewJerseySheriffSaleHttpClient();
    const requests = stubClientAdapter(client, site.respond);
    site.expireEverySession();

    await getCountyListingsHtml(client, 'Passaic');

    for (let propertyId = 1; propertyId <= MAX_SESSION_RENEWALS + 3; propertyId++) {
      await expect(getListingDetailsHtml(client, { county: 'Passaic', propertyId })).rejects.toThrow(
        'Session rejected',
      );
    }

    expect(requests.filter(({ url }) => url === 'Sales/SalesSearch')).toHaveLength(1 + MAX_SESSION_RENEWALS);
  });

  it('fails the listing with the session error when the renewing search fails', async () => {
    const site = expiringCivilview();
    const client = new NewJerseySheriffSaleHttpClient();
    stubClientAdapter(client, (request) =>
      request.url === 'Sales/SalesSearch' && client.aspSessionId === undefined && site.searches > 0
        ? { status: 503, data: 'Service Unavailable' }
        : site.respond(request),
    );

    await getCountyListingsHtml(client, 'Passaic');
    site.expire('session-1');

    await expect(getListingDetailsHtml(client, { county: 'Passaic', propertyId: 7 })).rejects.toThrow(
      'Session rejected for propertyId 7',
    );
    expect(console.error).toHaveBeenCalledWith('Failed to renew the session', expect.any(Error));
  });

  it('archives a county page under a slug of the county name', async () => {
    const client = new NewJerseySheriffSaleHttpClient();
    stubClientAdapter(client, () => ({ status: 200, data: '<table>&amp;</table>' }));

    await expect(getCountyListingsHtml(client, 'Cape May')).resolves.toBe('<table>&amp;</table>');
    expect(mockedSaveHtmlToS3).toHaveBeenCalledWith({
      html: '<table>&amp;</table>',
      keyPrefix: 'county-html-files',
      keySuffix: 'cape-may-county.html',
    });
  });
});
