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
import { validCookies } from './twitter-client-fixtures.js';

const ctx = {
  resolveTimeoutFromOptions: () => undefined,
  resolveQuoteDepthFromOptions: () => undefined,
  resolveCredentialsFromOptions: async () => ({ cookies: validCookies, warnings: [] }),
  p: () => '',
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
    name: 'search',
    args: ['from:fixture'],
    wrap: (instructions: unknown) => ({ search_by_raw_query: { search_timeline: { timeline: { instructions } } } }),
  },
];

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
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

function buildProgram() {
  const program = new Command();
  registerBookmarksCommand(program, ctx);
  registerListsCommand(program, ctx);
  registerSearchCommands(program, ctx);
  registerUserTweetsCommand(program, ctx);
  return program;
}

describe.each(source)('$name capture CLI', ({ name, args, wrap }) => {
  it.each(cases)('$name page result', async (fixture) => {
    const upstream = vi.fn(async (url: string) =>
      Response.json({
        data: url.includes('/UserByScreenName?') ? profile : wrap(fixture.instructions),
      }),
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
    expect(upstream).toHaveBeenCalledTimes(name === 'user-tweets' ? 2 : 1);
    expect(stdout).toHaveBeenCalledTimes(1);
    const raw = stdout.mock.calls[0][0] as string;
    const result = JSON.parse(raw);
    expect(result.pageOutcome).toBe(fixture.outcome);
    expect(result.nextCursor).toBe(fixture.expectedCursor);
    expect(result.tweets).toHaveLength(fixture.expectedCount);
    expect(process.exitCode).toBe(fixture.code);
    expect(result.pageDiagnostic !== undefined).toBe(fixture.outcome === 'stalled' || fixture.outcome === 'invalid');
    const fixtureName = `${fixture.name}.json`;
    const fixturePath = join(import.meta.dirname, 'fixtures', 'capture-page', fixtureName);
    if (process.env.BIRD_UPDATE_CAPTURE_FIXTURES === '1') {
      mkdirSync(join(import.meta.dirname, 'fixtures', 'capture-page'), { recursive: true });
      writeFileSync(fixturePath, `${raw}\n`);
    }
    expect(`${raw}\n`).toBe(readFileSync(fixturePath, 'utf8'));
  });

  it('refreshes and retries only a compatibility failure', async () => {
    let timelineCalls = 0;
    const upstream = vi.fn(async (url: string) => {
      if (url.includes('/UserByScreenName?')) {
        return Response.json({ data: profile });
      }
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
  });

  it('does not allow an earlier 404 to mask a later GraphQL rate limit', async () => {
    let timelineCalls = 0;
    const upstream = vi.fn(async (url: string) => {
      if (url.includes('/UserByScreenName?')) {
        return Response.json({ data: profile });
      }
      if (++timelineCalls === 1 && name !== 'list-timeline' && name !== 'user-tweets') {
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
    expect(timelineCalls).toBe(name === 'list-timeline' || name === 'user-tweets' ? 1 : 2);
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
