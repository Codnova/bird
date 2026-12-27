import type {
  ErrorCode,
  GraphqlTweetResult,
  MembershipEntry,
  PageDiagnostic,
  SearchResult,
  TweetData,
} from './twitter-client-types.js';
import { mapTweetResult, type ParseTweetsOptions, unwrapTweetResult } from './twitter-client-utils.js';

export interface CaptureOptions {
  /** Fetch a single whole upstream page rather than limiting the number of returned tweets. */
  capturePage?: boolean;
  cursor?: string;
}

export interface ReadError {
  message?: string;
  code?: number | string;
  extensions?: { code?: number | string };
  path?: unknown[];
}

const RATE_LIMIT_ERROR = /\bHTTP 429\b|rate.limit|too many requests/i;

// Match explicit login challenges. A target account being unavailable or a
// generic query failure is not evidence that the reader needs verification.
const VERIFICATION_ERROR =
  /\b(?:your account (?:has been |is )(?:temporarily )?locked|your account requires verification|(?:please |must |need to )verify your (?:account|identity)|account verification (?:is )?required|challenge required)\b/i;

// Only explicit directions for the signed-in reader qualify. A generic
// failure, a protected target or discussion of account verification does not.
const ACCOUNT_LOCK =
  /\b(?:this account (?:has been|is) (?:temporarily )?locked|account (?:lock|challenge)|(?:twitter|x)\.com\/account\/access)\b/i;
