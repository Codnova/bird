import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { safeCaptureError } from '../src/cli/capture-page.js';
import type { CliContext } from '../src/cli/shared.js';
import { registerBookmarksCommand } from '../src/commands/bookmarks.js';
import { registerListsCommand } from '../src/commands/lists.js';
import { registerSearchCommands } from '../src/commands/search.js';
import { registerUserTweetsCommand } from '../src/commands/user-tweets.js';
import { registerUserCommands } from '../src/commands/users.js';
import { runtimeQueryIds } from '../src/lib/runtime-query-ids.js';
import { validCookies } from './twitter-client-fixtures.js';

function withCachedAlternatives() {
  // Exercise a genuinely different candidate even on operations with only one shipped ID.
  vi.spyOn(runtimeQueryIds, 'getSnapshotInfo').mockResolvedValue({
    cachePath: 'fixture',
    ageMs: 0,
    isFresh: true,
    snapshot: {
      fetchedAt: new Date().toISOString(),
      ttlMs: 60000,
      ids: Object.fromEntries(
        [
          'UserTweets',
          'UserTweetsAndReplies',
          'UserRepliesTimeline',
          'ListLatestTweetsTimeline',
          'SearchTimeline',
          'Likes',
          'Bookmarks',
          'BookmarkFolderTimeline',
        ].map((op) => [op, 'fixture_secondary']),
      ),
      discovery: { pages: [], bundles: [] },
    },
  });
}

const ctx = {
  resolveTimeoutFromOptions: () => undefined,
  resolveQuoteDepthFromOptions: () => undefined,
  resolveCredentialsFromOptions: async () => ({ cookies: validCookies, warnings: [] }),
  p: () => '',
  l: () => '',
} as unknown as CliContext;

const source = [
  {
    name: 'list-timeline',
    args: ['1234567890'],
    wrap: (instructions: unknown) => ({ list: { tweets_timeline: { timeline: { instructions } } } }),
  },
  {
    name: 'user-tweets',
    args: ['fixture'],
    wrap: (instructions: unknown) => ({ user: { result: { timeline: { timeline: { instructions } } } } }),
  },
  {
    name: 'bookmarks',
    args: [],
    wrap: (instructions: unknown) => ({ bookmark_timeline_v2: { timeline: { instructions } } }),
  },
  {
    name: 'bookmarks',
    args: ['--folder-id', '123456789'],
    wrap: (instructions: unknown) => ({ bookmark_collection_timeline: { timeline: { instructions } } }),
  },
  {
    name: 'likes',
    args: [],
    wrap: (instructions: unknown) => ({
      user: { result: { rest_id: '100', timeline: { timeline: { instructions } } } },
    }),
  },
  {
    name: 'search',
    args: ['from:fixture'],
    wrap: (instructions: unknown) => ({ search_by_raw_query: { search_timeline: { timeline: { instructions } } } }),
  },
];

const identity = { users: [{ user_id: '100', screen_name: 'fixture', is_auth_valid: true }] };
const profile = { user: { result: { rest_id: '100', legacy: { screen_name: 'fixture', name: 'Fixture' } } } };
const tweet = (id: string, wrapped = false) => {
  const result = {
    rest_id: id,
    legacy: { full_text: `synthetic post ${id}`, created_at: 'Thu Nov 06 12:00:00 +0000 2026' },
    core: { user_results: { result: { rest_id: '100', legacy: { screen_name: 'fixture', name: 'Fixture' } } } },
  };
  return {
    entryId: `tweet-${id}`,
    content: { itemContent: { tweet_results: { result: wrapped ? { tweet: result } : result } } },
  };
};
const cursor = (value: string, cursorType = 'Bottom') => ({ content: { cursorType, value } });
const add = (...entries: unknown[]) => ({ type: 'TimelineAddEntries', entries });
const terminal = { type: 'TimelineTerminateTimeline', direction: 'Bottom' };
const cases = [
  {
    name: 'terminal',
    instructions: [add(tweet('101', true)), terminal],
    outcome: 'terminal',
    expectedCount: 1,
    expectedCursor: null,
    code: undefined,
  },
  {
    name: 'empty-terminal',
    instructions: [terminal],
    outcome: 'terminal',
    expectedCount: 0,
    expectedCursor: null,
    code: undefined,
  },
  {
    name: 'continuation-empty',
    instructions: [add(cursor('next'))],
    outcome: 'continuation',
    expectedCount: 0,
    expectedCursor: 'next',
    code: undefined,
  },
  {
    name: 'stalled',
    instructions: [add(tweet('101'), cursor('prior'))],
    outcome: 'stalled',
    expectedCount: 1,
    expectedCursor: 'prior',
    code: undefined,
  },
  {
    name: 'invalid-missing',
    instructions: undefined,
    outcome: 'invalid',
    expectedCount: 0,
    expectedCursor: null,
    code: 1,
  },
  { name: 'invalid-empty', instructions: [], outcome: 'invalid', expectedCount: 0, expectedCursor: null, code: 1 },
  {
    name: 'invalid-content',
    instructions: [add({ content: {} })],
    outcome: 'invalid',
    expectedCount: 0,
    expectedCursor: null,
    code: 1,
  },
  {
    name: 'invalid-top-only',
    instructions: [add(cursor('top', 'Top'))],
    outcome: 'invalid',
    expectedCount: 0,
    expectedCursor: null,
    code: 1,
  },
  {
    name: 'invalid-missing-mapped-post',
    instructions: [add({ content: { itemContent: { tweet_results: { result: {} } } } }, cursor('next'))],
    outcome: 'invalid',
    expectedCount: 0,
    expectedCursor: null,
    code: 1,
  },
  {
    name: 'oversized',
    instructions: [add(...Array.from({ length: 21 }, (_, i) => tweet(String(101 + i))), cursor('next'))],
    outcome: 'continuation',
    expectedCount: 21,
    expectedCursor: 'next',
    code: undefined,
  },
];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

function buildProgram() {
  const program = new Command();
  registerBookmarksCommand(program, ctx);
  registerListsCommand(program, ctx);
  registerSearchCommands(program, ctx);
  registerUserTweetsCommand(program, ctx);
  registerUserCommands(program, ctx);
  return program;
}

