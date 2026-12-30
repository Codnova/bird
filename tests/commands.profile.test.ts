import { Command } from 'commander';
import { afterEach, expect, it, vi } from 'vitest';
import type { CliContext } from '../src/cli/shared.js';
import { registerProfileCommand } from '../src/commands/profile.js';
import { TwitterClient } from '../src/lib/twitter-client.js';

const ctx = {
  resolveTimeoutFromOptions: () => undefined,
  resolveCredentialsFromOptions: async () => ({ cookies: { authToken: 'test', ct0: 'test' }, warnings: [] }),
} as unknown as CliContext;
afterEach(() => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
});
it('reads a rich profile without obtaining a timeline', async () => {
  const program = new Command();
  registerProfileCommand(program, ctx);
  vi.spyOn(TwitterClient.prototype, 'getUserIdByUsername').mockResolvedValue({
    success: true,
    userId: '123',
    username: 'empty',
    name: 'Empty',
    profile: { legacy: { description: 'No posts' } },
  });
  const timeline = vi.spyOn(TwitterClient.prototype, 'getUserTweetsPaged');
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  await program.parseAsync(['node', 'bird', 'profile', 'empty', '--json']);
  expect(JSON.parse(output.mock.calls[0][0] as string).raw.legacy.description).toBe('No posts');
  expect(timeline).not.toHaveBeenCalled();
});
it('reports unavailable profiles without a timeline fallback', async () => {
  const program = new Command();
  registerProfileCommand(program, ctx);
  vi.spyOn(TwitterClient.prototype, 'getUserIdByUsername').mockResolvedValue({
    success: false,
    error: 'User unavailable',
  });
  const timeline = vi.spyOn(TwitterClient.prototype, 'getUserTweetsPaged');
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  await program.parseAsync(['node', 'bird', 'profile', 'missing', '--json']);
  expect(JSON.parse(output.mock.calls[0][0] as string)).toEqual({
    error: 'User unavailable',
    errorCode: 'unavailable',
  });
  expect(process.exitCode).toBe(1);
  expect(timeline).not.toHaveBeenCalled();
});