const ACCESS_CHALLENGE =
  /\b(?:verify (?:that )?you(?:'re|’re| are) (?:a )?human(?: to continue)?|(?:please |must |need to )?complete (?:the |this |a )?(?:security|verification|captcha) (?:challenge|check) to (?:continue|unlock|regain access)|(?:unlock|restore access to) your account (?:by |at |on |to )|your account (?:is|has been) (?:temporarily )?restricted[. ]+(?:please )?(?:verify|confirm))\b/i;
function verificationPrompt(message: string) {
  return VERIFICATION_ERROR.test(message) || ACCESS_CHALLENGE.test(message);
}

const AUTH_ERROR =
  /\bHTTP 401\b|missing required credentials|not authenticated|invalid or expired token|could not authenticate|authentication required|login required|\bunauthorized\b/i;

const DENIED_ERROR = /\bHTTP 403\b|access denied|not authorized|forbidden/i;

const UNAVAILABLE_ERROR =
  /user (?:@\S+ )?(?:not found|has been suspended|unavailable)|account (?:not found|suspended)/i;

export function classifyReadError(error: string, status?: number): ErrorCode {
  if (verificationPrompt(error)) {
    return 'verification_required';
  }
  if (status === 429) {
    return 'rate_limit';
  }
  if (status === 401) {
    return 'auth';
  }
  if (status === 403) {
    return 'access_denied';
  }
  if (RATE_LIMIT_ERROR.test(error)) {
    return 'rate_limit';
  }
  if (AUTH_ERROR.test(error)) {
    return 'auth';
  }
  if (DENIED_ERROR.test(error)) {
    return 'access_denied';
  }
  if (UNAVAILABLE_ERROR.test(error)) {
    return 'unavailable';
  }
  return 'upstream';
}

const QUERY_COMPATIBILITY_ERROR =
  /query:\s*unspecified|graphql.validation|(?:variable|rawQuery).{0,80}must be defined/i;
export function isQueryCompatibilityError(errors: ReadError[]): boolean {
  return errors.some(
    (error) =>
      error?.extensions?.code === 'GRAPHQL_VALIDATION_FAILED' || QUERY_COMPATIBILITY_ERROR.test(error?.message ?? ''),
  );
}

// A GraphQL response can carry an outer code and a more specific nested
// code together. Do not let the first generic code hide a login challenge.
export function readErrorCode(errors: ReadError[]): ErrorCode {
  const codes = new Set<string>();
  for (const error of errors) {
    const message = typeof error?.message === 'string' ? error.message : '';
    if (verificationPrompt(message)) {
      return 'verification_required';
    }
    for (const value of [error?.code, error?.extensions?.code]) {
      if (typeof value !== 'number' && typeof value !== 'string') {
        continue;
      }
      const code = String(value).trim().toUpperCase();
      if (code === '326' && ACCOUNT_LOCK.test(message)) {
        return 'verification_required';
      }
      codes.add(code);
    }
  }
  const has = (...values: string[]) => values.some((value) => codes.has(value));
  if (
    has(
      'ACCOUNT_VERIFICATION_REQUIRED',
      'CHALLENGE_REQUIRED',
      'LOGIN_CHALLENGE_REQUIRED',
      'ACCOUNT_CHALLENGE_REQUIRED',
      'CAPTCHA_REQUIRED',
    )
  ) {
    return 'verification_required';
  }
  if (has('88', 'RATE_LIMITED')) {
    return 'rate_limit';
  }
  if (has('32', '89', '215', 'UNAUTHENTICATED')) {
    return 'auth';
  }
  if (has('220', 'FORBIDDEN')) {
    return 'access_denied';
  }
  if (has('50', '63')) {
    return 'unavailable';
  }
  return classifyReadError(errors.map((error) => error?.message).join(', '));
}

const ERROR_BODY_BYTES = 8 * 1024;
const CURSOR_REJECTED =
  /\b(?:invalid|expired|rejected)\s+(?:(?:the|a|this|pagination|timeline|bottom|search)\s+)*cursor\b|\bcursor\s+(?:(?:value|parameter|token|is|was|has|been)\s+)*(?:invalid|expired|rejected)\b/i;

/** Bound reads of provider failures. Keep the body only in memory for classification. */
export async function readHttpFailure(response: Response) {
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let remaining = ERROR_BODY_BYTES;
  let body = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), 1000);
    });
    while (reader && remaining > 0) {
      const next = await Promise.race([reader.read(), deadline]);
      if (!next || next.done) {
        break;
      }
      const chunk = next.value.subarray(0, remaining);
      body += decoder.decode(chunk, { stream: true });
      remaining -= chunk.byteLength;
    }
    body += decoder.decode();
  } catch {
    // The response status still classifies a failed or broken body read.
  } finally {
    clearTimeout(timer);
    void reader?.cancel().catch(() => {});
  }
  const status = response.status;
  let errors: ReadError[] = [];
  try {
    const parsed = JSON.parse(body) as { errors?: ReadError[] } | null;
    if (Array.isArray(parsed?.errors)) {
      errors = parsed.errors;
    }
  } catch {
    // Some provider failures are plain text, HTML or truncated at the read bound.
  }
  const category = classifyReadError(body, status);
  const graphQLError = errors.length ? readErrorCode(errors) : undefined;
  const errorCode =
    graphQLError && (category === 'upstream' || graphQLError === 'verification_required') ? graphQLError : category;
  // An expired page token cannot be repaired by refreshing operation IDs.
  // Some provider responses use a 404 or include a generic validation error.
  const rejectedCursor = body.includes('Variable "$cursor"') || CURSOR_REJECTED.test(body);
  const compatibilityFailure =
    !rejectedCursor &&
    errorCode === 'upstream' &&
    (isQueryCompatibilityError(errors) ||
      errors.some(
        (error) => error?.path?.includes('rawQuery') && error.message?.toLowerCase().includes('must be defined'),
      ));
  let error = `HTTP ${status}`;
  if (errorCode === 'upstream') {
    if (rejectedCursor) {
      error += ': Upstream rejected cursor';
    } else if (body.includes('Variable "$count"')) {
      error += ': Variable "$count" rejected';
    } else if (compatibilityFailure) {
      error += ': Query: Unspecified';
    }
  }
  return {
    success: false as const,
    error,
    errorCode,
    had404: status === 404 && errorCode === 'upstream' && !rejectedCursor,
    compatibilityFailure,
  };
}

/** Optional annotation errors cannot attest coverage, but leave independent post data intact. */
export function onlyOptionalReadErrors(errors: ReadError[]): boolean {
  if (!errors.length || readErrorCode(errors) !== 'upstream' || isQueryCompatibilityError(errors)) {
    return false;
  }
  return errors.every((error) => {
    const path = error?.path;
    if (!error || error.code !== undefined || error.extensions?.code !== undefined || !Array.isArray(path)) {
      return false;
    }
    return (
      (path.includes('result') && ['is_translatable', 'birdwatch_pivot'].includes(String(path.at(-1)))) ||
      (path.length === 2 &&
        path[0] === 'metadata' &&
        path[1] === 'optionalField' &&
        error.message === 'Optional annotation unavailable')
    );
  });
}

