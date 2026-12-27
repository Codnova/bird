import { describe, expect, it } from 'vitest';
import { captureTimelinePage, readErrorCode, readHttpFailure, requiredReadFailure } from '../src/lib/capture-page.js';

const post = (id: string) => ({
  entryId: `tweet-${id}`,
  content: {
    itemContent: {
      tweet_results: {
        result: {
          rest_id: id,
          legacy: { full_text: 'example' },
          core: { user_results: { result: { rest_id: '11', legacy: { screen_name: 'reader', name: 'Reader' } } } },
        },
      },
    },
  },
});
const add = (...entries: unknown[]) => ({ type: 'TimelineAddEntries', entries });
const bottom = { type: 'TimelineTerminateTimeline', direction: 'Bottom' };
const pin = (entry: unknown) => ({ type: 'TimelinePinEntry', entry });
const parse = (...instructions: unknown[]) =>
  captureTimelinePage(instructions, undefined, { quoteDepth: 1, includeRaw: true });
describe('collection boundaries', () => {
  it('flags only empty search stops with one top and one bottom cursor and keeps them invalid', () => {
    const top = { entryId: 'cursor-top-1', content: { cursorType: 'Top', value: 'secret-top' } };
    const next = { entryId: 'cursor-bottom-1', content: { cursorType: 'Bottom', value: 'secret-next' } };
    const instructions = [add(top, next), bottom];
    const search = (input: unknown[], errors = false) =>
      captureTimelinePage(input, 'previous', { quoteDepth: 1 }, 'search', errors);
    const result = search(instructions);
    expect(result).toMatchObject({
      success: false,
      pageOutcome: 'invalid',
      tweets: [],
      pageDiagnostic: { reason: 'conflicting_cursors', emptySearchBoundary: true },
    });
    expect(JSON.stringify(result)).not.toContain('secret-');
    for (const invalid of [
      parse(...instructions),
      search(instructions, true),
      search([add(next, next), bottom]),
      search([add(top, next, post('10')), bottom]),
      search([add(top, next, {}), bottom]),
      search([add(top, next, { content: { cursorType: 'Bottom', value: 'other' } }), bottom]),
      captureTimelinePage(instructions, 'previous', { quoteDepth: 1 }, 'bookmarks'),
      captureTimelinePage(instructions, 'previous', { quoteDepth: 1 }, 'likes'),
    ]) {
      expect(invalid.pageOutcome).toBe('invalid');
      expect(invalid.pageDiagnostic?.emptySearchBoundary).toBeUndefined();
    }
  });
  it('separates pinned context from chronological search and List rows', () => {
    expect(parse(pin(post('10')), add(post('11')), bottom)).toMatchObject({
      pinnedPostIds: ['10'],
      pageOutcome: 'terminal',
    });
    expect(parse(pin(post('10')), add(post('10')), bottom).pinnedPostIds).toBeUndefined();
  });
  it.each([
    pin({ content: { cursorType: 'Bottom', value: 'older' } }),
    add({ ...post('12'), content: { ...post('12').content, cursorType: 'Top', value: 'newer' } }),
  ])('rejects ambiguous cursor evidence', (instruction) => {
    const result = parse(add(post('11')), instruction);
    expect(result.pageOutcome).toBe('invalid');
    expect(result.tweets?.map((t) => t.id)).toEqual(['11']);
  });
  it('avoids refreshing query IDs for rejected cursors without masking unrelated 404s or holds', async () => {
    const body = {
      errors: [{ message: 'expired pagination cursor', extensions: { code: 'GRAPHQL_VALIDATION_FAILED' } }],
    };
    expect(await readHttpFailure(Response.json(body, { status: 404 }))).toMatchObject({
      had404: false,
      compatibilityFailure: false,
      error: 'HTTP 404: Upstream rejected cursor',
    });
    expect(requiredReadFailure(body.errors)?.had404).toBe(false);
    expect((await readHttpFailure(new Response('', { status: 404 }))).had404).toBe(true);
    expect((await readHttpFailure(Response.json(body, { status: 429 }))).errorCode).toBe('rate_limit');
  });
});

describe('reader verification boundaries', () => {
  it.each([
    [{ code: '326', message: 'Complete the unlock steps at https://x.com/account/access' }, 'verification_required'],
    [{ message: 'Please verify that you are human to continue' }, 'verification_required'],
    [{ extensions: { code: 'captcha_required' } }, 'verification_required'],
    [{ code: '326', message: 'Unknown query error' }, 'upstream'],
    [{ code: 50, message: 'A private account is unavailable' }, 'unavailable'],
    [{ message: 'Verification badges for this user are not available.' }, 'upstream'],
    [{ code: 220, message: 'Access denied to this post' }, 'access_denied'],
    [{ code: '88', message: 'Opaque' }, 'rate_limit'],
    [{ extensions: { code: 89 } }, 'auth'],
  ] as const)('classifies a challenge only with explicit evidence %#', (error, code) => {
    expect(readErrorCode([error])).toBe(code);
  });
  it('prioritizes a signed-in challenge in an HTTP denial', async () => {
    const response = Response.json(
      { errors: [{ code: '326', message: 'This account is temporarily locked. private-content' }] },
      { status: 403 },
    );
    expect(await readHttpFailure(response)).toMatchObject({
      errorCode: 'verification_required',
      error: 'HTTP 403',
      had404: false,
    });
  });
});

