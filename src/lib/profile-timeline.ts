const STABLE_ID = /^[1-9]\d{0,29}$/;
const EPOCH_MS = /^\d{1,16}$/;

type Row = Record<string, unknown>;
export type ProfileOperation = 'UserTweets' | 'UserTweetsAndReplies' | 'UserRepliesTimeline';
type Timeline =
  | { ok: true; instructions: unknown; format: 'classic' | 'relay' }
  | { ok: false; reason: 'unavailable' | 'identity_conflict' | 'missing_instructions' };

function row(value: unknown): Row | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : undefined;
}

// Never silently choose between conflicting spellings. The capture parser treats
// a malformed row as incomplete and can still retain other readable entries.
function alias(target: Row, key: string, value: unknown): boolean {
  if (value === undefined) {
    return true;
  }
  if (target[key] !== undefined) {
    return target[key] === value;
  }
  target[key] = value;
  return true;
}

function relayTweetResults(input: unknown, depth = 0): unknown {
  const results = row(input);
  const result = row(results?.result);
  if (!results || !result) {
    return input;
  }
  const tweet = row(result.tweet) ?? result;
  if (depth > 8 || (results.rest_id !== undefined && results.rest_id !== tweet.rest_id)) {
    return null;
  }
  // Withheld links may contain only a stable ID. Inventing a legacy object
  // would turn them into malformed posts for the shared identity validator.
  if (depth > 0 && tweet.core === undefined && tweet.details === undefined && tweet.legacy === undefined) {
    return input;
  }
  const details = row(tweet.details);
  const counts = row(tweet.counts);
  const legacy = { ...row(tweet.legacy) };
  const reply = row(tweet.reply_to_results);
  const parent = row(reply?.result);
  if (
    !alias(legacy, 'full_text', details?.full_text) ||
    !alias(legacy, 'in_reply_to_status_id_str', reply?.rest_id) ||
    !alias(legacy, 'in_reply_to_status_id_str', parent?.rest_id) ||
    !alias(legacy, 'in_reply_to_status_id_str', row(parent?.tweet)?.rest_id)
  ) {
    return null;
  }
  const parentId = legacy.in_reply_to_status_id_str;
  if (parentId != null && (typeof parentId !== 'string' || !STABLE_ID.test(parentId) || parentId === tweet.rest_id)) {
    return null;
  }
  const ms = details?.created_at_ms;
  if (ms !== undefined) {
    const time = typeof ms === 'string' && EPOCH_MS.test(ms) ? Number(ms) : ms;
    if (typeof time !== 'number' || !Number.isSafeInteger(time) || time <= 0 || time > 8.64e15) {
      return null;
    }
    // Classic timestamps may only specify the second. Preserve the more
    // precise observation, but never move a post across a time boundary.
    const prior =
      legacy.created_at === undefined
        ? time
        : typeof legacy.created_at === 'string'
          ? Date.parse(legacy.created_at)
          : NaN;
    if (Math.floor(prior / 1000) !== Math.floor(time / 1000) || (prior !== time && prior % 1000 && time % 1000)) {
      return null;
    }
    legacy.created_at = new Date(Math.max(prior, time)).toISOString();
  }
  for (const key of ['favorite_count', 'retweet_count', 'reply_count', 'quote_count', 'bookmark_count']) {
    if (legacy[key] === undefined && typeof counts?.[key] === 'number') {
      legacy[key] = counts[key];
    }
  }
  const normalized: Row = { ...tweet, legacy };
  for (const [target, sourceKey, key] of [
    [normalized, 'quoted_tweet_results', 'quoted_status_result'],
    [normalized, 'retweeted_status_results', 'retweeted_status_result'],
    [legacy, 'retweeted_status_results', 'retweeted_status_result'],
  ] as const) {
    const link = target[sourceKey];
    if (link == null) {
      continue;
    }
    const nested = relayTweetResults(link, depth + 1);
    if (!nested || !alias(target, key, nested)) {
      return null;
    }
  }
  return { ...results, result: tweet === result ? normalized : { ...result, tweet: normalized } };
}

