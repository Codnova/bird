import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliContext } from '../src/cli/shared.js';
import { registerQueryIdsCommand } from '../src/commands/query-ids.js';
import * as features from '../src/lib/runtime-features.js';
import { DiscoveryStop, runtimeQueryIds } from '../src/lib/runtime-query-ids.js';

const ctx = { p: () => '' } as unknown as CliContext;
const previousExit = process.exitCode;
const snapshot = {
  fetchedAt: '2026-12-27T20:00:00.000Z',
  ttlMs: 86400000,
  ids: { UserTweets: 'kept', UserRepliesTimeline: 'current' },
  updated: { UserTweets: '2026-09-24T19:49:06.234Z', UserRepliesTimeline: '2026-12-27T20:00:00.000Z' },
  discovery: { pages: [], bundles: [] },
};
const info = { snapshot, cachePath: 'fixture', ageMs: 0, isFresh: true };
async function run(...args: string[]) {
  const command = new Command();
  registerQueryIdsCommand(command, ctx);
  const out = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  await command.parseAsync(['node', 'bird', 'query-ids', ...args]);
  return { out: out.mock.calls.map((c) => c[0]).join('\n'), err: err.mock.calls.map((c) => c[0]).join('\n') };
}
describe('query-ids discovery reporting', () => {
  beforeEach(() => {
    vi.spyOn(runtimeQueryIds, 'getSnapshotInfo').mockResolvedValue(info);
    vi.spyOn(runtimeQueryIds, 'refresh').mockResolvedValue({ ...info, refreshedOperations: ['UserRepliesTimeline'] });
    vi.spyOn(features, 'refreshFeatureOverridesCache').mockResolvedValue({ cachePath: 'fixture', overrides: {} });
    vi.spyOn(features, 'getFeatureOverridesSnapshot').mockReturnValue({ cachePath: 'fixture', overrides: {} });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = previousExit;
  });
  it('separates actual discoveries from older IDs even when the cache is fresh', async () => {
    const { out } = await run('--json', '--fresh');
    const data = JSON.parse(out);
    expect(data.refresh.found).toEqual(['UserRepliesTimeline']);
    expect(data.refresh.unchanged).toContain('UserTweets');
    expect(data.updated).toEqual(snapshot.updated);
    expect(data.ids).toEqual(snapshot.ids);
  });
  it('keeps inspecting a cache offline', async () => {
    const { out } = await run('--json');
    expect(JSON.parse(out)).not.toHaveProperty('refresh');
    expect(runtimeQueryIds.refresh).not.toHaveBeenCalled();
    expect(features.refreshFeatureOverridesCache).not.toHaveBeenCalled();
  });
  it('does not call an unchanged cache a successful discovery', async () => {
    vi.mocked(runtimeQueryIds.refresh).mockResolvedValue(info);
    const { err } = await run('--fresh');
    expect(err).toContain('No compatible query IDs');
    expect(process.exitCode).toBe(1);
    expect(features.refreshFeatureOverridesCache).not.toHaveBeenCalled();
  });
  it('reports a hold without upstream details', async () => {
    vi.mocked(runtimeQueryIds.refresh).mockRejectedValue(new DiscoveryStop('rate_limit', 'sensitive'));
    const { err } = await run('--fresh');
    expect(err).toContain('rate_limit');
    expect(err).not.toContain('sensitive');
    expect(process.exitCode).toBe(1);
  });
});
