import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

// No network or inherited user/session environment, even on a regression.
// Only the two fixture cookies on a single identity request can succeed.
const fixture = new URL('./fixtures/collector-fetch.mjs', import.meta.url).href;
const identity = ['whoami', '--capture-page', '--json'];
const pair = { AUTH_TOKEN: 'fixture-secret-one', CT0: 'fixture-secret-two' };
const input = JSON.stringify(pair);

function runCli(data: string, args = identity) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--import', fixture, 'src/cli.ts', ...args], {
    env: {
      NO_COLOR: '1',
      BIRD_CAPTURE_METRICS: '1',
      BIRD_CREDENTIALS_FD: '0',
      BIRD_STRICT_CREDENTIALS: '1',
    },
    input: data,
    encoding: 'utf8',
    timeout: 10_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  expect(result.stderr + result.stdout).not.toContain('fixture-secret');
  return result;
}

describe('private stdin collector transport', () => {
  it('authenticates from a single JSON pair without argv or environment credentials', () => {
    const result = runCli(`${input}\n`);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toMatchObject({
      id: '1234567890123456789',
      handle: 'fixture',
      upstreamRequests: 1,
    });
  });

  it.each([
    ['empty', ''],
    ['truncated JSON', input.slice(0, -2)],
    ['duplicate key', `{"CT0":"unexpected",${input.slice(1)}`],
    ['unknown key', JSON.stringify({ ...pair, EXTRA: 'other' })],
    ['missing key', JSON.stringify({ AUTH_TOKEN: pair.AUTH_TOKEN })],
    ['bad type', JSON.stringify({ ...pair, CT0: 42 })],
    ['header injection', JSON.stringify({ ...pair, CT0: 'fixture-secret; other=x' })],
    ['oversized cookie', JSON.stringify({ ...pair, CT0: 'x'.repeat(8193) })],
    ['oversized', JSON.stringify({ ...pair, CT0: 'x'.repeat(16 * 1024) })],
  ])('rejects %s without reflecting any bytes or calling X', (_name, data) => {
    const result = runCli(data);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toMatchObject({ errorCode: 'auth', upstreamRequests: 0 });
  });

  it('accepts both maximum size cookies and a trailing newline without showing either value', () => {
    const maximumPair = JSON.stringify({ AUTH_TOKEN: 'a'.repeat(8192), CT0: 'b'.repeat(8192) });
    const result = runCli(`${maximumPair}\n`, ['check']);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('auth_token: present');
    expect(result.stdout).toContain('ct0: present');
    expect(result.stdout).not.toContain('a'.repeat(8));
    expect(result.stdout).not.toContain('b'.repeat(8));
  });

  it('does not echo untrusted command line values on a parser error', () => {
    const result = runCli(input, ['whoami', '--fixture-secret-invalid-command']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Invalid or disallowed collector command');
  });

  it('blocks a write even when the submitted text names a read operation', () => {
    const result = runCli(input, ['tweet', 'whoami']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Invalid or disallowed collector command');
  });
});