it('serializes a replacement stop as a versioned diagnostic without leaking search cursors or retrying', async () => {
  vi.stubEnv('BIRD_CAPTURE_METRICS', '1');
  vi.stubEnv('BIRD_CAPTURE_SHAPES', '1');
  const instructions = [
    ...(['Top', 'Bottom'] as const).map((role) => ({
      type: 'TimelineReplaceEntry',
      entryIdToReplace: `cursor-${role.toLowerCase()}-private-target`,
      entry: {
        entryId: `cursor-${role.toLowerCase()}-private-id`,
        content: {
          __typename: 'TimelineTimelineCursor',
          entryType: 'TimelineTimelineCursor',
          cursorType: role,
          value: `private-${role}`,
        },
      },
    })),
    terminal,
  ];
  const upstream = vi.fn(async () =>
    Response.json({ data: { search_by_raw_query: { search_timeline: { timeline: { instructions } } } } }),
  );
  vi.stubGlobal('fetch', upstream);
  const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
  await buildProgram().parseAsync([
    'node',
    'bird',
    'search',
    'from:fixture',
    '--capture-page',
    '--json-full',
    '--cursor',
    'private-request',
  ]);
  expect(upstream).toHaveBeenCalledTimes(1);
  expect(process.exitCode).toBe(1);
  expect(stdout).toHaveBeenCalledTimes(1);
  const raw = stdout.mock.calls[0][0] as string;
  const result = JSON.parse(raw);
  expect(raw).not.toContain('private-');
  expect(result).toMatchObject({
    tweets: [],
    pageOutcome: 'invalid',
    nextCursor: null,
    errorCode: 'upstream',
    responseCategory: 'conflicting_cursors',
    upstreamRequests: 1,
    upstreamStatus: 200,
    upstreamMeasurementComplete: true,
    pageDiagnostic: {
      reason: 'conflicting_cursors',
      instructionCount: 3,
      entryCount: 2,
      unknownEntryCount: 0,
      bottomCursorCount: 1,
      emptySearchBoundary: true,
      searchBoundary: 'replace_stop_v1',
    },
  });
  expect(result.pageDiagnostic.structure.every(Number.isInteger)).toBe(true);
  expect(result.terminalEvidence).toBeUndefined();
});

