import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QUERY_IDS } from '../src/lib/twitter-client-constants.js';
import { validCookies } from './twitter-client-fixtures.js';

let home: string;
let cachePath: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'bird-capture-transport-'));
  cachePath = join(home, 'ids.json');
  // Exercise cross-process behavior against a disposable cache and fake provider.
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('BIRD_QUERY_IDS_CACHE', cachePath);
  vi.stubEnv('BIRD_CAPTURE_ATTEMPTS', '8');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('Unexpected transport');
    }),
  );
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
  await rm(home, { recursive: true, force: true });
});

async function freshClient(timeoutMs = 20000) {
  vi.resetModules();
  const { TwitterClient } = await import('../src/lib/twitter-client.js');
  return new TwitterClient({ cookies: validCookies, captureMode: true, timeoutMs });
}

const terminal = () =>
  Response.json({
    data: {
      search_by_raw_query: {
        search_timeline: {
          timeline: {
            instructions: [{ type: 'TimelineTerminateTimeline', direction: 'Bottom' }],
          },
        },
      },
    },
  });
const miss = () => new Response('missing', { status: 404 });
const capture = { capturePage: true };
const opId = (url: string) => new URL(url).pathname.split('/').at(-2);
const replyPage = (id: string, older?: string) => {
  const result = {
    rest_id: id,
    legacy: { full_text: 'reply', in_reply_to_status_id_str: '99', created_at: '2026-11-06T12:00:00.000Z' },
    core: { user_results: { result: { rest_id: '100', legacy: { screen_name: 'fixture' } } } },
  };
  const entries: unknown[] = [{ entryId: `tweet-${id}`, content: { itemContent: { tweet_results: { result } } } }];
  const instructions: unknown[] = [{ type: 'TimelineAddEntries', entries }];
  if (older) {
    entries.push({ content: { cursorType: 'Bottom', value: older } });
  } else {
    instructions.push({ type: 'TimelineTerminateTimeline', direction: 'Bottom' });
  }
  return Response.json({ data: { user: { result: { rest_id: '100', timeline: { timeline: { instructions } } } } } });
};
const scripts = Array.from(
  { length: 12 },
  (_, n) => `https://abs.twimg.com/responsive-web/client-web/mock${n}.js`,
).join(' ');

