import { fstatSync } from 'node:fs';

export const MAX_COOKIE_BYTES = 8192;
const MAX_INPUT_BYTES = 2 * MAX_COOKIE_BYTES + 64; // Compact JSON envelope and optional newline.
const INPUT_TIMEOUT_MS = 5_000;

export function isCollectorMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.BIRD_CREDENTIALS_FD !== undefined ||
    (env.BIRD_STRICT_CREDENTIALS !== undefined && env.BIRD_STRICT_CREDENTIALS !== '0')
  );
}

type SessionPair = { AUTH_TOKEN: string; CT0: string };

// The wrapper sends a single compact JSON object on an anonymous stdin pipe,
// then closes its end. Never parse an arbitrary descriptor, TTY or regular file.
async function readSessionPipe(): Promise<SessionPair | undefined> {
  const stat = fstatSync(0);
  if (!stat.isFIFO() && !stat.isSocket()) {
    return;
  }
  const input = process.stdin;
  const buffer = Buffer.alloc(MAX_INPUT_BYTES);
  let received = 0;
  const timer = setTimeout(() => input.destroy(new Error('Credential input timed out')), INPUT_TIMEOUT_MS);
  timer.unref();
  try {
    for await (const chunk of input) {
      if (!Buffer.isBuffer(chunk) || chunk.length > buffer.length - received) {
        return;
      }
      received += chunk.copy(buffer, received);
      chunk.fill(0);
    }
    const raw = buffer.toString('utf8', 0, received).trim();
    const pair: unknown = JSON.parse(raw);
    // Requiring the wrapper's compact form also rejects duplicate keys.
    if (
      pair === null ||
      typeof pair !== 'object' ||
      Object.keys(pair).length !== 2 ||
      !Object.hasOwn(pair, 'AUTH_TOKEN') ||
      !Object.hasOwn(pair, 'CT0') ||
      JSON.stringify(pair) !== raw
    ) {
      return;
    }
    const { AUTH_TOKEN, CT0 } = pair as Record<string, unknown>;
    if (typeof AUTH_TOKEN === 'string' && typeof CT0 === 'string') {
      return { AUTH_TOKEN, CT0 };
    }
  } finally {
    clearTimeout(timer);
    buffer.fill(0);
  }
}

export async function readCollectorCredentials(): Promise<SessionPair | undefined> {
  const { BIRD_STRICT_CREDENTIALS, BIRD_CREDENTIALS_FD, AUTH_TOKEN, CT0, TWITTER_AUTH_TOKEN, TWITTER_CT0 } =
    process.env;
  if (BIRD_STRICT_CREDENTIALS !== '1' || TWITTER_AUTH_TOKEN !== undefined || TWITTER_CT0 !== undefined) {
    return;
  }
  if (BIRD_CREDENTIALS_FD === undefined) {
    // Compatibility for wrappers that have not switched to the pipe yet.
    return AUTH_TOKEN && CT0 ? { AUTH_TOKEN, CT0 } : undefined;
  }
  if (BIRD_CREDENTIALS_FD !== '0' || AUTH_TOKEN !== undefined || CT0 !== undefined) {
    return;
  }
  try {
    return await readSessionPipe();
  } catch {
    // JSON parser errors can include fragments of the original secret.
    return;
  }
}