describe.each(source)('$name $args capture CLI', ({ name, args, wrap }) => {
  const membership = name === 'bookmarks' || name === 'likes';
  it.each(cases)('$name page result', async (fixture) => {
    const upstream = vi.fn(async (url: string) =>
      url.includes('account/multi/list.json')
        ? Response.json(identity)
        : Response.json({ data: url.includes('/UserByScreenName?') ? profile : wrap(fixture.instructions) }),
    );
    vi.stubGlobal('fetch', upstream);
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await buildProgram().parseAsync([
      'node',
      'bird',
      name,
      ...args,
      '--capture-page',
      '--json-full',
      '--count',
      '20',
      '--cursor',
      'prior',
    ]);
    expect(upstream).toHaveBeenCalledTimes(name === 'user-tweets' || membership ? 2 : 1);
    expect(stdout).toHaveBeenCalledTimes(1);
    const raw = stdout.mock.calls[0][0] as string;
    const result = JSON.parse(raw);
    expect(result.pageOutcome).toBe(fixture.outcome);
    expect(result.nextCursor).toBe(fixture.expectedCursor);
    expect(result.tweets).toHaveLength(fixture.expectedCount);
    expect(process.exitCode).toBe(fixture.code);
    expect(result.pageDiagnostic !== undefined).toBe(fixture.outcome === 'stalled' || fixture.outcome === 'invalid');
    expect(result.owner).toEqual(
      membership && (fixture.code === undefined || fixture.expectedCount > 0)
        ? { id: '100', handle: 'fixture' }
        : undefined,
    );
    expect(result.terminalEvidence).toBe(fixture.outcome === 'terminal' ? 'bottom' : undefined);
    const roles =
      membership && Array.isArray(fixture.instructions) && fixture.instructions.length
        ? result.tweets.map(({ id }: { id: string }) => ({
            entryId: `tweet-${id}`,
            postId: id,
            role: 'direct',
          }))
        : undefined;
    expect(result.membershipEntries).toEqual(roles);
    delete result.owner;
    delete result.terminalEvidence;
    delete result.membershipEntries;
    const comparable = JSON.stringify(result, null, 2);
    const fixtureName = `${fixture.name}.json`;
    const fixturePath = join(import.meta.dirname, 'fixtures', 'capture-page', fixtureName);
    if (process.env.BIRD_UPDATE_CAPTURE_FIXTURES === '1') {
      mkdirSync(join(import.meta.dirname, 'fixtures', 'capture-page'), { recursive: true });
      writeFileSync(fixturePath, `${comparable}\n`);
    }
    expect(`${comparable}\n`).toBe(readFileSync(fixturePath, 'utf8'));
  });

  it('emits only numerical replay tokens for an unknown layout when opted in', async () => {
    vi.stubEnv('BIRD_CAPTURE_SHAPES', '1');
    const malformed = [{ type: 'private-field', privateKey: ['private-value'] }];
    const upstream = vi.fn(async (url: string) =>
      url.includes('account/multi/list.json')
        ? Response.json(identity)
        : Response.json({ data: url.includes('/UserByScreenName?') ? profile : wrap(malformed) }),
    );
    vi.stubGlobal('fetch', upstream);
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await buildProgram().parseAsync(['node', 'bird', name, ...args, '--capture-page', '--json-full']);
    expect(upstream).toHaveBeenCalledTimes(name === 'user-tweets' || membership ? 2 : 1);
    const raw = stdout.mock.calls[0][0] as string;
    expect(raw).not.toContain('private');
    const result = JSON.parse(raw);
    expect(process.exitCode).toBe(1);
    expect(result.pageOutcome).toBe('invalid');
    expect(result.pageDiagnostic.reason).toBe('malformed_instructions');
    expect(result.pageDiagnostic.structure[0]).toBe(1);
    expect(result.pageDiagnostic.structure.every(Number.isInteger)).toBe(true);
  });

  it('distinguishes inferred endings from explicit bottom evidence', async () => {
    const instructions = [
      add(tweet('101'), cursor('top', 'Top')),
      { type: 'TimelineTerminateTimeline', direction: 'Top' },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.includes('account/multi/list.json')
          ? Response.json(identity)
          : Response.json({ data: url.includes('/UserByScreenName?') ? profile : wrap(instructions) }),
      ),
    );
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await buildProgram().parseAsync(['node', 'bird', name, ...args, '--capture-page', '--json-full']);
    const payload = JSON.parse(stdout.mock.calls[0][0] as string);
    expect(payload.tweets.map((t: { id: string }) => t.id)).toEqual(['101']);
    expect(payload.nextCursor).toBeNull();
    expect(payload.terminalEvidence).toBe(membership ? undefined : 'inferred');
    expect(payload.pageOutcome).toBe(membership ? 'invalid' : 'terminal');
    expect(payload.pageDiagnostic?.reason).toBe(membership ? 'no_terminal_evidence' : undefined);
    expect(payload.owner).toEqual(membership ? { id: '100', handle: 'fixture' } : undefined);
    expect(process.exitCode).toBe(membership ? 1 : undefined);
  });

  it('tries another ID on a compatibility failure, without repeating the failed ID', async () => {
    withCachedAlternatives();
    const attempted = new Set<string>();
    let timelineCalls = 0;
    const upstream = vi.fn(async (url: string) => {
      if (url.includes('account/multi/list.json')) {
        return Response.json(identity);
      }
      if (url.includes('/UserByScreenName?')) {
        return Response.json({ data: profile });
      }
      attempted.add(new URL(url).pathname);
      if (++timelineCalls === 1) {
        return Response.json({ errors: [{ message: 'Query: Unspecified' }] });
      }
      return Response.json({ data: wrap([terminal]) });
    });
    vi.stubGlobal('fetch', upstream);
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await buildProgram().parseAsync(['node', 'bird', name, ...args, '--capture-page', '--json']);
    expect(JSON.parse(stdout.mock.calls[0][0] as string)).toMatchObject({ pageOutcome: 'terminal' });
    expect(timelineCalls).toBe(2);
    expect(attempted.size).toBe(2);
  });

  it('stops on an explicit account challenge without leaking the message or retrying the query', async () => {
    let attempts = 0;
    const upstream = vi.fn(async (url: string) => {
      if (url.includes('account/multi/list.json')) {
        return Response.json(identity);
      }
      if (url.includes('/UserByScreenName?')) {
        return Response.json({ data: profile });
      }
      attempts++;
      return Response.json({
        errors: [
          { message: 'Your account is temporarily locked. Please verify your identity. synthetic-private-content' },
        ],
        data: wrap([terminal]),
      });
    });
    vi.stubGlobal('fetch', upstream);
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await buildProgram().parseAsync(['node', 'bird', name, ...args, '--capture-page', '--json']);
    const raw = stdout.mock.calls[0][0] as string;
    expect(JSON.parse(raw)).toMatchObject({
      pageOutcome: 'invalid',
      errorCode: 'verification_required',
      error: 'Account verification required',
    });
    expect(raw).not.toContain('synthetic-private-content');
    expect(attempts).toBe(1);
    expect(process.exitCode).toBe(1);
  });

  it.each([
    [
      { code: 326, message: 'To protect our users, this account is temporarily locked. private-opaque' },
      'verification_required',
    ],
    [
      { code: '0', extensions: { code: 'ACCOUNT_CHALLENGE_REQUIRED' }, message: 'Query: Unspecified private-opaque' },
      'verification_required',
    ],
    [{ code: 999, message: 'Unknown service failure private-opaque' }, 'upstream'],
  ] as const)('classifies GraphQL errors without persisting the response body %#', async (error, expected) => {
    vi.stubEnv('BIRD_CAPTURE_METRICS', '1');
    let reads = 0;
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.includes('account/multi/list.json')) {
        return Response.json(identity);
      }
      if (url.includes('/UserByScreenName?')) {
        return Response.json({ data: profile });
      }
      reads++;
      return Response.json({ errors: [error], data: wrap([terminal]) });
    });
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await buildProgram().parseAsync(['node', 'bird', name, ...args, '--capture-page', '--json']);
    const raw = stdout.mock.calls[0][0] as string;
    expect(JSON.parse(raw)).toMatchObject({
      errorCode: expected,
      upstreamStatus: 200,
      pageOutcome: 'invalid',
      responseCategory: expected === 'upstream' ? 'graphql_error' : expected,
    });
    expect(raw).not.toContain('private-opaque');
    expect(reads).toBe(1);
    expect(process.exitCode).toBe(1);
  });

  it('does not allow an earlier 404 to mask a later GraphQL rate limit', async () => {
    withCachedAlternatives();
    let timelineCalls = 0;
    const upstream = vi.fn(async (url: string) => {
      if (url.includes('account/multi/list.json')) {
        return Response.json(identity);
      }
      if (url.includes('/UserByScreenName?')) {
        return Response.json({ data: profile });
      }
      if (++timelineCalls === 1) {
        return new Response('404', { status: 404 });
      }
      return Response.json({ errors: [{ code: 88, message: 'opaque' }], data: wrap([terminal]) });
    });
    vi.stubGlobal('fetch', upstream);
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await buildProgram().parseAsync(['node', 'bird', name, ...args, '--capture-page', '--json']);
    expect(JSON.parse(stdout.mock.calls[0][0] as string)).toMatchObject({
      pageOutcome: 'invalid',
      errorCode: 'rate_limit',
    });
    expect(timelineCalls).toBe(2);
  });

  it('retains validated records alongside an optional annotation failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('account/multi/list.json')) {
          return Response.json(identity);
        }
        if (url.includes('/UserByScreenName?')) {
          return Response.json({ data: profile });
        }
        return Response.json({
          data: wrap([add(tweet('101')), terminal]),
          errors: [
            { message: 'Could not compute translation metadata', path: ['tweet_results', 'result', 'is_translatable'] },
          ],
        });
      }),
    );
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await buildProgram().parseAsync(['node', 'bird', name, ...args, '--capture-page', '--json']);
    const payload = JSON.parse(stdout.mock.calls[0][0] as string);
    expect(payload).toMatchObject({
      tweets: [{ id: '101' }],
      pageOutcome: 'invalid',
      pageDiagnostic: { reason: 'optional_field_error' },
    });
    expect(payload.terminalEvidence).toBeUndefined();
    expect(process.exitCode).toBe(1);
  });

  it('preserves a service deadline on the page read after any required lookups', async () => {
    vi.stubEnv('BIRD_CAPTURE_METRICS', '1');
    const retry = new Date(Date.now() + 7200000).toUTCString();
    const send = vi.fn(async (url: string) => {
      if (url.includes('account/multi/list.json')) {
        return Response.json(identity);
      }
      if (url.includes('/UserByScreenName?')) {
        return Response.json({ data: profile });
      }
      return new Response('secret', { status: 503, headers: { 'Retry-After': retry } });
    });
    vi.stubGlobal('fetch', send);
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await buildProgram().parseAsync(['node', 'bird', name, ...args, '--capture-page', '--json']);
    const requests = ['likes', 'bookmarks', 'user-tweets'].includes(name) ? 2 : 1;
    const raw = stdout.mock.calls[0][0] as string;
    expect(JSON.parse(raw)).toMatchObject({
      errorCode: 'upstream',
      pageOutcome: 'invalid',
      upstreamStatus: 503,
      upstreamRetryAt: new Date(retry).toISOString(),
      upstreamRequests: requests,
      upstreamMeasurementComplete: true,
    });
    expect(send).toHaveBeenCalledTimes(requests);
    expect(raw).not.toContain('secret');
    expect(process.exitCode).toBe(1);
  });

  it.each([
    [429, 'rate_limit'],
    [401, 'auth'],
    [403, 'access_denied'],
  ])('preserves HTTP %i on first failure without exposing body', async (status, errorCode) => {
    const upstream = vi.fn(async () => new Response('synthetic-secret-never-log', { status: Number(status) }));
    vi.stubGlobal('fetch', upstream);
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await buildProgram().parseAsync(['node', 'bird', name, ...args, '--capture-page', '--json']);
    const raw = stdout.mock.calls[0][0] as string;
    expect(JSON.parse(raw)).toMatchObject({ errorCode, pageOutcome: 'invalid' });
    expect(raw).not.toContain('synthetic-secret-never-log');
    expect(process.exitCode).toBe(1);
    expect(upstream).toHaveBeenCalledTimes(1);
  });
});

