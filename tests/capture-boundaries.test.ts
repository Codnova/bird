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

describe('replacement search boundaries', () => {
  const cursor = (cursorType: 'Top' | 'Bottom', value: string, entryId = `cursor-${cursorType.toLowerCase()}`) => ({
    entryId,
    content: { cursorType, value, entryType: 'TimelineTimelineCursor', __typename: 'TimelineTimelineCursor' },
  });
  const replace = (entry: unknown, entryIdToReplace?: string) => ({
    type: 'TimelineReplaceEntry',
    entry,
    entryIdToReplace,
  });
  const top = cursor('Top', 'private-newer');
  const next = cursor('Bottom', 'private-older');
  const pair = [replace(top, 'cursor-top-old'), replace(next, 'cursor-bottom-old')];
  const shape = [...pair, bottom];
  const clear = { type: 'TimelineClearCache' };
  const search = (input: unknown[], request = 'private-previous') =>
    captureTimelinePage(input, request, { quoteDepth: 0 }, 'search');

  it('distinguishes an empty stop on a continuation from a generic conflict without leaking opaque tokens', () => {
    const page = search(shape);
    expect(page).toMatchObject({
      success: false,
      pageOutcome: 'invalid',
      tweets: [],
      pageDiagnostic: {
        reason: 'conflicting_cursors',
        emptySearchBoundary: true,
        searchBoundary: 'replace_stop_v1',
        instructionCount: 3,
        entryCount: 2,
        bottomCursorCount: 1,
        unknownEntryCount: 0,
      },
    });
    expect(JSON.stringify(page)).not.toContain('private-');
    expect(page.terminalEvidence).toBeUndefined();
    expect(page.nextCursor).toBeUndefined();
    const added = search([add(top, next), bottom]);
    expect(added.pageDiagnostic?.emptySearchBoundary).toBe(true);
    expect(added.pageDiagnostic?.searchBoundary).toBeUndefined();
    expect(search(pair)).toMatchObject({ success: true, pageOutcome: 'continuation', nextCursor: 'private-older' });
    expect(search([clear, add(post('11'), next)])).toMatchObject({ success: true, pageOutcome: 'continuation' });
    expect(search([replace(top), replace(cursor('Bottom', 'private-previous'))])).toMatchObject({
      pageOutcome: 'stalled',
    });
  });

  it('never extends the classification to a different operation, missing request, errors or partial evidence', () => {
    for (const page of [
      ...(['account', 'bookmarks', 'likes', undefined] as const).map((timeline) =>
        captureTimelinePage(shape, 'prior', { quoteDepth: 0 }, timeline),
      ),
      captureTimelinePage(shape, undefined, { quoteDepth: 0 }, 'search'),
      captureTimelinePage(shape, 'prior', { quoteDepth: 0 }, 'search', [{ message: 'private-error' }]),
      search(shape, ' '),
      search(shape, top.content.value),
      search(shape, next.content.value),
      search([replace(next), replace(top), bottom]),
      search([replace(top), bottom, replace(next)]),
      search([replace({ content: top.content }), replace(next), bottom]),
      search([replace(top), replace({ ...next, content: { cursorType: 'Bottom', value: 'private-next' } }), bottom]),
      search([clear, ...shape]),
      search([add(post('22')), ...shape]),
    ]) {
      expect(page.pageOutcome).toBe('invalid');
      expect(page.pageDiagnostic?.searchBoundary).toBeUndefined();
      expect(page.pageDiagnostic?.emptySearchBoundary).toBeUndefined();
      expect(page.nextCursor).toBeUndefined();
      expect(page.terminalEvidence).toBeUndefined();
    }
  });

  it.each([
    ['whitespace only', [replace(cursor('Bottom', ' 	'))]],
    ['internal whitespace', [replace(cursor('Top', 'bad cursor')), replace(next)]],
    ['contradictory roles', [replace(top), replace(cursor('Bottom', 'older', top.entryId))]],
    ['same unnamed role ID', [replace(cursor('Top', 'newer', 'other')), replace(cursor('Bottom', 'older', 'other'))]],
    ['target role clash', [replace(next, 'cursor-top-2')]],
    ['shared replacement target', [replace(top, 'old'), replace(next, 'old')]],
    ['tweet as target', [replace(next, 'tweet-22')]],
    ['null explicit role', [replace({ ...next, content: { ...next.content, cursorType: null } })]],
    ['mixed instruction', [{ ...replace(next), entries: [post('22')] }]],
    [
      'conflicting content type',
      [replace({ ...next, content: { ...next.content, entryType: 'TimelineTimelineItem' } })],
    ],
    ['ambiguous alias', [replace({ ...next, content: { ...next.content, cursor_type: 'TOP' } })]],
    ['identical cursor tokens', [replace(top), replace(cursor('Bottom', top.content.value))]],
    ['repeated bottom', [replace(next), replace(next)]],
    ['repeated stop', [bottom, bottom]],
    ['reset after entries', [replace(next), clear, bottom]],
    ['reset after stop', [bottom, clear]],
    ['stale cursor after replacement', [add(next), replace(cursor('Bottom', 'different'), 'cursor-bottom')]],
  ] as const)('rejects %s without dropping independent observations', (_, instructions) => {
    for (const page of [search([add(post('11')), ...instructions]), search([...instructions, bottom])]) {
      expect(page.pageOutcome).toBe('invalid');
      expect(page.pageDiagnostic?.emptySearchBoundary).toBeUndefined();
      expect(page.pageDiagnostic?.searchBoundary).toBeUndefined();
      expect(page.terminalEvidence).toBeUndefined();
      expect(page.nextCursor).toBeUndefined();
    }
    expect(search([add(post('11')), ...instructions]).tweets?.map((t) => t.id)).toEqual(['11']);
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

describe('dedicated Replies page evidence', () => {
  const reply = (id: string, parent: unknown) => {
    const entry = post(id);
    Object.assign(entry.content.itemContent.tweet_results.result.legacy, { in_reply_to_status_id_str: parent });
    return entry;
  };
  const read = (...entries: unknown[]) =>
    captureTimelinePage([add(...entries), bottom], undefined, { quoteDepth: 1, replyAuthorId: '11' }, 'account');
  const module = (child: ReturnType<typeof post>, promoted = false) => ({
    entryId: 'profile-conversation-55',
    content: {
      entryType: 'TimelineTimelineModule',
      displayType: 'VerticalConversation',
      items: [
        {
          entryId: `profile-conversation-55-${child.entryId}`,
          content: { ...child.content, ...(promoted ? { promotedMetadata: {} } : {}) },
        },
      ],
    },
  });
  it.each([null, '88', 5, '51', 'invalid'])('rejects malformed and contradictory parents (%s)', (parent) => {
    const result = read(reply('51', '44'), reply('51', parent), reply('52', '45'));
    expect(result).toMatchObject({
      success: false,
      pageOutcome: 'invalid',
      replyPostIds: ['52'],
      tweets: [{ id: '52' }],
    });
    expect(result.nextCursor).toBeUndefined();
  });
  it('does not silently accept a self-reference or non-string parent when other replies are valid', () => {
    const result = read(reply('51', '51'), reply('52', 100), reply('53', '11'));
    expect(result).toMatchObject({
      success: false,
      pageOutcome: 'invalid',
      replyPostIds: ['53'],
      tweets: [{ id: '53' }],
    });
  });
  it('deduplicates the same authored reply and isolates promoted conversation rows', () => {
    const result = read(module(reply('51', '44')), reply('51', '44'), module(reply('52', '45'), true));
    expect(result).toMatchObject({
      success: true,
      pageOutcome: 'terminal',
      terminalEvidence: 'bottom',
      replyPostIds: ['51'],
      replyEntryIds: [],
      contextPostIds: ['52'],
    });
    expect(result.tweets).toHaveLength(2);
  });
  it('keeps old self-replies and unknown module forms out of the chronological boundary', () => {
    const thread = module(reply('55', '51'));
    thread.content.items.unshift(module(reply('51', '42')).content.items[0]);
    const unknown = module(reply('56', '43'));
    unknown.entryId = 'generic-module-56';
    const result = read(thread, reply('52', '45'), unknown);
    expect(result).toMatchObject({
      success: true,
      replyPostIds: ['52', '51', '55', '56'],
      replyEntryIds: ['55', '52'],
    });
    const conflicting = module(reply('55', '51'));
    conflicting.content.items[0].entryId = 'profile-conversation-77-tweet-55';
    expect(read(conflicting)).toMatchObject({ replyPostIds: ['55'], replyEntryIds: [] });
    const parent = module(reply('55', '51'));
    parent.content.items.push(module(reply('56', '55')).content.items[0]);
    expect(read(parent)).toMatchObject({ replyPostIds: ['55', '56'], replyEntryIds: [] });
  });
  it('uses the required reply on a synthetic module only when metadata, roles and parent agree', () => {
    const entry = (target = '51') => ({
      entryId: 'profile-conversation-899',
      content: {
        entryType: 'TimelineTimelineModule',
        displayType: 'VerticalConversation',
        metadata: { conversationMetadata: { allTweetIds: ['51', '55'], enableDeduplication: true } },
        items: [reply('51', '42'), reply('55', target)].map((r, i) => ({
          item: r.content,
          entryId: `profile-conversation-899-${r.entryId}`,
          dispensable: i === 0,
        })),
      },
    });
    expect(read(entry())).toMatchObject({ replyPostIds: ['51', '55'], replyEntryIds: ['55'] });
    expect(read(entry('72')).replyEntryIds).toEqual([]);
    const conflicting = entry();
    conflicting.content.metadata.conversationMetadata.allTweetIds.reverse();
    const wrongKey = entry();
    wrongKey.content.items[1].entryId = 'profile-conversation-900-tweet-55';
    const ambiguous = entry();
    ambiguous.content.items[0].dispensable = false;
    const wrongRole = entry();
    wrongRole.content.items[1].dispensable = true;
    const hidden = entry();
    Object.assign(hidden.content.items[0], { promotedMetadata: {} });
    const malformed = module(reply('55', '51'));
    Object.assign(malformed.content, { metadata: { conversationMetadata: null } });
    for (const row of [conflicting, wrongKey, ambiguous, wrongRole, hidden, malformed]) {
      expect(read(row).replyEntryIds).toEqual([]);
    }
  });
  it('withholds repeated and mixed entry roles even if the reply itself is readable', () => {
    const result = captureTimelinePage(
      [
        pin(reply('52', '45')),
        add(reply('52', '45'), reply('53', '45'), reply('53', '45'), module(reply('55', '45')), reply('55', '45')),
        bottom,
      ],
      undefined,
      { quoteDepth: 1, replyAuthorId: '11' },
      'account',
    );
    expect(result).toMatchObject({ success: true, replyPostIds: ['52', '53', '55'], replyEntryIds: [] });
    expect(parse(add(reply('51', '44')), bottom)).not.toHaveProperty('replyEntryIds');
  });
  it('permits thread-only termination only with a verified reply and an explicit stop', () => {
    const entry = module(reply('51', '44'));
    expect(read(entry)).toMatchObject({ success: true, terminalEvidence: 'bottom', replyPostIds: ['51'] });
    expect(read(module(post('51')))).toMatchObject({ success: false, replyPostIds: [] });
    expect(parse(add(entry), bottom)).toMatchObject({ success: false });
    expect(
      captureTimelinePage([add(reply('51', '44'))], undefined, { quoteDepth: 1, replyAuthorId: '11' }, 'account'),
    ).toMatchObject({ success: false });
  });
});
