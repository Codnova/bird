import { classifyReadError, isQueryCompatibilityError, readErrorCode } from './capture-page.js';
import { normalizeHandle } from './normalize-handle.js';
import type { AbstractConstructor, Mixin, TwitterClientBase } from './twitter-client-base.js';
import { TWITTER_API_BASE } from './twitter-client-constants.js';
import type { AboutAccountResult, ErrorCode } from './twitter-client-types.js';

/** Result of username to userId lookup */
export interface UserLookupResult {
  success: boolean;
  userId?: string;
  username?: string;
  name?: string;
  profile?: Record<string, unknown>;
  error?: string;
  errorCode?: ErrorCode;
  compatibilityFailure?: boolean;
}

export interface TwitterClientUserLookupMethods {
  getUserIdByUsername(username: string): Promise<UserLookupResult>;
  getUserAboutAccount(username: string): Promise<AboutAccountResult>;
}

export function withUserLookup<TBase extends AbstractConstructor<TwitterClientBase>>(
  Base: TBase,
): Mixin<TBase, TwitterClientUserLookupMethods> {
  abstract class TwitterClientUserLookup extends Base {
    // biome-ignore lint/complexity/noUselessConstructor lint/suspicious/noExplicitAny: TS mixin constructor requirement.
    constructor(...args: any[]) {
      super(...args);
    }

    private async getUserByScreenNameGraphQL(screenName: string): Promise<UserLookupResult> {
      // UserByScreenName query IDs observed from web client
      const queryIds = ['xc8f1g7BYqr6VTzTbvNlGw', 'qW5u-DAuXpMEG0zA1F7UGQ', 'sLVLhk0bGj3MVFEKTdax1w'];

      const variables = {
        screen_name: screenName,
        withSafetyModeUserFields: true,
      };

      const features = {
        hidden_profile_subscriptions_enabled: true,
        hidden_profile_likes_enabled: true,
        rweb_tipjar_consumption_enabled: true,
        responsive_web_graphql_exclude_directive_enabled: true,
        verified_phone_label_enabled: false,
        subscriptions_verification_info_is_identity_verified_enabled: true,
        subscriptions_verification_info_verified_since_enabled: true,
        highlights_tweets_tab_ui_enabled: true,
        responsive_web_twitter_article_notes_tab_enabled: true,
        subscriptions_feature_can_gift_premium: true,
        creator_subscriptions_tweet_preview_api_enabled: true,
        responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
        responsive_web_graphql_timeline_navigation_enabled: true,
        blue_business_profile_image_shape_enabled: true,
      };

      const fieldToggles = {
        withAuxiliaryUserLabels: false,
      };

      const params = new URLSearchParams({
        variables: JSON.stringify(variables),
        features: JSON.stringify(features),
        fieldToggles: JSON.stringify(fieldToggles),
      });

      let lastError: string | undefined;

      for (const queryId of queryIds) {
        const url = `${TWITTER_API_BASE}/${queryId}/UserByScreenName?${params.toString()}`;

        try {
          const response = await this.fetchWithTimeout(url, {
            method: 'GET',
            headers: this.getHeaders(),
          });

          if ([401, 403, 429].includes(response.status)) {
            const error = `HTTP ${response.status}`;
            return { success: false, error, errorCode: classifyReadError(error, response.status) };
          }

          if (!response.ok) {
            const text = await response.text();
            if (response.status === 404) {
              // Try next query ID
              lastError = `HTTP ${response.status}`;
              continue;
            }
            const error = `HTTP ${response.status}: ${text.slice(0, 200)}`;
            return { success: false, error, errorCode: classifyReadError(error, response.status) };
          }

          const data = (await response.json()) as {
            data?: {
              user?: {
                result?: {
                  __typename?: string;
                  rest_id?: string;
                  legacy?: {
                    screen_name?: string;
                    name?: string;
                  };
                  core?: {
                    screen_name?: string;
                    name?: string;
                  };
                };
              };
            };
            errors?: Array<{ message: string }>;
          };

          if (data.errors?.length) {
            const error = data.errors.map((e) => e.message).join(', ');
            const errorCode = readErrorCode(data.errors);
            if (errorCode !== 'upstream') {
              return { success: false, error, errorCode };
            }
            if (!isQueryCompatibilityError(data.errors)) {
              return { success: false, error, errorCode };
            }
            lastError = error;
            continue;
          }

          // Check for user not found
          if (data.data?.user?.result?.__typename === 'UserUnavailable') {
            return { success: false, error: `User @${screenName} not found or unavailable`, errorCode: 'unavailable' };
          }

          const userResult = data.data?.user?.result;
          const userId = userResult?.rest_id;
          const username = userResult?.legacy?.screen_name ?? userResult?.core?.screen_name;
          const name = userResult?.legacy?.name ?? userResult?.core?.name;

          if (userId && username) {
            return {
              success: true,
              userId,
              username,
              name,
              profile: userResult as Record<string, unknown>,
            };
          }

          return { success: false, error: 'Could not parse user data from response', errorCode: 'upstream' };
        } catch (error) {
          return {
            success: false,
            error: error instanceof Error ? error.message : String(error),
            errorCode: 'upstream',
          };
        }
      }

      return {
        success: false,
        error: lastError ?? 'Unknown error looking up user',
        errorCode: 'upstream',
        compatibilityFailure: true,
      };
    }

    /**
     * Look up a user's ID by their username/handle.
     * Uses GraphQL UserByScreenName first, then falls back to REST after exhausting compatible query IDs.
     */
    async getUserIdByUsername(username: string): Promise<UserLookupResult> {
      const cleanUsername = normalizeHandle(username);
      if (!cleanUsername) {
        return { success: false, error: `Invalid username: ${username}` };
      }

      const graphqlResult = await this.getUserByScreenNameGraphQL(cleanUsername);
      if (graphqlResult.success) {
        return graphqlResult;
      }

      // Rate, authentication, access and other non-compatibility failures are terminal.
      if (!graphqlResult.compatibilityFailure) {
        return graphqlResult;
      }

      // Fallback to REST API only for GraphQL query-ID compatibility failures
      const urls = [
        `https://x.com/i/api/1.1/users/show.json?screen_name=${encodeURIComponent(cleanUsername)}`,
        `https://api.twitter.com/1.1/users/show.json?screen_name=${encodeURIComponent(cleanUsername)}`,
      ];

      let lastError: string | undefined = graphqlResult.error;

      for (const url of urls) {
        try {
          const response = await this.fetchWithTimeout(url, {
            method: 'GET',
            headers: this.getHeaders(),
          });

          if ([401, 403, 429].includes(response.status)) {
            const error = `HTTP ${response.status}`;
            return { success: false, error, errorCode: classifyReadError(error, response.status) };
          }

          if (!response.ok) {
            const text = await response.text();
            if (response.status === 404) {
              return { success: false, error: `User @${cleanUsername} not found`, errorCode: 'unavailable' };
            }
            const error = `HTTP ${response.status}: ${text.slice(0, 200)}`;
            return { success: false, error, errorCode: classifyReadError(error, response.status) };
          }

          const data = (await response.json()) as {
            id_str?: string;
            id?: number;
            screen_name?: string;
            name?: string;
          };

          const userId = data.id_str ?? (data.id ? String(data.id) : null);
          if (!userId) {
            lastError = 'Could not parse user ID from response';
            continue;
          }

          return {
            success: true,
            userId,
            username: data.screen_name ?? cleanUsername,
            name: data.name,
            profile: data as Record<string, unknown>,
          };
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
        }
      }

      return { success: false, error: lastError ?? 'Unknown error looking up user' };
    }

    private async getAboutAccountQueryIds(): Promise<string[]> {
      const primary = await this.getQueryId('AboutAccountQuery');
      return Array.from(new Set([primary, 'zs_jFPFT78rBpXv9Z3U2YQ']));
    }

    /**
     * Get account origin and location information for a user.
     * Returns data from Twitter's "About this account" feature.
     */
    async getUserAboutAccount(username: string): Promise<AboutAccountResult> {
      const cleanUsername = normalizeHandle(username);
      if (!cleanUsername) {
        return { success: false, error: `Invalid username: ${username}` };
      }

      const variables = {
        screenName: cleanUsername,
      };

      const params = new URLSearchParams({
        variables: JSON.stringify(variables),
      });

      const tryOnce = async () => {
        let lastError: string | undefined;
        let had404 = false;
        const queryIds = await this.getAboutAccountQueryIds();

        for (const queryId of queryIds) {
          const url = `${TWITTER_API_BASE}/${queryId}/AboutAccountQuery?${params.toString()}`;

          try {
            const response = await this.fetchWithTimeout(url, {
              method: 'GET',
              headers: this.getHeaders(),
            });

            if (!response.ok) {
              const text = await response.text();
              if (response.status === 404) {
                had404 = true;
                lastError = `HTTP ${response.status}`;
                continue;
              }
              lastError = `HTTP ${response.status}: ${text.slice(0, 200)}`;
              continue;
            }

            const data = (await response.json()) as {
              data?: {
                user_result_by_screen_name?: {
                  result?: {
                    about_profile?: {
                      account_based_in?: string;
                      source?: string;
                      created_country_accurate?: boolean;
                      location_accurate?: boolean;
                      learn_more_url?: string;
                    };
                  };
                };
              };
              errors?: Array<{ message: string }>;
            };

            if (data.errors && data.errors.length > 0) {
              lastError = data.errors.map((e) => e.message).join(', ');
              continue;
            }

            const aboutProfile = data.data?.user_result_by_screen_name?.result?.about_profile;
            if (!aboutProfile) {
              lastError = 'Missing about_profile in response';
              continue;
            }

            return {
              success: true as const,
              aboutProfile: {
                accountBasedIn: aboutProfile.account_based_in,
                source: aboutProfile.source,
                createdCountryAccurate: aboutProfile.created_country_accurate,
                locationAccurate: aboutProfile.location_accurate,
                learnMoreUrl: aboutProfile.learn_more_url,
              },
              had404,
            };
          } catch (error) {
            lastError = error instanceof Error ? error.message : String(error);
          }
        }

        return {
          success: false as const,
          error: lastError ?? 'Unknown error fetching account details',
          had404,
        };
      };

      const { result } = await this.withRefreshedQueryIdsOn404(tryOnce);
      if (result.success) {
        return { success: true, aboutProfile: result.aboutProfile };
      }
      return { success: false, error: result.error };
    }
  }

  return TwitterClientUserLookup;
}