describe('account capture recommendations', () => {
  const suggestion = {
    entryId: 'who-to-follow-12-user-42',
    item: {
      itemContent: {
        __typename: 'TimelineUser',
        itemType: 'TimelineUser',
        user_results: { result: { __typename: 'User', rest_id: '42' } },
      },
    },
  };
  const moduleOf = (...items: unknown[]) => ({
    entryId: 'who-to-follow-12',
    content: { entryType: 'TimelineTimelineModule', __typename: 'TimelineTimelineModule', items },
  });
  async function capture(entries: unknown[]) {
    const timeline = { instructions: [add(...entries)] };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        Response.json({
          data: url.includes('/UserByScreenName?') ? profile : { user: { result: { timeline: { timeline } } } },
        }),
      ),
    );
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await buildProgram().parseAsync(['node', 'bird', 'user-tweets', 'fixture', '--capture-page', '--json-full']);
    return JSON.parse(stdout.mock.calls[0][0] as string);
  }

  it('skips only a recognized user module and retains posts on either side', async () => {
    const page = await capture([tweet('101'), moduleOf(suggestion), tweet('102'), cursor('more')]);
    expect(page).toMatchObject({
      pageOutcome: 'continuation',
      nextCursor: 'more',
      tweets: [{ id: '101' }, { id: '102' }],
    });
    expect(process.exitCode).toBeUndefined();
  });

  it('retains the real tweet in a mixed module without certifying the page', async () => {
    const page = await capture([moduleOf(suggestion, { item: tweet('102').content }), cursor('more')]);
    expect(page).toMatchObject({ pageOutcome: 'invalid', tweets: [{ id: '102' }] });
    expect(process.exitCode).toBe(1);
  });

  it('does not use suggestions alone as evidence of completion', async () => {
    const page = await capture([moduleOf(suggestion)]);
    expect(page).toMatchObject({ pageOutcome: 'invalid', pageDiagnostic: { reason: 'no_terminal_evidence' } });
    expect(process.exitCode).toBe(1);
  });
});

describe.each(source.filter(({ name }) => name === 'likes' || name === 'bookmarks'))('$name $args capture identity', ({
  name,
  args,
  wrap,
}) => {
  it.each([
    'tweet-102',
    'tweet-invalid',
  ])('rejects a conflicting or malformed %s even at an explicit end', async (entryId) => {
    const instructions = [add(tweet('101'), { ...tweet('103'), entryId }), terminal];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.includes('account/multi/list.json') ? Response.json(identity) : Response.json({ data: wrap(instructions) }),
      ),
    );
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    await buildProgram().parseAsync(['node', 'bird', name, ...args, '--capture-page', '--json-full']);
    const payload = JSON.parse(stdout.mock.calls[0][0] as string);
    expect(payload.pageOutcome).toBe('invalid');
    expect(payload.terminalEvidence).toBeUndefined();
    expect(payload.tweets.map((t: { id: string }) => t.id)).toEqual(['101']);
    expect(process.exitCode).toBe(1);
  });

  it('stops before reading the timeline when the session has ambiguous owners', async () => {
    const upstream = vi.fn(async () =>
      Response.json({ users: [...identity.users, { user_id: '200', screen_name: 'other', is_auth_valid: true }] }),
    );
    vi.stubGlobal('fetch', upstream);
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    await buildProgram().parseAsync(['node', 'bird', name, ...args, '--capture-page', '--json-full']);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(JSON.parse(stdout.mock.calls[0][0] as string)).toMatchObject({
      pageOutcome: 'invalid',
      tweets: [],
      nextCursor: null,
    });
    expect(process.exitCode).toBe(1);
  });
});

describe('authenticated identity CLI', () => {
  async function checkOwner(response: Response) {
    vi.stubEnv('BIRD_CAPTURE_METRICS', '1');
    // The command's own limit must hold even when the shared ceiling is higher.
    vi.stubEnv('BIRD_CAPTURE_ATTEMPTS', '8');
    const send = vi.fn().mockResolvedValueOnce(response).mockResolvedValue(Response.json(identity.users[0]));
    vi.stubGlobal('fetch', send);
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    await buildProgram().parseAsync(['node', 'bird', 'whoami', '--capture-page', '--json']);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      'https://x.com/i/api/1.1/account/multi/list.json',
      expect.objectContaining({ redirect: 'manual', method: 'GET' }),
    );
    expect(stdout).toHaveBeenCalledTimes(1);
    expect(stderr).not.toHaveBeenCalled();
    const text = stdout.mock.calls[0][0] as string;
    expect(text).not.toContain('secret');
    const output = JSON.parse(text);
    expect(output).toMatchObject({
      upstreamRequests: 1,
      upstreamMeasurementComplete: true,
      upstreamStatus: response.status,
    });
    return output;
  }

  it('returns only a verified owner and measured request for recovery', async () => {
    const user = { ...identity.users[0], user_id: '1234567890123456789', name: 'secret name' };
    expect(await checkOwner(Response.json({ users: [user] }))).toEqual({
      id: user.user_id,
      handle: user.screen_name,
      upstreamRequests: 1,
      upstreamMeasurementComplete: true,
      upstreamStatus: 200,
      responseCategory: 'identity',
    });
    expect(process.exitCode).toBeUndefined();
  });

  it.each([
    ['missing endpoint', new Response('secret', { status: 404 }), 'upstream'],
    ['invalid JSON', new Response('secret'), 'upstream'],
    ['unrecognized schema', Response.json(identity.users[0]), 'upstream'],
    ['partial success', Response.json(identity, { status: 206 }), 'upstream'],
    ['missing session', Response.json({ users: [] }), 'auth'],
    ['invalid session', Response.json({ users: [{ ...identity.users[0], is_auth_valid: false }] }), 'auth'],
    ['multiple sessions', Response.json({ users: [...identity.users, ...identity.users] }), 'auth'],
    ['conflicting IDs', Response.json({ ...identity, user_id: '999' }), 'auth'],
    ['contradictory user fields', Response.json({ users: [{ ...identity.users[0], id: '999' }] }), 'auth'],
    ['malformed errors', Response.json({ ...identity, errors: {} }), 'upstream'],
    ['numeric ID rounded by JSON', Response.json({ users: [{ ...identity.users[0], user_id: 1e18 }] }), 'auth'],
    ['zero ID', Response.json({ users: [{ ...identity.users[0], user_id: '0' }] }), 'auth'],
    ['login', new Response('secret', { status: 302, headers: { location: '/i/flow/login' } }), 'auth'],
    ['denial', new Response('secret', { status: 403 }), 'access_denied'],
    [
      'challenge',
      new Response('secret', { status: 302, headers: { location: '/account/access' } }),
      'verification_required',
    ],
    [
      'challenge in JSON',
      Response.json({ ...identity, errors: [{ code: 'CHALLENGE_REQUIRED' }] }),
      'verification_required',
    ],
  ] as const)('stops on %s without any fallback or identity disclosure', async (_label, response, errorCode) => {
    const output = await checkOwner(response);
    expect(output).toMatchObject({ errorCode, responseCategory: errorCode });
    expect(output).not.toHaveProperty('id');
    expect(output).not.toHaveProperty('handle');
    expect(process.exitCode).toBe(1);
  });

  it('reports a service wait from the owner endpoint without exposing its body', async () => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    expect(await checkOwner(new Response('secret', { status: 503, headers: { 'Retry-After': '7200' } }))).toMatchObject(
      {
        responseCategory: 'upstream',
        errorCode: 'upstream',
        upstreamRetryAt: new Date(now + 7200000).toISOString(),
      },
    );
    expect(process.exitCode).toBe(1);
  });

  it('reports no attempts when the owner check lacks credentials', async () => {
    vi.stubEnv('BIRD_CAPTURE_METRICS', '1');
    vi.spyOn(ctx, 'resolveCredentialsFromOptions').mockResolvedValue({
      cookies: { ...validCookies, authToken: null },
      warnings: ['secret'],
    });
    const send = vi.fn();
    vi.stubGlobal('fetch', send);
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    await buildProgram().parseAsync(['node', 'bird', 'whoami', '--capture-page']);
    expect(send).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
    expect(JSON.parse(stdout.mock.calls[0][0] as string)).toEqual({
      error: 'Missing required credentials',
      errorCode: 'auth',
      responseCategory: 'auth',
      upstreamRequests: 0,
      upstreamMeasurementComplete: true,
    });
    expect(process.exitCode).toBe(1);
  });

  it('prints only authenticated identity in whoami JSON', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(identity)),
    );
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await buildProgram().parseAsync(['node', 'bird', 'whoami', '--json']);
    expect(JSON.parse(stdout.mock.calls[0][0] as string)).toEqual({ id: '100', handle: 'fixture', name: 'fixture' });
    expect(process.exitCode).toBeUndefined();
  });
  it('returns a redacted authentication error for invalid session', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('secret credentials', { status: 401 })),
    );
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await buildProgram().parseAsync(['node', 'bird', 'whoami', '--json']);
    expect(JSON.parse(stdout.mock.calls[0][0] as string)).toEqual({
      error: 'HTTP 401: Authentication failed',
      errorCode: 'auth',
    });
    expect(process.exitCode).toBe(1);
  });
});