export function requiredReadFailure(errors: ReadError[] | undefined) {
  if (!errors?.length || onlyOptionalReadErrors(errors)) {
    return undefined;
  }
  const errorCode = readErrorCode(errors);
  return {
    success: false as const,
    error: errors.map((error) => error?.message).join(', '),
    graphqlFailure: true as const,
    errorCode,
    had404:
      errorCode === 'upstream' &&
      !errors.some((e) => CURSOR_REJECTED.test(e?.message ?? '')) &&
      isQueryCompatibilityError(errors),
  };
}

// Keep just the failure origin for diagnostics. CLI output is restricted to
// fixed categories and sanitized messages, even on a GraphQL HTTP 200.
export function captureReadFailure(page: {
  error: string;
  errorCode?: ErrorCode;
  graphqlFailure?: true;
}): SearchResult {
  return {
    success: false,
    pageOutcome: 'invalid',
    error: page.error,
    errorCode: page.errorCode ?? classifyReadError(page.error),
    ...(page.graphqlFailure ? { graphqlFailure: true } : {}),
  };
}

const TWEET_ENTRY_ID = /^tweet-([1-9]\d{0,19})$/;
const FOLLOW_SUGGESTIONS_ID = /^who-to-follow-\d+$/;
const STABLE_ID = /^[1-9]\d{0,29}$/;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function linkedTweetResults(tweet: Record<string, unknown> | undefined) {
  return [
    tweet?.quoted_status_result,
    record(tweet?.legacy)?.retweeted_status_result,
    tweet?.retweeted_status_result,
  ].map((link) => record(record(link)?.result));
}

function suspectPostIds(value: unknown, depth = 0): string[] {
  const wrapper = record(value);
  const tweet = record(wrapper?.tweet) ?? wrapper;
  const ids = [wrapper?.rest_id, tweet?.rest_id, record(tweet?.legacy)?.id_str].filter(
    (id): id is string => typeof id === 'string' && STABLE_ID.test(id),
  );
  if (depth < 8) {
    for (const linked of linkedTweetResults(tweet)) {
      if (linked) {
        ids.push(...suspectPostIds(linked, depth + 1));
      }
    }
  }
  return ids;
}

/** Capture compares numeric identities before mapping or discarding duplicate records. */
export function tweetIdentity(value: unknown, depth = 0): Array<{ id: string; author: string }> | undefined {
  const wrapper = record(value);
  const tweet = record(wrapper?.tweet) ?? wrapper;
  const id = tweet?.rest_id;
  const legacy = record(tweet?.legacy);
  const user = record(record(record(tweet?.core)?.user_results)?.result);
  const author = user?.rest_id;
  if (typeof id !== 'string' || !STABLE_ID.test(id) || typeof author !== 'string' || !STABLE_ID.test(author)) {
    return undefined;
  }
  if (
    [wrapper?.rest_id, legacy?.id_str].some((value) => value !== undefined && value !== id) ||
    [legacy?.user_id_str, record(user?.legacy)?.id_str].some((value) => value !== undefined && value !== author)
  ) {
    return undefined;
  }
  const identities = [{ id, author }];
  if (depth >= 8) {
    return identities;
  }
  for (const result of linkedTweetResults(tweet)) {
    const nested = record(result?.tweet) ?? result;
    // Withheld context can carry an ID without any readable post body or author.
    if (nested?.core === undefined && nested?.legacy === undefined) {
      continue;
    }
    const found = tweetIdentity(result, depth + 1);
    if (!found) {
      return undefined;
    }
    identities.push(...found);
  }
  return identities;
}

// UserTweets can insert a "Who to follow" module between posts. Recognize
// only the user-only form. Mixed or unknown modules still need normal parsing.
function isFollowSuggestions(entryId: unknown, content: Record<string, unknown>): boolean {
  return (
    typeof entryId === 'string' &&
    FOLLOW_SUGGESTIONS_ID.test(entryId) &&
    content.entryType === 'TimelineTimelineModule' &&
    content.__typename === 'TimelineTimelineModule' &&
    content.cursorType === undefined &&
    content.value === undefined &&
    Array.isArray(content.items) &&
    content.items.length > 0 &&
    content.items.every((child) => {
      const row = record(child);
      const item = record(record(row?.item)?.itemContent);
      return (
        typeof row?.entryId === 'string' &&
        row.entryId.startsWith(`${entryId}-user-`) &&
        row.itemContent === undefined &&
        row.content === undefined &&
        item?.itemType === 'TimelineUser' &&
        item.__typename === 'TimelineUser' &&
        item.tweet_results === undefined &&
        item.cursorType === undefined &&
        record(record(item.user_results)?.result)?.__typename === 'User'
      );
    })
  );
}

