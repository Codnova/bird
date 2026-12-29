import { randomBytes, randomUUID } from 'node:crypto';
import { CaptureTransport } from './capture-transport.js';
import { runtimeQueryIds } from './runtime-query-ids.js';
import { type OperationName, QUERY_IDS, TARGET_QUERY_ID_OPERATIONS } from './twitter-client-constants.js';
import type { CurrentUserResult, TwitterClientOptions } from './twitter-client-types.js';
import { normalizeQuoteDepth } from './twitter-client-utils.js';

const DECIMAL_SECONDS = /^\d+$/;
// Date.parse also accepts values such as "-3600" as a calendar year.
// All three HTTP date forms include a day name and time.
const HTTP_DATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*[ ,].*\b\d\d:\d\d:\d\d\b/i;

function responseRetryAt(headers: Headers, status: number): string | undefined {
  const now = Date.now();
  const retry = headers.get('retry-after');
  const reset = status === 429 ? headers.get('x-rate-limit-reset') : null;
  const times = [
    retry !== null && DECIMAL_SECONDS.test(retry) ? now + Number(retry) * 1000 : NaN,
    retry !== null && HTTP_DATE.test(retry) ? Date.parse(retry) : NaN,
    reset !== null && DECIMAL_SECONDS.test(reset) ? Number(reset) * 1000 : NaN,
  ].filter((value) => Number.isFinite(value) && value >= now && value <= 8.64e15);
  return times.length ? new Date(Math.max(...times)).toISOString() : undefined;
}

// biome-ignore lint/suspicious/noExplicitAny: TS mixin base constructor requirement.
export type Constructor<T = object> = new (...args: any[]) => T;
// biome-ignore lint/suspicious/noExplicitAny: TS mixin base constructor requirement.
export type AbstractConstructor<T = object> = abstract new (...args: any[]) => T;
export type Mixin<TBase extends AbstractConstructor<TwitterClientBase>, TAdded> = abstract new (
  ...args: ConstructorParameters<TBase>
) => TwitterClientBase & TAdded;

export abstract class TwitterClientBase {
  /** Transport attempts on this client, including lookups and retries. */
  upstreamRequests = 0;
  upstreamStatus?: number;
  upstreamRetryAt?: string;
  protected readonly captureTransport?: CaptureTransport;
  protected authToken: string;
  protected ct0: string;
  protected cookieHeader: string;
  protected userAgent: string;
  protected timeoutMs?: number;
  protected quoteDepth: number;
  protected clientUuid: string;
  protected clientDeviceId: string;
  protected clientUserId?: string;

  constructor(options: TwitterClientOptions) {
    if (!options.cookies.authToken || !options.cookies.ct0) {
      throw new Error('Both authToken and ct0 cookies are required');
    }
    this.authToken = options.cookies.authToken;
    this.ct0 = options.cookies.ct0;
    this.cookieHeader = options.cookies.cookieHeader || `auth_token=${this.authToken}; ct0=${this.ct0}`;
    this.userAgent =
      options.userAgent ||
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    this.timeoutMs = options.timeoutMs;
    if (options.captureMode) {
      this.captureTransport = new CaptureTransport(options.timeoutMs);
    }
    this.quoteDepth = normalizeQuoteDepth(options.quoteDepth);
    this.clientUuid = randomUUID();
    this.clientDeviceId = randomUUID();
  }

  protected abstract getCurrentUser(): Promise<CurrentUserResult>;

