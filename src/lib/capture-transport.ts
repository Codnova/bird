import { classifyReadError } from './capture-page.js';
import { DiscoveryStop, type RuntimeQueryIdStore, runtimeQueryIds } from './runtime-query-ids.js';
import { type OperationName, QUERY_IDS } from './twitter-client-constants.js';

const MAX_ATTEMPTS = 8;
const MAX_BODY = 24 * 1024 * 1024;
const MAX_ERROR = 8 * 1024;
const CHALLENGE_PATH = /^\/account\/access(?:\/|$)/;
const LOGIN_PATH = /^\/(?:i\/flow\/)?login(?:\/|$)/;
const HTML = /^text\/html\b/i;

function accessRedirect(response: Response) {
  const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : response.url;
  if (!location) {
    return false;
  }
  try {
    const { hostname, pathname } = new URL(location, 'https://x.com');
    if (hostname !== 'x.com' && hostname !== 'twitter.com') {
      return false;
    }
    if (CHALLENGE_PATH.test(pathname)) {
      return challenge();
    }
    return LOGIN_PATH.test(pathname) ? new Response('Authentication required', { status: 401 }) : false;
  } catch {
    return false;
  }
}

function challenge() {
  // The normal HTTP error reader recognizes this fixed signal across all routes.
  // The original provider status is recorded separately at header arrival.
  return new Response('Account verification required', { status: 403 });
}

async function boundedResponse(response: Response): Promise<Response> {
  const access = accessRedirect(response);
  if (access) {
    void response.body?.cancel().catch(() => {});
    return access;
  }
  if (!response.body) {
    return response;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const limit = response.ok ? MAX_BODY : MAX_ERROR;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      if (size + value.byteLength > limit && response.ok) {
        throw new Error('Capture response too large');
      }
      const piece = value.subarray(0, limit - size);
      chunks.push(piece);
      size += piece.length;
      if (!response.ok && size >= limit) {
        break;
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  const buffer = Buffer.concat(chunks, size);
  if (
    response.ok &&
    HTML.test(response.headers.get('content-type') ?? '') &&
    classifyReadError(buffer.subarray(0, MAX_ERROR).toString()) === 'verification_required'
  ) {
    return challenge();
  }
  return new Response(buffer, { status: response.status, headers: response.headers });
}

/** One short-lived archive CLI command, including identity and compatibility work. */
export class CaptureTransport {
  private readonly deadline: number;
  private remaining: number;
  private readonly attempted = new Map<OperationName, Set<string>>();
  private readonly pending = new Map<OperationName, string>();

  constructor(
    timeoutMs?: number,
    private readonly store: RuntimeQueryIdStore = runtimeQueryIds,
  ) {
    const limit = Number(process.env.BIRD_CAPTURE_ATTEMPTS);
    this.remaining = Number.isSafeInteger(limit) && limit >= 1 ? Math.min(limit, MAX_ATTEMPTS) : MAX_ATTEMPTS;
    // Leave time for the machine envelope before the archive's 60 s process deadline.
    this.deadline = Date.now() + Math.min(timeoutMs && timeoutMs > 0 ? timeoutMs : 20000, 45000);
  }

  /** A provider wait ends this command's compatibility and discovery budget.
   * The scheduler owns the next launch, even if the wait is short. */
  stop() {
    this.remaining = 0;
  }

  async fetch(url: string, init: RequestInit, started: () => void, received: (response: Response) => void) {
    const timeout = this.deadline - Date.now();
    if (timeout <= 0 || this.remaining <= 0) {
      throw new Error('Capture attempt or time limit reached');
    }
    this.remaining--;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('Capture deadline exceeded'));
      }, timeout);
    });
    try {
      started();
      const response = await Promise.race([
        fetch(url, { ...init, redirect: 'manual', signal: controller.signal }),
        expired,
      ]);
      received(response);
      try {
        return await Promise.race([boundedResponse(response), expired]);
      } catch (error) {
        // A slow or truncated denial must still propagate the HTTP throttle/hold.
        if (!response.ok) {
          return new Response(null, { status: response.status, headers: response.headers });
        }
        throw error;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async candidates(operation: OperationName, alternatives: string[]) {
    const pending = this.pending.get(operation);
    if (pending) {
      this.pending.delete(operation);
      this.attempted.get(operation)?.add(pending);
      return [pending];
    }
    const info = await this.store.getSnapshotInfo();
    const id = info?.snapshot.ids[operation];
    const winner = info?.snapshot.verified?.[operation];
    const age = info ? Date.now() - Date.parse(info.snapshot.updated?.[operation] ?? info.snapshot.fetchedAt) : NaN;
    const stale = !!info && !(age >= 0 && age <= info.snapshot.ttlMs);
    // Profile comparisons are one-shot even with a larger process ceiling.
    // A one-request read cannot recover if the shipped ID has already rotated.
    const single = this.remaining === 1 || operation === 'UserRepliesTimeline' || operation === 'UserTweetsAndReplies';
    const candidates = new Set([
      ...(winner && (single || !stale) ? [winner] : []),
      ...(id && !stale ? [id] : []),
      QUERY_IDS[operation],
      ...(winner ? [winner] : []),
      ...(id && stale ? [id] : []),
      ...alternatives,
    ]);
    // Repair may only try a new ID for this page. A later page on the same
    // client must be able to reuse the winner without resetting the budget.
    this.attempted.set(operation, candidates);
    return [...candidates];
  }

  async remember(operation: OperationName, id: string) {
    // Tests use fixture IDs. The production cache must never learn from them.
    if (process.env.NODE_ENV === 'test' && this.store === runtimeQueryIds) {
      return;
    }
    await this.store.remember(operation, id).catch(() => {});
  }

  async repair(operation: OperationName, request: (url: string, init: RequestInit) => Promise<Response>) {
    const failed = {
      success: false as const,
      had404: false,
      errorCode: 'upstream' as const,
      error: 'Operation ID refresh unavailable',
    };
    // A page, at least one script, and a final request with a new ID must fit.
    if (this.remaining < 3 || (process.env.NODE_ENV === 'test' && this.store === runtimeQueryIds)) {
      return failed;
    }
    try {
      const info = await this.store.refresh([operation], {
        force: true,
        captureFetch: async (url, init) => {
          if (this.remaining <= 1) {
            throw new Error('No further discovery attempts');
          }
          return request(typeof url === 'string' ? url : url instanceof URL ? url.href : url.url, init ?? {});
        },
      });
      const id = info?.snapshot.ids[operation];
      if (id && !this.attempted.get(operation)?.has(id)) {
        // Only this command may try an unverified ID. The page reader calls
        // remember() only after successful identity and response validation.
        this.pending.set(operation, id);
        return undefined;
      }
    } catch (error) {
      if (error instanceof DiscoveryStop) {
        return { ...failed, errorCode: error.code, error: error.message };
      }
    }
    return failed;
  }
}
