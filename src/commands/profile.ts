import type { Command } from 'commander';
import { safeCaptureError } from '../cli/capture-page.js';
import type { CliContext } from '../cli/shared.js';
import { TwitterClient } from '../lib/twitter-client.js';
import type { ErrorCode } from '../lib/twitter-client-types.js';

/** Standalone lookup: never depends on a timeline or publishes anything. */
export function registerProfileCommand(program: Command, ctx: CliContext): void {
  program
    .command('profile')
    .description('Read an account profile without fetching tweets')
    .argument('<handle>', 'Account handle')
    .option('--json', 'Output profile JSON')
    .action(async (handle: string) => {
      const fail = (error: string, errorCode?: ErrorCode) => {
        console.log(JSON.stringify(safeCaptureError(error, errorCode)));
        process.exitCode = 1;
      };
      const opts = program.opts();
      const { cookies } = await ctx.resolveCredentialsFromOptions(opts);
      if (!cookies.authToken || !cookies.ct0) {
        fail('Missing required credentials', 'auth');
        return;
      }
      const client = new TwitterClient({ cookies, timeoutMs: ctx.resolveTimeoutFromOptions(opts) });
      const result = await client.getUserIdByUsername(handle);
      if (!result.success || !result.userId) {
        fail(result.error ?? 'Profile unavailable', result.errorCode);
        return;
      }
      console.log(
        JSON.stringify({ id: result.userId, handle: result.username, name: result.name, raw: result.profile ?? {} }),
      );
    });
}
