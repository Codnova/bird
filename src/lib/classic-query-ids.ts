import { classifyReadError, readErrorCode, readHttpFailure } from './capture-page.js';
import type { ErrorCode } from './twitter-client-types.js';

// Default public pages may now boot x-web. Its Relay operations can have the
// same names but different arguments and result shapes. Only use classic IDs.
const DISCOVERY_PAGES = [
  'https://x.com/i/tweetdeck',
  'https://x.com/?lang=en',
  'https://x.com/explore',
  'https://x.com/notifications',
  'https://x.com/settings/profile',
];
const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36',
  Accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};
const BUNDLE_URL = /https:\/\/abs\.twimg\.com\/responsive-web\/client-web(?:-legacy)?\/[A-Za-z0-9.~_-]+\.js\b/g;
const MAIN = /\/main(?:\.[a-z0-9_-]+)?\.js$/i;
const HTML_TYPE = /^text\/html\b/i;
const HTML_START = /^\s*<(?:!doctype html|html)\b/i;
const UI_ONLY = /\/(?:vendor|polyfills?|bundle\.LoggedOut(?:Shell|Routes))(?:\.[a-z0-9_-]+)?\.js$/i;
const MAX_SCRIPTS = 8;
// Webpack emits a chunk-name map and a hash map under the same filename
// function. Parse only those two literals, never evaluate remote script.
const CHUNKS =
  /\.u=(\w+)=>\(\(\{([^{}]{1,150000})\}\)\[\1\]\|\|\1\)\+"\."\+\(\{([^{}]{1,150000})\}\)\[\1\]\+"([a-z]?)\.js"/;
const CHUNK_NAME = /(?:^|,)(\d+):"([\w.~_-]+)"/g;
const CHUNK_HASH = /(?:^|,)(\d+):"([a-f0-9]{8,64})"/g;
// These names are prefixes. Webpack truncates long shared chunk names;
// use their current spelling and hash from the same document as main.
const LAZY_OPERATIONS = new Map([
  [
    'shared~JetfuelWrapper~bundle.AudioSpaceDetail~bundle.AudioSpaceDiscovery~',
    ['ListLatestTweetsTimeline', 'ListMemberships', 'ListOwnerships', 'ListByRestId'],
  ],
  ['shared~bundle.BookmarkFolders~bundle.Bookmarks~bundle.History', ['Bookmarks', 'BookmarkFolderTimeline']],
  ['shared~bundle.Compose~bundle.HomeTimeline~bundle.LoggedInMain', ['HomeTimeline', 'HomeLatestTimeline']],
]);

// An operation and ID must be adjacent fields in the same object. Searching
// across arbitrary JS could assign the next object's ID to the previous name.
const OPERATION =
  /[{,]\s*["']?(queryId|operationName)["']?\s*:\s*["']([\w-]+)["']\s*,\s*(?:["']?operationType["']?\s*:\s*["'](?:query|mutation)["']\s*,\s*)?["']?(queryId|operationName)["']?\s*:\s*["']([\w-]+)["']\s*(?=[,}])/g;

export class DiscoveryStop extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