const opaqueEntry = (id: string, tweetResults: Record<string, unknown> = {}) => ({
  entryId: `tweet-${id}`,
  sortIndex: '1010',
  content: {
    __typename: 'TimelineTimelineItem',
    entryType: 'TimelineTimelineItem',
    itemContent: {
      __typename: 'TimelineTweet',
      itemType: 'TimelineTweet',
      tweetDisplayType: 'Tweet',
      tweet_results: tweetResults,
    },
  },
});

async function captureOwnerFixture(instructions: unknown[], sourceName = 'likes') {
  const upstream = vi.fn(async (url: string) => {
    if (url.includes('account/multi/list.json')) {
      return Response.json(identity);
    }
    const sourceSpec = source.find((s) => s.name === sourceName);
    return Response.json({ data: sourceSpec?.wrap(instructions) });
  });
  vi.stubGlobal('fetch', upstream);
  const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
  await buildProgram().parseAsync(['node', 'bird', sourceName, '--capture-page', '--json-full']);
  return JSON.parse(stdout.mock.calls[0][0] as string);
}

describe('owner-only Likes capture', () => {
  it('preserves explicit opaque memberships without inventing a post or losing a continuation', async () => {
    const payload = await captureOwnerFixture([add(tweet('101'), opaqueEntry('102'), cursor('next'))]);
    expect(payload).toMatchObject({
      pageOutcome: 'continuation',
      nextCursor: 'next',
      owner: { id: '100', handle: 'fixture' },
      unavailablePostIds: ['102'],
    });
    expect(payload.tweets.map((t: { id: string }) => t.id)).toEqual(['101']);
    expect(process.exitCode).toBeUndefined();
  });
  it('counts a placeholder-only page as observed membership with terminal evidence', async () => {
    const payload = await captureOwnerFixture([add(opaqueEntry('102')), terminal]);
    expect(payload).toMatchObject({
      pageOutcome: 'terminal',
      nextCursor: null,
      tweets: [],
      unavailablePostIds: ['102'],
      owner: { id: '100', handle: 'fixture' },
    });
    expect(process.exitCode).toBeUndefined();
  });
  it('keeps opaque IDs without declaring a cursorless page complete', async () => {
    const payload = await captureOwnerFixture([add(opaqueEntry('102'))]);
    expect(payload).toMatchObject({
      pageOutcome: 'invalid',
      pageDiagnostic: { reason: 'no_terminal_evidence' },
      nextCursor: null,
      tweets: [],
      unavailablePostIds: ['102'],
      owner: { id: '100', handle: 'fixture' },
    });
    expect(payload.terminalEvidence).toBeUndefined();
    expect(process.exitCode).toBe(1);
  });
  it('uses a mapped post instead of an opaque duplicate', async () => {
    const payload = await captureOwnerFixture([
      add(opaqueEntry('102'), tweet('102'), opaqueEntry('102'), cursor('next')),
    ]);
    expect(payload).toMatchObject({ pageOutcome: 'continuation', nextCursor: 'next' });
    expect(payload.unavailablePostIds).toBeUndefined();
    expect(payload.tweets.map((t: { id: string }) => t.id)).toEqual(['102']);
  });
  it.each([
    { entry: opaqueEntry('nonnumeric'), description: 'nonnumeric ID' },
    { entry: opaqueEntry('102', { result: null }), description: 'null result' },
    { entry: { ...tweet('103'), entryId: 'tweet-102' }, description: 'contradictory ID' },
    {
      entry: { entryId: 'tweet-102', content: { itemContent: { tweet_results: {} } } },
      description: 'missing explicit shape',
    },
  ])('keeps unknown $description invalid and retains only trusted partial membership', async ({ entry }) => {
    const payload = await captureOwnerFixture([add(tweet('101'), opaqueEntry('104'), entry, cursor('next'))]);
    expect(payload).toMatchObject({
      pageOutcome: 'invalid',
      nextCursor: null,
      errorCode: 'upstream',
      owner: { id: '100', handle: 'fixture' },
      unavailablePostIds: ['104'],
    });
    expect(payload.tweets.map((t: { id: string }) => t.id)).toEqual(['101']);
    expect(process.exitCode).toBe(1);
  });
  it('does not silently accept an unreadable entry on other timelines', async () => {
    const payload = await captureOwnerFixture([add(opaqueEntry('102'), cursor('next'))], 'bookmarks');
    expect(payload).toMatchObject({ pageOutcome: 'invalid', nextCursor: null, tweets: [] });
    expect(payload.owner).toBeUndefined();
    expect(payload.unavailablePostIds).toBeUndefined();
    expect(process.exitCode).toBe(1);
  });
  it('requires the configured owner to match authenticated account before accessing likes', async () => {
    const upstream = vi.fn(async () => Response.json(identity));
    vi.stubGlobal('fetch', upstream);
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    await buildProgram().parseAsync(['node', 'bird', 'likes', '--capture-page', '--owner-handle', 'other']);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(JSON.parse(stdout.mock.calls[0][0] as string)).toMatchObject({
      pageOutcome: 'invalid',
      errorCode: 'access_denied',
      tweets: [],
      nextCursor: null,
    });
    expect(process.exitCode).toBe(1);
  });

  it('blocks a response explicitly belonging to another user', async () => {
    const upstream = vi.fn(async (url: string) =>
      url.includes('account/multi/list.json')
        ? Response.json(identity)
        : Response.json({
            data: { user: { result: { rest_id: '999', timeline: { timeline: { instructions: [terminal] } } } } },
          }),
    );
    vi.stubGlobal('fetch', upstream);
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    await buildProgram().parseAsync(['node', 'bird', 'likes', '--capture-page']);
    expect(JSON.parse(stdout.mock.calls[0][0] as string)).toMatchObject({
      pageOutcome: 'invalid',
      errorCode: 'access_denied',
      tweets: [],
      nextCursor: null,
    });
    expect(process.exitCode).toBe(1);
  });

  it('honors the one-page contract and cursor even with --all', async () => {
    const upstream = vi.fn(async (url: string) =>
      url.includes('account/multi/list.json')
        ? Response.json(identity)
        : Response.json({
            data: {
              user: {
                result: {
                  rest_id: '100',
                  timeline: { timeline: { instructions: [add(tweet('101'), tweet('102'), cursor('next'))] } },
                },
              },
            },
          }),
    );
    vi.stubGlobal('fetch', upstream);
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    await buildProgram().parseAsync([
      'node',
      'bird',
      'likes',
      '--all',
      '--max-pages',
      '1',
      '--count',
      '1',
      '--capture-page',
      '--cursor',
      'prior',
      '--owner-handle',
      '@Fixture',
    ]);
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(JSON.parse(new URL(upstream.mock.calls[1][0]).searchParams.get('variables') ?? '{}')).toMatchObject({
      userId: '100',
      cursor: 'prior',
      count: 1,
    });
    const payload = JSON.parse(stdout.mock.calls[0][0] as string);
    expect(payload).toMatchObject({
      pageOutcome: 'continuation',
      nextCursor: 'next',
      owner: { id: '100', handle: 'fixture' },
    });
    expect(payload.tweets).toHaveLength(2);
  });
});