describe('scope of collection evidence', () => {
  const path = [
    'user',
    'result',
    'timeline',
    'timeline',
    'instructions',
    0,
    'entries',
    1,
    'content',
    'itemContent',
    'tweet_results',
    'result',
    'quoted_status_result',
    'result',
    'core',
    'user_results',
    'result',
  ];
  const nested = { code: 50, message: 'User not found', path };
  it('can salvage a page with an explicitly missing quoted or reposted author', () => {
    expect(requiredReadFailure([nested])).toBeUndefined();
    expect(
      requiredReadFailure([
        {
          ...nested,
          code: '63',
          path: path.map((v) => (v === 'quoted_status_result' ? 'retweeted_status_result' : v)),
        },
      ]),
    ).toBeUndefined();
    expect(requiredReadFailure([nested, { path: ['result', 'birdwatch_pivot'] }])).toBeUndefined();
    expect(requiredReadFailure([{ ...nested, path: ['user', 'result'] }])?.errorCode).toBe('unavailable');
    expect(
      requiredReadFailure([{ ...nested, path: ['quoted_status_result', 'result', 'core', 'user_results', 'result'] }])
        ?.errorCode,
    ).toBe('unavailable');
    expect(requiredReadFailure([nested, { code: 63 }])?.errorCode).toBe('unavailable');
    expect(requiredReadFailure([nested, { message: 'Unrecognized failure' }])?.errorCode).toBe('upstream');
  });
  it('preserves only the parent of the explicitly unavailable author and still rejects conflicting IDs', () => {
    const partial = (outer: string, inner: string, legacyId = inner) => {
      const p = post(outer);
      Object.assign(p.content.itemContent.tweet_results.result, {
        quoted_status_result: {
          result: {
            rest_id: inner,
            legacy: { id_str: legacyId, full_text: 'context' },
            core: { user_results: { result: null } },
          },
        },
      });
      return p;
    };
    const recover = (second: ReturnType<typeof post>) =>
      captureTimelinePage(
        [add(partial('71', '81'), second), bottom],
        undefined,
        { quoteDepth: 1, includeRaw: true },
        'account',
        [nested],
      );
    const parsed = recover(partial('72', '82'));
    expect(parsed.tweets?.map((t) => t.id)).toEqual(['72']);
    expect(parsed.tweets?.[0].quotedTweet).toBeUndefined();
    expect(parsed.pageOutcome).toBe('invalid');
    expect(parsed.terminalEvidence).toBeUndefined();
    expect(recover(partial('72', '82', '83')).tweets).toEqual([]);
  });
  it('never interprets a failed HTTP lookup of a quoted author as target disappearance', async () => {
    const failure = (status: number, extra: object[] = []) =>
      readHttpFailure(Response.json({ errors: [nested, ...extra] }, { status }));
    expect(await failure(404)).toMatchObject({ errorCode: 'upstream', had404: false });
    expect(await failure(404, [{ code: 63 }])).toMatchObject({ errorCode: 'unavailable' });
    expect(await failure(401)).toMatchObject({ errorCode: 'auth' });
    expect(await failure(403)).toMatchObject({ errorCode: 'access_denied' });
    expect(await failure(429)).toMatchObject({ errorCode: 'rate_limit' });
  });
  it.each([
    [{ code: '88' }, 'rate_limit'],
    [{ code: 32 }, 'auth'],
    [{ code: '220' }, 'access_denied'],
    [{ message: 'Please verify your account' }, 'verification_required'],
  ] as const)('never masks a session error %#', (error, code) => {
    expect(requiredReadFailure([nested, error])?.errorCode).toBe(code);
    expect(requiredReadFailure([{ ...nested, ...error }])?.errorCode).toBe(code);
  });

  const moduleOf = (ids: string[], displayType = 'Carousel') => ({
    entryId: 'module-42',
    content: {
      entryType: 'TimelineTimelineModule',
      displayType,
      items: ids.map((id) => ({ entryId: `module-42-tweet-${id}`, item: post(id).content })),
    },
  });
  it('separates recommendations, ads and wrapped posts from feed evidence', () => {
    const promoted = post('44');
    const ad = { ...post('45'), entryId: 'promoted-tweet-45' };
    const sponsored = {
      ...post('46'),
      content: { itemContent: { ...post('46').content.itemContent, promotedMetadata: {} } },
    };
    const wrapped = { content: { item: post('47').content } };
    const page = parse(
      add(post('41'), moduleOf(['42', '43']), { ...promoted, promotedMetadata: {} }, ad, sponsored, wrapped),
      bottom,
    );
    expect(page.pageOutcome).toBe('terminal');
    expect(page.tweets?.map((t) => t.id)).toEqual(['41', '42', '43', '44', '45', '46', '47']);
    expect(page.contextPostIds).toEqual(['42', '43', '44', '45', '46', '47']);
    expect(parse(add(moduleOf(['42'])), bottom).pageOutcome).toBe('invalid');
    expect(parse(add(ad), bottom).pageOutcome).toBe('invalid');
  });
  it('keeps a direct duplicate in its chronological position even after a pin or module', () => {
    const page = parse(pin(post('26')), add(moduleOf(['25', '27']), post('30'), post('26'), post('25')), bottom);
    expect(page.tweets?.map((t) => t.id)).toEqual(['30', '26', '25', '27']);
    expect(page.pinnedPostIds).toBeUndefined();
    expect(page.contextPostIds).toEqual(['27']);
  });
  it('keeps recognizable threads separate from promotion, membership and pagination', () => {
    const thread = moduleOf(['22', '21'], 'VerticalConversation');
    const instructions = [add(post('20'), thread), bottom];
    expect(parse(...instructions).threadPostIds).toEqual(['22', '21']);
    expect(parse(add(thread), bottom).pageOutcome).toBe('invalid');
    expect(captureTimelinePage(instructions, undefined, { quoteDepth: 0 }, 'likes')).toMatchObject({
      membershipEntries: [{ postId: '20' }],
      contextTweets: [{ id: '22' }, { id: '21' }],
    });
  });
});
