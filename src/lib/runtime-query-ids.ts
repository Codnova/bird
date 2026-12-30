import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { discoverClassicQueryIds } from './classic-query-ids.js';

export { DiscoveryStop } from './classic-query-ids.js';

const DEFAULT_CACHE_FILENAME = 'query-ids-cache.json';
const DEFAULT_TTL_MS: number = 24 * 60 * 60 * 1000;

const QUERY_ID_REGEX = /^[a-zA-Z0-9_-]+$/;

export type RuntimeQueryIdSnapshot = {
  fetchedAt: string;
  ttlMs: number;
  ids: Record<string, string>;
  /** Only successful, validated reads establish these IDs. A public catalog refresh cannot replace them. */
  verified?: Record<string, string>;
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
  /** Operations observed in this explicit refresh. Never inferred from the saved cache. */
  refreshedOperations?: string[];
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
  /** Metered capture returns a candidate only. The caller records it after a validated read. */
  captureFetch?: typeof fetch;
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
  const verified: Record<string, string> = {};
  const updated: Record<string, string> = {};
  const timestamps = record.updated as Record<string, unknown> | undefined;
  const winners = record.verified as Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(ids)) {
    if (typeof value === 'string' && QUERY_ID_REGEX.test(value)) {
      normalizedIds[key] = value;
      const winner = winners?.[key];
      if (typeof winner === 'string' && QUERY_ID_REGEX.test(winner)) {
        verified[key] = winner;
      }
      const stamp = timestamps?.[key];
      updated[key] = typeof stamp === 'string' ? stamp : fetchedAt;
    }
  }

  return {
    fetchedAt,
    ttlMs,
    ids: normalizedIds,
    verified,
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

  // A catalog timestamp is not proof of a working ID. Learn on first success
  // and avoid writing again until renewal or a different winner is necessary.
  const remember = async (operation: string, queryId: string) => {
    if (!QUERY_ID_REGEX.test(queryId)) {
      return;
    }
    const old = await loadSnapshot();
    const last = old?.updated?.[operation] ?? old?.fetchedAt ?? '';
    if (old?.verified?.[operation] === queryId && Date.now() - Date.parse(last) < old.ttlMs) {
      return;
    }
    const stamp = new Date().toISOString();
    const current = (await readSnapshotFromDisk(cachePath)) ?? old;
    const snapshot: RuntimeQueryIdSnapshot = {
      fetchedAt: current?.fetchedAt ?? stamp,
      ttlMs,
      ids: { ...current?.ids, [operation]: queryId },
      verified: { ...current?.verified, [operation]: queryId },
      updated: { ...current?.updated, [operation]: stamp },
      discovery: current?.discovery ?? { pages: [], bundles: [] },
    };
    await writeSnapshotToDisk(cachePath, snapshot);
    memorySnapshot = snapshot;
  };

  const discover = async (
    operationNames: string[],
    opts: RefreshOptions,
  ): Promise<RuntimeQueryIdSnapshotInfo | null> => {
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
    const measuredFetch: typeof fetch = (url, init) => {
      opts.onRequest?.();
      return (opts.captureFetch ?? fetchImpl)(url, init);
    };
    const { discovered, pages, bundles } = await discoverClassicQueryIds(operationNames, measuredFetch, bounded);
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
      verified: prior?.verified,
      discovery: { pages, bundles },
    };

    if (bounded) {
      // A public script alone cannot prove this operation accepts our request.
      // Do not publish the candidate to other calls, even in this process.
      return { snapshot, cachePath, ageMs: 0, isFresh: true };
    }
    await writeSnapshotToDisk(cachePath, snapshot);
    memorySnapshot = snapshot;
    const info = await getSnapshotInfo();
    return info && { ...info, refreshedOperations: [...discovered.keys()] };
  };

  const refresh = async (operationNames: string[], opts: RefreshOptions = {}) => {
    // Never share an automatic repair with a concurrent manual catalog refresh.
    if (opts.captureFetch) {
      return discover(operationNames, opts);
    }
    refreshInFlight ??= discover(operationNames, opts).finally(() => {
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
