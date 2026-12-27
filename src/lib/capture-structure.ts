// Version 1 is a numeric vocabulary, never a copy or hash of provider text.
// Keep both tables ordered. Adding or reordering tokens requires a new version.
const fields = (
  'instructions data user list result timeline tweets_timeline bookmark_timeline_v2 bookmark_collection_timeline ' +
  'search_by_raw_query search_timeline type direction entries entry entryId content entryType __typename displayType ' +
  'itemContent item items itemType cursorType value tweetDisplayType promotedMetadata promoted_metadata tweet_results ' +
  'tweet rest_id legacy id_str user_id_str full_text core user_results screen_name quoted_status_result ' +
  'retweeted_status_result note_tweet note_tweet_results text envelope'
).split(' ');
const labels = (
  'TimelineAddEntries TimelineReplaceEntry TimelinePinEntry TimelineTerminateTimeline TimelineClearCache ' +
  'TimelineTimelineItem TimelineTimelineModule TimelineTimelineCursor VerticalConversation Top Bottom TimelineTweet ' +
  'TimelineUser PromotedTweet Tweet TweetWithVisibilityResults User UserUnavailable'
).split(' ');
// Only show anonymous field types at structural boundaries. For example, an
// unknown module carrying an array differs from one with a nested object.
const structural = new Set([
  '',
  'envelope',
  'data',
  'timeline',
  'instructions',
  'entries',
  'entry',
  'content',
  'items',
  'itemContent',
  'tweet_results',
]);
const timelines = ['list', 'account', 'search', 'likes', 'bookmarks'] as const;
type Timeline = Exclude<(typeof timelines)[number], 'list'>;
const MAX_TOKENS = 2048;
const MAX_DEPTH = 24;
const idPattern = /^[1-9]\d{0,29}$/;
const entryPattern = /^(.*-)?tweet-([1-9]\d{0,19})$/;
const followPattern = /^who-to-follow-(\d+)(-user-.*)?$/;
const enumFields = new Set([
  'type',
  '__typename',
  'direction',
  'entryType',
  'displayType',
  'itemType',
  'cursorType',
  'tweetDisplayType',
]);

enum Token {
  Null,
  Number,
  Boolean,
  Empty,
  String,
  Array,
  Object,
  Label,
  ID,
  Tweet,
  ModuleTweet,
  Cursor,
  BottomEntry,
  Promoted,
  Follow,
  FollowUser,
}

// Only the fact that a cursor exists and equality within one page are retained.
// The same applies to relationships between entry, tweet, and author IDs.
function encode(
  instructions: unknown,
  timeline: Timeline | undefined,
  cursor: string | undefined,
  errors: boolean,
  envelope?: unknown,
) {
  const out = [1, timelines.indexOf(timeline ?? 'list'), Number(!!errors), Number(!!cursor), 0];
  const ids = new Map<string, number>();
  const cursors = new Map<string, number>();
  function ref(map: Map<string, number>, value: string) {
    const n = map.get(value) ?? map.size + 1;
    map.set(value, n);
    return n;
  }
  if (cursor) {
    ref(cursors, cursor);
  }
  function string(s: string, key: string) {
    if (!s) {
      out.push(Token.Empty);
    } else if (key === 'value') {
      out.push(Token.Cursor, ref(cursors, s));
    } else if ((key === 'rest_id' || key === 'id_str' || key === 'user_id_str') && idPattern.test(s)) {
      out.push(Token.ID, ref(ids, s));
    } else if (key === 'entryId' && s.length <= 256) {
      const tweet = entryPattern.exec(s);
      const follow = followPattern.exec(s);
      if (s.startsWith('cursor-bottom')) {
        out.push(Token.BottomEntry);
      } else if (s.startsWith('promoted-')) {
        out.push(Token.Promoted);
      } else if (tweet) {
        out.push(tweet[1] ? Token.ModuleTweet : Token.Tweet, ref(ids, tweet[2]));
      } else if (follow) {
        out.push(follow[2] ? Token.FollowUser : Token.Follow, ref(ids, follow[1]));
      } else {
        out.push(Token.String);
      }
    } else if (enumFields.has(key) && labels.includes(s)) {
      out.push(Token.Label, labels.indexOf(s));
    } else {
      out.push(Token.String);
    }
  }
  // Container lengths make even a cut-short prefix decodable. Iterate a fixed
  // field list, so neither unknown provider keys nor arbitrary metadata escape.
  function visit(value: unknown, key: string, depth: number) {
    if (depth >= MAX_DEPTH) {
      out[4] = 1;
      out.push(Token.Null);
    } else if (typeof value === 'string') {
      string(value, key);
    } else if (value && typeof value === 'object') {
      const start = out.length;
      if (Array.isArray(value)) {
        out.push(Token.Array, 0);
        for (const item of value) {
          if (out.length > MAX_TOKENS - 2) {
            out[4] = 1;
            break;
          }
          visit(item, key, depth + 1);
          out[start + 1]++;
        }
      } else {
        out.push(Token.Object, 0);
        for (const [n, field] of fields.entries()) {
          if (!Object.hasOwn(value, field)) {
            continue;
          }
          if (out.length > MAX_TOKENS - 3) {
            out[4] = 1;
            break;
          }
          out.push(n);
          visit((value as Record<string, unknown>)[field], field, depth + 1);
          out[start + 1]++;
        }
        if (structural.has(key)) {
          let count = 0;
          for (const name in value) {
            if (!Object.hasOwn(value, name) || fields.includes(name)) {
              continue;
            }
            if (out.length > MAX_TOKENS - 3 || count === 3) {
              out[4] = 1;
              break;
            }
            const unknown = (value as Record<string, unknown>)[name];
            const kind = unknown && typeof unknown === 'object' ? (Array.isArray(unknown) ? [] : {}) : unknown;
            out.push(fields.length + count++);
            visit(kind, '', depth + 1);
            out[start + 1]++;
          }
        }
      }
    } else {
      out.push(typeof value === 'number' ? Token.Number : typeof value === 'boolean' ? Token.Boolean : Token.Null);
    }
  }
  // A misplaced top-level instructions field must not become parser input.
  const root = instructions === undefined ? { envelope } : { instructions };
  visit(root, '', 0);
  return out;
}

