import { describe, expect, it } from 'vitest';
import { captureTimelinePage, readHttpFailure, requiredReadFailure } from '../src/lib/capture-page.js';
import { type ProfileOperation, readProfileTimeline } from '../src/lib/profile-timeline.js';

const globalId = (id: string) => Buffer.from(`User:${id}`).toString('base64');
const classic = (identity = {}) => ({
  data: {
    user: { result: { ...identity, timeline: { timeline: { instructions: [{ type: 'TimelineClearCache' }] } } } },
  },
});
function relay(
  instructions: unknown,
  identity: object = { id: globalId('12') },
  field = 'profile_user_replies_timeline',
) {
  return { data: { user_result_by_screen_name: { result: { ...identity, [field]: { timeline: { instructions } } } } } };
}
const bottom = {
  entry_id: 'cursor-bottom-2',
  content: { __typename: 'TimelineTimelineCursor', cursor_type: 'BOTTOM', value: 'older' },
};
const add = (...entries: unknown[]) => ({ __typename: 'TimelineAddEntries', entries });
const post = (id: string, author: string, extra = {}) => ({
  rest_id: id,
  result: {
    __typename: 'Tweet',
    rest_id: id,
    core: { user_results: { result: { rest_id: author, core: { screen_name: 'user' } } } },
    details: { full_text: 'sample', created_at_ms: '1704067200000' },
    counts: { favorite_count: 3, reply_count: 1 },
    ...extra,
  },
});
const item = (result: unknown) => ({
  __typename: 'TimelineTimelineItem',
  itemContent: { __typename: 'TimelineTweet', tweet_results: result },
});
function parse(envelope: unknown, operation: ProfileOperation = 'UserRepliesTimeline', replyAuthorId?: string) {
  const read = readProfileTimeline(envelope, operation, '12');
  if (!read.ok) {
    throw Error(read.reason);
  }
  return captureTimelinePage(
    read.instructions,
    undefined,
    { quoteDepth: 2, includeRaw: true, replyAuthorId },
    'account',
  );
}

