import { classifyReadError } from '../lib/capture-page.js';
import type { ErrorCode, SearchResult } from '../lib/twitter-client-types.js';

const HTTP_STATUS = /\bHTTP (\d{3})\b/;
const CURSOR_ERROR =
  /\b(?:invalid|expired|rejected)\s+(?:(?:the|a|this|pagination|timeline|bottom|search)\s+)*cursor\b|\bcursor\s+(?:(?:value|parameter|token|is|was|has|been)\s+)*(?:invalid|expired|rejected)\b/i;
const QUERY_UNSPECIFIED = /query:\s*unspecified/i;

/** Do not expose upstream bodies, error messages, request URLs or secrets to archive output. */
export function safeCaptureError(
  error: string,
  errorCode = classifyReadError(error),
): { error: string; errorCode: ErrorCode } {
  const knownMessages = new Set([
    'Missing required credentials',
    'Missing or empty timeline instructions',
    'Unrecognized, incomplete or conflicting timeline instructions',
    'Missing capture result',
    'Authenticated account does not match configured owner',
    'Authenticated account does not match Likes response',
    'Authenticated account is missing or ambiguous',
    'Invalid --count. Expected a positive integer.',
    'Invalid --max-pages. Expected a positive integer.',
  ]);
  if (knownMessages.has(error)) {
    return { error, errorCode };
  }
  const status = HTTP_STATUS.exec(error)?.[1];
  const message = {
    rate_limit: 'Rate limit reached',
    auth: 'Authentication failed',
    access_denied: 'Access denied',
    unavailable: 'User unavailable',
    upstream: CURSOR_ERROR.test(error)
      ? 'Upstream rejected cursor or returned an invalid cursor'
      : QUERY_UNSPECIFIED.test(error)
        ? 'Query: Unspecified'
        : 'Upstream request or parsing failed',
  }[errorCode];
  return { error: status ? `HTTP ${status}: ${message}` : message, errorCode };
}

/** Stable machine-readable output, independent of the ordinary display-oriented JSON. */
export function printCaptureResult(result: SearchResult): void {
  console.log(
    JSON.stringify(
      {
        tweets: result.tweets ?? [],
        nextCursor: result.nextCursor ?? null,
        pageOutcome: result.pageOutcome ?? 'invalid',
        ...(result.owner ? { owner: result.owner } : {}),
        ...(result.unavailablePostIds?.length ? { unavailablePostIds: result.unavailablePostIds } : {}),
        ...(result.pageDiagnostic ? { pageDiagnostic: result.pageDiagnostic } : {}),
        ...(result.success ? {} : safeCaptureError(result.error, result.errorCode)),
      },
      null,
      2,
    ),
  );
  if (!result.success || !result.pageOutcome) {
    process.exitCode = 1;
  }
}

export function printCaptureFailure(error: string, errorCode?: ErrorCode): void {
  printCaptureResult({ success: false, error, errorCode, pageOutcome: 'invalid' });
}
