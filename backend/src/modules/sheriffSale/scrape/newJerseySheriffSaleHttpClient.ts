import { HttpClient } from '../../../shared/http';

/** How many times one county run renews its session before it lets rejected listings fail. */
export const MAX_SESSION_RENEWALS = 5;

/** The site redirected a details request away, which it does when the request's session isn't usable. */
export class SessionRejectedError extends Error {
  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SessionRejectedError';
  }
}

/**
 * A salesweb.civilview.com client with its own ASP.NET session.
 *
 * The site scopes a session to the county it last searched, so each county run creates its own client:
 * the county search sets the session cookie, and the client sends it on that county's details requests.
 */
export class NewJerseySheriffSaleHttpClient extends HttpClient {
  public aspSessionId: string | undefined;

  /** Counts completed renewals, so a request rejected on a session that's since been replaced just retries. */
  public sessionGeneration = 0;

  private renewalAttempts = 0;

  private renewal: Promise<boolean> | undefined;

  public constructor() {
    super({
      baseURL: 'https://salesweb.civilview.com',
      // A hung socket would otherwise hold a listing limiter slot until the Lambda times out.
      timeout: 30_000,
      withCredentials: true,
    });

    this.axiosInstance.interceptors.request.use(
      (req) => {
        if (this.aspSessionId) {
          req.headers['Cookie'] = `ASP.NET_SessionId=${this.aspSessionId}`;
        }

        return req;
      },
      (error) => {
        throw error;
      },
    );

    this.axiosInstance.interceptors.response.use(
      (res) => {
        const cookies: string[] | undefined = res.headers['set-cookie'];
        const aspSessionIdCookie = cookies?.find((cookie) => cookie.trim().startsWith('ASP.NET_SessionId='));
        const aspSessionId = aspSessionIdCookie?.split(';')[0].split('=')[1];

        if (aspSessionId) {
          this.aspSessionId = aspSessionId;
        }

        return res;
      },
      (error) => {
        throw error;
      },
    );
  }

  /** Resolves once any renewal in progress has finished, so a new request goes out on the renewed session. */
  public async settled(): Promise<void> {
    await this.renewal;
  }

  /**
   * Replaces a session the site rejected: drops the cookie and runs `startSession`, which should set a new one.
   * Requests rejected on the same session share one renewal, and a request rejected on a session that's since been
   * replaced resolves true without renewing again. Resolves false, without renewing, when `startSession` fails or
   * once the client has tried `MAX_SESSION_RENEWALS` renewals.
   */
  public renewSession(staleGeneration: number, startSession: () => Promise<unknown>): Promise<boolean> {
    if (staleGeneration < this.sessionGeneration) {
      return Promise.resolve(true);
    }

    if (this.renewal) {
      return this.renewal;
    }

    if (this.renewalAttempts >= MAX_SESSION_RENEWALS) {
      return Promise.resolve(false);
    }

    this.renewalAttempts++;
    this.renewal = (async () => {
      this.aspSessionId = undefined;

      try {
        await startSession();
      } catch (error) {
        console.error('Failed to renew the session', error);

        return false;
      }

      this.sessionGeneration++;

      return true;
    })().finally(() => {
      this.renewal = undefined;
    });

    return this.renewal;
  }
}
