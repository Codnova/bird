import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { readErrorCode, readHttpFailure } from './capture-page.js';
import type { ErrorCode } from './twitter-client-types.js';

const DEFAULT_CACHE_FILENAME = 'query-ids-cache.json';
const DEFAULT_TTL_MS: number = 24 * 60 * 60 * 1000;

const DISCOVERY_PAGES: string[] = [
  'https://x.com/?lang=en',
  'https://x.com/explore',
  'https://x.com/notifications',
  'https://x.com/settings/profile',
];

const BUNDLE_URL_REGEX = /https:\/\/abs\.twimg\.com\/responsive-web\/client-web(?:-legacy)?\/[A-Za-z0-9.-]+\.js/g;
const QUERY_ID_REGEX = /^[a-zA-Z0-9_-]+$/;

const OPERATION_PATTERNS = [
  {
    regex: /e\.exports=\{queryId\s*:\s*["']([^"']+)["']\s*,\s*operationName\s*:\s*["']([^"']+)["']/gs,
    operationGroup: 2,
    queryIdGroup: 1,
  },
  {
    regex: /e\.exports=\{operationName\s*:\s*["']([^"']+)["']\s*,\s*queryId\s*:\s*["']([^"']+)["']/gs,
    operationGroup: 1,
    queryIdGroup: 2,
  },
  {
    regex: /operationName\s*[:=]\s*["']([^"']+)["'](.{0,4000}?)queryId\s*[:=]\s*["']([^"']+)["']/gs,
    operationGroup: 1,
    queryIdGroup: 3,
  },
  {
    regex: /queryId\s*[:=]\s*["']([^"']+)["'](.{0,4000}?)operationName\s*[:=]\s*["']([^"']+)["']/gs,
    operationGroup: 3,
    queryIdGroup: 1,
  },
] as const;

const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36',
  Accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

export type RuntimeQueryIdSnapshot = {
  fetchedAt: string;
  ttlMs: number;
  ids: Record<string, string>;
  /** Operation timestamps prevent unrelated discoveries from renewing stale IDs. */
  updated?: Record<string, string>;
  discovery: {
    pages: string[];
    bundles: string[];
  };
};

export type RuntimeQueryIdSnapshotInfo = {
  snapshot: RuntimeQueryIdSnapshot;
  cachePath: string;
  ageMs: number;
  isFresh: boolean;
};

export type RuntimeQueryIdsOptions = {
  cachePath?: string;
  ttlMs?: number;
  fetchImpl?: typeof fetch;
};

export type RuntimeQueryIdStore = {
  cachePath: string;
  ttlMs: number;
  getSnapshotInfo: () => Promise<RuntimeQueryIdSnapshotInfo | null>;
  getQueryId: (operationName: string) => Promise<string | null>;
  refresh: (operationNames: string[], opts?: RefreshOptions) => Promise<RuntimeQueryIdSnapshotInfo | null>;
  remember: (operation: string, queryId: string) => Promise<void>;
  clearMemory: () => void;
};

interface RefreshOptions {
  force?: boolean;
  onRequest?: () => void;
  /** An automatic single-operation repair uses the caller's metered transport. */
  captureFetch?: typeof fetch;
}

export class DiscoveryStop extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

async function fetchText(fetchImpl: typeof fetch, url: string): Promise<string> {
  const response = await fetchImpl(url, { headers: HEADERS });
  if (!response.ok) {
    const failure = await readHttpFailure(response);
    if (failure.errorCode !== 'upstream') {
      throw new DiscoveryStop(failure.errorCode, failure.error);
    }
    throw new Error(`HTTP ${response.status}`);
  }
  const text = await response.text();
  if (response.headers?.get('content-type')?.includes('application/json')) {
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

function resolveDefaultCachePath(): string {
  const override = process.env.BIRD_QUERY_IDS_CACHE;
  if (override && override.trim().length > 0) {
    return path.resolve(override.trim());
  }
  return path.join(homedir(), '.config', 'bird', DEFAULT_CACHE_FILENAME);
}

function parseSnapshot(raw: unknown): RuntimeQueryIdSnapshot | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const fetchedAt = typeof record.fetchedAt === 'string' ? record.fetchedAt : null;
  const ttlMs = typeof record.ttlMs === 'number' && Number.isFinite(record.ttlMs) ? record.ttlMs : null;
  const ids = record.ids && typeof record.ids === 'object' ? (record.ids as Record<string, unknown>) : null;
  const discovery =
    record.discovery && typeof record.discovery === 'object' ? (record.discovery as Record<string, unknown>) : null;

  if (!fetchedAt || !ttlMs || !ids || !discovery) {
    return null;
  }
  const pages = Array.isArray(discovery.pages) ? discovery.pages : null;
  const bundles = Array.isArray(discovery.bundles) ? discovery.bundles : null;
  if (!pages || !bundles) {
    return null;
  }

  const normalizedIds: Record<string, string> = {};
  const updated: Record<string, string> = {};
  const timestamps = record.updated as Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(ids)) {
    if (typeof value === 'string' && QUERY_ID_REGEX.test(value)) {
      normalizedIds[key] = value;
      const stamp = timestamps?.[key];
      updated[key] = typeof stamp === 'string' ? stamp : fetchedAt;
    }
  }

  return {
    fetchedAt,
    ttlMs,
    ids: normalizedIds,
    updated,
    discovery: {
      pages: pages.filter((p) => typeof p === 'string') as string[],
      bundles: bundles.filter((b) => typeof b === 'string') as string[],
    },
  };
}

async function readSnapshotFromDisk(cachePath: string): Promise<RuntimeQueryIdSnapshot | null> {
  try {
    const raw = await readFile(cachePath, 'utf8');
    return parseSnapshot(JSON.parse(raw));
  } catch {
    return null;
  }
}

async function writeSnapshotToDisk(cachePath: string, snapshot: RuntimeQueryIdSnapshot): Promise<void> {
  await mkdir(path.dirname(cachePath), { recursive: true });
  const temp = `${cachePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, cachePath);
  } finally {
    await unlink(temp).catch(() => {});
  }
}

// Exclusive creation bounds refresh across independent CLI processes. Leave the
// marker after failures too, so a broken endpoint cannot trigger a scan per poll.
async function claimDiscovery(cachePath: string, operation: string): Promise<boolean> {
  if (!QUERY_ID_REGEX.test(operation)) {
    return false;
  }
  const marker = `${cachePath}.${operation}.refresh`;
  try {
    await mkdir(path.dirname(cachePath), { recursive: true });
    const previous = await stat(marker).catch(() => null);
    if (previous) {
      if (Date.now() - previous.mtimeMs < 15 * 60_000) {
        return false;
      }
      await unlink(marker);
    }
    await writeFile(marker, '', { flag: 'wx', mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

async function discoverBundles(fetchImpl: typeof fetch, bounded: boolean): Promise<string[]> {
  const bundles = new Set<string>();
  for (const page of DISCOVERY_PAGES) {
    try {
      const html = await fetchText(fetchImpl, page);
      for (const match of html.matchAll(BUNDLE_URL_REGEX)) {
        bundles.add(match[0]);
      }
      if (bounded && bundles.size > 0) {
        break;
      }
    } catch (error) {
      if (bounded || error instanceof DiscoveryStop) {
        throw error;
      }
      // ignore discovery page failures; other pages often work
    }
  }
  const discovered = [...bundles];
  if (discovered.length === 0) {
    throw new Error('No client bundles discovered; x.com layout may have changed.');
  }
  return discovered;
}

function extractOperations(
  bundleContents: string,
  bundleLabel: string,
  targets: Set<string>,
  discovered: Map<string, { queryId: string; bundle: string }>,
): void {
  for (const pattern of OPERATION_PATTERNS) {
    pattern.regex.lastIndex = 0;
    while (true) {
      const match = pattern.regex.exec(bundleContents);
      if (match === null) {
        break;
      }
      const operationName = match[pattern.operationGroup];
      const queryId = match[pattern.queryIdGroup];
      if (!operationName || !queryId) {
        continue;
      }
      if (!targets.has(operationName)) {
        continue;
      }
      if (!QUERY_ID_REGEX.test(queryId)) {
        continue;
      }
      if (discovered.has(operationName)) {
        continue;
      }
      discovered.set(operationName, { queryId, bundle: bundleLabel });
      if (discovered.size === targets.size) {
        return;
      }
    }
  }
}

async function fetchAndExtract(
  fetchImpl: typeof fetch,
  bundleUrls: string[],
  targets: Set<string>,
  bounded: boolean,
): Promise<Map<string, { queryId: string; bundle: string }>> {
  const discovered = new Map<string, { queryId: string; bundle: string }>();
  const CONCURRENCY = bounded ? 1 : 6;

  for (let i = 0; i < bundleUrls.length; i += CONCURRENCY) {
    const chunk = bundleUrls.slice(i, i + CONCURRENCY);
    await Promise.all(
      chunk.map(async (url) => {
        if (discovered.size === targets.size) {
          return;
        }
        const label = url.split('/').at(-1) ?? url;
        try {
          const js = await fetchText(fetchImpl, url);
          extractOperations(js, label, targets, discovered);
        } catch (error) {
          if (bounded || error instanceof DiscoveryStop) {
            throw error;
          }
          // ignore failed bundles
        }
      }),
    );
    if (discovered.size === targets.size) {
      break;
    }
  }

  return discovered;
}

export function createRuntimeQueryIdStore(options: RuntimeQueryIdsOptions = {}): RuntimeQueryIdStore {
  const fetchImpl = options.fetchImpl ?? fetch;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const cachePath = options.cachePath ? path.resolve(options.cachePath) : resolveDefaultCachePath();

  let memorySnapshot: RuntimeQueryIdSnapshot | null = null;
  let loadOnce: Promise<RuntimeQueryIdSnapshot | null> | null = null;
  let refreshInFlight: Promise<RuntimeQueryIdSnapshotInfo | null> | null = null;

  const loadSnapshot = async (): Promise<RuntimeQueryIdSnapshot | null> => {
    if (memorySnapshot) {
      return memorySnapshot;
    }
    if (!loadOnce) {
      loadOnce = (async () => {
        const fromDisk = await readSnapshotFromDisk(cachePath);
        memorySnapshot = fromDisk;
        return fromDisk;
      })();
    }
    return loadOnce;
  };

  const getSnapshotInfo = async (): Promise<RuntimeQueryIdSnapshotInfo | null> => {
    const snapshot = await loadSnapshot();
    if (!snapshot) {
      return null;
    }
    const fetchedAtMs = new Date(snapshot.fetchedAt).getTime();
    const ageMs = Number.isFinite(fetchedAtMs) ? Math.max(0, Date.now() - fetchedAtMs) : Number.POSITIVE_INFINITY;
    const effectiveTtl = Number.isFinite(snapshot.ttlMs) ? snapshot.ttlMs : ttlMs;
    const isFresh = ageMs <= effectiveTtl;
    return { snapshot, cachePath, ageMs, isFresh };
  };

  const getQueryId = async (operationName: string): Promise<string | null> => {
    const info = await getSnapshotInfo();
    if (!info) {
      return null;
    }
    return info.snapshot.ids[operationName] ?? null;
  };

  // Keep the ordinary CLI read-only on a healthy shipped ID. Save a proven
  // fallback or renew an expired winner without touching other operations.
  const remember = async (operation: string, queryId: string) => {
    if (!QUERY_ID_REGEX.test(queryId)) {
      return;
    }
    const old = await loadSnapshot();
    const last = old?.updated?.[operation] ?? old?.fetchedAt ?? '';
    if (old?.ids[operation] === queryId && Date.now() - Date.parse(last) < old.ttlMs) {
      return;
    }
    const stamp = new Date().toISOString();
    const current = (await readSnapshotFromDisk(cachePath)) ?? old;
    const snapshot: RuntimeQueryIdSnapshot = {
      fetchedAt: current?.fetchedAt ?? stamp,
      ttlMs,
      ids: { ...current?.ids, [operation]: queryId },
      updated: { ...current?.updated, [operation]: stamp },
      discovery: current?.discovery ?? { pages: [], bundles: [] },
    };
    await writeSnapshotToDisk(cachePath, snapshot);
    memorySnapshot = snapshot;
  };

  const refresh = async (
    operationNames: string[],
    opts: RefreshOptions = {},
  ): Promise<RuntimeQueryIdSnapshotInfo | null> => {
    if (refreshInFlight) {
      return refreshInFlight;
    }

    refreshInFlight = (async () => {
      const current = await getSnapshotInfo();
      if (
        !opts.force &&
        current?.isFresh &&
        operationNames.every(
          (name) => Date.now() - Date.parse(current.snapshot.updated?.[name] ?? '') <= current.snapshot.ttlMs,
        )
      ) {
        return current;
      }

      const bounded = !!opts.captureFetch;
      if (bounded && !(await claimDiscovery(cachePath, operationNames[0]))) {
        return current;
      }
      const targets = new Set(operationNames);
      const measuredFetch: typeof fetch = (url, init) => {
        opts.onRequest?.();
        return (opts.captureFetch ?? fetchImpl)(url, init);
      };
      const bundleUrls = await discoverBundles(measuredFetch, bounded);
      const discovered = await fetchAndExtract(measuredFetch, bundleUrls, targets, bounded);
      if (discovered.size === 0) {
        return current ?? null;
      }

      const stamp = new Date().toISOString();
      const prior = (await readSnapshotFromDisk(cachePath)) ?? current?.snapshot;
      const ids: Record<string, string> = { ...prior?.ids };
      const updated: Record<string, string> = { ...prior?.updated };
      for (const name of operationNames) {
        const entry = discovered.get(name);
        if (entry?.queryId) {
          ids[name] = entry.queryId;
          updated[name] = stamp;
        }
      }

      const snapshot: RuntimeQueryIdSnapshot = {
        fetchedAt: stamp,
        updated,
        ttlMs,
        ids,
        discovery: {
          pages: [...DISCOVERY_PAGES],
          bundles: bundleUrls.map((url) => url.split('/').at(-1) ?? url),
        },
      };

      await writeSnapshotToDisk(cachePath, snapshot);
      memorySnapshot = snapshot;

      return getSnapshotInfo();
    })().finally(() => {
      refreshInFlight = null;
    });

    return refreshInFlight;
  };

  return {
    cachePath,
    ttlMs,
    getSnapshotInfo,
    getQueryId,
    remember,
    refresh,
    clearMemory() {
      memorySnapshot = null;
      loadOnce = null;
    },
  };
}

export const runtimeQueryIds = createRuntimeQueryIdStore();
