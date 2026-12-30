import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TwitterClient } from '../src/lib/twitter-client.js';
import { validCookies } from './twitter-client-fixtures.js';

const originalFetch = global.fetch;
const account = { user_id: '12345', screen_name: 'tester', name: 'Test User', is_auth_valid: true };

afterEach(() => {
  global.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('TwitterClient getCurrentUser', () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    global.fetch = mockFetch as unknown as typeof fetch;
  });

  it('identifies the single auth-valid account from the authenticated account list', async () => {
    mockFetch.mockResolvedValue(Response.json({ users: [account] }));
    const result = await new TwitterClient({ cookies: validCookies }).getCurrentUser();
    expect(result).toEqual({ success: true, user: { id: '12345', username: 'tester', name: 'Test User' } });
    expect(mockFetch).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('account/multi/list.json'),
      expect.any(Object),
    );
  });

  it.each([
    { users: [] },
    { users: [{ ...account, is_auth_valid: false }] },
    { users: [account, { ...account, user_id: '999' }] },
  ])('fails closed for absent, invalid or ambiguous authenticated accounts', async ({ users }) => {
    mockFetch.mockResolvedValue(Response.json({ users }));
    const result = await new TwitterClient({ cookies: validCookies }).getCurrentUser();
    expect(result).toMatchObject({ success: false, errorCode: 'auth' });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('falls back to an authoritative account settings response after 404', async () => {
    mockFetch.mockResolvedValueOnce(new Response('', { status: 404 })).mockResolvedValueOnce(Response.json(account));
    const result = await new TwitterClient({ cookies: validCookies }).getCurrentUser();
    expect(result).toEqual({ success: true, user: { id: '12345', username: 'tester', name: 'Test User' } });
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls[1][0]).toContain('account/settings');
  });

  it('accepts the authenticated verify_credentials id_str field', async () => {
    mockFetch.mockImplementation(async (url: string) =>
      url.includes('verify_credentials')
        ? Response.json({ id_str: '999', screen_name: 'fixture' })
        : new Response('', { status: 404 }),
    );
    const result = await new TwitterClient({ cookies: validCookies }).getCurrentUser();
    expect(result.user).toEqual({ id: '999', username: 'fixture', name: 'fixture' });
  });

  it('rejects a fallback response with contradictory signed-in account IDs', async () => {
    mockFetch
      .mockResolvedValueOnce(new Response('', { status: 404 }))
      .mockResolvedValueOnce(Response.json({ ...account, user: { id_str: '999' } }));
    const result = await new TwitterClient({ cookies: validCookies }).getCurrentUser();
    expect(result).toMatchObject({ success: false, errorCode: 'auth' });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('returns error when response lacks identifiers and does not guess from HTML or public profiles', async () => {
    mockFetch.mockImplementation(async () => Response.json({ language: 'en' }));
    const result = await new TwitterClient({ cookies: validCookies }).getCurrentUser();
    expect(result.success).toBe(false);
    expect(result.error).toContain('Could not');
    expect(mockFetch.mock.calls.every(([url]) => String(url).includes('/api/') || String(url).includes('/1.1/'))).toBe(
      true,
    );
  });

  it.each([
    [401, 'auth'],
    [403, 'access_denied'],
    [429, 'rate_limit'],
  ])('stops on HTTP %i without disclosing raw errors', async (status, errorCode) => {
    mockFetch.mockResolvedValue(new Response('secret error body', { status: Number(status) }));
    const result = await new TwitterClient({ cookies: validCookies }).getCurrentUser();
    expect(result).toEqual({ success: false, error: `HTTP ${status}`, errorCode });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('skips a legacy endpoint with invalid JSON', async () => {
    mockFetch
      .mockResolvedValueOnce(new Response('', { status: 404 }))
      .mockResolvedValueOnce(new Response('bad json'))
      .mockResolvedValueOnce(Response.json(account));
    const result = await new TwitterClient({ cookies: validCookies }).getCurrentUser();
    expect(result.user?.id).toBe('12345');
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });
});
