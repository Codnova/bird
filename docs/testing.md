# Testing

## Unit tests (default)
- `pnpm test` (all default tests are offline; capture-page command cases use mocked responses and compare actual CLI output with shared golden fixtures).
- For the collector security contract, run `pnpm exec vitest run tests/strict-credentials.test.ts tests/collector-pipe.test.ts`. These tests use synthetic cookies and a local request fixture. No X account is needed.
- Regenerate the synthetic capture fixtures only when a contract change is intentional: `BIRD_UPDATE_CAPTURE_FIXTURES=1 pnpm exec vitest run tests/commands.capture-page.test.ts`.
- For archive deployment, use the offline suite and an isolated build. Do not enable live tests during archive smoke verification.
- [Replay a failed timeline capture offline](capture-structure.md) using a bounded, synthetic sample.

## Live tests (hits Twitter/X)

Runs the CLI against real Twitter/X GraphQL endpoints and may send real account mutations when optional environment values are set. Keep mutation options unset for read-only checks.

Requirements:
- Auth cookies in env:
  - `AUTH_TOKEN` (or `TWITTER_AUTH_TOKEN`)
  - `CT0` (or `TWITTER_CT0`)
- Network access

Run:
- `pnpm test:live`
- `pnpm bird following --all --max-pages 2 --json --cookie-source chrome --chrome-profile Default`
- `pnpm bird list-timeline <list-id> --all --max-pages 2 --json --cookie-source chrome --chrome-profile Default`
- `pnpm bird search "from:steipete" --all --max-pages 2 --json --cookie-source chrome --chrome-profile Default`
- `pnpm bird home --count 5 --json --cookie-source chrome --chrome-profile Default`
- `pnpm bird home --count 5 --following --json --cookie-source chrome --chrome-profile Default`

Notes:
- Live tests are skipped unless `BIRD_LIVE=1` (set by `pnpm test:live`).
- Search query is configurable via `BIRD_LIVE_SEARCH_QUERY`.
- **Mutation opt-in:** `BIRD_LIVE_FOLLOW_HANDLE` follows then unfollows the named handle in `test:live`; it can leave a previously followed account unfollowed.
- **Mutation opt-in:** `BIRD_LIVE_ENGAGEMENT_TWEET_ID` is used by both live suites. The test attempts to remove existing bookmark, like and retweet state before performing and undoing these actions. Do not point it at a tweet whose existing state you want to preserve.
- Command timeout is configurable via `BIRD_LIVE_TIMEOUT_MS` (ms).
- Cookie extraction timeout is configurable via `BIRD_LIVE_COOKIE_TIMEOUT_MS` (ms).
- Spawned CLI `NODE_ENV` defaults to `production` (override with `BIRD_LIVE_NODE_ENV`).
- If you don't tweet, set `BIRD_LIVE_TWEET_ID` to a known tweet ID to use for `read/replies/thread`.
- Long-form article coverage: set `BIRD_LIVE_LONGFORM_TWEET_ID` to a known article tweet ID (example: `2007184284944322584` from @X; refresh by finding a tweet with `article` via `bird user-tweets X -n 20 --json`).
- Optional: set `BIRD_LIVE_BOOKMARK_FOLDER_ID` to exercise `bookmarks --folder-id`.
- `bird query-ids --fresh` live coverage: set `BIRD_LIVE_QUERY_IDS_FRESH=1`.
- The live suite may hit internal X endpoints (v1.1 REST) as fallback; it still uses cookie auth (no developer API key).
