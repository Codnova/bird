import {
  onlyOptionalReadErrors,
  type ReadError,
  readErrorCode,
  readHttpFailure,
  tweetIdentity,
} from './capture-page.js';
import { paginateCursor } from './paginate-cursor.js';
import type { AbstractConstructor, Mixin, TwitterClientBase } from './twitter-client-base.js';
import { TWITTER_API_BASE } from './twitter-client-constants.js';
import { buildArticleFeatures, buildArticleFieldToggles, buildTweetDetailFeatures } from './twitter-client-features.js';
import type { ErrorCode, GetTweetResult, GraphqlTweetResult, SearchResult, TweetData } from './twitter-client-types.js';
import {
  collectTweetResultsFromEntry,
  extractArticleText,
  extractCursorFromInstructions,
  findTweetInInstructions,
  firstText,
  mapTweetResult,
  parseTweetsFromInstructions,
  type TweetInstructions,
  unwrapTweetResult,
} from './twitter-client-utils.js';

interface TweetDetailData {
  tweetResult?: { result?: GraphqlTweetResult };
  threaded_conversation_with_injections_v2?: { instructions?: TweetInstructions };
}

function findFocalTweet(data: TweetDetailData, tweetId: string) {
  const direct = unwrapTweetResult(data.tweetResult?.result);
  return direct?.rest_id === tweetId
    ? direct
    : findTweetInInstructions(data.threaded_conversation_with_injections_v2?.instructions, tweetId);
}

function verifiedFocalTweet(data: TweetDetailData, tweetId: string) {
  const direct = data.tweetResult?.result;
  if (direct && unwrapTweetResult(direct)?.rest_id !== tweetId) {
    return undefined;
  }
  const matching = direct ? [direct] : [];
  for (const instruction of data.threaded_conversation_with_injections_v2?.instructions ?? []) {
    for (const entry of instruction.entries ?? []) {
      matching.push(...collectTweetResultsFromEntry(entry).filter((result) => result.rest_id === tweetId));
    }
  }
  const authors = new Map<string, string>();
  for (const result of matching) {
    const identities = tweetIdentity(result);
    if (!identities) {
      return undefined;
    }
    for (const { id, author } of identities) {
      const previous = authors.get(id);
      if (previous !== undefined && previous !== author) {
        return undefined;
      }
      authors.set(id, author);
    }
  }
  return unwrapTweetResult(matching[0]);
}

/** Options for tweet fetching methods */
export interface TweetFetchOptions {
  /** Include raw GraphQL response in `_raw` field */
  includeRaw?: boolean;
  captureRead?: boolean;
}

/** Options for paginated tweet detail fetch */
export interface TweetDetailPaginationOptions extends TweetFetchOptions {
  /** Maximum number of pages to fetch (default: unlimited when using pagination) */
  maxPages?: number;
  /** Starting cursor for pagination (resume from previous fetch) */
  cursor?: string;
  /** Delay in milliseconds between page fetches (default: 1000) */
  pageDelayMs?: number;
}

export interface TwitterClientTweetDetailMethods {
  getTweet(tweetId: string, options?: TweetFetchOptions): Promise<GetTweetResult>;
  getReplies(tweetId: string, options?: TweetFetchOptions): Promise<SearchResult>;
  getThread(tweetId: string, options?: TweetFetchOptions): Promise<SearchResult>;
  getRepliesPaged(tweetId: string, options?: TweetDetailPaginationOptions): Promise<SearchResult>;
  getThreadPaged(tweetId: string, options?: TweetDetailPaginationOptions): Promise<SearchResult>;
}

