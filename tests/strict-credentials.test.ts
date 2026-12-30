import { getCookies } from '@steipete/sweet-cookie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProgram } from '../src/cli/program.js';
import { createCliContext } from '../src/cli/shared.js';
import { resolveCredentials } from '../src/lib/cookies.js';

vi.mock('@steipete/sweet-cookie', () => ({ getCookies: vi.fn() }));

const owner = '1234567890123456789';
const session = { user_id: owner, screen_name: 'fixture', is_auth_valid: true };
const run = (args: string[]) => createProgram(createCliContext(args)).parseAsync(['node', 'bird', ...args]);
const identity = ['whoami', '--capture-page', '--json'];

describe('strict collector credentials', () => {
  beforeEach(() => {
    vi.stubEnv('BIRD_STRICT_CREDENTIALS', '1');
    vi.stubEnv('BIRD_CAPTURE_METRICS', '1');
    vi.stubEnv('BIRD_CREDENTIALS_FD', undefined);
    vi.stubEnv('AUTH_TOKEN', 'secret-auth-token');
    vi.stubEnv('CT0', 'secret-csrf-token');
    vi.stubEnv('TWITTER_AUTH_TOKEN', undefined);
    vi.stubEnv('TWITTER_CT0', undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ users: [session] })),
    );
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it('uses only the supplied pair and returns one unambiguous owner without token fragments', async () => {
    await run(['--cookie-source', 'firefox', ...identity]);
    expect(getCookies).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
    const headers = new Headers(vi.mocked(fetch).mock.calls[0][1]?.headers);
    expect(headers.get('cookie')).toBe('auth_token=secret-auth-token; ct0=secret-csrf-token');
    expect(JSON.parse(vi.mocked(console.log).mock.calls[0][0])).toEqual({
      id: owner,
      handle: session.screen_name,
      upstreamRequests: 1,
      upstreamMeasurementComplete: true,
      upstreamStatus: 200,
      responseCategory: 'identity',
    });
    expect(console.error).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  it.each([
    ['AUTH_TOKEN', undefined],
    ['CT0', undefined],
    ['AUTH_TOKEN', ''],
    ['AUTH_TOKEN', 'secret; other=value'],
    ['CT0', 'secret\r\nheader'],
    ['CT0', ' '],
    ['TWITTER_AUTH_TOKEN', 'secret-alias'],
    ['TWITTER_CT0', 'secret-alias'],
    ['TWITTER_CT0', ''],
    ['BIRD_STRICT_CREDENTIALS', 'invalid'],
    ['BIRD_CREDENTIALS_FD', '0'],
    ['BIRD_CREDENTIALS_FD', '3'],
    ['BIRD_CREDENTIALS_FD', ''],
  ] as const)('rejects missing, malformed or ambiguous %s before reading the browser or X', async (key, value) => {
    vi.stubEnv(key, value);
    await run(identity);
    expect(fetch).not.toHaveBeenCalled();
    expect(getCookies).not.toHaveBeenCalled();
    expect(JSON.parse(vi.mocked(console.log).mock.calls[0][0])).toEqual({
      error: 'Missing required credentials',
      errorCode: 'auth',
      responseCategory: 'auth',
      upstreamRequests: 0,
      upstreamMeasurementComplete: true,
    });
    expect(console.error).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it.each(['--auth-token', '--ct0'])('refuses a conflicting %s without echoing it', async (flag) => {
    await run([flag, 'secret-cli', ...identity]);
    expect(fetch).not.toHaveBeenCalled();
    expect(getCookies).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain('secret');
    expect(console.error).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('never prints a failed upstream request or reflected session cookies', async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error('secret-auth-token; ct0=secret-csrf-token'));
    await run(identity);
    expect(process.exitCode).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain('secret');
    expect(console.error).not.toHaveBeenCalled();
  });

  it('returns no partial secret on failure', async () => {
    vi.stubEnv('CT0', undefined);
    const result = await resolveCredentials({ cookieSource: 'chrome' });
    expect(result.cookies).toEqual({ authToken: null, ct0: null, cookieHeader: null, source: null });
    expect(JSON.stringify(result.warnings)).not.toContain('secret');
    expect(getCookies).not.toHaveBeenCalled();
  });

  it.each(['0', '1'])('redacts credential prefixes in check output with strict mode %s', async (mode) => {
    vi.stubEnv('BIRD_STRICT_CREDENTIALS', mode);
    await run(['check']);
    const output = vi.mocked(console.log).mock.calls.flat().join('\n');
    expect(output).toContain('auth_token: present');
    expect(output).toContain('ct0: present');
    expect(output).not.toContain('secret');
    expect(console.error).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('fails closed if a caller specifies a pipe without strict mode', async () => {
    vi.stubEnv('BIRD_CREDENTIALS_FD', '0');
    vi.stubEnv('BIRD_STRICT_CREDENTIALS', undefined);
    await run(identity);
    expect(JSON.parse(vi.mocked(console.log).mock.calls[0][0])).toMatchObject({
      errorCode: 'auth',
      upstreamRequests: 0,
    });
    expect(getCookies).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['tweet', 'whoami'],
    ['reply', '123456789', 'search'],
    ['follow', 'read'],
    ['unfollow', 'profile'],
    ['unbookmark', '123456789'],
    ['home', '--following', '--json-full'],
    ['query-ids', '--fresh'],
    ['mentions', '--json'],
    ['thread', '123456789', '--json'],
    ['search', 'safe', '--json-full'],
    ['whoami', '--json'],
    ['whoami', '--capture-page'],
    ['read', '123456789'],
  ])('rejects %s outside the collector command contract before any read or write', async (...args) => {
    const program = createProgram(createCliContext(args)).exitOverride();
    program.configureOutput({ writeErr: () => {} });
    await expect(program.parseAsync(['node', 'bird', ...args])).rejects.toMatchObject({
      code: 'bird.collectorReadOnly',
    });
    expect(getCookies).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['profile', 'example', '--json'],
    ['read', '123456789', '--json-full'],
    ['search', 'safe', '--all', '--max-pages', '1', '--capture-page', '--json-full'],
    ['list-timeline', '123456789', '--max-pages', '1', '--capture-page', '--json-full'],
    ['user-tweets', 'example', '--max-pages', '1', '--capture-page', '--json-full'],
    ['bookmarks', '--all', '--max-pages', '1', '--capture-page', '--json-full'],
    ['likes', '--all', '--max-pages', '1', '--capture-page', '--json-full'],
  ])('allows the archive %s path and reports missing credentials without network access', async (...args) => {
    vi.stubEnv('CT0', undefined);
    await run(args);
    expect(JSON.parse(vi.mocked(console.log).mock.calls[0][0])).toMatchObject({
      errorCode: 'auth',
      upstreamRequests: 0,
    });
    expect(getCookies).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('retains ordinary CLI precedence when disabled', async () => {
    vi.stubEnv('BIRD_STRICT_CREDENTIALS', '0');
    const { cookies } = await resolveCredentials({ authToken: 'legacy' });
    expect(cookies.cookieHeader).toBe('auth_token=legacy; ct0=secret-csrf-token');
  });
});
