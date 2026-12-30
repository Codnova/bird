import {
  type CaptureOptions,
  captureReadFailure,
  captureTimelinePage,
  classifyReadError,
  isQueryCompatibilityError,
  readErrorCode,
  readHttpFailure,
  requiredReadFailure,
} from './capture-page.js';
import { isCollectorMode } from './collector-session.js';
import { normalizeHandle } from './normalize-handle.js';
import type { AbstractConstructor, Mixin, TwitterClientBase } from './twitter-client-base.js';
import { TWITTER_API_BASE } from './twitter-client-constants.js';
import { buildBookmarksFeatures, buildLikesFeatures } from './twitter-client-features.js';
import type { ErrorCode, GraphqlTweetResult, SearchResult, TweetData } from './twitter-client-types.js';
import { extractCursorFromInstructions, parseTweetsFromInstructions } from './twitter-client-utils.js';

/** Options for timeline fetch methods */
export interface TimelineFetchOptions extends CaptureOptions {
  /** Include raw GraphQL response in `_raw` field */
  includeRaw?: boolean;
  /** Optional expected signed-in account handle for Likes and bookmark captures. */
  ownerHandle?: string;
}

/** Options for paged timeline fetch methods */
export interface TimelinePaginationOptions extends TimelineFetchOptions {
  maxPages?: number;
  /** Starting cursor for pagination (resume from previous fetch) */
  cursor?: string;
}

export interface TwitterClientTimelineMethods {
  getBookmarks(count?: number, options?: TimelineFetchOptions): Promise<SearchResult>;
  getAllBookmarks(options?: TimelinePaginationOptions): Promise<SearchResult>;
  getLikes(count?: number, options?: TimelineFetchOptions): Promise<SearchResult>;
  getAllLikes(options?: TimelinePaginationOptions): Promise<SearchResult>;
  getBookmarkFolderTimeline(folderId: string, count?: number, options?: TimelineFetchOptions): Promise<SearchResult>;
  getAllBookmarkFolderTimeline(folderId: string, options?: TimelinePaginationOptions): Promise<SearchResult>;
}

type Owner = NonNullable<SearchResult['owner']>;
type MembershipPage =
  | { success: true; captureResult?: SearchResult }
  | { success: false; error: string; errorCode?: ErrorCode; graphqlFailure?: true };

function membershipResult(page: MembershipPage, owner: Owner): SearchResult {
  if (!page.success) {
    return captureReadFailure(page);
  }
  const result = page.captureResult;
  if (!result) {
    return { success: false, pageOutcome: 'invalid', error: 'Missing capture result', errorCode: 'upstream' };
  }
  // Even on an invalid page the archive can retain trusted positive observations.
  return result.success || result.tweets?.length || result.contextTweets?.length || result.unavailablePostIds?.length
    ? { ...result, owner }
    : result;
}

