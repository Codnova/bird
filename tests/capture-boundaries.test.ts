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
