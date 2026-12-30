import { captureStructure } from './capture-structure.js';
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
  const category = classifyReadError(errors.map((error) => error?.message).join(', '));
  return category === 'upstream' && has('50', '63') ? 'unavailable' : category;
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
  const required = errors.filter((error) => !isEmbeddedAuthorError(error));
  const embeddedFailure = required.length < errors.length;
  const bodyCategory = classifyReadError(body, status);
  const category = embeddedFailure && bodyCategory === 'unavailable' ? 'upstream' : bodyCategory;
  const graphQLError = required.length ? readErrorCode(required) : undefined;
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
    had404: status === 404 && errorCode === 'upstream' && !rejectedCursor && !embeddedFailure,
    compatibilityFailure,
    emptyBody: !body.trim(),
  };
}

// A missing author on a linked post must not disable the profile being
// collected. Match the complete link chain inside an explicit tweet result.
// A missing root author, unrelated path or session failure takes precedence.
function isEmbeddedAuthorError(error: ReadError): boolean {
  const path = error?.path;
  if (!Array.isArray(path) || readErrorCode([error]) !== 'unavailable') {
    return false;
  }
  const post = path.indexOf('tweet_results');
  if (post < 0 || path[post + 1] !== 'result') {
    return false;
  }
  let at = post + 2;
  if (path[at] === 'tweet') {
    at++;
  }
  const initial = at;
  while (at < path.length && path[at] !== 'core') {
    if (path[at] === 'legacy') {
      at++;
    }
    const link = path[at];
    if (
      (link !== 'quoted_status_result' &&
        link !== 'retweeted_status_result' &&
        link !== 'quoted_tweet_results' &&
        link !== 'retweeted_status_results' &&
        link !== 'reply_to_results') ||
      path[at + 1] !== 'result'
    ) {
      return false;
    }
    at += 2;
    if (path[at] === 'tweet') {
      at++;
    }
  }
  return (
    at > initial &&
    path[at + 1] === 'user_results' &&
    (path.length === at + 2 || (path[at + 2] === 'result' && path.length === at + 3))
  );
}

// Only relax the missing-author check on the exact linked post X identified.
// The outer tweet and every other linked identity still need to validate.
function unavailableLinkedPosts(instructions: unknown[], errors: ReadError[]) {
  const unavailable = new WeakSet<object>();
  for (const error of errors) {
    const path = error?.path;
    if (!path || !isEmbeddedAuthorError(error)) {
      continue;
    }
    const start = path.indexOf('instructions');
    if (start < 0) {
      continue;
    }
    let node: unknown = instructions;
    for (const key of path.slice(start + 1, path.lastIndexOf('core'))) {
      if (
        !node ||
        typeof node !== 'object' ||
        (typeof key !== 'string' && typeof key !== 'number') ||
        !Object.hasOwn(node, key)
      ) {
        node = undefined;
        break;
      }
      // Relay retains the raw linked post but tweetIdentity visits its
      // normalized copy. Follow the matching alias to that same object.
      const fields = node as Record<string, unknown>;
      if (key === 'quoted_tweet_results') {
        node = fields.quoted_status_result;
      } else if (key === 'retweeted_status_results') {
        node = fields.retweeted_status_result;
      } else {
        node = fields[String(key)];
      }
    }
    const linked = record(node);
    const user = record(record(linked?.core)?.user_results)?.result;
    if (linked && (user == null || (record(user)?.__typename === 'UserUnavailable' && !record(user)?.rest_id))) {
      unavailable.add(linked);
    }
  }
  return unavailable;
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
  if (!errors?.length) {
    return undefined;
  }
  // The caller still passes the original errors to captureTimelinePage,
  // so intact posts can be saved without granting a cursor or terminal proof.
  const required = errors.filter((error) => !isEmbeddedAuthorError(error));
  if (!required.length || onlyOptionalReadErrors(required)) {
    return undefined;
  }
  const errorCode = readErrorCode(required);
  return {
    success: false as const,
    error: required.map((error) => error?.message).join(', '),
    graphqlFailure: true as const,
    errorCode,
    had404:
      errorCode === 'upstream' &&
      !required.some((e) => CURSOR_REJECTED.test(e?.message ?? '')) &&
      isQueryCompatibilityError(required),
  };
}