describe('command-scoped capture transport', () => {
  it('reuses the same Replies client across pages without replenishing its request budget', async () => {
    vi.stubEnv('BIRD_CAPTURE_ATTEMPTS', '2');
    const send = vi.fn(async (url: string) => {
      const { cursor } = JSON.parse(new URL(url).searchParams.get('variables') ?? '{}');
      return cursor === 'older' ? replyPage('501') : replyPage('502', 'older');
    });
    vi.stubGlobal('fetch', send);
    const client = await freshClient();
    const options = { ...capture, repliesOnly: true };
    const first = await client.getUserTweetsPaged('100', 20, options);
    expect(first).toMatchObject({ success: true, firstPage: true, replyPostIds: ['502'], nextCursor: 'older' });
    expect(await client.getUserTweetsPaged('100', 20, { ...options, cursor: first.nextCursor })).toMatchObject({
      success: true,
      firstPage: false,
      pageOutcome: 'terminal',
      replyPostIds: ['501'],
    });
    expect((await client.getUserTweetsPaged('100', 20, options)).success).toBe(false);
    expect(client.upstreamRequests).toBe(2);
    expect(send.mock.calls.map(([url]) => opId(url))).toEqual([
      QUERY_IDS.UserRepliesTimeline,
      QUERY_IDS.UserRepliesTimeline,
    ]);
  });

  it.each([
    'SearchTimeline',
    'UserRepliesTimeline',
  ] as const)('keeps a proven %s ID across expiry, even after a manual refresh suggests a different ID', async (operation) => {
    // Search is capped by the scheduler. Each Replies page is intrinsically one-shot.
    vi.stubEnv('BIRD_CAPTURE_ATTEMPTS', operation === 'SearchTimeline' ? '1' : '8');
    const old = new Date(Date.now() - 86400001).toISOString();
    const send = vi.fn(async (url: string) => {
      if (opId(url) !== 'known_winner') {
        return miss();
      }
      return operation === 'SearchTimeline' ? terminal() : replyPage('502');
    });
    vi.stubGlobal('fetch', send);
    for (const [id, at] of [
      ['known_winner', old],
      ['unverified', new Date().toISOString()],
    ]) {
      await writeFile(
        cachePath,
        JSON.stringify({
          fetchedAt: at,
          ttlMs: 86400000,
          ids: { [operation]: id },
          verified: { [operation]: 'known_winner' },
          discovery: { pages: [], bundles: [] },
        }),
      );
      const client = await freshClient();
      const result =
        operation === 'SearchTimeline'
          ? await client.search('fixture', 20, capture)
          : await client.getUserTweetsPaged('100', 20, { ...capture, repliesOnly: true });
      expect(result.success).toBe(true);
      expect(client.upstreamRequests).toBe(1);
    }
    expect(send.mock.calls.map(([url]) => opId(url))).toEqual(['known_winner', 'known_winner']);
  });

  it('can repair a second page on the same client without repeating the IDs attempted for that page', async () => {
    const ids: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.includes('/SearchTimeline?')) {
        const id = opId(url) ?? '';
        ids.push(id);
        return ids.length === 1 || id === 'recovered' ? terminal() : miss();
      }
      return url.startsWith('https://abs.twimg.com/')
        ? new Response('e.exports={queryId:"recovered",operationName:"SearchTimeline"}')
        : new Response(scripts);
    });
    const client = await freshClient();
    expect((await client.search('first', 20, capture)).success).toBe(true);
    expect((await client.search('second', 20, capture)).success).toBe(true);
    expect(ids[0]).toBe(ids[1]);
    expect(new Set(ids.slice(1)).size).toBe(ids.length - 1);
    expect(ids.at(-1)).toBe('recovered');
    expect(client.upstreamRequests).toBe(8);
  });

  it('preserves a shipped choice, renews only the proven ID and reuses its winner', async () => {
    const expired = new Date(0).toISOString();
    await writeFile(
      cachePath,
      JSON.stringify({
        fetchedAt: expired,
        ttlMs: 1,
        ids: { SearchTimeline: 'expired', Likes: 'otherOld' },
        discovery: { pages: [], bundles: [] },
      }),
    );
    const requests: string[] = [];
    const send = vi.fn(async (url: string) => {
      const id = opId(url) ?? '';
      requests.push(id);
      return id === QUERY_IDS.SearchTimeline ? terminal() : miss();
    });
    vi.stubGlobal('fetch', send);
    expect(await (await freshClient()).search('fixture', 20, capture)).toMatchObject({ success: true });
    expect(requests).toEqual([QUERY_IDS.SearchTimeline]);
    const cache = JSON.parse(await readFile(cachePath, 'utf8'));
    expect(cache.ids).toEqual({ SearchTimeline: QUERY_IDS.SearchTimeline, Likes: 'otherOld' });
    expect(cache.updated.Likes).toEqual(expired);
    expect(cache.updated.SearchTimeline).not.toEqual(expired);
    expect(await (await freshClient()).search('fixture', 20, capture)).toMatchObject({ success: true });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('learns a valid fallback across commands without repeating a failed candidate', async () => {
    const calls: string[] = [];
    const send = vi.fn(async (url: string) => {
      calls.push(url);
      return opId(url) === QUERY_IDS.SearchTimeline ? miss() : terminal();
    });
    vi.stubGlobal('fetch', send);
    const first = await freshClient();
    expect((await first.search('fixture', 20, capture)).success).toBe(true);
    expect(first.upstreamRequests).toBe(2);
    const second = await freshClient();
    expect((await second.search('fixture', 20, capture)).success).toBe(true);
    expect(second.upstreamRequests).toBe(1);
    expect(calls[1]).toBe(calls[2]);
  });

  it('uses one bounded discovery and tries only a newly found operation ID', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      calls.push(url);
      if (url.includes('/SearchTimeline?')) {
        return opId(url) === 'working' ? terminal() : miss();
      }
      return url.startsWith('https://abs.twimg.com/')
        ? new Response('e.exports={queryId:"working",operationName:"SearchTimeline"}')
        : new Response(scripts);
    });
    const first = await freshClient();
    expect(await first.search('fixture', 20, capture)).toMatchObject({ success: true });
    expect(first.upstreamRequests).toBe(7);
    expect(new Set(calls).size).toBe(7);
    const second = await freshClient();
    expect((await second.search('fixture', 20, capture)).success).toBe(true);
    expect(second.upstreamRequests).toBe(1);
  });

  it.each([
    ['404', miss],
    ['rate limit', () => new Response('', { status: 429 })],
    ['malformed result', () => Response.json({ data: {} })],
  ] as const)('keeps the known ID after a discovery candidate returns %s', async (_, fail) => {
    const snapshot = JSON.stringify({
      fetchedAt: new Date().toISOString(),
      ttlMs: 86400000,
      ids: { SearchTimeline: QUERY_IDS.SearchTimeline, Likes: 'keep_this' },
      discovery: { pages: [], bundles: [] },
    });
    await writeFile(cachePath, snapshot);
    const send = vi.fn(async (url: string) => {
      if (url.includes('/SearchTimeline?')) {
        return opId(url) === 'candidate' ? fail() : miss();
      }
      return url.startsWith('https://abs.twimg.com/')
        ? new Response('e.exports={queryId:"candidate",operationName:"SearchTimeline"}')
        : new Response(scripts);
    });
    vi.stubGlobal('fetch', send);
    const client = await freshClient();
    expect((await client.search('fixture', 20, capture)).success).toBe(false);
    expect(send.mock.calls.filter(([url]) => opId(url) === 'candidate')).toHaveLength(1);
    expect(client.upstreamRequests).toBe(7);
    expect(await readFile(cachePath, 'utf8')).toBe(snapshot);
  });

  it('applies a cooldown across fresh processes even when discovery is unsuccessful', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      calls.push(url);
      if (url.includes('/SearchTimeline?')) {
        return miss();
      }
      return new Response(url.startsWith('https://abs.twimg.com/') ? '/* no match */' : scripts);
    });
    const first = await freshClient();
    expect((await first.search('fixture', 20, capture)).success).toBe(false);
    expect(first.upstreamRequests).toBe(7);
    expect(calls).toHaveLength(7);
    expect(new Set(calls).size).toBe(7);
    const second = await freshClient();
    expect((await second.search('fixture', 20, capture)).success).toBe(false);
    expect(second.upstreamRequests).toBe(4);
    expect(calls).toHaveLength(11);
  });

  it.each([
    [429, 'rate_limit'],
    [401, 'auth'],
    [403, 'access_denied'],
    [503, 'upstream'],
    [404, 'upstream'],
  ] as const)('stops at HTTP %i on a discovery script', async (status, errorCode) => {
    const send = vi.fn(async (url: string) => {
      if (url.includes('/SearchTimeline?')) {
        return miss();
      }
      if (url.startsWith('https://abs.twimg.com/')) {
        return new Response('stop', { status, headers: { 'retry-after': '120' } });
      }
      return new Response(scripts);
    });
    vi.stubGlobal('fetch', send);
    const client = await freshClient();
    expect(await client.search('fixture', 20, capture)).toMatchObject({ success: false, errorCode });
    expect(client.upstreamRequests).toBe(6);
    expect(send).toHaveBeenCalledTimes(6);
    expect(client.upstreamStatus).toBe(status);
    expect(Date.parse(client.upstreamRetryAt ?? '')).toBeGreaterThan(Date.now());
  });

  it.each([
    [404, 'upstream'],
    [503, 'upstream'],
    [429, 'rate_limit'],
  ] as const)('honors an HTTP-date on %i across compatibility candidates and later pages', async (status, errorCode) => {
    const retry = new Date(Date.now() + 7200000).toUTCString();
    const send = vi
      .fn()
      .mockResolvedValueOnce(new Response('', { status, headers: { 'Retry-After': retry } }))
      .mockResolvedValue(terminal());
    vi.stubGlobal('fetch', send);
    const client = await freshClient();
    expect(await client.search('first', 20, capture)).toMatchObject({ success: false, errorCode });
    expect((await client.search('second', 20, capture)).success).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(client.upstreamRequests).toBe(1);
    expect(client.upstreamStatus).toBe(status);
    expect(client.upstreamRetryAt).toBe(new Date(retry).toISOString());
  });

  it('keeps the longer rate reset and stops private collection before the timeline', async () => {
    const reset = Math.ceil(Date.now() / 1000) + 7200;
    const send = vi.fn(
      async () =>
        new Response('', { status: 429, headers: { 'Retry-After': '5', 'x-rate-limit-reset': String(reset) } }),
    );
    vi.stubGlobal('fetch', send);
    const client = await freshClient();
    expect(await client.getBookmarks(20, capture)).toMatchObject({ success: false, errorCode: 'rate_limit' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(client.upstreamRetryAt).toBe(new Date(reset * 1000).toISOString());
  });

  it.each([
    '-3600',
    '3000.5',
    'invalid',
    new Date(0).toUTCString(),
  ])('ignores a malformed or expired deadline %s', async (retry) => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(new Response('', { status: 404, headers: { 'Retry-After': retry } }))
      .mockResolvedValue(terminal());
    vi.stubGlobal('fetch', send);
    const client = await freshClient();
    expect((await client.search('fixture', 20, capture)).success).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
    expect(client.upstreamRetryAt).toBeUndefined();
  });

  it('keeps discovery within the same ceiling and reserves the last slot for the recovered ID', async () => {
    vi.stubEnv('BIRD_CAPTURE_ATTEMPTS', '100');
    const send = vi.fn(async (url: string) => {
      if (url.includes('/SearchTimeline?')) {
        return opId(url) === 'working' ? terminal() : miss();
      }
      if (url.startsWith('https://abs.twimg.com/')) {
        return new Response(
          url.endsWith('/mock1.js') ? 'e.exports={queryId:"working",operationName:"SearchTimeline"}' : '/* nothing */',
        );
      }
      return new Response(scripts);
    });
    vi.stubGlobal('fetch', send);
    const client = await freshClient();
    expect((await client.search('fixture', 20, capture)).success).toBe(true);
    expect(send).toHaveBeenCalledTimes(8);
    expect(client.upstreamRequests).toBe(8);
  });

  it('stops before new scripts on a verified HTTP 200 JSON challenge during discovery', async () => {
    const send = vi.fn(async (url: string) =>
      url.includes('/SearchTimeline?')
        ? miss()
        : Response.json({ errors: [{ code: 326, message: 'Please verify your identity' }] }),
    );
    vi.stubGlobal('fetch', send);
    const client = await freshClient();
    expect(await client.search('fixture', 20, capture)).toMatchObject({
      success: false,
      errorCode: 'verification_required',
    });
    expect(send).toHaveBeenCalledTimes(5);
    expect(client.upstreamRequests).toBe(5);
  });

  it('treats an X login redirect as a session failure without following it', async () => {
    const send = vi.fn(
      async () => new Response('', { status: 302, headers: { location: 'https://x.com/i/flow/login' } }),
    );
    vi.stubGlobal('fetch', send);
    const client = await freshClient();
    expect(await client.getListTimeline('123', 20, capture)).toMatchObject({ success: false, errorCode: 'auth' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(client.upstreamStatus).toBe(302);
  });

  it('stops automatic discovery on a List access denial and does not accept a candidate from a rejected document', async () => {
    const send = vi.fn(async (url: string) =>
      url.includes('/ListLatestTweetsTimeline?') ? miss() : new Response(scripts, { status: 403 }),
    );
    vi.stubGlobal('fetch', send);
    const client = await freshClient();
    expect(await client.getListTimeline('123', 20, capture)).toMatchObject({
      success: false,
      errorCode: 'access_denied',
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(client.upstreamRequests).toBe(2);
  });

  it('denies an extra fetch before dispatch and counts the required owner check', async () => {
    vi.stubEnv('BIRD_CAPTURE_ATTEMPTS', '1');
    const send = vi.fn(async () =>
      Response.json({ users: [{ user_id: '100', screen_name: 'reader', is_auth_valid: true }] }),
    );
    vi.stubGlobal('fetch', send);
    const client = await freshClient();
    expect(await client.getBookmarks(20, capture)).toMatchObject({ success: false, errorCode: 'upstream' });
    expect(client.upstreamRequests).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    () => new Response('stop', { status: 302, headers: { location: '/account/access' } }),
    () => new Response('<html>Please verify your identity</html>', { headers: { 'content-type': 'text/html' } }),
  ])('stops owner lookup at a verified challenge %#', async (response) => {
    const send = vi.fn(async () => response());
    vi.stubGlobal('fetch', send);
    const client = await freshClient();
    expect(await client.getLikes(20, capture)).toMatchObject({ success: false, errorCode: 'verification_required' });
    expect(client.upstreamRequests).toBe(1);
    expect(send).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ redirect: 'manual' }));
  });

  it('never scans post text for a verification message', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json({ ...((await terminal().json()) as object), description: 'Please verify your identity' }),
    );
    const client = await freshClient();
    expect((await client.search('fixture', 20, capture)).success).toBe(true);
  });

  it('stops on a service outage without sweeping every alternate owner endpoint', async () => {
    const send = vi.fn(async () => new Response('', { status: 503 }));
    vi.stubGlobal('fetch', send);
    const client = await freshClient();
    expect((await client.getBookmarks(20, capture)).success).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('keeps a single deadline through a delayed body and preserves measured starts', async () => {
    let signal: AbortSignal | undefined;
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      signal = init.signal ?? undefined;
      return new Response(
        new ReadableStream({
          start(controller) {
            init.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
          },
        }),
      );
    });
    const client = await freshClient(60);
    expect((await client.search('fixture', 20, capture)).success).toBe(false);
    expect(signal?.aborted).toBe(true);
    expect(client.upstreamRequests).toBe(1);
  });
});