export function captureStructure(
  instructions: unknown,
  timeline: Timeline | undefined,
  cursor: string | undefined,
  errors: boolean,
  envelope?: unknown,
  malformedInstruction?: unknown,
): { structure?: number[] } {
  if (process.env.BIRD_CAPTURE_SHAPES !== '1') {
    return {};
  }
  try {
    let structure = encode(instructions, timeline, cursor, errors, envelope);
    if (structure[4] && malformedInstruction !== undefined) {
      // Keep a failing tail entry visible even on a large page.
      structure = encode([malformedInstruction], timeline, cursor, errors);
      structure[4] = 1;
    }
    return { structure };
  } catch {
    // An optional diagnostic must never affect page acceptance or retries.
    return {};
  }
}

function invalid(): never {
  throw new Error('Invalid or unsupported capture structure');
}

/** Decode only fixed tokens. Never deserialize provider objects or execute a request. */
export function decodeCaptureStructure(input: unknown) {
  if (
    !Array.isArray(input) ||
    input.length > MAX_TOKENS ||
    input.some((n) => !Number.isInteger(n) || n < 0 || n > MAX_TOKENS)
  ) {
    invalid();
  }
  const tokens: number[] = input;
  let i = 0;
  const take = () => tokens[i++] ?? invalid();
  const bit = () => [false, true][take()] ?? invalid();
  if (take() !== 1) {
    invalid();
  }
  const timeline = timelines[take()] ?? invalid();
  const errors = bit();
  const requestCursor = bit() ? 'cursor-1' : undefined;
  const trimmed = bit();
  const id = () => String(10000 + take());
  function read(depth: number): unknown {
    if (depth > MAX_DEPTH) {
      invalid();
    }
    switch (take()) {
      case Token.Null:
        return null;
      case Token.Number:
        return 0;
      case Token.Boolean:
        return false;
      case Token.Empty:
        return '';
      case Token.String:
        return 'sample';
      case Token.Label:
        return labels[take()] ?? invalid();
      case Token.Cursor:
        return `cursor-${take()}`;
      case Token.ID:
        return id();
      case Token.Tweet:
        return `tweet-${id()}`;
      case Token.ModuleTweet:
        return `module-tweet-${id()}`;
      case Token.BottomEntry:
        return 'cursor-bottom';
      case Token.Promoted:
        return 'promoted-sample';
      case Token.Follow:
        return `who-to-follow-${id()}`;
      case Token.FollowUser:
        return `who-to-follow-${id()}-user-sample`;
      case Token.Array: {
        const rows = [];
        for (let n = take(); n > 0; n--) {
          rows.push(read(depth + 1));
        }
        return rows;
      }
      case Token.Object: {
        const object: Record<string, unknown> = {};
        for (let n = take(); n > 0; n--) {
          const field = take();
          const key = fields[field] ?? ['unknown1', 'unknown2', 'unknown3'][field - fields.length] ?? invalid();
          object[key] = read(depth + 1);
        }
        return object;
      }
      default:
        return invalid();
    }
  }
  const root = read(0);
  if (i !== tokens.length) {
    invalid();
  }
  return { timeline, errors, requestCursor, trimmed, root };
}