async function fetchText(fetchImpl: typeof fetch, url: string): Promise<string> {
  const response = await fetchImpl(url, { headers: HEADERS, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) {
    const failure = await readHttpFailure(response);
    if (failure.errorCode !== 'upstream') {
      throw new DiscoveryStop(failure.errorCode, failure.error);
    }
    // The public entry point or script may have moved. A plain 404 can
    // advance to another known document within the existing request cap.
    if (failure.had404) {
      return '';
    }
    throw new Error(`HTTP ${response.status}`);
  }
  const text = await response.text();
  const contentType = response.headers?.get('content-type') ?? '';
  if (
    (HTML_TYPE.test(contentType) || HTML_START.test(text)) &&
    classifyReadError(text.slice(0, 8192)) === 'verification_required'
  ) {
    throw new DiscoveryStop('verification_required', 'Operation discovery denied');
  }
  if (contentType.includes('application/json')) {
    const envelope = JSON.parse(text);
    if (Array.isArray(envelope?.errors) && envelope.errors.length) {
      const code = readErrorCode(envelope.errors);
      if (code !== 'upstream' && code !== 'unavailable') {
        throw new DiscoveryStop(code, 'Operation discovery denied');
      }
    }
  }
  return text;
}

function orderedBundles(html: string, targets: Set<string>) {
  const linked = new Set(Array.from(html.matchAll(BUNDLE_URL), (match) => match[0]));
  const main = [...linked].filter((url) => MAIN.test(url));
  const lazy: string[] = [];
  const prefixes = [...LAZY_OPERATIONS]
    .filter(([, operations]) => operations.some((op) => targets.has(op)))
    .map(([prefix]) => prefix);
  const manifest = main.length && prefixes.length ? CHUNKS.exec(html) : null;
  if (manifest) {
    const hashes = new Map(Array.from(manifest[3].matchAll(CHUNK_HASH), (match) => [match[1], match[2]]));
    for (const [, id, name] of manifest[2].matchAll(CHUNK_NAME)) {
      const hash = hashes.get(id);
      if (hash && prefixes.some((prefix) => name.startsWith(prefix))) {
        lazy.push(new URL(`${name}.${hash}${manifest[4]}.js`, main[0]).href);
      }
    }
  }
  const primary = targets.size === 1 ? [...lazy, ...main] : [...main, ...lazy];
  const ordered = new Set([...primary, ...linked]);
  return [...ordered].filter((url) => !UI_ONLY.test(url)).slice(0, MAX_SCRIPTS);
}

function extractOperations(script: string, targets: Set<string>) {
  const ids = new Map<string, string | null>();
  for (const [, first, left, second, right] of script.matchAll(OPERATION)) {
    const [name, id] = first === 'queryId' ? [right, left] : [left, right];
    if (first === second || !targets.has(name)) {
      continue;
    }
    // Contradictory declarations in one script are not an update.
    ids.set(name, ids.has(name) && ids.get(name) !== id ? null : id);
  }
  return ids;
}

/** Shared by the pinned baseline updater and the runtime cache. Capture
 * repairs retain the caller's deadline, request counter and stop signals. */
export async function discoverClassicQueryIds(
  operationNames: readonly string[],
  fetchImpl: typeof fetch = fetch,
  bounded = false,
) {
  const targets = new Set(operationNames);
  const pages: string[] = [];
  const bundles: string[] = [];
  const discovered = new Map<string, { queryId: string; bundle: string }>();
  const visited = new Set<string>();
  const conflicts = new Set<string>();
  for (const page of DISCOVERY_PAGES) {
    pages.push(page);
    let urls: string[];
    try {
      urls = orderedBundles(await fetchText(fetchImpl, page), targets);
    } catch (error) {
      if (bounded || error instanceof DiscoveryStop) {
        throw error;
      }
      continue;
    }
    // Follow a fallback document only when this one yielded no matching
    // operations. Count each asset once, even if several pages reference it.
    for (const url of urls) {
      if (visited.has(url)) {
        continue;
      }
      visited.add(url);
      const bundle = url.split('/').at(-1) ?? url;
      bundles.push(bundle);
      try {
        const ids = extractOperations(await fetchText(fetchImpl, url), targets);
        for (const [name, queryId] of ids) {
          const previous = discovered.get(name);
          if (!queryId || (previous && previous.queryId !== queryId)) {
            conflicts.add(name);
            discovered.delete(name);
          } else if (!previous && !conflicts.has(name)) {
            discovered.set(name, { queryId, bundle });
          }
        }
      } catch (error) {
        if (bounded || error instanceof DiscoveryStop) {
          throw error;
        }
      }
      if (discovered.size + conflicts.size === targets.size || visited.size >= MAX_SCRIPTS) {
        break;
      }
    }
    if (discovered.size || conflicts.size || visited.size >= MAX_SCRIPTS) {
      break;
    }
  }
  if (!visited.size) {
    throw new Error('No client bundles discovered; x.com layout may have changed.');
  }
  return { discovered, pages, bundles };
}
