import {
  type CaptureOptions,
  captureReadFailure,
  captureTimelinePage,
  classifyReadError,
  readHttpFailure,
  requiredReadFailure,
} from './capture-page.js';
import type { AbstractConstructor, Mixin, TwitterClientBase } from './twitter-client-base.js';
import { TWITTER_API_BASE } from './twitter-client-constants.js';
import { buildUserTweetsFeatures } from './twitter-client-features.js';
import type { GraphqlTweetResult, SearchResult, TweetData } from './twitter-client-types.js';
import { extractCursorFromInstructions, parseTweetsFromInstructions } from './twitter-client-utils.js';

const USER_ID = /^[1-9][0-9]{0,29}$/;

/** Options for user tweets fetch methods */
export interface UserTweetsFetchOptions extends CaptureOptions {
  /** Include raw GraphQL response in `_raw` field */
  includeRaw?: boolean;
  /** Probe a single replies-inclusive page with a capture-mode client. */
  includeReplies?: boolean;
}

/** Options for paginated user tweets fetch */
export interface UserTweetsPaginationOptions extends UserTweetsFetchOptions {
  /** Maximum number of pages to fetch (default: 1) */
  maxPages?: number;
  /** Starting cursor for pagination (resume from previous fetch) */
  cursor?: string;
  /** Delay in milliseconds between page fetches (default: 1000) */
  pageDelayMs?: number;
}

export interface TwitterClientUserTweetsMethods {
  getUserTweets(userId: string, count?: number, options?: UserTweetsFetchOptions): Promise<SearchResult>;
  getUserTweetsPaged(userId: string, limit: number, options?: UserTweetsPaginationOptions): Promise<SearchResult>;
}