export function withTimelines<TBase extends AbstractConstructor<TwitterClientBase>>(
  Base: TBase,
): Mixin<TBase, TwitterClientTimelineMethods> {
  abstract class TwitterClientTimelines extends Base {
    // biome-ignore lint/complexity/noUselessConstructor lint/suspicious/noExplicitAny: TS mixin constructor requirement.
    constructor(...args: any[]) {
      super(...args);
    }

    private logBookmarksDebug(message: string, data?: Record<string, unknown>): void {
      if (isCollectorMode() || process.env.BIRD_DEBUG_BOOKMARKS !== '1') {
        return;
      }
      if (data) {
        console.error(`[bird][debug][bookmarks] ${message}`, JSON.stringify(data));
      } else {
        console.error(`[bird][debug][bookmarks] ${message}`);
      }
    }

    private async getBookmarksQueryIds(): Promise<string[]> {
      return this.readQueryIds('Bookmarks', ['RV1g3b8n_SGOHwkqKYSCFw', 'tmd4ifV8RHltzn8ymGg1aw']);
    }

    private async getBookmarkFolderQueryIds(): Promise<string[]> {
      return this.readQueryIds('BookmarkFolderTimeline', ['KJIQpsvxrTfRIlbaRIySHQ']);
    }

    private async getLikesQueryIds(): Promise<string[]> {
      return this.readQueryIds('Likes', ['JR2gceKucIKcVNB_9JkhsA']);
    }

    /**
     * Get the authenticated user's bookmarks
     */
    async getBookmarks(count = 20, options: TimelineFetchOptions = {}): Promise<SearchResult> {
      return this.getBookmarksPaged(count, options);
    }

    async getAllBookmarks(options?: TimelinePaginationOptions): Promise<SearchResult> {
      return this.getBookmarksPaged(Number.POSITIVE_INFINITY, options);
    }

    /**
     * Get the authenticated user's liked tweets
     */
    async getLikes(count = 20, options: TimelineFetchOptions = {}): Promise<SearchResult> {
      return this.getLikesPaged(count, options);
    }

    async getAllLikes(options?: TimelinePaginationOptions): Promise<SearchResult> {
      return this.getLikesPaged(Number.POSITIVE_INFINITY, options);
    }

    private async timelineOwner(
      options: TimelineFetchOptions,
    ): Promise<{ success: true; owner: Owner } | Extract<SearchResult, { success: false }>> {
      const userResult = await this.getCurrentUser();
      const identityFailure = (error: string, errorCode: ErrorCode) => ({
        success: false as const,
        error,
        errorCode,
        ...(options.capturePage ? { pageOutcome: 'invalid' as const } : {}),
      });
      if (!userResult.success || !userResult.user) {
        return identityFailure(
          userResult.error ?? 'Could not determine current user',
          userResult.errorCode ?? 'upstream',
        );
      }
      const expected = options.ownerHandle === undefined ? undefined : normalizeHandle(options.ownerHandle);
      if (expected === null || (expected && expected.toLowerCase() !== userResult.user.username.toLowerCase())) {
        return identityFailure('Authenticated account does not match configured owner', 'access_denied');
      }
      return { success: true, owner: { id: userResult.user.id, handle: userResult.user.username } };
    }

    private async getLikesPaged(limit: number, options: TimelinePaginationOptions = {}): Promise<SearchResult> {
      const identity = await this.timelineOwner(options);
      if (!identity.success) {
        return identity;
      }
      const userId = identity.owner.id;
      const features = buildLikesFeatures();
      const pageSize = 20;
      const seen = new Set<string>();
      const tweets: TweetData[] = [];
      let cursor: string | undefined = options.cursor;
      let nextCursor: string | undefined;
      let pagesFetched = 0;
      const { includeRaw = false, maxPages } = options;

      const fetchPage = async (pageCount: number, pageCursor?: string) => {
        let lastError: string | undefined;
        let had404 = false;
        const queryIds = await this.getLikesQueryIds();

        for (const queryId of queryIds) {
          const variables = {
            userId,
            count: pageCount,
            includePromotedContent: false,
            withClientEventToken: false,
            withBirdwatchNotes: false,
            withVoice: true,
            ...(pageCursor ? { cursor: pageCursor } : {}),
          };

          const params = new URLSearchParams({
            variables: JSON.stringify(variables),
            features: JSON.stringify(features),
          });
          const url = `${TWITTER_API_BASE}/${queryId}/Likes?${params.toString()}`;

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
                    timeline?: {
                      timeline?: {
                        instructions?: Array<{
                          entries?: Array<{
                            content?: {
                              itemContent?: {
                                tweet_results?: {
                                  result?: GraphqlTweetResult;
                                };
                              };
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

            const instructions = data.data?.user?.result?.timeline?.timeline?.instructions;
            const failure = options.capturePage ? requiredReadFailure(data.errors) : undefined;
            if (failure?.had404 && this.captureTransport) {
              had404 = true;
              lastError = failure.error;
              continue;
            }
            if (failure) {
              return failure;
            }
            const returnedId = data.data?.user?.result?.rest_id;
            if (returnedId !== undefined && returnedId !== userId) {
              return {
                success: false as const,
                error: 'Authenticated account does not match Likes response',
                errorCode: 'access_denied' as const,
                had404: false,
              };
            }
            if (options.capturePage) {
              const captureResult = captureTimelinePage(
                instructions,
                pageCursor,
                {
                  quoteDepth: this.quoteDepth,
                  includeRaw,
                },
                'likes',
                data.errors,
                data,
              );
              if (captureResult.success) {
                await this.captureTransport?.remember('Likes', queryId);
              }
              return {
                success: true as const,
                tweets: captureResult.tweets ?? [],
                cursor: captureResult.nextCursor,
                captureResult,
                had404,
              };
            }
            if (data.errors?.length) {
              const error = data.errors.map((e) => e.message).join(', ');
              const errorCode = readErrorCode(data.errors);
              if (errorCode === 'upstream' && isQueryCompatibilityError(data.errors)) {
                lastError = error;
                had404 = true;
                continue;
              }
              return { success: false as const, error, errorCode, had404: false };
            }
            const pageTweets = parseTweetsFromInstructions(instructions, { quoteDepth: this.quoteDepth, includeRaw });
            const extractedCursor = extractCursorFromInstructions(instructions);

            return { success: true as const, tweets: pageTweets, cursor: extractedCursor, had404 };
          } catch (error) {
            lastError = error instanceof Error ? error.message : String(error);
            if (options.capturePage) {
              return { success: false as const, error: lastError, had404: false };
            }
          }
        }

        return { success: false as const, error: lastError ?? 'Unknown error fetching likes', had404 };
      };

      const fetchWithRefresh = async (pageCount: number, pageCursor?: string) => {
        const firstAttempt = await fetchPage(pageCount, pageCursor);
        if (firstAttempt.success) {
          return firstAttempt;
        }
        if (firstAttempt.had404) {
          const failure = await this.refreshReadQueryIds('Likes');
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
        return membershipResult(page, identity.owner);
      }

      const unlimited = limit === Number.POSITIVE_INFINITY;
      while (unlimited || tweets.length < limit) {
        const pageCount = unlimited ? pageSize : Math.min(pageSize, limit - tweets.length);
        const page = await fetchWithRefresh(pageCount, cursor);
        if (!page.success) {
          return { success: false, error: page.error, errorCode: 'errorCode' in page ? page.errorCode : undefined };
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
          if (!unlimited && tweets.length >= limit) {
            break;
          }
        }

        const pageCursor = page.cursor;
        if (!pageCursor || pageCursor === cursor || page.tweets.length === 0 || added === 0) {
          nextCursor = undefined;
          break;
        }
        if (maxPages && pagesFetched >= maxPages) {
          nextCursor = pageCursor;
          break;
        }
        cursor = pageCursor;
        nextCursor = pageCursor;
      }

      return { success: true, tweets, nextCursor };
    }

    /**
     * Get the authenticated user's bookmark folder timeline
     */
    async getBookmarkFolderTimeline(
      folderId: string,
      count = 20,
      options: TimelineFetchOptions = {},
    ): Promise<SearchResult> {
      return this.getBookmarkFolderTimelinePaged(folderId, count, options);
    }

    async getAllBookmarkFolderTimeline(folderId: string, options?: TimelinePaginationOptions): Promise<SearchResult> {
      return this.getBookmarkFolderTimelinePaged(folderId, Number.POSITIVE_INFINITY, options);
    }

    private async getBookmarksPaged(limit: number, options: TimelinePaginationOptions = {}): Promise<SearchResult> {
      const features = buildBookmarksFeatures();
      const pageSize = 20;
      const seen = new Set<string>();
      const tweets: TweetData[] = [];
      let cursor: string | undefined = options.cursor;
      let nextCursor: string | undefined;
      let pagesFetched = 0;
      const { includeRaw = false, maxPages } = options;

      const fetchPage = async (pageCount: number, pageCursor?: string) => {
        let lastError: string | undefined;
        let had404 = false;
        const queryIds = await this.getBookmarksQueryIds();

        const variables = {
          count: pageCount,
          includePromotedContent: false,
          withDownvotePerspective: false,
          withReactionsMetadata: false,
          withReactionsPerspective: false,
          ...(pageCursor ? { cursor: pageCursor } : {}),
        };

        const params = new URLSearchParams({
          variables: JSON.stringify(variables),
          features: JSON.stringify(features),
        });

        for (const queryId of queryIds) {
          const url = `${TWITTER_API_BASE}/${queryId}/Bookmarks?${params.toString()}`;

          try {
            this.logBookmarksDebug('request bookmarks page', {
              queryId,
              pageCount,
              hasCursor: Boolean(pageCursor),
            });
            const response = await (options.capturePage
              ? this.fetchWithTimeout.bind(this)
              : this.fetchWithRetry.bind(this))(url, {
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
              this.logBookmarksDebug('bookmarks 404', { queryId });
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
              this.logBookmarksDebug('bookmarks non-200', {
                queryId,
                status: response.status,
                body: text.slice(0, 200),
              });
              return {
                success: false as const,
                error: `HTTP ${response.status}: ${text.slice(0, 200)}`,
                had404: false,
              };
            }

            const data = (await response.json()) as {
              data?: {
                bookmark_timeline_v2?: {
                  timeline?: {
                    instructions?: Array<{
                      entries?: Array<{
                        content?: {
                          itemContent?: {
                            tweet_results?: {
                              result?: GraphqlTweetResult;
                            };
                          };
                        };
                      }>;
                    }>;
                  };
                };
              };
              errors?: Array<{ message: string }>;
            };

            const instructions = data.data?.bookmark_timeline_v2?.timeline?.instructions;
            if (options.capturePage) {
              const failure = requiredReadFailure(data.errors);
              if (failure?.had404 && this.captureTransport) {
                had404 = true;
                lastError = failure.error;
                continue;
              }
              if (failure) {
                return failure;
              }
              const captureResult = captureTimelinePage(
                instructions,
                pageCursor,
                { quoteDepth: this.quoteDepth, includeRaw },
                'bookmarks',
                data.errors,
                data,
              );
              if (captureResult.success) {
                await this.captureTransport?.remember('Bookmarks', queryId);
              }
              return {
                success: true as const,
                tweets: captureResult.tweets ?? [],
                cursor: captureResult.nextCursor,
                had404,
                captureResult,
              };
            }
            const pageTweets = parseTweetsFromInstructions(instructions, { quoteDepth: this.quoteDepth, includeRaw });
            const nextCursor = extractCursorFromInstructions(instructions);

            if (data.errors && data.errors.length > 0) {
              this.logBookmarksDebug('bookmarks graphql errors (non-fatal)', { queryId, errors: data.errors });
              if (!instructions) {
                lastError = data.errors.map((e) => e.message).join(', ');
                continue;
              }
            }

            this.logBookmarksDebug('bookmarks page parsed', {
              queryId,
              tweets: pageTweets.length,
              hasNextCursor: Boolean(nextCursor),
            });

            return { success: true as const, tweets: pageTweets, cursor: nextCursor, had404 };
          } catch (error) {
            lastError = error instanceof Error ? error.message : String(error);
            if (options.capturePage) {
              return { success: false as const, error: lastError, had404: false };
            }
            this.logBookmarksDebug('bookmarks request error', { queryId, error: lastError });
          }
        }

        return { success: false as const, error: lastError ?? 'Unknown error fetching bookmarks', had404 };
      };

      const fetchWithRefresh = async (pageCount: number, pageCursor?: string) => {
        const firstAttempt = await fetchPage(pageCount, pageCursor);
        if (firstAttempt.success) {
          return firstAttempt;
        }
        if (firstAttempt.had404) {
          const failure = await this.refreshReadQueryIds('Bookmarks');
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
        const identity = await this.timelineOwner(options);
        if (!identity.success) {
          return identity;
        }
        const page = await fetchWithRefresh(Math.min(pageSize, limit), cursor);
        return membershipResult(page, identity.owner);
      }

      const unlimited = limit === Number.POSITIVE_INFINITY;
      while (unlimited || tweets.length < limit) {
        const pageCount = unlimited ? pageSize : Math.min(pageSize, limit - tweets.length);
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
          if (!unlimited && tweets.length >= limit) {
            break;
          }
        }

        const pageCursor = page.cursor;
        if (!pageCursor || pageCursor === cursor || page.tweets.length === 0 || added === 0) {
          nextCursor = undefined;
          break;
        }
        if (maxPages && pagesFetched >= maxPages) {
          nextCursor = pageCursor;
          break;
        }
        cursor = pageCursor;
        nextCursor = pageCursor;
      }

      return { success: true, tweets, nextCursor };
    }

    private async getBookmarkFolderTimelinePaged(
      folderId: string,
      limit: number,
      options: TimelinePaginationOptions = {},
    ): Promise<SearchResult> {
      const features = buildBookmarksFeatures();
      const pageSize = 20;
      const seen = new Set<string>();
      const tweets: TweetData[] = [];
      let cursor: string | undefined = options.cursor;
      let nextCursor: string | undefined;
      let pagesFetched = 0;
      const { includeRaw = false, maxPages } = options;

      const buildVariables = (pageCount: number, pageCursor: string | undefined, includeCount: boolean) => ({
        bookmark_collection_id: folderId,
        includePromotedContent: true,
        ...(includeCount ? { count: pageCount } : {}),
        ...(pageCursor ? { cursor: pageCursor } : {}),
      });

      const fetchPage = async (pageCount: number, pageCursor?: string) => {
        let lastError: string | undefined;
        let had404 = false;
        const queryIds = await this.getBookmarkFolderQueryIds();

        const tryOnce = async (variables: Record<string, unknown>) => {
          const params = new URLSearchParams({
            variables: JSON.stringify(variables),
            features: JSON.stringify(features),
          });

          for (const queryId of queryIds) {
            const url = `${TWITTER_API_BASE}/${queryId}/BookmarkFolderTimeline?${params.toString()}`;

            try {
              this.logBookmarksDebug('request bookmark folder page', {
                queryId,
                pageCount,
                hasCursor: Boolean(pageCursor),
                includeCount: Object.hasOwn(variables, 'count'),
              });
              const response = await (options.capturePage
                ? this.fetchWithTimeout.bind(this)
                : this.fetchWithRetry.bind(this))(url, {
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
                this.logBookmarksDebug('bookmark folder 404', { queryId });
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
                this.logBookmarksDebug('bookmark folder non-200', {
                  queryId,
                  status: response.status,
                  body: text.slice(0, 200),
                });
                return {
                  success: false as const,
                  error: `HTTP ${response.status}: ${text.slice(0, 200)}`,
                  had404: false,
                };
              }

              const data = (await response.json()) as {
                data?: {
                  bookmark_collection_timeline?: {
                    timeline?: {
                      instructions?: Array<{
                        entries?: Array<{
                          content?: {
                            itemContent?: {
                              tweet_results?: {
                                result?: GraphqlTweetResult;
                              };
                            };
                          };
                        }>;
                      }>;
                    };
                  };
                };
                errors?: Array<{ message: string }>;
              };

              const instructions = data.data?.bookmark_collection_timeline?.timeline?.instructions;
              if (options.capturePage) {
                const failure = requiredReadFailure(data.errors);
                if (failure?.had404 && this.captureTransport) {
                  had404 = true;
                  lastError = failure.error;
                  continue;
                }
                if (failure) {
                  return failure;
                }
                const captureResult = captureTimelinePage(
                  instructions,
                  pageCursor,
                  { quoteDepth: this.quoteDepth, includeRaw },
                  'bookmarks',
                  data.errors,
                  data,
                );
                if (captureResult.success) {
                  await this.captureTransport?.remember('BookmarkFolderTimeline', queryId);
                }
                return {
                  success: true as const,
                  tweets: captureResult.tweets ?? [],
                  cursor: captureResult.nextCursor,
                  had404,
                  captureResult,
                };
              }
              const pageTweets = parseTweetsFromInstructions(instructions, { quoteDepth: this.quoteDepth, includeRaw });
              const nextCursor = extractCursorFromInstructions(instructions);

              if (data.errors && data.errors.length > 0) {
                this.logBookmarksDebug('bookmark folder graphql errors (non-fatal)', { queryId, errors: data.errors });
                if (!instructions) {
                  lastError = data.errors.map((e) => e.message).join(', ');
                  continue;
                }
              }

              this.logBookmarksDebug('bookmark folder page parsed', {
                queryId,
                tweets: pageTweets.length,
                hasNextCursor: Boolean(nextCursor),
              });

              return { success: true as const, tweets: pageTweets, cursor: nextCursor, had404 };
            } catch (error) {
              lastError = error instanceof Error ? error.message : String(error);
              if (options.capturePage) {
                return { success: false as const, error: lastError, had404: false };
              }
              this.logBookmarksDebug('bookmark folder request error', { queryId, error: lastError });
            }
          }

          return { success: false as const, error: lastError ?? 'Unknown error fetching bookmark folder', had404 };
        };

        let attempt = await tryOnce(buildVariables(pageCount, pageCursor, true));
        if (!attempt.success && attempt.error?.includes('Variable "$count"')) {
          attempt = await tryOnce(buildVariables(pageCount, pageCursor, false));
        }

        if (!attempt.success && attempt.error?.includes('Variable "$cursor"') && pageCursor) {
          return {
            success: false as const,
            error: 'Bookmark folder pagination rejected the cursor parameter',
            had404: attempt.had404,
          };
        }

        return attempt;
      };

      const fetchWithRefresh = async (pageCount: number, pageCursor?: string) => {
        const firstAttempt = await fetchPage(pageCount, pageCursor);
        if (firstAttempt.success) {
          return firstAttempt;
        }
        if (firstAttempt.had404) {
          const failure = await this.refreshReadQueryIds('BookmarkFolderTimeline');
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
        const identity = await this.timelineOwner(options);
        if (!identity.success) {
          return identity;
        }
        const page = await fetchWithRefresh(Math.min(pageSize, limit), cursor);
        return membershipResult(page, identity.owner);
      }

      const unlimited = limit === Number.POSITIVE_INFINITY;
      while (unlimited || tweets.length < limit) {
        const pageCount = unlimited ? pageSize : Math.min(pageSize, limit - tweets.length);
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
          if (!unlimited && tweets.length >= limit) {
            break;
          }
        }

        const pageCursor = page.cursor;
        if (!pageCursor || pageCursor === cursor || page.tweets.length === 0 || added === 0) {
          nextCursor = undefined;
          break;
        }
        if (maxPages && pagesFetched >= maxPages) {
          nextCursor = pageCursor;
          break;
        }
        cursor = pageCursor;
        nextCursor = pageCursor;
      }

      return { success: true, tweets, nextCursor };
    }

    private async fetchWithRetry(url: string, init: RequestInit): Promise<Response> {
      const maxRetries = 2;
      const baseDelayMs = 500;
      const retryable = new Set([429, 500, 502, 503, 504]);

      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        const response = await this.fetchWithTimeout(url, init);
        if (!retryable.has(response.status) || attempt === maxRetries) {
          return response;
        }
        this.logBookmarksDebug('retrying bookmarks request', {
          status: response.status,
          attempt,
        });

        // Retry-After supports delta-seconds only; HTTP-date falls back to backoff.
        const retryAfter = response.headers?.get?.('retry-after');
        const retryAfterMs = retryAfter ? Number.parseInt(retryAfter, 10) * 1000 : Number.NaN;
        const backoffMs = Number.isFinite(retryAfterMs)
          ? retryAfterMs
          : baseDelayMs * 2 ** attempt + Math.floor(Math.random() * baseDelayMs);
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
      }

      return this.fetchWithTimeout(url, init);
    }
  }

  return TwitterClientTimelines;
}