describe('capture error redaction', () => {
  it.each([
    'cursor field missing',
    'cursor parsing unavailable',
    'invalid response: cursor absent',
    'invalid GraphQL query involving a cursor',
  ])('does not classify a generic error mentioning a cursor as rejection: %s', (message) => {
    expect(safeCaptureError(message)).toEqual({ error: 'Upstream request or parsing failed', errorCode: 'upstream' });
  });

  it.each([
    'invalid cursor',
    'expired pagination cursor',
    'rejected the cursor parameter',
    'cursor was rejected',
    'cursor token has expired',
    'cursor is invalid',
  ])('keeps explicit rejection evidence without upstream message text: %s', (message) => {
    expect(safeCaptureError(message)).toEqual({
      error: 'Upstream rejected cursor or returned an invalid cursor',
      errorCode: 'upstream',
    });
  });
});

describe('stable account capture', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('reads one page by ID and only marks posts seen exclusively as pins', async () => {
    vi.stubEnv('BIRD_CAPTURE_METRICS', '1');
    const instructions = [
      { type: 'TimelinePinEntry', entry: tweet('501') },
      { type: 'TimelinePinEntry', entry: tweet('502') },
      add(tweet('502'), cursor('older')),
    ];
    const upstream = vi.fn(async (_url: string) =>
      Response.json({ data: { user: { result: { rest_id: '100', timeline: { timeline: { instructions } } } } } }),
    );
    vi.stubGlobal('fetch', upstream);
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    await buildProgram().parseAsync(['node', 'bird', 'user-tweets', 'fixture', '--capture-page', '--user-id', '100']);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(new URL(upstream.mock.calls[0][0]).pathname.endsWith('/UserTweets')).toBe(true);
    expect(JSON.parse(out.mock.calls[0][0] as string)).not.toHaveProperty('timelineVariant');
    expect(JSON.parse(new URL(upstream.mock.calls[0][0]).searchParams.get('variables') ?? '{}').userId).toBe('100');
    expect(JSON.parse(out.mock.calls[0][0] as string)).toMatchObject({
      pageOutcome: 'continuation',
      pinnedPostIds: ['501'],
      upstreamRequests: 1,
    });
  });
  it('reads only the Replies operation and marks authored replies inside a conversation', async () => {
    vi.stubEnv('BIRD_CAPTURE_METRICS', '1');
    withCachedAlternatives();
    const replying = (id: string, parent = '501') => {
      const row = tweet(id);
      Object.assign(row.content.itemContent.tweet_results.result, {
        legacy: { full_text: 'response', in_reply_to_status_id_str: parent },
      });
      return row;
    };
    const other = replying('504');
    Object.assign(other.content.itemContent.tweet_results.result, {
      core: { user_results: { result: { rest_id: '222', legacy: { screen_name: 'other' } } } },
    });
    const ad = replying('505');
    Object.assign(ad.content, { promotedMetadata: {} });
    const repost = replying('506');
    Object.assign(repost.content.itemContent.tweet_results.result, {
      retweeted_status_result: {},
    });
    const instructions = [
      { type: 'TimelinePinEntry', entry: replying('507') },
      add(
        {
          entryId: 'profile-conversation-502',
          content: {
            entryType: 'TimelineTimelineModule',
            displayType: 'VerticalConversation',
            items: [tweet('501'), replying('502'), other].map((entry) => ({
              entryId: `profile-conversation-502-${entry.entryId}`,
              item: entry.content,
            })),
          },
        },
        replying('503'),
        ad,
        repost,
        cursor('older'),
      ),
    ];
    const upstream = vi.fn(async (_url: string) =>
      Response.json({ data: { user: { result: { rest_id: '100', timeline: { timeline: { instructions } } } } } }),
    );
    vi.stubGlobal('fetch', upstream);
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    await buildProgram().parseAsync([
      'node',
      'bird',
      'user-tweets',
      'fixture',
      '--capture-page',
      '--user-id',
      '100',
      '--replies-only',
      '--cursor',
      'prior',
      '--count',
      '60',
    ]);
    expect(upstream).toHaveBeenCalledTimes(1);
    const url = new URL(upstream.mock.calls[0][0]);
    expect(url.pathname.endsWith('/fixture_secondary/UserRepliesTimeline')).toBe(true);
    expect(JSON.parse(url.searchParams.get('variables') ?? '{}')).toEqual({
      userId: '100',
      count: 20,
      cursor: 'prior',
      withCommunity: true,
      withVoice: true,
      includePromotedContent: false,
    });
    const result = JSON.parse(out.mock.calls[0][0] as string);
    expect(result).toMatchObject({
      pageOutcome: 'continuation',
      nextCursor: 'older',
      upstreamRequests: 1,
      timelineVariant: 'UserRepliesTimeline',
      firstPage: false,
      threadPostIds: ['501', '502', '504'],
      contextPostIds: ['505'],
      pinnedPostIds: ['507'],
      replyPostIds: ['503', '502'],
      replyEntryIds: ['502', '503'],
    });
    expect(result.tweets).toHaveLength(7);
    expect(result.tweets[0]).not.toHaveProperty('_raw');
  });
  it.each([
    'bottom',
    'repeated',
    'partial',
  ])('preserves cursor scope across two conversation-only Replies pages with %s outcome', async (ending) => {
    vi.stubEnv('BIRD_CAPTURE_METRICS', '1');
    vi.stubEnv('BIRD_CAPTURE_ATTEMPTS', '1');
    withCachedAlternatives();
    const upstream = vi.fn(async (url: string) => {
      const parsed = new URL(url);
      const prior = JSON.parse(parsed.searchParams.get('variables') ?? '{}').cursor;
      const id = prior ? '510' : '511';
      const response = (postId: string, target: string) => {
        const row = tweet(postId);
        Object.assign(row.content.itemContent.tweet_results.result, {
          legacy: { full_text: 'reply', in_reply_to_status_id_str: target },
        });
        return row;
      };
      const entry = {
        entryId: `profile-conversation-${id}`,
        content: {
          entryType: 'TimelineTimelineModule',
          displayType: 'VerticalConversation',
          items: [response('505', '500'), response(id, '505')].map((row) => ({
            entryId: `profile-conversation-${id}-${row.entryId}`,
            item: row.content,
          })),
        },
      };
      const instructions = prior && ending !== 'repeated' ? [add(entry), terminal] : [add(entry, cursor('next'))];
      const errors =
        prior && ending === 'partial'
          ? [
              {
                code: 50,
                message: 'User not found',
                path: [
                  'user',
                  'result',
                  'timeline',
                  'timeline',
                  'instructions',
                  0,
                  'entries',
                  0,
                  'content',
                  'items',
                  1,
                  'item',
                  'itemContent',
                  'tweet_results',
                  'result',
                  'reply_to_results',
                  'result',
                  'core',
                  'user_results',
                  'result',
                ],
              },
            ]
          : undefined;
      return Response.json({
        data: { user: { result: { rest_id: '100', timeline: { timeline: { instructions } } } } },
        errors,
      });
    });
    vi.stubGlobal('fetch', upstream);
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const args = [
      'node',
      'bird',
      'user-tweets',
      'fixture',
      '--capture-page',
      '--user-id',
      '100',
      '--replies-only',
      '--json-full',
    ];
    await buildProgram().parseAsync(args);
    const first = JSON.parse(out.mock.calls[0][0] as string);
    expect(first).toMatchObject({
      firstPage: true,
      pageOutcome: 'continuation',
      nextCursor: 'next',
      replyPostIds: ['505', '511'],
      replyEntryIds: ['511'],
      upstreamRequests: 1,
    });
    await buildProgram().parseAsync([...args, '--cursor', first.nextCursor]);
    expect(upstream).toHaveBeenCalledTimes(2);
    const second = JSON.parse(out.mock.calls[1][0] as string);
    const last = {
      bottom: { pageOutcome: 'terminal', terminalEvidence: 'bottom', nextCursor: null },
      repeated: { pageOutcome: 'stalled', pageDiagnostic: { reason: 'repeated_cursor' } },
      partial: {
        pageOutcome: 'invalid',
        errorCode: 'upstream',
        nextCursor: null,
        pageDiagnostic: { reason: 'optional_field_error' },
      },
    }[ending];
    expect(second).toMatchObject({
      firstPage: false,
      replyPostIds: ['505', '510'],
      replyEntryIds: ['510'],
      upstreamRequests: 1,
      ...last,
    });
  });
  it.each(['100', '200'])('handles a Relay Replies response for profile %s without a second lookup', async (id) => {
    vi.stubEnv('BIRD_CAPTURE_METRICS', '1');
    withCachedAlternatives();
    const instructions = [
      {
        __typename: 'TimelineAddEntries',
        entries: [
          {
            entry_id: 'tweet-502',
            content: {
              __typename: 'TimelineTimelineItem',
              itemContent: {
                __typename: 'TimelineTweet',
                tweet_results: {
                  result: {
                    __typename: 'Tweet',
                    rest_id: '502',
                    core: { user_results: { result: { rest_id: '100', core: { screen_name: 'fixture' } } } },
                    details: { full_text: 'sample', created_at_ms: '1704067200123' },
                    reply_to_results: { rest_id: '501' },
                  },
                },
              },
            },
          },
          {
            entry_id: 'cursor-bottom-2',
            content: { __typename: 'TimelineTimelineCursor', cursor_type: 'BOTTOM', value: 'older' },
          },
        ],
      },
    ];
    const result = {
      id: Buffer.from(`User:${id}`).toString('base64'),
      profile_user_replies_timeline: { timeline: { instructions } },
    };
    const upstream = vi.fn(async () => Response.json({ data: { user_result_by_screen_name: { result } } }));
    vi.stubGlobal('fetch', upstream);
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    await buildProgram().parseAsync([
      'node',
      'bird',
      'user-tweets',
      'fixture',
      '--capture-page',
      '--user-id',
      '100',
      '--replies-only',
      '--json-full',
    ]);
    expect(upstream).toHaveBeenCalledTimes(1);
    const page = JSON.parse(out.mock.calls[0][0] as string);
    expect(page).toMatchObject({ timelineVariant: 'UserRepliesTimeline', upstreamRequests: 1, firstPage: true });
    const expected =
      id === '100'
        ? {
            pageOutcome: 'continuation',
            replyPostIds: ['502'],
            replyEntryIds: ['502'],
            tweets: [{ id: '502', authorId: '100', createdAt: '2024-01-01T00:00:00.123Z', inReplyToStatusId: '501' }],
            nextCursor: 'older',
          }
        : { pageOutcome: 'invalid', tweets: [], nextCursor: null };
    expect(page).toMatchObject(expected);
  });
  it.each([
    [404, '', 'empty_404'],
    [404, 'private provider body', 'http_404'],
    [404, '{"errors":[{"message":"Query: Unspecified private provider body"}]}', 'query_rejected'],
    [200, '{"errors":[{"message":"Query: Unspecified private provider body"}]}', 'query_rejected'],
  ])('diagnoses a rejected Replies request without another fetch (%i, %s)', async (status, body, reason) => {
    vi.stubEnv('BIRD_CAPTURE_METRICS', '1');
    withCachedAlternatives();
    const upstream = vi.fn(async () => new Response(body, { status }));
    vi.stubGlobal('fetch', upstream);
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    await buildProgram().parseAsync([
      'node',
      'bird',
      'user-tweets',
      'fixture',
      '--capture-page',
      '--user-id',
      '100',
      '--replies-only',
    ]);
    expect(upstream).toHaveBeenCalledTimes(1);
    const stdout = out.mock.calls[0][0] as string;
    expect(stdout).not.toContain('private provider body');
    expect(JSON.parse(stdout)).toMatchObject({
      timelineVariant: 'UserRepliesTimeline',
      profileFailure: reason,
      errorCode: 'upstream',
      pageOutcome: 'invalid',
      upstreamRequests: 1,
      upstreamStatus: status,
      nextCursor: null,
      tweets: [],
    });
    expect(process.exitCode).toBe(1);
  });
  it('compares one replies page while keeping parent roles and the supplied cursor', async () => {
    vi.stubEnv('BIRD_CAPTURE_METRICS', '1');
    const parent = tweet('501');
    const reply = tweet('502');
    Object.assign(parent.content.itemContent.tweet_results.result, {
      core: { user_results: { result: { rest_id: '222', legacy: { screen_name: 'other', name: 'Other' } } } },
    });
    Object.assign(reply.content.itemContent.tweet_results.result, {
      legacy: { full_text: 'reply', in_reply_to_status_id_str: '501' },
    });
    const instructions = [
      add(
        tweet('503'),
        {
          entryId: 'profile-conversation-502',
          content: {
            entryType: 'TimelineTimelineModule',
            displayType: 'VerticalConversation',
            items: [parent, reply].map((entry) => ({
              entryId: `profile-conversation-502-${entry.entryId}`,
              item: entry.content,
            })),
          },
        },
        cursor('older'),
      ),
    ];
    const upstream = vi.fn(async (_url: string) =>
      Response.json({ data: { user: { result: { rest_id: '100', timeline: { timeline: { instructions } } } } } }),
    );
    vi.stubGlobal('fetch', upstream);
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    await buildProgram().parseAsync([
      'node',
      'bird',
      'user-tweets',
      'fixture',
      '--capture-page',
      '--user-id',
      '100',
      '--include-replies',
      '--json-full',
      '--cursor',
      'prior',
      '--count',
      '60',
    ]);
    expect(upstream).toHaveBeenCalledTimes(1);
    const url = new URL(upstream.mock.calls[0][0]);
    expect(url.pathname.endsWith('/UserTweetsAndReplies')).toBe(true);
    expect(JSON.parse(url.searchParams.get('variables') ?? '{}')).toMatchObject({
      userId: '100',
      count: 20,
      cursor: 'prior',
      withCommunity: true,
      sortByMostLiked: false,
      includePromotedContent: false,
    });
    expect(JSON.parse(out.mock.calls[0][0] as string)).toMatchObject({
      pageOutcome: 'continuation',
      nextCursor: 'older',
      upstreamRequests: 1,
      timelineVariant: 'UserTweetsAndReplies',
      threadPostIds: ['501', '502'],
      tweets: [
        { id: '503', authorId: '100' },
        { id: '501', authorId: '222' },
        { id: '502', authorId: '100', inReplyToStatusId: '501', _raw: { rest_id: '502' } },
      ],
    });
  });
  it.each([
    [404, 'upstream'],
    [429, 'rate_limit'],
    [403, 'verification_required'],
  ])('stops the comparison after HTTP %i without fallback or discovery', async (status, errorCode) => {
    vi.stubEnv('BIRD_CAPTURE_METRICS', '1');
    withCachedAlternatives();
    const refresh = vi.spyOn(runtimeQueryIds, 'refresh');
    const upstream = vi.fn(
      async (_url: string) => new Response(status === 403 ? 'Account verification required' : '', { status }),
    );
    vi.stubGlobal('fetch', upstream);
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    await buildProgram().parseAsync([
      'node',
      'bird',
      'user-tweets',
      'fixture',
      '--capture-page',
      '--user-id',
      '100',
      '--include-replies',
    ]);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(new URL(upstream.mock.calls[0][0]).pathname.endsWith('/fixture_secondary/UserTweetsAndReplies')).toBe(true);
    expect(refresh).not.toHaveBeenCalled();
    expect(JSON.parse(out.mock.calls[0][0] as string)).toMatchObject({
      pageOutcome: 'invalid',
      errorCode,
      upstreamRequests: 1,
      upstreamStatus: status,
      timelineVariant: 'UserTweetsAndReplies',
      tweets: [],
    });
    expect(process.exitCode).toBe(1);
  });
  it('discards a mismatched timeline before returning any posts', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          data: {
            user: {
              result: { rest_id: '999', timeline: { timeline: { instructions: [add(tweet('501')), terminal] } } },
            },
          },
        }),
      ),
    );
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    await buildProgram().parseAsync(['node', 'bird', 'user-tweets', 'fixture', '--capture-page', '--user-id', '100']);
    expect(JSON.parse(out.mock.calls[0][0] as string)).toMatchObject({ pageOutcome: 'invalid', tweets: [] });
    expect(process.exitCode).toBe(1);
  });
  it('rejects invalid ID options before reading', async () => {
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    for (const flags of [
      ['--user-id', '100'],
      ['--user-id', '1a', '--capture-page'],
      ['--include-replies'],
      ['--include-replies', '--capture-page'],
      ['--include-replies', '--user-id', '100'],
      ['--replies-only'],
      ['--replies-only', '--capture-page'],
      ['--replies-only', '--user-id', '100'],
      ['--replies-only', '--include-replies', '--capture-page', '--user-id', '100'],
    ]) {
      await buildProgram().parseAsync(['node', 'bird', 'user-tweets', 'fixture', ...flags]);
      expect(process.exitCode).toBe(2);
    }
    expect(upstream).not.toHaveBeenCalled();
  });
});