function relayContent(input: unknown): unknown {
  const content = row(input);
  if (!content) {
    return input;
  }
  const out = { ...content };
  const cursor = content.cursor_type;
  if (
    !alias(out, 'entryType', content.__typename) ||
    !alias(out, 'cursorType', cursor === 'BOTTOM' ? 'Bottom' : cursor === 'TOP' ? 'Top' : cursor) ||
    !alias(
      out,
      'displayType',
      content.display_type === 'VERTICAL_CONVERSATION' ? 'VerticalConversation' : content.display_type,
    )
  ) {
    return null;
  }
  const item = row(content.itemContent);
  if (item) {
    const mapped = { ...item };
    if (
      !alias(mapped, 'itemType', item.__typename) ||
      !alias(mapped, 'tweetDisplayType', item.display_type === 'PROMOTED_TWEET' ? 'PromotedTweet' : item.display_type)
    ) {
      return null;
    }
    if (item.tweet_results !== undefined) {
      mapped.tweet_results = relayTweetResults(item.tweet_results);
    }
    out.itemContent = mapped;
  }
  return out;
}

function relayEntry(input: unknown): unknown {
  const entry = row(input);
  if (!entry) {
    return input;
  }
  const out = { ...entry };
  if (!alias(out, 'entryId', entry.entry_id)) {
    return null;
  }
  const content = row(relayContent(entry.content));
  if (!content) {
    return null;
  }
  if (Array.isArray(content.items)) {
    content.items = content.items.map((value: unknown) => {
      const child = row(value);
      if (!child) {
        return value;
      }
      const normalized = { ...child, item: relayContent(child.item) };
      return alias(normalized, 'entryId', child.entry_id) ? normalized : null;
    });
  }
  out.content = content;
  return out;
}

function relayInstruction(input: unknown): unknown {
  const instruction = row(input);
  if (!instruction) {
    return input;
  }
  const out = { ...instruction };
  if (!alias(out, 'type', instruction.__typename) || typeof out.type !== 'string') {
    return null;
  }
  if (Array.isArray(instruction.entries)) {
    out.entries = instruction.entries.map(relayEntry);
  }
  if (instruction.entry !== undefined) {
    out.entry = relayEntry(instruction.entry);
  }
  if (out.direction === 'BOTTOM') {
    out.direction = 'Bottom';
  }
  if (out.direction === 'TOP') {
    out.direction = 'Top';
  }
  return out;
}

// Screen names can change hands. The Relay query selects a User node's global
// ID, and can omit rest_id. Never use authors in a conversation as proof.
function matchesUser(user: Row, expected: string): boolean {
  if (!STABLE_ID.test(expected)) {
    return false;
  }
  if (user.rest_id !== undefined && user.rest_id !== expected) {
    return false;
  }
  if (user.id === undefined) {
    return user.rest_id === expected;
  }
  return user.id === expected || user.id === Buffer.from(`User:${expected}`).toString('base64');
}

/** Read only the requested profile surface. Cursors from other tabs are unrelated. */
export function readProfileTimeline(data: unknown, operation: ProfileOperation, expectedId: string): Timeline {
  const root = row(row(data)?.data);
  const missing = { ok: false, reason: 'missing_instructions' } as const;
  const conflict = { ok: false, reason: 'identity_conflict' } as const;
  if (!root) {
    return missing;
  }
  const relay = root.user_result_by_screen_name !== undefined;
  if (relay && root.user !== undefined) {
    return conflict;
  }
  const user = row(row(relay ? root.user_result_by_screen_name : root.user)?.result);
  if (!user) {
    return missing;
  }
  if (user.__typename === 'UserUnavailable') {
    return { ok: false, reason: 'unavailable' };
  }
  if (user.__typename !== undefined && user.__typename !== 'User') {
    return missing;
  }
  if (relay ? !matchesUser(user, expectedId) : user.rest_id !== undefined && user.rest_id !== expectedId) {
    return conflict;
  }

  const field =
    operation === 'UserRepliesTimeline' ? 'profile_user_replies_timeline' : 'profile_with_replies_timeline_v2';
  const timeline = row(relay ? user[field] : user.timeline);
  const instructions = row(timeline?.timeline)?.instructions;
  if (!Array.isArray(instructions)) {
    return missing;
  }
  return relay
    ? { ok: true, instructions: instructions.map(relayInstruction), format: 'relay' }
    : { ok: true, instructions, format: 'classic' };
}