export function withTweetDetails<TBase extends AbstractConstructor<TwitterClientBase>>(
  Base: TBase,
): Mixin<TBase, TwitterClientTweetDetailMethods> {
  abstract class TwitterClientTweetDetails extends Base {
    // biome-ignore lint/complexity/noUselessConstructor lint/suspicious/noExplicitAny: TS mixin constructor requirement.
    constructor(...args: any[]) {
      super(...args);
    }

    private async fetchUserArticlePlainText(
      userId: string,
      tweetId: string,
      captureRead: boolean,
    ): Promise<{ title?: string; plainText?: string; error?: string; errorCode?: ErrorCode }> {
      const variables = {
        userId,
        count: 20,
        includePromotedContent: true,
        withVoice: true,
        withQuickPromoteEligibilityTweetFields: true,
        withBirdwatchNotes: true,
        withCommunity: true,
        withSafetyModeUserFields: true,
        withSuperFollowsUserFields: true,
        withDownvotePerspective: false,
        withReactionsMetadata: false,
        withReactionsPerspective: false,
        withSuperFollowsTweetFields: true,
        withSuperFollowsReplyCount: false,
        withClientEventToken: false,
      };

      const params = new URLSearchParams({
        variables: JSON.stringify(variables),
        features: JSON.stringify(buildArticleFeatures()),
        fieldToggles: JSON.stringify(buildArticleFieldToggles()),
      });

      const queryId = await this.getQueryId('UserArticlesTweets');
      const url = `${TWITTER_API_BASE}/${queryId}/UserArticlesTweets?${params.toString()}`;

      try {
        const response = await this.fetchWithTimeout(url, { method: 'GET', headers: this.getHeaders() });
        if (!response.ok) {
          if (captureRead) {
            const failure = await readHttpFailure(response);
            if (failure.errorCode !== 'upstream' && failure.errorCode !== 'unavailable') {
              return failure;
            }
          }
          return {};
        }

        const data = (await response.json()) as {
          errors?: ReadError[];
          data?: {
            user?: {
              result?: {
                timeline?: {
                  timeline?: {
                    instructions?: TweetInstructions;
                  };
                };
              };
            };
          };
        };

        if (captureRead && data.errors?.length) {
          const errorCode = readErrorCode(data.errors);
          if (errorCode !== 'upstream' && errorCode !== 'unavailable') {
            return { error: 'Article lookup failed', errorCode };
          }
          if (!onlyOptionalReadErrors(data.errors)) {
            return {};
          }
        }

        const instructions = data.data?.user?.result?.timeline?.timeline?.instructions ?? [];
        const result = captureRead
          ? verifiedFocalTweet({ threaded_conversation_with_injections_v2: { instructions } }, tweetId)
          : findTweetInInstructions(instructions, tweetId);
        if (captureRead && result && tweetIdentity(result)?.[0]?.author !== userId) {
          return {};
        }
        const article = result?.article;
        const articleResult = article?.article_results?.result;
        return {
          title: firstText(articleResult?.title, article?.title),
          plainText: firstText(articleResult?.plain_text, article?.plain_text),
        };
      } catch {
        return {};
      }
    }

    private async fetchTweetDetail(
      tweetId: string,
      cursor?: string,
      captureRead = false,
    ): Promise<{ success: true; data: TweetDetailData } | { success: false; error: string; errorCode?: ErrorCode }> {
      const variables = {
        focalTweetId: tweetId,
        with_rux_injections: false,
        rankingMode: 'Relevance',
        includePromotedContent: true,
        withCommunity: true,
        withQuickPromoteEligibilityTweetFields: true,
        withBirdwatchNotes: true,
        withVoice: true,
        ...(cursor ? { cursor } : {}),
      };

      const features = {
        ...buildTweetDetailFeatures(),
        articles_preview_enabled: true,
        articles_rest_api_enabled: true,
        responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
        creator_subscriptions_tweet_preview_api_enabled: true,
        graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
        view_counts_everywhere_api_enabled: true,
        longform_notetweets_consumption_enabled: true,
        responsive_web_twitter_article_tweet_consumption_enabled: true,
        freedom_of_speech_not_reach_fetch_enabled: true,
        standardized_nudges_misinfo: true,
        tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
        rweb_video_timestamps_enabled: true,
      };

      const fieldToggles = {
        ...buildArticleFieldToggles(),
        withArticleRichContentState: true,
      };

      const params = new URLSearchParams({
        variables: JSON.stringify(variables),
        features: JSON.stringify(features),
        fieldToggles: JSON.stringify(fieldToggles),
      });

      try {
        const parseResponse = async (response: Response) => {
          if (!response.ok) {
            if (captureRead) {
              return readHttpFailure(response);
            }
            const text = await response.text();
            return { success: false as const, error: `HTTP ${response.status}: ${text.slice(0, 200)}` };
          }

          const data = (await response.json()) as {
            data?: TweetDetailData;
            errors?: ReadError[];
          };

          if (data.errors && data.errors.length > 0) {
            if (captureRead && !onlyOptionalReadErrors(data.errors)) {
              return {
                success: false as const,
                error: 'Tweet detail request failed',
                errorCode: readErrorCode(data.errors),
              };
            }
            // Twitter API sometimes returns partial errors (e.g., is_translatable failures)
            // alongside valid tweet/thread data. Only fail if nothing useful is present.
            const hasUsableData = Boolean(
              data.data?.tweetResult?.result ||
                data.data?.threaded_conversation_with_injections_v2?.instructions?.length,
            );
            if (!hasUsableData) {
              return { success: false as const, error: data.errors.map((e) => e.message).join(', ') };
            }
          }

          return { success: true as const, data: data.data ?? {} };
        };

        let lastError: string | undefined;
        let had404 = false;

        const tryOnce = async () => {
          const queryIds = await this.getTweetDetailQueryIds();

          for (const queryId of queryIds) {
            const url = `${TWITTER_API_BASE}/${queryId}/TweetDetail?${params.toString()}`;
            const response = await this.fetchWithTimeout(url, {
              method: 'GET',
              headers: this.getHeaders(),
            });

            if (response.status !== 404) {
              const parsed = await parseResponse(response);
              if (parsed.success && parsed.data && this.captureTransport && verifiedFocalTweet(parsed.data, tweetId)) {
                await this.captureTransport.remember('TweetDetail', queryId);
              }
              return parsed;
            }
            if (captureRead) {
              const failure = await readHttpFailure(response);
              if (!failure.had404) {
                return failure;
              }
            }

            had404 = true;
            // One alternate method for the preferred ID, then distinct GETs.
            // Leave room for a metered refresh if the web operation rotated.
            if (this.captureTransport && queryId !== queryIds[0]) {
              continue;
            }

            const postResponse = await this.fetchWithTimeout(`${TWITTER_API_BASE}/${queryId}/TweetDetail`, {
              method: 'POST',
              headers: this.getHeaders(),
              body: JSON.stringify({ variables, features, queryId }),
            });

            if (postResponse.status !== 404) {
              const parsed = await parseResponse(postResponse);
              if (parsed.success && parsed.data && this.captureTransport && verifiedFocalTweet(parsed.data, tweetId)) {
                await this.captureTransport.remember('TweetDetail', queryId);
              }
              return parsed;
            }
            if (captureRead) {
              const failure = await readHttpFailure(postResponse);
              if (!failure.had404) {
                return failure;
              }
            }

            lastError = 'HTTP 404';
          }

          return { success: false as const, error: lastError ?? 'Unknown error fetching tweet detail' };
        };

        const firstAttempt = await tryOnce();
        if (firstAttempt.success) {
          return firstAttempt;
        }

        if (had404 && (!captureRead || !('errorCode' in firstAttempt) || !firstAttempt.errorCode)) {
          const failure = await this.refreshReadQueryIds('TweetDetail');
          if (failure) {
            return failure;
          }
          return await tryOnce();
        }

        return firstAttempt;
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    }

    /**
     * Get tweet details by ID
     */
    async getTweet(tweetId: string, options: TweetFetchOptions = {}): Promise<GetTweetResult> {
      const { includeRaw = false, captureRead = false } = options;
      const response = await this.fetchTweetDetail(tweetId, undefined, captureRead);
      if (!response.success) {
        return response;
      }

      const tweetResult = captureRead
        ? verifiedFocalTweet(response.data, tweetId)
        : findFocalTweet(response.data, tweetId);
      const mapped = mapTweetResult(tweetResult, { quoteDepth: this.quoteDepth, includeRaw });
      if (mapped) {
        if (tweetResult?.article) {
          const title = firstText(tweetResult.article.article_results?.result?.title, tweetResult.article.title);
          const articleText = extractArticleText(tweetResult);
          if (title && (!articleText || articleText.trim() === title.trim())) {
            const userId = tweetResult.core?.user_results?.result?.rest_id;
            if (userId) {
              const fallback = await this.fetchUserArticlePlainText(userId, tweetId, captureRead);
              if (fallback.errorCode) {
                return { success: false, error: fallback.error, errorCode: fallback.errorCode };
              }
              if (fallback.plainText) {
                mapped.text = fallback.title ? `${fallback.title}\n\n${fallback.plainText}` : fallback.plainText;
              }
            }
          }
        }
        return { success: true, tweet: mapped };
      }
      const errorCode = captureRead
        ? response.data.tweetResult?.result || findFocalTweet(response.data, tweetId)
          ? 'identity_conflict'
          : 'unavailable'
        : undefined;
      return { success: false, error: 'Tweet not found in response', ...(errorCode ? { errorCode } : {}) };
    }

    /**
     * Get replies to a tweet by ID
     */
    async getReplies(tweetId: string, options: TweetFetchOptions = {}): Promise<SearchResult> {
      const { includeRaw = false } = options;
      const response = await this.fetchTweetDetail(tweetId);
      if (!response.success) {
        return response;
      }

      const instructions = response.data.threaded_conversation_with_injections_v2?.instructions;
      const tweets = parseTweetsFromInstructions(instructions, { quoteDepth: this.quoteDepth, includeRaw });
      const replies = tweets.filter((tweet) => tweet.inReplyToStatusId === tweetId);

      return { success: true, tweets: replies };
    }

    /**
     * Get full conversation thread for a tweet ID
     */
    async getThread(tweetId: string, options: TweetFetchOptions = {}): Promise<SearchResult> {
      const { includeRaw = false } = options;
      const response = await this.fetchTweetDetail(tweetId);
      if (!response.success) {
        return response;
      }

      const instructions = response.data.threaded_conversation_with_injections_v2?.instructions;
      const tweets = parseTweetsFromInstructions(instructions, { quoteDepth: this.quoteDepth, includeRaw });

      const rootId = findFocalTweet(response.data, tweetId)?.legacy?.conversation_id_str || tweetId;
      const thread = tweets.filter((tweet) => tweet.conversationId === rootId);

      thread.sort((a, b) => {
        const aTime = a.createdAt ? Date.parse(a.createdAt) : 0;
        const bTime = b.createdAt ? Date.parse(b.createdAt) : 0;
        return aTime - bTime;
      });

      return { success: true, tweets: thread };
    }

    /**
     * Get replies to a tweet with pagination support
     */
    async getRepliesPaged(tweetId: string, options: TweetDetailPaginationOptions = {}): Promise<SearchResult> {
      const { includeRaw = false, maxPages, pageDelayMs = 1000 } = options;

      const result = await paginateCursor<TweetData>({
        cursor: options.cursor,
        maxPages,
        pageDelayMs,
        sleep: async (ms) => this.sleep(ms),
        getKey: (tweet) => tweet.id,
        fetchPage: async (cursor) => {
          const response = await this.fetchTweetDetail(tweetId, cursor);
          if (!response.success) {
            return response;
          }

          const instructions = response.data.threaded_conversation_with_injections_v2?.instructions;
          const tweets = parseTweetsFromInstructions(instructions, { quoteDepth: this.quoteDepth, includeRaw });
          const replies = tweets.filter((tweet) => tweet.inReplyToStatusId === tweetId);
          const pageCursor = extractCursorFromInstructions(instructions);

          return { success: true as const, items: replies, cursor: pageCursor };
        },
      });

      if (result.success) {
        return { success: true, tweets: result.items, nextCursor: result.nextCursor };
      }

      const { items, ...failure } = result;
      return items ? { ...failure, tweets: items } : failure;
    }

    /**
     * Get full conversation thread with pagination support
     */
    async getThreadPaged(tweetId: string, options: TweetDetailPaginationOptions = {}): Promise<SearchResult> {
      const { includeRaw = false, maxPages, pageDelayMs = 1000 } = options;
      let rootId: string | undefined;

      const result = await paginateCursor<TweetData>({
        cursor: options.cursor,
        maxPages,
        pageDelayMs,
        sleep: async (ms) => this.sleep(ms),
        getKey: (tweet) => tweet.id,
        fetchPage: async (cursor) => {
          const response = await this.fetchTweetDetail(tweetId, cursor);
          if (!response.success) {
            return response;
          }

          const instructions = response.data.threaded_conversation_with_injections_v2?.instructions;
          const tweets = parseTweetsFromInstructions(instructions, { quoteDepth: this.quoteDepth, includeRaw });

          if (!rootId) {
            rootId = findFocalTweet(response.data, tweetId)?.legacy?.conversation_id_str;
            if (!rootId && tweets.some((tweet) => tweet.conversationId === tweetId)) {
              rootId = tweetId;
            }
            // Continuations can omit the focal reply. Resolve it once without
            // a cursor, keeping the lookup page out of the resumed results.
            if (!rootId && cursor) {
              const focal = await this.fetchTweetDetail(tweetId);
              if (!focal.success) {
                return focal;
              }
              rootId = findFocalTweet(focal.data, tweetId)?.legacy?.conversation_id_str;
            }
            if (!rootId) {
              return { success: false as const, error: 'Could not determine conversation ID for the requested tweet' };
            }
          }

          const threadTweets = tweets.filter((tweet) => tweet.conversationId === rootId);
          const pageCursor = extractCursorFromInstructions(instructions);

          return { success: true as const, items: threadTweets, cursor: pageCursor };
        },
      });

      const sortedTweets = (result.items ?? []).slice().sort((a, b) => {
        const aTime = a.createdAt ? Date.parse(a.createdAt) : 0;
        const bTime = b.createdAt ? Date.parse(b.createdAt) : 0;
        return aTime - bTime;
      });

      if (result.success) {
        return { success: true, tweets: sortedTweets, nextCursor: result.nextCursor };
      }

      const { items, ...failure } = result;
      return items ? { ...failure, tweets: sortedTweets } : failure;
    }
  }

  return TwitterClientTweetDetails;
}
