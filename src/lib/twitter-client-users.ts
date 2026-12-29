import { readErrorCode, readHttpFailure } from './capture-page.js';
import { normalizeHandle } from './normalize-handle.js';
import type { AbstractConstructor, Mixin, TwitterClientBase } from './twitter-client-base.js';
import { TWITTER_API_BASE } from './twitter-client-constants.js';
import { buildFollowingFeatures } from './twitter-client-features.js';
import type { CurrentUserResult, FollowingResult, TwitterUser } from './twitter-client-types.js';
import { extractCursorFromInstructions, parseUsersFromInstructions } from './twitter-client-utils.js';

const USER_ID_REGEX = /^\d+$/;
const OWNER_ID_REGEX = /^[1-9]\d*$/;

type RestUser = {
  id_str?: string;
  id?: string | number;
  screen_name?: string;
  name?: string;
  description?: string;
  followers_count?: number;
  friends_count?: number;
  verified?: boolean;
  profile_image_url_https?: string;
  created_at?: string;
};

type IdentityOptions = { singleAttempt?: boolean };

type IdentityFields = {
  user_id?: string;
  user_id_str?: string;
  id_str?: string;
  id?: string | number;
  screen_name?: string;
  name?: string;
};

function confirmsOwner(id: unknown, ...records: (IdentityFields | undefined)[]): boolean {
  if (typeof id !== 'string' || !OWNER_ID_REGEX.test(id)) {
    return false;
  }
  // Never use an imprecise JSON number as proof of a long account ID.
  return records.every(
    (record) =>
      !record ||
      [record.id, record.id_str, record.user_id, record.user_id_str].every(
        (value) => value === undefined || value === id || (Number.isSafeInteger(value) && String(value) === id),
      ),
  );
}

export interface TwitterClientUserMethods {
  getCurrentUser(options?: IdentityOptions): Promise<CurrentUserResult>;
  getFollowing(userId: string, count?: number, cursor?: string): Promise<FollowingResult>;
  getFollowers(userId: string, count?: number, cursor?: string): Promise<FollowingResult>;
}