  protected async sleep(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  protected async getQueryId(operationName: OperationName): Promise<string> {
    const cached = await runtimeQueryIds.getQueryId(operationName);
    return cached ?? QUERY_IDS[operationName];
  }

  protected async refreshQueryIds(): Promise<void> {
    if (process.env.NODE_ENV === 'test') {
      return;
    }
    try {
      await runtimeQueryIds.refresh(TARGET_QUERY_ID_OPERATIONS, {
        force: true,
        onRequest: () => this.upstreamRequests++,
      });
    } catch {
      // ignore refresh failures; callers will fall back to baked-in IDs
    }
  }

  protected async withRefreshedQueryIdsOn404<T extends { success: boolean; had404?: boolean }>(
    attempt: () => Promise<T>,
  ): Promise<{ result: T; refreshed: boolean }> {
    const firstAttempt = await attempt();
    if (firstAttempt.success || !firstAttempt.had404) {
      return { result: firstAttempt, refreshed: false };
    }
    await this.refreshQueryIds();
    const secondAttempt = await attempt();
    return { result: secondAttempt, refreshed: true };
  }

  protected async readQueryIds(operation: OperationName, alternatives: string[]) {
    if (this.captureTransport) {
      return this.captureTransport.candidates(operation, alternatives);
    }
    const primary = await this.getQueryId(operation);
    return [...new Set([primary, ...alternatives])];
  }

  protected async refreshReadQueryIds(operation: OperationName) {
    if (this.captureTransport) {
      const status = this.upstreamStatus;
      const retryAt = this.upstreamRetryAt;
      const failure = await this.captureTransport.repair(operation, (url, init) => this.fetchWithTimeout(url, init));
      // A successful asset download cannot turn a failed API read into HTTP 200.
      if (failure?.errorCode === 'upstream' && this.upstreamStatus === 200 && !this.upstreamRetryAt) {
        this.upstreamStatus = status;
        this.upstreamRetryAt = retryAt;
      }
      return failure;
    }
    await this.refreshQueryIds();
    return undefined;
  }

  protected async getTweetDetailQueryIds(): Promise<string[]> {
    return this.readQueryIds('TweetDetail', ['97JF30KziU00483E_8elBA', 'aFvUsJm2c-oDkJV75blV6g']);
  }

  protected async getSearchTimelineQueryIds(): Promise<string[]> {
    return this.readQueryIds('SearchTimeline', [
      'M1jEez78PEfVfbQLvlWMvQ',
      '5h0kNbk3ii97rmfY6CdgAA',
      'Tp1sewRU1AsZpBWhqCZicQ',
    ]);
  }

  protected async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    if (this.captureTransport) {
      return this.captureTransport.fetch(
        url,
        init,
        () => {
          this.upstreamRequests++;
          this.upstreamStatus = undefined;
          this.upstreamRetryAt = undefined;
        },
        (response) => this.observeResponse(response),
      );
    }
    this.upstreamRequests++;
    this.upstreamStatus = undefined;
    this.upstreamRetryAt = undefined;
    if (!this.timeoutMs || this.timeoutMs <= 0) {
      return this.observeResponse(await fetch(url, init));
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return this.observeResponse(await fetch(url, { ...init, signal: controller.signal }));
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private observeResponse(response: Response): Response {
    this.upstreamStatus = response.status;
    if (response.headers) {
      this.upstreamRetryAt = responseRetryAt(response.headers, response.status);
      if (this.upstreamRetryAt && Date.parse(this.upstreamRetryAt) > Date.now()) {
        this.captureTransport?.stop();
      }
    }
    return response;
  }

  protected getHeaders(): Record<string, string> {
    return this.getJsonHeaders();
  }

  protected createTransactionId(): string {
    return randomBytes(16).toString('hex');
  }

  protected getBaseHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      accept: '*/*',
      'accept-language': 'en-US,en;q=0.9',
      authorization:
        'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA',
      'x-csrf-token': this.ct0,
      'x-twitter-auth-type': 'OAuth2Session',
      'x-twitter-active-user': 'yes',
      'x-twitter-client-language': 'en',
      'x-client-uuid': this.clientUuid,
      'x-twitter-client-deviceid': this.clientDeviceId,
      'x-client-transaction-id': this.createTransactionId(),
      cookie: this.cookieHeader,
      'user-agent': this.userAgent,
      origin: 'https://x.com',
      referer: 'https://x.com/',
    };

    if (this.clientUserId) {
      headers['x-twitter-client-user-id'] = this.clientUserId;
    }

    return headers;
  }

  protected getJsonHeaders(): Record<string, string> {
    return {
      ...this.getBaseHeaders(),
      'content-type': 'application/json',
    };
  }

  protected getUploadHeaders(): Record<string, string> {
    // Note: do not set content-type; URLSearchParams/FormData need to set it (incl boundary) themselves.
    return this.getBaseHeaders();
  }

  protected async ensureClientUserId(): Promise<void> {
    if (process.env.NODE_ENV === 'test') {
      return;
    }
    if (this.clientUserId) {
      return;
    }
    const result = await this.getCurrentUser();
    if (result.success && result.user?.id) {
      this.clientUserId = result.user.id;
    }
  }
}
