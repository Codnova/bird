import type { Command } from 'commander';
import type { CliContext } from '../cli/shared.js';
import {
  type FeatureOverrides,
  getFeatureOverridesSnapshot,
  refreshFeatureOverridesCache,
} from '../lib/runtime-features.js';
import { DiscoveryStop, runtimeQueryIds } from '../lib/runtime-query-ids.js';
import { TARGET_QUERY_ID_OPERATIONS } from '../lib/twitter-client-constants.js';

function countFeatureOverrides(overrides: FeatureOverrides): number {
  let count = 0;
  if (overrides.global) {
    count += Object.keys(overrides.global).length;
  }
  if (overrides.sets) {
    for (const setOverrides of Object.values(overrides.sets)) {
      count += Object.keys(setOverrides).length;
    }
  }
  return count;
}

export function registerQueryIdsCommand(program: Command, ctx: CliContext): void {
  program
    .command('query-ids')
    .description('Show or refresh cached Twitter GraphQL query IDs')
    .option('--json', 'Output as JSON')
    .option('--fresh', 'Force refresh (downloads X client bundles)', false)
    .action(async (cmdOpts: { json?: boolean; fresh?: boolean }) => {
      let refresh: { found: string[]; unchanged: string[] } | undefined;
      if (cmdOpts.fresh) {
        console.error(`${ctx.p('info')}Refreshing GraphQL query IDs…`);
        let found: string[] = [];
        try {
          const result = await runtimeQueryIds.refresh(TARGET_QUERY_ID_OPERATIONS, { force: true });
          found = result?.refreshedOperations ?? [];
        } catch (error) {
          const reason = error instanceof DiscoveryStop ? error.code : 'discovery_failed';
          console.error(`${ctx.p('err')}Query ID refresh failed (${reason}). Existing IDs were retained.`);
          process.exitCode = 1;
          return;
        }
        if (!found.length) {
          console.error(`${ctx.p('err')}No compatible query IDs were found. Existing IDs were retained.`);
          process.exitCode = 1;
          return;
        }
        refresh = { found, unchanged: TARGET_QUERY_ID_OPERATIONS.filter((name) => !found.includes(name)) };
        console.error(`${ctx.p('info')}Refreshing feature overrides…`);
        await refreshFeatureOverridesCache();
      }

      const featureSnapshot = getFeatureOverridesSnapshot();
      const info = await runtimeQueryIds.getSnapshotInfo();
      if (!info) {
        if (cmdOpts.json) {
          console.log(
            JSON.stringify(
              {
                cached: false,
                cachePath: runtimeQueryIds.cachePath,
                featuresPath: featureSnapshot.cachePath,
                features: featureSnapshot.overrides,
              },
              null,
              2,
            ),
          );
          return;
        }
        console.log(`${ctx.p('warn')}No cached query IDs yet.`);
        console.log(`${ctx.p('info')}Run: bird query-ids --fresh`);
        console.log(`features_path: ${featureSnapshot.cachePath}`);
        return;
      }

      if (cmdOpts.json) {
        console.log(
          JSON.stringify(
            {
              cached: true,
              cachePath: info.cachePath,
              fetchedAt: info.snapshot.fetchedAt,
              isFresh: info.isFresh,
              ageMs: info.ageMs,
              ids: info.snapshot.ids,
              updated: info.snapshot.updated,
              ...(refresh ? { refresh } : {}),
              discovery: info.snapshot.discovery,
              featuresPath: featureSnapshot.cachePath,
              features: featureSnapshot.overrides,
            },
            null,
            2,
          ),
        );
        return;
      }

      console.log(`${ctx.p('ok')}GraphQL query IDs cached`);
      if (refresh) {
        console.log(`refreshed: ${refresh.found.length}/${TARGET_QUERY_ID_OPERATIONS.length}`);
        if (refresh.unchanged.length) {
          console.log(`kept previous values or defaults: ${refresh.unchanged.join(', ')}`);
        }
      }
      console.log(`path: ${info.cachePath}`);
      console.log(`fetched_at: ${info.snapshot.fetchedAt}`);
      console.log(`fresh: ${info.isFresh ? 'yes' : 'no'}`);
      console.log(`ops: ${Object.keys(info.snapshot.ids).length}`);
      console.log(`features_path: ${featureSnapshot.cachePath}`);
      console.log(`features: ${countFeatureOverrides(featureSnapshot.overrides)}`);
    });
}