export function withUsers<TBase extends AbstractConstructor<TwitterClientBase>>(
  Base: TBase,
): Mixin<TBase, TwitterClientUserMethods> {
  abstract class TwitterClientUsers extends Base {
    // biome-ignore lint/complexity/noUselessConstructor lint/suspicious/noExplicitAny: TS mixin constructor requirement.
    constructor(...args: any[]) {
      super(...args);
    }

    private async getFollowingQueryIds(): Promise<string[]> {
      const primary = await this.getQueryId('Following');
      return Array.from(new Set([primary, 'BEkNpEt5pNETESoqMsTEGA']));
    }

    private async getFollowersQueryIds(): Promise<string[]> {
      const primary = await this.getQueryId('Followers');
      return Array.from(new Set([primary, 'kuFUYP9eV1FPoEy4N-pi7w']));
    }

    private parseUsersFromRestResponse(users: RestUser[] | undefined): TwitterUser[] {
      return (users ?? [])
        .map((u) => {
          const id = typeof u.id_str === 'string' ? u.id_str : typeof u.id === 'number' ? String(u.id) : null;
          const username = typeof u.screen_name === 'string' ? u.screen_name : null;
          if (!id || !username) {
            return null;
          }
          return {
            id,
            username,
            name: typeof u.name === 'string' && u.name.length > 0 ? u.name : username,
            description: typeof u.description === 'string' ? u.description : undefined,
            followersCount: typeof u.followers_count === 'number' ? u.followers_count : undefined,
            followingCount: typeof u.friends_count === 'number' ? u.friends_count : undefined,
            isBlueVerified: typeof u.verified === 'boolean' ? u.verified : undefined,
            profileImageUrl: typeof u.profile_image_url_https === 'string' ? u.profile_image_url_https : undefined,
            createdAt: typeof u.created_at === 'string' ? u.created_at : undefined,
          };
        })
        .filter((u) => u !== null);
    }

    private async getFollowersViaRest(userId: string, count: number, cursor?: string): Promise<FollowingResult> {
      const params = new URLSearchParams({
        user_id: userId,
        count: String(count),
        skip_status: 'true',
        include_user_entities: 'false',
      });

      if (cursor) {
        params.set('cursor', cursor);
      }

      const urls = [
        `https://x.com/i/api/1.1/followers/list.json?${params.toString()}`,
        `https://api.twitter.com/1.1/followers/list.json?${params.toString()}`,
      ];

      let lastError: string | undefined;

      for (const url of urls) {
        try {
          const response = await this.fetchWithTimeout(url, {
            method: 'GET',
            headers: this.getHeaders(),
          });

          if (!response.ok) {
            const text = await response.text();
            lastError = `HTTP ${response.status}: ${text.slice(0, 200)}`;
            continue;
          }

          const data = (await response.json()) as {
            users?: RestUser[];
            next_cursor_str?: string;
          };

          const users = this.parseUsersFromRestResponse(data.users);
          const nextCursor = data.next_cursor_str && data.next_cursor_str !== '0' ? data.next_cursor_str : undefined;

          return { success: true, users, nextCursor };
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
        }
      }

      return { success: false, error: lastError ?? 'Unknown error fetching followers' };
    }

    private async getFollowingViaRest(userId: string, count: number, cursor?: string): Promise<FollowingResult> {
      const params = new URLSearchParams({
        user_id: userId,
        count: String(count),
        skip_status: 'true',
        include_user_entities: 'false',
      });

      if (cursor) {
        params.set('cursor', cursor);
      }

      const urls = [
        `https://x.com/i/api/1.1/friends/list.json?${params.toString()}`,
        `https://api.twitter.com/1.1/friends/list.json?${params.toString()}`,
      ];

      let lastError: string | undefined;

      for (const url of urls) {
        try {
          const response = await this.fetchWithTimeout(url, {
            method: 'GET',
            headers: this.getHeaders(),
          });

          if (!response.ok) {
            const text = await response.text();
            lastError = `HTTP ${response.status}: ${text.slice(0, 200)}`;
            continue;
          }

          const data = (await response.json()) as {
            users?: RestUser[];
            next_cursor_str?: string;
          };

          const users = this.parseUsersFromRestResponse(data.users);
          const nextCursor = data.next_cursor_str && data.next_cursor_str !== '0' ? data.next_cursor_str : undefined;

          return { success: true, users, nextCursor };
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
        }
      }

      return { success: false, error: lastError ?? 'Unknown error fetching following' };
    }

    /**
     * Fetch the account associated with the current cookies
     */
    async getCurrentUser({ singleAttempt = false }: IdentityOptions = {}): Promise<CurrentUserResult> {
      // The authenticated account-switcher endpoint is explicit about which sessions are valid.
      // With only the session's auth_token and ct0, a single valid account identifies its owner.
      // Never guess from a public profile or free-form HTML, or choose among multiple valid accounts.
      const multiUrl = 'https://x.com/i/api/1.1/account/multi/list.json';
      const candidateUrls = [
        multiUrl,
        'https://x.com/i/api/account/settings.json',
        'https://api.twitter.com/1.1/account/settings.json',
        'https://x.com/i/api/account/verify_credentials.json?skip_status=true&include_entities=false',
        'https://api.twitter.com/1.1/account/verify_credentials.json?skip_status=true&include_entities=false',
      ];
      let lastError: string | undefined;

      const acceptedUser = (id: unknown, handle: unknown, name: unknown): CurrentUserResult | undefined => {
        const username = typeof handle === 'string' ? normalizeHandle(handle) : null;
        if (typeof id !== 'string' || !USER_ID_REGEX.test(id) || !username) {
          return undefined;
        }
        this.clientUserId = id;
        return { success: true, user: { id, username, name: typeof name === 'string' && name ? name : username } };
      };

      // Recovery checks have their own single-read contract, independent of
      // the command's general attempt ceiling and compatibility fallbacks.
      for (const url of singleAttempt ? [multiUrl] : candidateUrls) {
        try {
          const response = await this.fetchWithTimeout(url, { method: 'GET', headers: this.getHeaders() });
          if (!response.ok) {
            const failure = await readHttpFailure(response);
            if (failure.errorCode !== 'upstream') {
              return { success: false, error: failure.error, errorCode: failure.errorCode };
            }
            if (singleAttempt || (this.captureTransport && response.status >= 500)) {
              return failure;
            }
            lastError = `HTTP ${response.status}`;
            continue;
          }

          const data = (await response.json()) as IdentityFields & {
            users?: Array<IdentityFields & { is_auth_valid?: boolean }>;
            user?: IdentityFields;
            error?: unknown;
            errors?: Array<{ message?: string; code?: number }>;
          };
          if (data.errors?.length) {
            const errorCode = readErrorCode(data.errors);
            return { success: false, error: 'Could not determine current user', errorCode };
          }
          if (
            singleAttempt &&
            (response.status !== 200 ||
              data.error !== undefined ||
              (data.errors !== undefined && !Array.isArray(data.errors)))
          ) {
            return { success: false, error: 'Invalid identity response', errorCode: 'upstream' };
          }
          if (url === multiUrl) {
            if (!Array.isArray(data.users)) {
              // A changed response contract is not an authenticated identity.
              lastError = 'Could not determine current user from response';
              continue;
            }
            const validAccounts = data.users.filter((u) => u?.is_auth_valid === true);
            if (data.users.length !== 1 || validAccounts.length !== 1) {
              return { success: false, error: 'Authenticated account is missing or ambiguous', errorCode: 'auth' };
            }
            const user = validAccounts[0];
            if (singleAttempt && !confirmsOwner(user.user_id, user, data, data.user)) {
              return { success: false, error: 'Authenticated account is missing or ambiguous', errorCode: 'auth' };
            }
            const result = acceptedUser(user.user_id, user.screen_name, user.name);
            if (result) {
              return result;
            }
            return { success: false, error: 'Could not determine current user from response', errorCode: 'auth' };
          }

          const ids = [data.user_id, data.user_id_str, data.id_str, data.user?.id_str, data.user?.id].flatMap((id) => {
            if (typeof id === 'string') {
              return [id];
            }
            return Number.isSafeInteger(id) ? [String(id)] : [];
          });
          if (new Set(ids).size > 1) {
            return { success: false, error: 'Authenticated account is missing or ambiguous', errorCode: 'auth' };
          }
          const result = acceptedUser(ids[0], data.screen_name ?? data.user?.screen_name, data.name ?? data.user?.name);
          if (result) {
            return result;
          }
          lastError = 'Could not determine current user from response';
        } catch {
          lastError = 'Could not determine current user from response';
          if (this.captureTransport) {
            return { success: false, error: lastError, errorCode: 'upstream' };
          }
        }
      }
      return { success: false, error: lastError ?? 'Unknown error fetching current user', errorCode: 'upstream' };
    }

    /**
     * Get users that a user is following
     */
    async getFollowing(userId: string, count = 20, cursor?: string): Promise<FollowingResult> {
      const variables: Record<string, unknown> = {
        userId,
        count,
        includePromotedContent: false,
      };

      if (cursor) {
        variables.cursor = cursor;
      }

      const features = buildFollowingFeatures();

      const params = new URLSearchParams({
        variables: JSON.stringify(variables),
        features: JSON.stringify(features),
      });

      const tryOnce = async () => {
        let lastError: string | undefined;
        let had404 = false;
        const queryIds = await this.getFollowingQueryIds();

        for (const queryId of queryIds) {
          const url = `${TWITTER_API_BASE}/${queryId}/Following?${params.toString()}`;

          try {
            const response = await this.fetchWithTimeout(url, {
              method: 'GET',
              headers: this.getHeaders(),
            });

            if (response.status === 404) {
              had404 = true;
              lastError = `HTTP ${response.status}`;
              continue;
            }

            if (!response.ok) {
              const text = await response.text();
              return { success: false as const, error: `HTTP ${response.status}: ${text.slice(0, 200)}`, had404 };
            }

            const data = (await response.json()) as {
              data?: {
                user?: {
                  result?: {
                    timeline?: {
                      timeline?: {
                        instructions?: Array<{ type?: string; entries?: Array<unknown> }>;
                      };
                    };
                  };
                };
              };
              errors?: Array<{ message: string }>;
            };

            if (data.errors && data.errors.length > 0) {
              return { success: false as const, error: data.errors.map((e) => e.message).join(', '), had404 };
            }

            const instructions = data.data?.user?.result?.timeline?.timeline?.instructions;
            const users = parseUsersFromInstructions(instructions);
            const nextCursor = extractCursorFromInstructions(
              instructions as Array<{ entries?: Array<{ content?: unknown }> }> | undefined,
            );

            return { success: true as const, users, nextCursor, had404 };
          } catch (error) {
            lastError = error instanceof Error ? error.message : String(error);
          }
        }

        return { success: false as const, error: lastError ?? 'Unknown error fetching following', had404 };
      };

      const { result, refreshed } = await this.withRefreshedQueryIdsOn404(tryOnce);
      if (result.success) {
        return { success: true, users: result.users, nextCursor: result.nextCursor };
      }

      if (refreshed) {
        // GraphQL Following can also return 404 (queryId churn / endpoint flakiness).
        // Fallback to the internal v1.1 REST endpoint used by the web client (cookie-auth; no dev API key).
        const restAttempt = await this.getFollowingViaRest(userId, count, cursor);
        if (restAttempt.success) {
          return restAttempt;
        }
      }

      return { success: false, error: result.error };
    }

    /**
     * Get users that follow a user
     */
    async getFollowers(userId: string, count = 20, cursor?: string): Promise<FollowingResult> {
      const variables: Record<string, unknown> = {
        userId,
        count,
        includePromotedContent: false,
      };

      if (cursor) {
        variables.cursor = cursor;
      }

      const features = buildFollowingFeatures();

      const params = new URLSearchParams({
        variables: JSON.stringify(variables),
        features: JSON.stringify(features),
      });

      const tryOnce = async () => {
        let lastError: string | undefined;
        let had404 = false;
        const queryIds = await this.getFollowersQueryIds();

        for (const queryId of queryIds) {
          const url = `${TWITTER_API_BASE}/${queryId}/Followers?${params.toString()}`;

          try {
            const response = await this.fetchWithTimeout(url, {
              method: 'GET',
              headers: this.getHeaders(),
            });

            if (response.status === 404) {
              had404 = true;
              lastError = `HTTP ${response.status}`;
              continue;
            }

            if (!response.ok) {
              const text = await response.text();
              return { success: false as const, error: `HTTP ${response.status}: ${text.slice(0, 200)}`, had404 };
            }

            const data = (await response.json()) as {
              data?: {
                user?: {
                  result?: {
                    timeline?: {
                      timeline?: {
                        instructions?: Array<{ type?: string; entries?: Array<unknown> }>;
                      };
                    };
                  };
                };
              };
              errors?: Array<{ message: string }>;
            };

            if (data.errors && data.errors.length > 0) {
              return { success: false as const, error: data.errors.map((e) => e.message).join(', '), had404 };
            }

            const instructions = data.data?.user?.result?.timeline?.timeline?.instructions;
            const users = parseUsersFromInstructions(instructions);
            const nextCursor = extractCursorFromInstructions(
              instructions as Array<{ entries?: Array<{ content?: unknown }> }> | undefined,
            );

            return { success: true as const, users, nextCursor, had404 };
          } catch (error) {
            lastError = error instanceof Error ? error.message : String(error);
          }
        }

        return { success: false as const, error: lastError ?? 'Unknown error fetching followers', had404 };
      };

      const { result, refreshed } = await this.withRefreshedQueryIdsOn404(tryOnce);
      if (result.success) {
        return { success: true, users: result.users, nextCursor: result.nextCursor };
      }

      if (refreshed) {
        // GraphQL Followers regularly returns 404 (queryId churn / endpoint flakiness).
        // Fallback to the internal v1.1 REST endpoint used by the web client (cookie-auth; no dev API key).
        const restAttempt = await this.getFollowersViaRest(userId, count, cursor);
        if (restAttempt.success) {
          return restAttempt;
        }
      }

      return { success: false, error: result.error };
    }
  }

  return TwitterClientUsers;
}