export function withUserTweets<TBase extends AbstractConstructor<TwitterClientBase>>(
  Base: TBase,
): Mixin<TBase, TwitterClientUserTweetsMethods> {
  abstract class TwitterClientUserTweets extends Base {
    // biome-ignore lint/complexity/noUselessConstructor lint/suspicious/noExplicitAny: TS mixin constructor requirement.
    constructor(...args: any[]) {
      super(...args);
    }

    /**
     * Get tweets from a user's profile timeline (single page).
     */
    async getUserTweets(userId: string, count = 20, options: UserTweetsFetchOptions = {}): Promise<SearchResult> {
      return this.getUserTweetsPaged(userId, count, options);
    }

    /**
     * Get tweets from a user's profile timeline with pagination support.
     */
    async getUserTweetsPaged(
      userId: string,
      limit: number,
      options: UserTweetsPaginationOptions = {},
    ): Promise<SearchResult> {
      if (!Number.isFinite(limit) || limit <= 0) {
        return { success: false, error: `Invalid limit: ${limit}` };
      }

      const { includeRaw = false, maxPages, pageDelayMs = 1000, includeReplies = false } = options;
      if (includeReplies && (!options.capturePage || !this.captureTransport || !USER_ID.test(userId))) {
        return { success: false, error: 'Replies comparison requires capture mode and a numeric user ID' };
      }
      const operation = includeReplies ? 'UserTweetsAndReplies' : 'UserTweets';
      const features = buildUserTweetsFeatures();
      const pageSize = 20;
      const seen = new Set<string>();
      const tweets: TweetData[] = [];
      let cursor: string | undefined = options.cursor;
      let nextCursor: string | undefined;
      let pagesFetched = 0;
      const hardMaxPages = 10;
      const computedMaxPages = Math.max(1, Math.ceil(limit / pageSize));
      const effectiveMaxPages = Math.min(hardMaxPages, maxPages ?? computedMaxPages);

      const fetchPage = async (pageCount: number, pageCursor?: string) => {
        let lastError: string | undefined;
        let had404 = false;
        // A comparison consumes exactly one request, even when the cached ID has expired.
        const queryIds = includeReplies
          ? (await this.readQueryIds(operation, [])).slice(0, 1)
          : await this.readQueryIds(operation, ['Wms1GvIiHXAPBaCr9KblaA']);

        const variables = {
          userId,
          count: pageCount,
          includePromotedContent: false, // Filter out ads
          withQuickPromoteEligibilityTweetFields: true,
          withVoice: true,
          ...(includeReplies ? { withCommunity: true, sortByMostLiked: false } : {}),
          ...(pageCursor ? { cursor: pageCursor } : {}),
        };

        const fieldToggles = {
          withArticlePlainText: false,
        };

        const params = new URLSearchParams({
          variables: JSON.stringify(variables),
          features: JSON.stringify(features),
          fieldToggles: JSON.stringify(fieldToggles),
        });

        for (const queryId of queryIds) {
          const url = `${TWITTER_API_BASE}/${queryId}/${operation}?${params.toString()}`;

          try {
            const response = await this.fetchWithTimeout(url, {
              method: 'GET',
              headers: this.getHeaders(),
            });

            if (options.capturePage && !response.ok) {
              const failure = await readHttpFailure(response);
              if (!failure.had404) {
                return failure;
              }
              had404 = true;
              lastError = `HTTP ${response.status}`;
              continue;
            }

            if (response.status === 404) {
              had404 = true;
              lastError = `HTTP ${response.status}`;
              continue;
            }

            if ([401, 403, 429].includes(response.status)) {
              const error = `HTTP ${response.status}`;
              return {
                success: false as const,
                error,
                errorCode: classifyReadError(error, response.status),
                had404: false,
              };
            }

            if (!response.ok) {
              const text = await response.text();
              return {
                success: false as const,
                error: `HTTP ${response.status}: ${text.slice(0, 200)}`,
                had404: false,
              };
            }

            const data = (await response.json()) as {
              data?: {
                user?: {
                  result?: {
                    rest_id?: string;
                    __typename?: string;
                    timeline?: {
                      timeline?: {
                        instructions?: Array<{
                          type?: string;
                          entries?: Array<{
                            content?: {
                              itemContent?: {
                                tweet_results?: {
                                  result?: GraphqlTweetResult;
                                };
                              };
                              item?: {
                                itemContent?: {
                                  tweet_results?: {
                                    result?: GraphqlTweetResult;
                                  };
                                };
                              };
                              items?: Array<{
                                item?: {
                                  itemContent?: {
                                    tweet_results?: {
                                      result?: GraphqlTweetResult;
                                    };
                                  };
                                };
                                itemContent?: {
                                  tweet_results?: {
                                    result?: GraphqlTweetResult;
                                  };
                                };
                                content?: {
                                  itemContent?: {
                                    tweet_results?: {
                                      result?: GraphqlTweetResult;
                                    };
                                  };
                                };
                              }>;
                              cursorType?: string;
                              value?: string;
                            };
                          }>;
                        }>;
                      };
                    };
                  };
                };
              };
              errors?: Array<{ message: string }>;
            };

            if (options.capturePage) {
              const failure = requiredReadFailure(data.errors);
              if (failure?.had404 && this.captureTransport) {
                had404 = true;
                lastError = failure.error;
                continue;
              }
              if (failure) {
                return failure;
              } else {
                if (data.data?.user?.result?.__typename === 'UserUnavailable') {
                  return {
                    success: false as const,
                    error: 'User unavailable',
                    errorCode: 'unavailable' as const,
                    had404: false,
                  };
                }
                const observedId = data.data?.user?.result?.rest_id;
                if (observedId !== undefined && observedId !== userId) {
                  return {
                    success: false as const,
                    error: 'Timeline account mismatch',
                    errorCode: 'upstream' as const,
                    had404: false,
                  };
                }
                const captureResult = captureTimelinePage(
                  data.data?.user?.result?.timeline?.timeline?.instructions,
                  pageCursor,
                  { quoteDepth: this.quoteDepth, includeRaw },
                  'account',
                  data.errors,
                  data,
                );
                if (captureResult.success) {
                  await this.captureTransport?.remember(operation, queryId);
                }
                return {
                  success: true as const,
                  tweets: captureResult.tweets ?? [],
                  cursor: captureResult.nextCursor,
                  had404,
                  captureResult,
                };
              }
            }

            if (data.errors && data.errors.length > 0) {
              // Check for common errors
              const errorMsg = data.errors.map((e) => e.message).join(', ');
              if (errorMsg.includes('User has been suspended') || errorMsg.includes('User not found')) {
                return { success: false as const, error: errorMsg, had404 };
              }
              // Some errors are non-fatal if we got data
              if (!data.data?.user?.result?.timeline?.timeline?.instructions) {
                return { success: false as const, error: errorMsg, had404 };
              }
            }

            const instructions = data.data?.user?.result?.timeline?.timeline?.instructions;
            const pageTweets = parseTweetsFromInstructions(instructions, { quoteDepth: this.quoteDepth, includeRaw });
            const pageCursorValue = extractCursorFromInstructions(instructions);

            return { success: true as const, tweets: pageTweets, cursor: pageCursorValue, had404 };
          } catch (error) {
            lastError = error instanceof Error ? error.message : String(error);
            if (options.capturePage) {
              return { success: false as const, error: lastError, had404: false };
            }
          }
        }

        return { success: false as const, error: lastError ?? 'Unknown error fetching user tweets', had404 };
      };

      const fetchWithRefresh = async (pageCount: number, pageCursor?: string) => {
        const firstAttempt = await fetchPage(pageCount, pageCursor);
        if (firstAttempt.success) {
          return firstAttempt;
        }
        if (firstAttempt.had404 && !includeReplies) {
          const failure = await this.refreshReadQueryIds(operation);
          if (failure) {
            return failure;
          }
          const secondAttempt = await fetchPage(pageCount, pageCursor);
          if (secondAttempt.success) {
            return secondAttempt;
          }
          return secondAttempt;
        }
        return firstAttempt;
      };

      if (options.capturePage) {
        const page = await fetchWithRefresh(Math.min(pageSize, limit), cursor);
        let result: SearchResult;
        if (!page.success) {
          result = captureReadFailure(page);
        } else if ('captureResult' in page && page.captureResult) {
          result = page.captureResult;
        } else {
          result = { success: false, pageOutcome: 'invalid', error: 'Missing capture result', errorCode: 'upstream' };
        }
        return operation === 'UserTweetsAndReplies' ? { ...result, timelineVariant: operation } : result;
      }

      while (tweets.length < limit) {
        // Add delay between pages (but not before the first page)
        if (pagesFetched > 0 && pageDelayMs > 0) {
          await this.sleep(pageDelayMs);
        }

        const remaining = limit - tweets.length;
        const pageCount = Math.min(pageSize, remaining);
        const page = await fetchWithRefresh(pageCount, cursor);
        if (!page.success) {
          return { success: false, error: page.error };
        }
        pagesFetched += 1;

        let added = 0;
        for (const tweet of page.tweets) {
          if (seen.has(tweet.id)) {
            continue;
          }
          seen.add(tweet.id);
          tweets.push(tweet);
          added += 1;
          if (tweets.length >= limit) {
            break;
          }
        }

        const pageCursor = page.cursor;
        if (!pageCursor || pageCursor === cursor || page.tweets.length === 0 || added === 0) {
          nextCursor = undefined;
          break;
        }

        if (pagesFetched >= effectiveMaxPages) {
          nextCursor = pageCursor;
          break;
        }

        cursor = pageCursor;
        nextCursor = pageCursor;
      }

      return { success: true, tweets, nextCursor };
    }
  }

  return TwitterClientUserTweets;
}