// Keep just the failure origin for diagnostics. CLI output is restricted to
// fixed categories and sanitized messages, even on a GraphQL HTTP 200.
export function captureReadFailure(page: {
  error: string;
  errorCode?: ErrorCode;
  graphqlFailure?: true;
  profileFailure?: SearchResult['profileFailure'];
}): SearchResult {
  return {
    success: false,
    pageOutcome: 'invalid',
    error: page.error,
    errorCode: page.errorCode ?? classifyReadError(page.error),
    ...(page.graphqlFailure ? { graphqlFailure: true } : {}),
    ...(page.profileFailure ? { profileFailure: page.profileFailure } : {}),
  };
}

const TWEET_ENTRY_ID = /^tweet-([1-9]\d{0,19})$/;
const MODULE_POST_ID = /(?:^|-)tweet-([1-9]\d{0,19})$/;
const PROFILE_CONVERSATION_ID = /^profile-conversation-([1-9]\d{0,19})$/;
const FOLLOW_SUGGESTIONS_ID = /^who-to-follow-\d+$/;
const STABLE_ID = /^[1-9]\d{0,29}$/;
type EntryRole = 'direct' | 'context' | 'pin' | 'thread';

function promoted(entry: Record<string, unknown> | undefined) {
  return (
    entry?.promotedMetadata != null ||
    entry?.promoted_metadata != null ||
    entry?.tweetDisplayType === 'PromotedTweet' ||
    (typeof entry?.entryId === 'string' && entry.entryId.startsWith('promoted-'))
  );
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

// X can assign the conversation a synthetic ID unrelated to either post.
// On this layout only the final required row is the reply. Verify both the
// ordered list of post IDs and its link to the preceding, optional parent.
// A malformed declaration cannot fall back to guessing from the module ID.
function replyAnchor(moduleId: string, content: Record<string, unknown>, rows: unknown[]) {
  const token = PROFILE_CONVERSATION_ID.exec(moduleId)?.[1];
  if (!token) {
    return;
  }
  const metadata = record(content.metadata)?.conversationMetadata;
  if (metadata === undefined && !rows.some((r) => record(r)?.dispensable !== undefined)) {
    return { id: token };
  }
  const ids = record(metadata)?.allTweetIds;
  if (!Array.isArray(ids) || ids.length !== rows.length || ids.length < 2 || new Set(ids).size !== ids.length) {
    return;
  }
  for (const [i, raw] of rows.entries()) {
    const r = record(raw);
    const id = ids[i];
    const optional = i < rows.length - 1;
    if (
      typeof id !== 'string' ||
      !STABLE_ID.test(id) ||
      r?.entryId !== `${moduleId}-tweet-${id}` ||
      r.dispensable !== optional ||
      promoted(r) ||
      promoted(record(r.item)) ||
      promoted(record(r.content))
    ) {
      return;
    }
  }
  return { id: ids[ids.length - 1] as string, parent: ids[ids.length - 2] as string };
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
export function tweetIdentity(
  value: unknown,
  depth = 0,
  unavailable?: WeakSet<object>,
): Array<{ id: string; author: string }> | undefined {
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
    if (nested && unavailable?.has(nested)) {
      const id = nested.rest_id;
      if (
        typeof id !== 'string' ||
        !STABLE_ID.test(id) ||
        [result?.rest_id, record(nested.legacy)?.id_str].some((value) => value !== undefined && value !== id)
      ) {
        return undefined;
      }
      continue;
    }
    const found = tweetIdentity(result, depth + 1, unavailable);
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

const TOKEN_WHITESPACE = /\s/;
function cursorToken(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !TOKEN_WHITESPACE.test(value);
}

function cursorRole(id: unknown) {
  if (typeof id === 'string') {
    if (id.startsWith('cursor-bottom')) {
      return 'Bottom';
    }
    if (id.startsWith('cursor-top')) {
      return 'Top';
    }
  }
  return undefined;
}

// Keep the old two-entry hint separate from the specific three-instruction
// continuation response. No cursor text, target ID or user data leaves here.
// The caller has already rejected errors, malformed entries and mixed roles.
function searchStop(instructions: unknown[], requestCursor: string | undefined) {
  const end = record(instructions.at(-1));
  if (end?.type !== 'TimelineTerminateTimeline' || end.direction !== 'Bottom') {
    return {};
  }
  const first = record(instructions[0]);
  const second = record(instructions[1]);
  const added =
    instructions.length === 2 && first?.type === 'TimelineAddEntries' && Array.isArray(first.entries)
      ? first.entries
      : undefined;
  const replaced =
    instructions.length === 3 && first?.type === 'TimelineReplaceEntry' && second?.type === 'TimelineReplaceEntry';
  if (!added && !replaced) {
    return {};
  }
  const entries = added ?? [first?.entry, second?.entry];
  const top = record(entries[0]);
  const bottom = record(entries[1]);
  const newer = record(top?.content);
  const older = record(bottom?.content);
  if (
    newer?.cursorType !== 'Top' ||
    older?.cursorType !== 'Bottom' ||
    newer.value === requestCursor ||
    older.value === requestCursor ||
    newer.value === older.value
  ) {
    return {};
  }
  if (added) {
    return { emptySearchBoundary: true as const };
  }
  if (
    !cursorToken(requestCursor) ||
    !cursorToken(top?.entryId) ||
    !cursorToken(bottom?.entryId) ||
    newer.entryType !== 'TimelineTimelineCursor' ||
    newer.__typename !== 'TimelineTimelineCursor' ||
    older.entryType !== 'TimelineTimelineCursor' ||
    older.__typename !== 'TimelineTimelineCursor'
  ) {
    return {};
  }
  return { emptySearchBoundary: true as const, searchBoundary: 'replace_stop_v1' as const };
}

/** Strict capture parsing deliberately fails closed on an unrecognized timeline envelope or instruction. */
export function captureTimelinePage(
  instructions: unknown,
  requestCursor: string | undefined,
  options: ParseTweetsOptions & { replyAuthorId?: string },
  timeline?: 'likes' | 'bookmarks' | 'account' | 'search',
  errors: ReadError[] | boolean = false,
  envelope?: unknown,
): SearchResult {
  const optionalErrors = Array.isArray(errors) ? errors.length > 0 : errors;
  if (!Array.isArray(instructions) || instructions.length === 0) {
    return {
      success: false,
      pageOutcome: 'invalid',
      error: 'Missing or empty timeline instructions',
      errorCode: 'upstream',
      pageDiagnostic: {
        reason: Array.isArray(instructions) ? 'empty_instructions' : 'missing_instructions',
        ...captureStructure(instructions, timeline, requestCursor, optionalErrors, envelope),
        instructionCount: 0,
        entryCount: 0,
        unknownEntryCount: 0,
        bottomCursorCount: 0,
      },
    };
  }
  const unavailableLinked =
    Array.isArray(errors) && errors.length ? unavailableLinkedPosts(instructions, errors) : undefined;
  const membership = timeline === 'likes' || timeline === 'bookmarks';
  const allowUnavailableLikes = timeline === 'likes';
  const candidates: Array<{
    tweet: TweetData;
    identities: NonNullable<ReturnType<typeof tweetIdentity>>;
    role: EntryRole;
  }> = [];
  const authors = new Map<string, string>();
  const conflicts = new Set<string>();
  const suspect = new Set<string>();
  const pins = new Set<string>();
  const chronological = new Set<string>();
  // A Replies tab page can consist entirely of conversations. Keep the
  // parents for display, but only a matching author's actual replies count.
  const replyTargets = new Map<string, string | null>();
  // Keep provider order separately from the role-based output order. A
  // self-reply can occur both as an old parent and as a focal entry. Only
  // unambiguous positions are safe for dating a reply page.
  const replyPositions = new Map<string, boolean>();
  const unavailable = new Set<string>();
  const bottoms = new Set<string>();
  const cursorIds = new Map<string, 'Top' | 'Bottom'>();
  let topValue: string | undefined;
  let malformed = requestCursor !== undefined && !cursorToken(requestCursor);
  let malformedInstruction: unknown;
  let entryCount = 0;
  let unknownEntryCount = 0;
  let rejectedRecordCount = 0;
  let terminateBottom = false;
  const visitTweetItem = (value: unknown, role: EntryRole, expectedId?: string, focal = false): boolean => {
    const item = record(value);
    const result = record(record(item?.tweet_results)?.result);
    if (!result) {
      return false;
    }
    const identities = tweetIdentity(result, 0, unavailableLinked);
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
    const resolvedRole = promoted(item) ? 'context' : role;
    if (options.replyAuthorId) {
      replyPositions.set(
        tweet.id,
        !replyPositions.has(tweet.id) && (resolvedRole === 'direct' || (resolvedRole === 'thread' && focal)),
      );
    }
    if (
      options.replyAuthorId &&
      tweet.authorId === options.replyAuthorId &&
      (resolvedRole === 'direct' || resolvedRole === 'thread')
    ) {
      const raw = record(result.tweet) ?? result;
      const legacy = record(raw.legacy);
      const parent = tweet.inReplyToStatusId;
      if (parent != null && (typeof parent !== 'string' || !STABLE_ID.test(parent) || parent === tweet.id)) {
        conflicts.add(tweet.id);
        return false;
      }
      const repost =
        raw.retweeted_status_result != null ||
        legacy?.retweeted_status_result != null ||
        legacy?.retweeted_status_id_str != null;
      const target = repost ? null : (parent ?? null);
      if (replyTargets.has(tweet.id) && replyTargets.get(tweet.id) !== target) {
        conflicts.add(tweet.id);
      }
      replyTargets.set(tweet.id, target);
    }
    candidates.push({ tweet, identities, role: resolvedRole });
    return true;
  };
  const visitEntry = (entry: unknown, pageEvidence: boolean, replacementTarget?: unknown) => {
    entryCount++;
    const invalidEntry = () => {
      malformed = true;
      malformedInstruction ??= pageEvidence
        ? { type: 'TimelineAddEntries', entries: [entry] }
        : { type: 'TimelinePinEntry', entry };
      unknownEntryCount++;
    };
    const item = record(entry);
    const content = record(item?.content);
    if (!content) {
      invalidEntry();
      return;
    }
    const idRole = cursorRole(item?.entryId);
    const targetRole = cursorRole(replacementTarget);
    // A pin cannot supply pagination evidence. Only a legacy bottom entry
    // can imply its role. An explicit role must agree with both entry IDs.
    if (idRole || targetRole || content.cursorType !== undefined) {
      const role = content.cursorType === undefined && idRole === 'Bottom' ? idRole : content.cursorType;
      if (
        !pageEvidence ||
        (role !== 'Top' && role !== 'Bottom') ||
        (idRole && role !== idRole) ||
        (targetRole && role !== targetRole) ||
        (content.cursor_type !== undefined && content.cursor_type !== role.toUpperCase()) ||
        (content.entryType !== undefined && content.entryType !== 'TimelineTimelineCursor') ||
        (content.__typename !== undefined && content.__typename !== 'TimelineTimelineCursor') ||
        content.itemContent !== undefined ||
        content.items !== undefined ||
        content.item !== undefined ||
        content.tweet_results !== undefined ||
        !cursorToken(content.value)
      ) {
        invalidEntry();
        return;
      }
      for (const id of [item?.entryId, replacementTarget]) {
        if (id === undefined) {
          continue;
        }
        if (!cursorToken(id) || id.startsWith('tweet-') || (cursorIds.has(id) && cursorIds.get(id) !== role)) {
          invalidEntry();
          return;
        }
        cursorIds.set(id, role);
      }
      if (role === 'Bottom' && !bottoms.has(content.value) && content.value !== topValue) {
        bottoms.add(content.value);
      } else if (role === 'Top' && topValue === undefined && !bottoms.has(content.value)) {
        topValue = content.value;
      } else {
        invalidEntry();
      }
      return;
    }
    if (content.itemContent !== undefined) {
      const entryKey = typeof item?.entryId === 'string' ? item.entryId : undefined;
      const entryId = entryKey ? TWEET_ENTRY_ID.exec(entryKey)?.[1] : undefined;
      const tweetItem = record(content.itemContent);
      const directEntry = Boolean(
        pageEvidence &&
          !promoted(item) &&
          !promoted(content) &&
          !promoted(tweetItem) &&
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
      if (membership && entryKey?.startsWith('tweet-') && (!entryId || (pageEvidence && !directEntry))) {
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
      const role =
        promoted(item) || promoted(content) ? 'context' : pageEvidence ? (directEntry ? 'direct' : 'context') : 'pin';
      if (!visitTweetItem(content.itemContent, role, entryId)) {
        rejectedRecordCount++;
        invalidEntry();
      }
      return;
    }
    const wrappedItem = record(content.item)?.itemContent;
    if (wrappedItem !== undefined) {
      if (!visitTweetItem(wrappedItem, 'context')) {
        rejectedRecordCount++;
        invalidEntry();
      }
      return;
    }
    if (Array.isArray(content.items) && content.items.length > 0) {
      if (timeline === 'account' && isFollowSuggestions(item?.entryId, content)) {
        return;
      }
      // Threads can contain a real account's self-replies alongside older
      // parents. Keep the thread visible, but never count it as an ordered
      // run of known posts. All other modules are supplemental context.
      const thread =
        !membership &&
        pageEvidence &&
        !promoted(item) &&
        !promoted(content) &&
        content.entryType === 'TimelineTimelineModule' &&
        content.displayType === 'VerticalConversation';
      const anchor =
        options.replyAuthorId && thread && typeof item?.entryId === 'string'
          ? replyAnchor(item.entryId, content, content.items)
          : undefined;
      const firstRow = candidates.length;
      for (const rawItem of content.items) {
        const moduleItem = record(rawItem);
        const value =
          record(moduleItem?.item)?.itemContent ?? moduleItem?.itemContent ?? record(moduleItem?.content)?.itemContent;
        const rowId =
          typeof moduleItem?.entryId === 'string' ? MODULE_POST_ID.exec(moduleItem.entryId)?.[1] : undefined;
        const role =
          thread &&
          rowId &&
          !promoted(moduleItem) &&
          !promoted(record(moduleItem?.item)) &&
          !promoted(record(moduleItem?.content))
            ? 'thread'
            : 'context';
        const focal =
          role === 'thread' &&
          anchor !== undefined &&
          anchor.id === rowId &&
          (anchor.parent !== undefined ||
            moduleItem?.entryId === `profile-conversation-${rowId}-tweet-${rowId}` ||
            moduleItem?.entryId === `conversation-tweet-${rowId}` ||
            moduleItem?.entryId === `tweet-${rowId}`);
        if (!visitTweetItem(value, role, rowId, focal)) {
          rejectedRecordCount++;
          invalidEntry();
        }
      }
      // Even matching entry IDs cannot turn an older parent displayed with
      // a newer reply into a reliable lower bound for this conversation.
      if (anchor) {
        const rows = candidates.slice(firstRow);
        if (
          rows.some(({ tweet }) => tweet.inReplyToStatusId === anchor.id) ||
          (anchor.parent &&
            (rows.length !== content.items.length ||
              rows.some((r) => r.role !== 'thread') ||
              rows.at(-1)?.tweet.inReplyToStatusId !== anchor.parent))
        ) {
          replyPositions.set(anchor.id, false);
        }
      }
      return;
    }
    // A cursor or tweet shape we do not understand could hide records or continuation.
    invalidEntry();
  };
  for (const [position, value] of instructions.entries()) {
    const instruction = record(value);
    if (!instruction) {
      malformedInstruction ??= value;
      malformed = true;
      continue;
    }
    const { type } = instruction;
    if (
      (instruction.entry !== undefined && type !== 'TimelineReplaceEntry' && type !== 'TimelinePinEntry') ||
      (instruction.entries !== undefined && type !== undefined && type !== 'TimelineAddEntries') ||
      (instruction.entryIdToReplace !== undefined && type !== 'TimelineReplaceEntry')
    ) {
      malformedInstruction ??= value;
      malformed = true;
    }
    if ((type === undefined || type === 'TimelineAddEntries') && Array.isArray(instruction.entries)) {
      for (const entry of instruction.entries) {
        visitEntry(entry, true);
      }
    } else if (type === 'TimelineReplaceEntry' || type === 'TimelinePinEntry') {
      visitEntry(instruction.entry, type === 'TimelineReplaceEntry', instruction.entryIdToReplace);
    } else if (type === 'TimelineTerminateTimeline') {
      if (instruction.direction === 'Bottom') {
        if (terminateBottom) {
          malformedInstruction ??= value;
          malformed = true;
        }
        terminateBottom = true;
      } else if (instruction.direction !== 'Top') {
        malformedInstruction ??= value;
        malformed = true;
      }
    } else if (type !== 'TimelineClearCache' || position !== 0) {
      // A leading clear is common. A later reset makes all earlier cursor
      // evidence ambiguous, including a previous explicit bottom stop.
      malformedInstruction ??= value;
      malformed = true;
    }
  }
  const tweets = new Map<string, TweetData>();
  const contextTweets = new Map<string, TweetData>();
  const threadTweets = new Map<string, TweetData>();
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
    if (role === 'context' || role === 'thread' || (membership && role !== 'direct')) {
      (role === 'thread' ? threadTweets : contextTweets).set(tweet.id, tweet);
      continue;
    }
    if (role === 'pin' && chronological.has(tweet.id)) {
      continue;
    }
    if (role === 'direct' && pins.has(tweet.id) && !chronological.has(tweet.id)) {
      tweets.delete(tweet.id);
    }
    tweets.set(tweet.id, tweet);
    (role === 'pin' ? pins : chronological).add(tweet.id);
    unavailable.delete(tweet.id);
  }
  for (const id of conflicts) {
    unavailable.delete(id);
  }
  for (const id of tweets.keys()) {
    contextTweets.delete(id);
    threadTweets.delete(id);
  }
  for (const id of threadTweets.keys()) {
    contextTweets.delete(id);
  }
  if (membership) {
    for (const id of tweets.keys()) {
      membershipEntries.push({ entryId: `tweet-${id}`, postId: id, role: 'direct' });
    }
    for (const id of unavailable) {
      membershipEntries.push({ entryId: `tweet-${id}`, postId: id, role: 'unavailable' });
    }
  }
  const resultTweets = [...tweets.values()];
  if (!membership) {
    resultTweets.push(...threadTweets.values(), ...contextTweets.values());
  }
  const contextOnlyMembership = membership && membershipEntries.length === 0 && contextTweets.size > 0;
  const pinnedPostIds = [...pins].filter((id) => !chronological.has(id));
  const replies = options.replyAuthorId
    ? new Set(
        resultTweets
          .filter(
            (t) =>
              t.inReplyToStatusId &&
              replyTargets.get(t.id) === t.inReplyToStatusId &&
              !pinnedPostIds.includes(t.id) &&
              !contextTweets.has(t.id),
          )
          .map((t) => t.id),
      )
    : undefined;
  const pageMetadata = {
    ...(replies
      ? {
          replyPostIds: [...replies],
          replyEntryIds: [...replyPositions].flatMap(([id, focal]) => (focal && replies.has(id) ? [id] : [])),
        }
      : {}),
    ...(unavailable.size > 0 ? { unavailablePostIds: [...unavailable] } : {}),
    ...(!membership && pinnedPostIds.length > 0 ? { pinnedPostIds } : {}),
    ...(!membership && contextTweets.size > 0 ? { contextPostIds: [...contextTweets.keys()] } : {}),
    ...(threadTweets.size > 0 ? { threadPostIds: [...threadTweets.keys()] } : {}),
    ...(membership ? { membershipEntries, contextTweets: [...contextTweets.values()] } : {}),
  };
  const diagnostic = (reason: PageDiagnostic['reason']): PageDiagnostic => ({
    reason,
    ...captureStructure(instructions, timeline, requestCursor, optionalErrors, envelope, malformedInstruction),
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
    topValue !== undefined &&
    bottoms.size === 1 &&
    entryCount === 2 &&
    !candidates.length
      ? searchStop(instructions, requestCursor)
      : {}),
    ...(rejectedRecordCount ? { rejectedRecordCount: Math.min(rejectedRecordCount, 10_000) } : {}),
  });
  if (
    conflicts.size ||
    malformed ||
    optionalErrors ||
    contextOnlyMembership ||
    (!membership &&
      terminateBottom &&
      !chronological.size &&
      !replies?.size &&
      (contextTweets.size || threadTweets.size)) ||
    // The Replies tab is separate from the chronological account feed. It
    // never infers completion from a missing cursor or from parents alone.
    (replies !== undefined && ((!terminateBottom && !bottoms.size) || (!!resultTweets.length && !replies.size))) ||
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
