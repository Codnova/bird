#!/usr/bin/env tsx
/** Update the shipped classic IDs without touching the user's runtime cache. */
import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { discoverClassicQueryIds } from '../src/lib/classic-query-ids.js';
import { TARGET_QUERY_ID_OPERATIONS } from '../src/lib/twitter-client-constants.js';

const QUERY_IDS_PATH = path.resolve(process.cwd(), 'src/lib/query-ids.json');

async function main(): Promise<void> {
  const existing: Record<string, string> = JSON.parse(await readFile(QUERY_IDS_PATH, 'utf8'));
  const { discovered, bundles } = await discoverClassicQueryIds(TARGET_QUERY_ID_OPERATIONS);
  if (!discovered.size) {
    throw new Error('No classic query IDs discovered. Kept the existing file.');
  }

  const next = { ...existing };
  for (const operation of TARGET_QUERY_ID_OPERATIONS) {
    const found = discovered.get(operation);
    if (found) {
      next[operation] = found.queryId;
      console.log(`${operation}: ${found.queryId} (${found.bundle})`);
    } else {
      console.warn(`${operation}: no classic ID found, retaining the existing value`);
    }
  }
  const temporary = `${QUERY_IDS_PATH}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    await rename(temporary, QUERY_IDS_PATH);
  } finally {
    await rm(temporary, { force: true });
  }
  console.log(`Updated ${discovered.size} operations from ${bundles.length} bundles in ${QUERY_IDS_PATH}`);
}

main().catch((error) => {
  console.error('[error]', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
