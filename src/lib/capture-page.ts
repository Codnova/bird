import type { ErrorCode, GraphqlTweetResult, PageDiagnostic, SearchResult, TweetData } from './twitter-client-types.js';
import { mapTweetResult, type ParseTweetsOptions, unwrapTweetResult } from './twitter-client-utils.js';

export interface CaptureOptions {
  /** Fetch a single whole upstream page rather than limiting the number of returned tweets. */
  capturePage?: boolean;
  cursor?: string;
}

const RATE_LIMIT_ERROR = /\bHTTP 429\b|rate.limit|too many requests/i;

const AUTH_ERROR =
  /\bHTTP 401\b|missing required credentials|not authenticated|invalid or expired token|could not authenticate/i;

const DENIED_ERROR = /\bHTTP 403\b|access denied|not authorized|forbidden/i;

const UNAVAILABLE_ERROR =
  /user (?:@\S+ )?(?:not found|has been suspended|unavailable)|account (?:not found|suspended)/i;

export function classifyReadError(error: string, status?: number): ErrorCode {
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
export function isQueryCompatibilityError(
  errors: Array<{ message?: string; extensions?: { code?: string } }>,
): boolean {
  return errors.some(
    (error) =>
      error.extensions?.code === 'GRAPHQL_VALIDATION_FAILED' || QUERY_COMPATIBILITY_ERROR.test(error.message ?? ''),
  );
}

export function readErrorCode(
  errors: Array<{ message?: string; code?: number; extensions?: { code?: string } }>,
): ErrorCode {
  const codes = errors.map((error) => error.code ?? error.extensions?.code);
  if (codes.some((code) => code === 88 || code === 'RATE_LIMITED')) {
    return 'rate_limit';
  }
  if (codes.some((code) => code === 32 || code === 89 || code === 215 || code === 'UNAUTHENTICATED')) {
    return 'auth';
  }
  if (codes.some((code) => code === 220 || code === 'FORBIDDEN')) {
    return 'access_denied';
  }
  if (codes.some((code) => code === 50 || code === 63)) {
    return 'unavailable';
  }
  return classifyReadError(errors.map((error) => error.message).join(', '));
}

const TWEET_ENTRY_ID = /^tweet-([1-9]\d{0,19})$/;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** Strict capture parsing deliberately fails closed on an unrecognized timeline envelope or instruction. */
export function captureTimelinePage(
  instructions: unknown,
  requestCursor: string | undefined,
  options: ParseTweetsOptions,
  /** Only owner-bound Likes consumers preserve opaque membership IDs. */
  allowUnavailableLikes = false,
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
  const tweets = new Map<string, TweetData>();
  const unavailable = new Set<string>();
  const bottoms = new Set<string>();
  let malformed = false;
  let entryCount = 0;
  let unknownEntryCount = 0;
  let hasPageTweets = false;
  let terminateBottom = false;
  const visitTweetItem = (value: unknown, pageEvidence: boolean, expectedId?: string): boolean => {
    const item = record(value);
    const result = record(record(item?.tweet_results)?.result);
    if (!result) {
      return false;
    }
    const tweet = mapTweetResult(unwrapTweetResult(result as GraphqlTweetResult), options);
    if (!tweet || (expectedId !== undefined && tweet.id !== expectedId)) {
      return false;
    }
    tweets.set(tweet.id, tweet);
    unavailable.delete(tweet.id);
    hasPageTweets ||= pageEvidence;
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
      return;
    }
    if (content.itemContent !== undefined) {
      const entryId =
        allowUnavailableLikes && typeof item?.entryId === 'string' ? TWEET_ENTRY_ID.exec(item.entryId)?.[1] : undefined;
      if (allowUnavailableLikes && typeof item?.entryId === 'string' && item.entryId.startsWith('tweet-') && !entryId) {
        invalidEntry();
        return;
      }
      const tweetItem = record(content.itemContent);
      const results = record(tweetItem?.tweet_results);
      // X emits this exact empty result for a known, but unreadable, liked post. Restrict
      // acceptance to an explicit, direct TimelineTweet entry with an unambiguous ID.
      if (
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
        if (!tweets.has(entryId)) {
          unavailable.add(entryId);
        }
        hasPageTweets ||= pageEvidence;
        return;
      }
      if (!visitTweetItem(content.itemContent, pageEvidence, entryId)) {
        invalidEntry();
      }
      return;
    }
    const wrappedItem = record(content.item)?.itemContent;
    if (wrappedItem !== undefined) {
      if (!visitTweetItem(wrappedItem, pageEvidence)) {
        invalidEntry();
      }
      return;
    }
    if (Array.isArray(content.items) && content.items.length > 0) {
      for (const rawItem of content.items) {
        const moduleItem = record(rawItem);
        const value =
          record(moduleItem?.item)?.itemContent ?? moduleItem?.itemContent ?? record(moduleItem?.content)?.itemContent;
        if (!visitTweetItem(value, pageEvidence)) {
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
  const resultTweets = [...tweets.values()];
  const opaqueMembership = unavailable.size > 0 ? { unavailablePostIds: [...unavailable] } : {};
  const diagnostic = (reason: PageDiagnostic['reason']): PageDiagnostic => ({
    reason,
    instructionCount: Math.min(instructions.length, 10_000),
    entryCount: Math.min(entryCount, 10_000),
    unknownEntryCount: Math.min(unknownEntryCount, 10_000),
    bottomCursorCount: Math.min(bottoms.size, 10_000),
  });
  if (
    malformed ||
    bottoms.size > 1 ||
    (terminateBottom && bottoms.size > 0) ||
    (!terminateBottom && bottoms.size === 0 && !hasPageTweets)
  ) {
    return {
      success: false,
      tweets: resultTweets,
      ...opaqueMembership,
      pageOutcome: 'invalid',
      error: 'Unrecognized, incomplete or conflicting timeline instructions',
      errorCode: 'upstream',
      pageDiagnostic: diagnostic(
        malformed
          ? 'malformed_instructions'
          : bottoms.size > 1 || (terminateBottom && bottoms.size > 0)
            ? 'conflicting_cursors'
            : 'no_terminal_evidence',
      ),
    };
  }
  const nextCursor = [...bottoms][0];
  if (nextCursor !== undefined) {
    return {
      success: true,
      tweets: resultTweets,
      ...opaqueMembership,
      nextCursor,
      pageOutcome: nextCursor === requestCursor ? 'stalled' : 'continuation',
      ...(nextCursor === requestCursor ? { pageDiagnostic: diagnostic('repeated_cursor') } : {}),
    };
  }
  return { success: true, tweets: resultTweets, ...opaqueMembership, pageOutcome: 'terminal' };
}