describe('profile timeline envelopes', () => {
  it.each([
    'UserTweets',
    'UserTweetsAndReplies',
    'UserRepliesTimeline',
  ] as const)('keeps the original %s instructions for numeric-ID lookups', (operation) => {
    const page = classic();
    const read = readProfileTimeline(page, operation, '12');
    expect(read).toMatchObject({ ok: true, format: 'classic' });
    expect(read.ok && read.instructions).toBe(page.data.user.result.timeline.timeline.instructions);
    expect(readProfileTimeline(classic({ rest_id: '21' }), operation, '12')).toEqual({
      ok: false,
      reason: 'identity_conflict',
    });
  });
  it('rejects both envelopes in the same response even if only one appears valid', () => {
    const both = { data: { ...classic().data, ...relay([add(bottom)]).data } };
    expect(readProfileTimeline(both, 'UserRepliesTimeline', '12')).toMatchObject({
      ok: false,
      reason: 'identity_conflict',
    });
  });
  it('keeps upstream account disappearance separate from an absent timeline', () => {
    const unavailable = { __typename: 'UserUnavailable' };
    for (const form of [classic(unavailable), relay([], unavailable)]) {
      expect(readProfileTimeline(form, 'UserRepliesTimeline', '12')).toEqual({ ok: false, reason: 'unavailable' });
    }
    for (const data of [null, {}, relay(null), relay({}), { data: { user: { result: null } } }]) {
      expect(readProfileTimeline(data, 'UserRepliesTimeline', '12')).toEqual({
        ok: false,
        reason: 'missing_instructions',
      });
    }
    expect(parse(relay([])).pageDiagnostic?.reason).toBe('empty_instructions');
  });
  it.each([
    {},
    { id: 'other' },
    { id: globalId('21') },
    { rest_id: 12 },
    { id: globalId('12'), rest_id: '21' },
    { id: globalId('21'), rest_id: '12' },
    { id: Buffer.from('Tweet:12').toString('base64') },
  ])('does not use matching post authors as evidence for a screen name with unverified identity %j', (identity) => {
    const page = relay([add({ entry_id: 'tweet-50', content: item(post('50', '12')) }, bottom)], identity);
    expect(readProfileTimeline(page, 'UserRepliesTimeline', '12')).toEqual({ ok: false, reason: 'identity_conflict' });
  });
  it('does not accidentally use the other tab’s cursor', () => {
    const all = relay([add(bottom)], { rest_id: '12' }, 'profile_with_replies_timeline_v2');
    expect(readProfileTimeline(all, 'UserRepliesTimeline', '12')).toMatchObject({
      ok: false,
      reason: 'missing_instructions',
    });
    expect(readProfileTimeline(relay([add(bottom)]), 'UserTweets', '12')).toMatchObject({
      ok: false,
      reason: 'missing_instructions',
    });
    expect(parse(all, 'UserTweets')).toMatchObject({ success: true, nextCursor: 'older' });
    expect(parse(all, 'UserTweetsAndReplies')).toMatchObject({ success: true, nextCursor: 'older' });
  });
  it('retains parent and reply roles, a wrapped reply, the reply target, text, time and counts without mutating the input', () => {
    const reply = post('51', '12', { reply_to_results: { rest_id: '50' }, quoted_tweet_results: post('49', '34') });
    const data = relay([
      add(
        {
          entry_id: 'profile-conversation-51',
          content: {
            __typename: 'TimelineTimelineModule',
            display_type: 'VERTICAL_CONVERSATION',
            items: [
              { entry_id: 'conversation-tweet-50', item: item(post('50', '23')) },
              {
                entry_id: 'conversation-tweet-51',
                item: item({
                  rest_id: '51',
                  result: { __typename: 'TweetWithVisibilityResults', tweet: reply.result },
                }),
              },
            ],
          },
        },
        bottom,
      ),
    ]);
    const original = structuredClone(data);
    expect(parse(data, 'UserRepliesTimeline', '12')).toMatchObject({
      success: true,
      replyPostIds: ['51'],
      replyEntryIds: ['51'],
      pageOutcome: 'continuation',
      nextCursor: 'older',
      threadPostIds: ['50', '51'],
      tweets: [
        { id: '50', authorId: '23' },
        {
          id: '51',
          authorId: '12',
          text: 'sample',
          inReplyToStatusId: '50',
          likeCount: 3,
          replyCount: 1,
          createdAt: '2024-01-01T00:00:00.000Z',
          quotedTweet: { id: '49', authorId: '34' },
        },
      ],
    });
    expect(data).toEqual(original);
  });
  it.each([
    ['quoted_tweet_results', false],
    ['retweeted_status_results', false],
    ['retweeted_status_results', true],
    ['reply_to_results', false],
  ] as const)('keeps the outer post when %s has an unavailable author (legacy %s)', async (field, legacy) => {
    const linked = {
      rest_id: '45',
      result: {
        __typename: 'TweetWithVisibilityResults',
        tweet: post('45', '77', { core: { user_results: { result: null } } }).result,
      },
    };
    const embed = { [field]: linked };
    const outer = post('51', '12', legacy ? { legacy: embed } : embed);
    const data = relay([
      add(
        { entry_id: 'tweet-51', content: item(outer) },
        { entry_id: 'tweet-52', content: item(post('52', '12')) },
        bottom,
      ),
    ]);
    const error = {
      code: 50,
      message: 'User not found',
      path: [
        'user_result_by_screen_name',
        'result',
        'profile_user_replies_timeline',
        'timeline',
        'instructions',
        0,
        'entries',
        0,
        'content',
        'itemContent',
        'tweet_results',
        'result',
        ...(legacy ? ['legacy'] : []),
        field,
        'result',
        'tweet',
        'core',
        'user_results',
        'result',
      ],
    };
    const read = readProfileTimeline(data, 'UserRepliesTimeline', '12');
    if (!read.ok) {
      throw Error(read.reason);
    }
    expect(requiredReadFailure([error])).toBeUndefined();
    const result = captureTimelinePage(
      read.instructions,
      undefined,
      { quoteDepth: 2, includeRaw: true, replyAuthorId: '12' },
      'account',
      [error],
    );
    expect(result).toMatchObject({
      success: false,
      pageOutcome: 'invalid',
      errorCode: 'upstream',
      pageDiagnostic: { reason: 'optional_field_error' },
      tweets: [{ id: '51' }, { id: '52' }],
      replyPostIds: field === 'reply_to_results' ? ['51'] : [],
    });
    expect(result.nextCursor).toBeUndefined();
    expect(result.terminalEvidence).toBeUndefined();
    expect(await readHttpFailure(Response.json({ errors: [error] }, { status: 404 }))).toMatchObject({
      errorCode: 'upstream',
      had404: false,
    });
    for (const [other, expected] of [
      [{ code: 50, path: ['user_result_by_screen_name', 'result'] }, 'unavailable'],
      [{ code: 32 }, 'auth'],
      [{ code: 88 }, 'rate_limit'],
      [{ code: 220 }, 'access_denied'],
      [{ extensions: { code: 'CHALLENGE_REQUIRED' } }, 'verification_required'],
    ] as const) {
      expect(
        requiredReadFailure([error, { ...other, path: ['user_result_by_screen_name', 'result'] }])?.errorCode,
      ).toBe(expected);
    }
    for (const path of [
      ['user_result_by_screen_name', 'result', 'core', 'user_results'],
      ['tweet_results', 'result', 'core', 'user_results', 'result'],
      ['tweet_results', 'result', field, 'result', 'unrelated', 'core', 'user_results', 'result'],
      ['tweet_results', 'result', 'unrelated', field, 'result', 'core', 'user_results', 'result'],
    ]) {
      expect(requiredReadFailure([{ ...error, path }])?.errorCode).toBe('unavailable');
    }
  });
  it('keeps finer time precision but rejects contradictions across representations', () => {
    const timed = (at: string, ms: unknown) =>
      parse(
        relay([
          add(
            {
              entry_id: 'tweet-51',
              content: item(
                post('51', '12', {
                  legacy: { created_at: at },
                  details: { full_text: 'sample', created_at_ms: ms },
                }),
              ),
            },
            bottom,
          ),
        ]),
      );
    const precise = '2024-01-01T00:00:00.123Z';
    expect(timed('Mon Jan 01 00:00:00 +0000 2024', 1704067200123).tweets?.[0]?.createdAt).toBe(precise);
    expect(timed(precise, '1704067200000').tweets?.[0]?.createdAt).toBe(precise);
    for (const ms of [1704067200124, 1704067201000, 'invalid']) {
      expect(timed(precise, ms).pageOutcome).toBe('invalid');
    }
    expect(timed('invalid', 1704067200123).pageOutcome).toBe('invalid');
  });
  it('preserves a readable reply with an unavailable quoted post', () => {
    const data = relay([
      add(
        {
          entry_id: 'tweet-51',
          content: item(
            post('51', '12', {
              reply_to_results: { rest_id: '50' },
              quoted_tweet_results: { rest_id: '18', result: { rest_id: '18' } },
            }),
          ),
        },
        bottom,
      ),
    ]);
    expect(parse(data, 'UserRepliesTimeline', '12')).toMatchObject({ success: true, replyPostIds: ['51'] });
  });
  it('rejects self-references and non-string parent identities', () => {
    for (const target of ['48', 42, 'invalid']) {
      const data = relay([
        add(
          { entry_id: 'tweet-48', content: item(post('48', '12', { reply_to_results: { rest_id: target } })) },
          bottom,
        ),
      ]);
      expect(parse(data, 'UserRepliesTimeline', '12')).toMatchObject({
        success: false,
        pageOutcome: 'invalid',
        replyPostIds: [],
      });
    }
  });
  it('retains pin, promotion and retweet metadata', () => {
    const pin = { entry_id: 'tweet-1', content: item(post('1', '12')) };
    const promoted = item(post('2', '12'));
    Object.assign(promoted.itemContent, { display_type: 'PROMOTED_TWEET' });
    const repost = post('3', '12', { legacy: { retweeted_status_results: post('7', '50') } });
    const data = relay([
      { __typename: 'TimelinePinEntry', entry: pin },
      add({ entry_id: 'tweet-2', content: promoted }, { entry_id: 'tweet-3', content: item(repost) }, bottom),
    ]);
    const page = parse(data);
    expect(page).toMatchObject({ success: true, pinnedPostIds: ['1'], contextPostIds: ['2'] });
    expect(page.tweets?.find((t) => t.id === '3')).toMatchObject({
      _raw: { legacy: { retweeted_status_result: { result: { rest_id: '7' } } } },
    });
  });
  it('normalizes explicit end markers without inferring completion from malformed boundaries', () => {
    const end = { __typename: 'TimelineTerminateTimeline', direction: 'BOTTOM' };
    expect(parse(relay([end]))).toMatchObject({ success: true, pageOutcome: 'terminal', terminalEvidence: 'bottom' });
    expect(parse(relay([end, add(bottom)]))).toMatchObject({
      success: false,
      pageOutcome: 'invalid',
      pageDiagnostic: { reason: 'conflicting_cursors' },
    });
    expect(parse(relay([add(bottom), { __typename: 'FutureType', entries: [] }]))).toMatchObject({
      success: false,
      pageOutcome: 'invalid',
    });
  });
  it('quarantines ambiguous aliases while still returning independent observations', () => {
    const good = { entry_id: 'tweet-11', content: item(post('11', '12')) };
    for (const bad of [
      { ...bottom, entryId: 'cursor-top-1' },
      { ...bottom, content: { ...bottom.content, cursorType: 'Top' } },
      { entry_id: 'tweet-12', content: item({ ...post('12', '12'), rest_id: '23' }) },
      {
        entry_id: 'tweet-13',
        content: item(post('13', '12', { reply_to_results: { rest_id: '7', result: { rest_id: '9' } } })),
      },
      {
        entry_id: 'tweet-14',
        content: item(post('14', '12', { details: { created_at_ms: 'invalid', full_text: 'sample' } })),
      },
    ]) {
      const parsed = parse(relay([add(good, bad, bottom)]));
      expect(parsed).toMatchObject({ success: false, pageOutcome: 'invalid', tweets: [{ id: '11' }] });
      expect(parsed.nextCursor).toBeUndefined();
    }
  });
});