it('keeps an explicitly unavailable account distinct from a missing timeline', async () => {
  const fetch = vi.fn(async () => Response.json({ data: { user: { result: { __typename: 'UserUnavailable' } } } }));
  vi.stubGlobal('fetch', fetch);
  const out = vi.spyOn(console, 'log').mockImplementation(() => {});
  await buildProgram().parseAsync(['node', 'bird', 'user-tweets', 'fixture', '--capture-page', '--user-id', '100']);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(JSON.parse(out.mock.calls[0][0] as string)).toMatchObject({
    pageOutcome: 'invalid',
    errorCode: 'unavailable',
    tweets: [],
  });
  expect(process.exitCode).toBe(1);
});

it('reads an older oversized List page without resolving the optional translation field', async () => {
  const entries = Array.from({ length: 104 }, (_, i) => tweet(String(i + 1)));
  const fetch = vi.fn(async (url: string) => {
    const features = JSON.parse(new URL(url).searchParams.get('features') ?? '{}');
    if (features.graphql_is_translatable_rweb_tweet_is_translatable_enabled !== false) {
      return Response.json({ errors: [{ message: 'Query: Unspecified' }] });
    }
    return Response.json({
      data: { list: { tweets_timeline: { timeline: { instructions: [add(...entries, cursor('older'))] } } } },
    });
  });
  vi.stubGlobal('fetch', fetch);
  const out = vi.spyOn(console, 'log').mockImplementation(() => {});
  await buildProgram().parseAsync([
    'node',
    'bird',
    'list-timeline',
    '1234567890',
    '--capture-page',
    '--json-full',
    '--cursor',
    'previous',
  ]);
  expect(fetch).toHaveBeenCalledTimes(1);
  const result = JSON.parse(out.mock.calls[0][0] as string);
  expect(result.pageOutcome).toBe('continuation');
  expect(result.tweets).toHaveLength(104);
  expect(result.nextCursor).toBe('older');
});
