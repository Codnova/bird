import { classifyReadError } from '../lib/capture-page.js';
import type { ErrorCode, SearchResult } from '../lib/twitter-client-types.js';

interface CaptureTransport {
  upstreamRequests: number;
  upstreamStatus?: number;
  upstreamRetryAt?: string;
}

export function captureMetrics(transport: CaptureTransport | number = 0, category?: string) {
  if (process.env.BIRD_CAPTURE_METRICS !== '1') {
    return {};
  }
  const measured = typeof transport === 'number' ? { upstreamRequests: transport } : transport;
  return {
    upstreamRequests: measured.upstreamRequests,
    upstreamMeasurementComplete: true,
    ...(measured.upstreamStatus === undefined ? {} : { upstreamStatus: measured.upstreamStatus }),
    ...(measured.upstreamRetryAt === undefined ? {} : { upstreamRetryAt: measured.upstreamRetryAt }),
    ...(category ? { responseCategory: category } : {}),
  };
}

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
    verification_required: 'Account verification required',
    auth: 'Authentication failed',
    access_denied: 'Access denied',
    unavailable: 'User unavailable',
    identity_conflict: 'Conflicting post identity',
    upstream: CURSOR_ERROR.test(error)
      ? 'Upstream rejected cursor or returned an invalid cursor'
      : QUERY_UNSPECIFIED.test(error)
        ? 'Query: Unspecified'
        : 'Upstream request or parsing failed',
  }[errorCode];
  return { error: status ? `HTTP ${status}: ${message}` : message, errorCode };
}

/** Stable machine-readable output, independent of the ordinary display-oriented JSON. */
export function printCaptureResult(result: SearchResult, transport?: CaptureTransport | number): void {
  console.log(
    JSON.stringify({
      tweets: result.tweets ?? [],
      ...(result.timelineVariant ? { timelineVariant: result.timelineVariant } : {}),
      ...(result.firstPage !== undefined ? { firstPage: result.firstPage } : {}),
      ...(result.replyPostIds ? { replyPostIds: result.replyPostIds } : {}),
      ...(result.replyEntryIds ? { replyEntryIds: result.replyEntryIds } : {}),
      ...(result.profileFailure ? { profileFailure: result.profileFailure } : {}),
      ...(result.pinnedPostIds?.length ? { pinnedPostIds: result.pinnedPostIds } : {}),
      ...(result.contextPostIds?.length ? { contextPostIds: result.contextPostIds } : {}),
      ...(result.threadPostIds?.length ? { threadPostIds: result.threadPostIds } : {}),
      ...captureMetrics(
        transport,
        result.pageDiagnostic?.reason ??
          (result.graphqlFailure && result.errorCode === 'upstream' ? 'graphql_error' : result.errorCode) ??
          (result.terminalEvidence === 'inferred' ? 'inferred' : result.pageOutcome),
      ),
      // A diagnostic may describe contradictory instructions. Never
      // serialize a continuation or terminal proof on an invalid result.
      nextCursor:
        result.pageOutcome === 'continuation' || result.pageOutcome === 'stalled' ? (result.nextCursor ?? null) : null,
      pageOutcome: result.pageOutcome ?? 'invalid',
      ...(result.pageOutcome === 'terminal' && result.terminalEvidence
        ? { terminalEvidence: result.terminalEvidence }
        : {}),
      ...(result.owner ? { owner: result.owner } : {}),
      ...(result.membershipEntries ? { membershipEntries: result.membershipEntries } : {}),
      ...(result.contextTweets?.length ? { contextTweets: result.contextTweets } : {}),
      ...(result.unavailablePostIds?.length ? { unavailablePostIds: result.unavailablePostIds } : {}),
      ...(result.pageDiagnostic ? { pageDiagnostic: result.pageDiagnostic } : {}),
      ...(result.success ? {} : safeCaptureError(result.error, result.errorCode)),
    }),
  );
  if (!result.success || !result.pageOutcome) {
    process.exitCode = 1;
  }
}

export function printCaptureFailure(error: string, errorCode?: ErrorCode, transport?: CaptureTransport | number): void {
  printCaptureResult({ success: false, error, errorCode, pageOutcome: 'invalid' }, transport);
}