/** Strict capture parsing deliberately fails closed on an unrecognized timeline envelope or instruction. */
export function captureTimelinePage(
  instructions: unknown,
  requestCursor: string | undefined,
  options: ParseTweetsOptions,
  timeline?: 'likes' | 'bookmarks' | 'account' | 'search',
  optionalErrors = false,
): SearchResult {
  if (!Array.isArray(instructions) || instructions.length === 0) {
    return {
      success: false,
      pageOutcome: 'invalid',
      error: 'Missing or empty timeline instructions',
      errorCode: 'upstream',
      pageDiagnostic: {
        reason: Array.isArray(instructions) ? 'empty_instructions' : 'missing_instructions',
        instructionCount: 0,
        entryCount: 0,
        unknownEntryCount: 0,
        bottomCursorCount: 0,
      },
    };
  }
  const membership = timeline === 'likes' || timeline === 'bookmarks';
  const allowUnavailableLikes = timeline === 'likes';
  const candidates: Array<{
    tweet: TweetData;
    identities: NonNullable<ReturnType<typeof tweetIdentity>>;
    role: 'direct' | 'context' | 'pin';
  }> = [];
  const authors = new Map<string, string>();
  const conflicts = new Set<string>();
  const suspect = new Set<string>();
  const pins = new Set<string>();
  const chronological = new Set<string>();
  const unavailable = new Set<string>();
  const bottoms = new Set<string>();
  let malformed = false;
  let entryCount = 0;
  let unknownEntryCount = 0;
  let rejectedRecordCount = 0;
  let terminateBottom = false;
  let topCount = 0;
  const visitTweetItem = (value: unknown, role: 'direct' | 'context' | 'pin', expectedId?: string): boolean => {
    const item = record(value);
    const result = record(record(item?.tweet_results)?.result);
    if (!result) {
      return false;
    }
    const identities = tweetIdentity(result);
    if (!identities) {
      for (const id of suspectPostIds(result)) {
        suspect.add(id);
      }
      if (expectedId !== undefined) {
        suspect.add(expectedId);
      }
      return false;
    }
    for (const { id, author } of identities) {
      const previous = authors.get(id);
      if (previous !== undefined && previous !== author) {
        conflicts.add(id);
      }
      authors.set(id, author);
    }
    const tweet = mapTweetResult(unwrapTweetResult(result as GraphqlTweetResult), options);
    if (expectedId !== undefined && identities[0]?.id !== expectedId) {
      conflicts.add(expectedId);
      if (identities[0]) {
        conflicts.add(identities[0].id);
      }
      return false;
    }
    if (!tweet) {
      return false;
    }
    candidates.push({ tweet, identities, role });
    return true;
  };
  const visitEntry = (entry: unknown, pageEvidence: boolean) => {
    entryCount++;
    const invalidEntry = () => {
      malformed = true;
      unknownEntryCount++;
    };
    const item = record(entry);
    const content = record(item?.content);
    if (!content) {
      invalidEntry();
      return;
    }
    const bottomEntry = typeof item?.entryId === 'string' && item.entryId.startsWith('cursor-bottom');
    // A pin cannot supply pagination evidence. Never silently skip a post
    // attached to something claiming to be a cursor.
    if (bottomEntry || content.cursorType !== undefined) {
      if (
        !pageEvidence ||
        content.itemContent !== undefined ||
        content.items !== undefined ||
        content.item !== undefined ||
        (content.cursorType !== undefined && content.cursorType !== 'Top' && content.cursorType !== 'Bottom')
      ) {
        invalidEntry();
        return;
      }
    }
    if (content.cursorType === 'Bottom' || bottomEntry) {
      if (
        typeof content.value === 'string' &&
        content.value.length > 0 &&
        (content.cursorType === 'Bottom' || content.cursorType === undefined)
      ) {
        bottoms.add(content.value);
      } else {
        invalidEntry();
      }
      return;
    }
    if (content.cursorType === 'Top' && typeof content.value === 'string' && content.value.length > 0) {
      topCount++;
      return;
    }
    if (content.itemContent !== undefined) {
      const entryKey = typeof item?.entryId === 'string' ? item.entryId : undefined;
      const entryId = entryKey ? TWEET_ENTRY_ID.exec(entryKey)?.[1] : undefined;
      const tweetItem = record(content.itemContent);
      const directMembership = Boolean(
        pageEvidence &&
          entryId &&
          (content.entryType === undefined || content.entryType === 'TimelineTimelineItem') &&
          (content.__typename === undefined || content.__typename === 'TimelineTimelineItem') &&
          (tweetItem?.itemType === undefined || tweetItem.itemType === 'TimelineTweet') &&
          (tweetItem?.__typename === undefined || tweetItem.__typename === 'TimelineTweet') &&
          content.item === undefined &&
          content.items === undefined &&
          content.cursorType === undefined &&
          content.value === undefined,
      );
      if (membership && entryKey?.startsWith('tweet-') && (!entryId || (pageEvidence && !directMembership))) {
        rejectedRecordCount++;
        invalidEntry();
        return;
      }
      const results = record(tweetItem?.tweet_results);
      // X emits this exact empty result for a known, but unreadable, liked post. Restrict
      // acceptance to an explicit, direct TimelineTweet entry with an unambiguous ID.
      if (
        allowUnavailableLikes &&
        pageEvidence &&
        entryId &&
        content.entryType === 'TimelineTimelineItem' &&
        content.__typename === 'TimelineTimelineItem' &&
        content.item === undefined &&
        content.items === undefined &&
        content.cursorType === undefined &&
        content.value === undefined &&
        tweetItem?.itemType === 'TimelineTweet' &&
        tweetItem.__typename === 'TimelineTweet' &&
        tweetItem.tweetDisplayType === 'Tweet' &&
        results &&
        Object.keys(results).length === 0
      ) {
        unavailable.add(entryId);
        return;
      }
      const role = pageEvidence ? (membership && !directMembership ? 'context' : 'direct') : 'pin';
      if (!visitTweetItem(content.itemContent, role, entryId)) {
        rejectedRecordCount++;
        invalidEntry();
      }
      return;
    }
    const wrappedItem = record(content.item)?.itemContent;
    if (wrappedItem !== undefined) {
      if (!visitTweetItem(wrappedItem, membership ? 'context' : pageEvidence ? 'direct' : 'pin')) {
        rejectedRecordCount++;
        invalidEntry();
      }
      return;
    }
    if (Array.isArray(content.items) && content.items.length > 0) {
      if (timeline === 'account' && isFollowSuggestions(item?.entryId, content)) {
        return;
      }
      for (const rawItem of content.items) {
        const moduleItem = record(rawItem);
        const value =
          record(moduleItem?.item)?.itemContent ?? moduleItem?.itemContent ?? record(moduleItem?.content)?.itemContent;
        if (!visitTweetItem(value, membership ? 'context' : pageEvidence ? 'direct' : 'pin')) {
          rejectedRecordCount++;
          invalidEntry();
        }
      }
      return;
    }
    // A cursor or tweet shape we do not understand could hide records or continuation.
    invalidEntry();
  };
  for (const value of instructions) {
    const instruction = record(value);
    if (!instruction) {
      malformed = true;
      continue;
    }
    const { type } = instruction;
    if ((type === undefined || type === 'TimelineAddEntries') && Array.isArray(instruction.entries)) {
      for (const entry of instruction.entries) {
        visitEntry(entry, true);
      }
    } else if (type === 'TimelineReplaceEntry' || type === 'TimelinePinEntry') {
      visitEntry(instruction.entry, type === 'TimelineReplaceEntry');
    } else if (type === 'TimelineTerminateTimeline') {
      if (instruction.direction === 'Bottom') {
        terminateBottom = true;
      } else if (instruction.direction !== 'Top') {
        malformed = true;
      }
    } else if (type !== 'TimelineClearCache') {
      // Unknown instructions may conceal posts or cursors. Never checkpoint past them.
      malformed = true;
    }
  }
  const tweets = new Map<string, TweetData>();
  const contextTweets = new Map<string, TweetData>();
  const membershipEntries: MembershipEntry[] = [];
  for (const id of suspect) {
    if (authors.has(id)) {
      conflicts.add(id);
    }
  }
  for (const { tweet, identities, role } of candidates) {
    if (identities.some(({ id }) => conflicts.has(id))) {
      rejectedRecordCount++;
      continue;
    }
    if (membership && role !== 'direct') {
      contextTweets.set(tweet.id, tweet);
      continue;
    }
    tweets.set(tweet.id, tweet);
    (role === 'pin' ? pins : chronological).add(tweet.id);
    unavailable.delete(tweet.id);
  }
  for (const id of conflicts) {
    unavailable.delete(id);
  }
  if (membership) {
    for (const id of tweets.keys()) {
      membershipEntries.push({ entryId: `tweet-${id}`, postId: id, role: 'direct' });
      contextTweets.delete(id);
    }
    for (const id of unavailable) {
      membershipEntries.push({ entryId: `tweet-${id}`, postId: id, role: 'unavailable' });
    }
  }
  const resultTweets = [...tweets.values()];
  const contextOnlyMembership = membership && membershipEntries.length === 0 && contextTweets.size > 0;
  const pinnedPostIds = [...pins].filter((id) => !chronological.has(id));
  const pageMetadata = {
    ...(unavailable.size > 0 ? { unavailablePostIds: [...unavailable] } : {}),
    ...(!membership && pinnedPostIds.length > 0 ? { pinnedPostIds } : {}),
    ...(membership ? { membershipEntries, contextTweets: [...contextTweets.values()] } : {}),
  };
  const diagnostic = (reason: PageDiagnostic['reason']): PageDiagnostic => ({
    reason,
    instructionCount: Math.min(instructions.length, 10_000),
    entryCount: Math.min(entryCount, 10_000),
    unknownEntryCount: Math.min(unknownEntryCount, 10_000),
    bottomCursorCount: Math.min(bottoms.size, 10_000),
    // Keep this invalid. Only an independent author/date query can resolve
    // the contradiction. Do not return either opaque cursor to the caller.
    ...(timeline === 'search' &&
    reason === 'conflicting_cursors' &&
    !optionalErrors &&
    !rejectedRecordCount &&
    terminateBottom &&
    topCount === 1 &&
    bottoms.size === 1 &&
    entryCount === 2 &&
    !candidates.length
      ? { emptySearchBoundary: true as const }
      : {}),
    ...(rejectedRecordCount ? { rejectedRecordCount: Math.min(rejectedRecordCount, 10_000) } : {}),
  });
  if (
    conflicts.size ||
    malformed ||
    optionalErrors ||
    contextOnlyMembership ||
    bottoms.size > 1 ||
    (terminateBottom && bottoms.size > 0) ||
    // Missing pagination data cannot authorize removing previously observed memberships.
    (!terminateBottom && bottoms.size === 0 && (membership || chronological.size === 0))
  ) {
    return {
      success: false,
      tweets: resultTweets,
      ...pageMetadata,
      pageOutcome: 'invalid',
      error: 'Unrecognized, incomplete or conflicting timeline instructions',
      errorCode: 'upstream',
      pageDiagnostic: diagnostic(
        conflicts.size
          ? 'conflicting_identity'
          : malformed
            ? 'malformed_instructions'
            : bottoms.size > 1 || (terminateBottom && bottoms.size > 0)
              ? 'conflicting_cursors'
              : optionalErrors
                ? 'optional_field_error'
                : contextOnlyMembership
                  ? 'no_direct_membership_evidence'
                  : 'no_terminal_evidence',
      ),
    };
  }
  const nextCursor = [...bottoms][0];
  if (nextCursor !== undefined) {
    return {
      success: true,
      tweets: resultTweets,
      ...pageMetadata,
      nextCursor,
      pageOutcome: nextCursor === requestCursor ? 'stalled' : 'continuation',
      ...(nextCursor === requestCursor ? { pageDiagnostic: diagnostic('repeated_cursor') } : {}),
    };
  }
  return {
    success: true,
    tweets: resultTweets,
    ...pageMetadata,
    pageOutcome: 'terminal',
    terminalEvidence: terminateBottom ? 'bottom' : 'inferred',
  };
}
