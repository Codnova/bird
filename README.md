# bird 🐦 — fast X CLI for tweeting, replying, and reading

`bird` is a fast X CLI for tweeting, replying, and reading via X/Twitter GraphQL (cookie auth).

## Disclaimer

This project uses X/Twitter’s **undocumented** web GraphQL API (and cookie auth). X can change endpoints, query IDs,
and anti-bot behavior at any time — **expect this to break without notice**.

**Strong recommendation: Do not use bird to tweet. You will hit blocks very quickly. Use it to read tweets.
Bots are not welcome on X/Twitter. If you absolutely have to, use browser automation instead, or pay for the Twitter API to create tweets.**

## Install

**Codnova fork:** X Intelligence uses this maintained fork, not the upstream registry package. For installation, see [Maintaining the Codnova fork](#maintaining-the-codnova-fork). The fork-specific `profile` and `--capture-page` contracts are not guaranteed to exist in upstream Bird.

The following commands install the upstream package, not the maintained dependency:

```bash
npm install -g @steipete/bird
# or
pnpm add -g @steipete/bird
# or
bun add -g @steipete/bird

# one-shot (no install)
bunx @steipete/bird whoami
```

Homebrew (macOS, prebuilt Bun binary):

```bash
brew install steipete/tap/bird
```

## Quickstart

```bash
# Show the logged-in account
bird whoami

# Discover command help
bird help whoami

# Read a tweet (URL or ID)
bird read https://x.com/user/status/1234567890123456789
bird 1234567890123456789 --json

# Thread + replies
bird thread https://x.com/user/status/1234567890123456789
bird replies 1234567890123456789
bird replies 1234567890123456789 --max-pages 3 --json
bird thread 1234567890123456789 --max-pages 3 --json

# Search + mentions
bird search "from:steipete" -n 5
bird mentions -n 5
bird mentions --user @steipete -n 5

# Account profile without reading the timeline
bird profile @steipete --json

# User tweets (profile timeline)
bird user-tweets @steipete -n 20
bird user-tweets @steipete -n 50 --json

# Bookmarks
bird bookmarks -n 5
bird bookmarks --folder-id 123456789123456789 -n 5 # https://x.com/i/bookmarks/<folder-id>
bird bookmarks --all --json
bird bookmarks --all --max-pages 2 --json
bird bookmarks --include-parent --json
bird unbookmark 1234567890123456789
bird unbookmark https://x.com/user/status/1234567890123456789

# Likes
bird likes -n 5

# News and trending topics (AI-curated from Explore tabs)
bird news --ai-only -n 10
bird news --sports -n 5

# Lists
bird list-timeline 1234567890 -n 20
bird list-timeline https://x.com/i/lists/1234567890 --all --json
bird list-timeline 1234567890 --max-pages 3 --json

# Following (who you follow)
bird following -n 20
bird following --user 12345678 -n 10  # by user ID

# Followers (who follows you)
bird followers -n 20
bird followers --user 12345678 -n 10  # by user ID

# Refresh GraphQL query IDs cache (no rebuild)
bird query-ids --fresh
```

## News & Trending

Fetch AI-curated news and trending topics from X's Explore page tabs:

```bash
# Fetch 10 news items from all tabs (default: For You, News, Sports, Entertainment)
bird news -n 10

# Fetch only AI-curated news (filters out regular trends)
bird news --ai-only -n 20

# Fetch from specific tabs
bird news --news-only --ai-only -n 10
bird news --sports -n 15
bird news --entertainment --ai-only -n 5

# Include related tweets for each news item
bird news --with-tweets --tweets-per-item 3 -n 10

# Combine multiple tab filters
bird news --sports --entertainment -n 20

# JSON output
bird news --json -n 5
bird news --json-full --ai-only -n 10  # includes raw API response
```

Tab options (can be combined):
- `--for-you` — Fetch from For You tab only
- `--news-only` — Fetch from News tab only
- `--sports` — Fetch from Sports tab only
- `--entertainment` — Fetch from Entertainment tab only
- `--trending-only` — Fetch from Trending tab only

By default, the command fetches from For You, News, Sports, and Entertainment tabs (Trending excluded to reduce noise). Headlines are automatically deduplicated across tabs.

## Library

`bird` can be used as a library (same GraphQL client as the CLI):

```ts
import { TwitterClient, resolveCredentials } from '@steipete/bird';

const { cookies } = await resolveCredentials({ cookieSource: 'safari' });
const client = new TwitterClient({ cookies });

// Search for tweets
const searchResult = await client.search('from:steipete', 50);

// Fetch news and trending topics from all tabs (default: For You, News, Sports, Entertainment)
const newsResult = await client.getNews(10, { aiOnly: true });

// Fetch from specific tabs with related tweets
const sportsNews = await client.getNews(10, {
  aiOnly: true,
  withTweets: true,
  tabs: ['sports', 'entertainment']
});
```

Account details (About profile):

```ts
const aboutResult = await client.getUserAboutAccount('steipete');
if (aboutResult.success && aboutResult.aboutProfile) {
  console.log(aboutResult.aboutProfile.accountBasedIn);
}
```

Fields:
- `accountBasedIn`
- `source`
- `createdCountryAccurate`
- `locationAccurate`
- `learnMoreUrl`

## Commands

- `bird tweet "<text>"` — post a new tweet.
- `bird reply <tweet-id-or-url> "<text>"` — reply to a tweet using its ID or URL.
- `bird help [command]` — show help (or help for a subcommand).
- `bird query-ids [--fresh] [--json]` — inspect or refresh cached GraphQL query IDs.
- `bird home [-n count] [--following] [--json] [--json-full]` — fetch your home timeline (For You) or Following feed.
- `bird read <tweet-id-or-url> [--json]` — fetch tweet content as text or JSON.
- `bird <tweet-id-or-url> [--json]` — shorthand for `read` when only a URL or ID is provided.
- `bird replies <tweet-id-or-url> [--all] [--max-pages n] [--cursor string] [--delay ms] [--json]` — list replies to a tweet.
- `bird thread <tweet-id-or-url> [--all] [--max-pages n] [--cursor string] [--delay ms] [--author-chain] [--author-only] [--rooted-thread] [--thread-meta] [--json]` — show the full conversation thread; `--author-chain` filters to the author's connected self-reply chain; `--author-only` includes all tweets from the target tweet's author; `--rooted-thread` keeps the reply chain from root through the target and descendants; `--thread-meta` adds thread position metadata fields.
- `bird search "<query>" [-n count] [--all] [--max-pages n] [--cursor string] [--json]` — search for tweets matching a query; `--max-pages` requires `--all` or `--cursor`.
- `bird mentions [-n count] [--user @handle] [--json]` — find tweets mentioning a user (defaults to the authenticated user).
- `bird profile <@handle> [--json]` — standalone account lookup, includes stable account ID and raw profile data; does not fetch posts.
- `bird user-tweets <@handle> [-n count] [--cursor string] [--max-pages n] [--delay ms] [--json]` — get tweets from a user's profile timeline.
- `bird bookmarks [-n count] [--folder-id id] [--all] [--max-pages n] [--cursor string] [--expand-root-only] [--author-chain] [--author-only] [--full-chain-only] [--include-ancestor-branches] [--include-parent] [--thread-meta] [--sort-chronological] [--json]` — list your bookmarked tweets (or a specific bookmark folder); expansion flags control thread context; `--max-pages` requires `--all` or `--cursor`.
- `bird unbookmark <tweet-id-or-url...>` — remove one or more bookmarks by tweet ID or URL.
- `bird likes [-n count] [--all] [--max-pages n] [--cursor string] [--capture-page] [--owner-handle handle] [--json] [--json-full]` — list your liked tweets; `--max-pages` requires `--all` or `--cursor`.
- `bird news [-n count] [--ai-only] [--with-tweets] [--tweets-per-item n] [--for-you] [--news-only] [--sports] [--entertainment] [--trending-only] [--json]` — fetch news and trending topics from X's Explore tabs.
- `bird trending` — alias for `news` command.
- `bird lists [--member-of] [-n count] [--json]` — list your lists (owned or memberships).
- `bird list-timeline <list-id-or-url> [-n count] [--all] [--max-pages n] [--cursor string] [--json]` — get tweets from a list timeline; `--max-pages` implies `--all`.
- `bird following [--user <userId>] [-n count] [--cursor string] [--all] [--max-pages n] [--json]` — list users that you (or another user) follow; `--max-pages` requires `--all`.
- `bird followers [--user <userId>] [-n count] [--cursor string] [--all] [--max-pages n] [--json]` — list users that follow you (or another user); `--max-pages` requires `--all`.
- `bird about <@handle> [--json]` — get account origin and location information for a user.
- `bird whoami [--json] [--capture-page]` — print the authenticated account associated with your cookies.
- `bird check` — show which credentials are available and where they were sourced from.

Bookmarks flags:
- `--expand-root-only`: expand threads only when the bookmark is a root tweet.
- `--author-chain`: keep only the bookmarked author's connected self-reply chain.
- `--author-only`: include all tweets from the bookmarked author within the thread.
- `--full-chain-only`: keep the entire reply chain connected to the bookmarked tweet (all authors).
- `--include-ancestor-branches`: include sibling branches for ancestors when using `--full-chain-only`.
- `--include-parent`: include the direct parent tweet for non-root bookmarks.
- `--thread-meta`: add thread metadata fields to each tweet.
- `--sort-chronological`: sort output globally oldest to newest (default preserves bookmark order).

Thread flags:
- `--author-chain`: filter to the connected self-reply chain anchored at the focal tweet.
- `--author-only`: include all tweets from the focal tweet's author.
- `--rooted-thread`: keep the full reply chain from root through the focal tweet and its descendants.
- `--thread-meta`: add thread metadata fields (`isThread`, `threadPosition`, `hasSelfReplies`, `threadRootId`).

Global options:
- `--auth-token <token>`: set the `auth_token` cookie manually.
- `--ct0 <token>`: set the `ct0` cookie manually.
- `--cookie-source <safari|chrome|firefox>`: choose browser cookie source (repeatable; order matters).
- `--chrome-profile <name>`: Chrome profile name for cookie extraction (e.g., `Default`, `Profile 2`).
- `--chrome-profile-dir <path>`: Chrome/Chromium profile directory or cookie DB path for cookie extraction.
- `--firefox-profile <name>`: Firefox profile for cookie extraction.
- `--cookie-timeout <ms>`: cookie extraction timeout for keychain/OS helpers (milliseconds).
- `--timeout <ms>`: abort requests after the given timeout (milliseconds).
- `--quote-depth <n>`: max quoted tweet depth in JSON output (default: 1; 0 disables).
- `--plain`: stable output (no emoji, no color).
- `--no-emoji`: disable emoji output.
- `--no-color`: disable ANSI colors (or set `NO_COLOR=1`).
- `--media <path>`: attach media file (repeatable, up to 4 images or 1 video).
- `--alt <text>`: alt text for the corresponding `--media` (repeatable).

## Authentication (GraphQL)

GraphQL mode uses your existing X/Twitter web session (no password prompt). It sends requests to internal
X endpoints and authenticates via cookies (`auth_token`, `ct0`).

Write operations:
- `tweet`/`reply` primarily use GraphQL (`CreateTweet`).
- If GraphQL returns error `226` (“automated request”), `bird` falls back to the legacy `statuses/update.json` endpoint.

`bird` resolves credentials in this order:

1. CLI flags: `--auth-token`, `--ct0`
2. Environment variables: `AUTH_TOKEN`, `CT0` (fallback: `TWITTER_AUTH_TOKEN`, `TWITTER_CT0`)
3. Browser cookies via `@steipete/sweet-cookie` (override via `--cookie-source` order)

### Strict collector sessions

X Intelligence starts the trusted Bird JavaScript entry point directly. For each request it sets `BIRD_STRICT_CREDENTIALS=1`, `BIRD_CREDENTIALS_FD=0` and `BIRD_CAPTURE_METRICS=1` and sends one compact UTF-8 JSON object containing only `AUTH_TOKEN` and `CT0` as strings through a private stdin pipe. The worker closes the pipe immediately. Bird limits each cookie to 8 KiB and the pipe to 16 KiB plus 64 bytes for the JSON envelope. It rejects an open pipe after five seconds, regular files, terminals, malformed values, credential flags, and any simultaneous environment cookies. It never consults browser profiles or local configuration in this mode. Don't place actual cookie values in command arguments, logs, examples, or the archive.

The collector can run `whoami`, `user-tweets`, `list-timeline`, `search`, `bookmarks` and `likes` in JSON mode with `--capture-page`, plus JSON `profile` and `read` lookups. It refuses write commands and other operations. The local `check` command only reports credential presence and source. It never displays cookie prefixes, even outside collector mode.

Before accepting a new or replaced connection, run `bird whoami --capture-page --json` through the same secure launcher. Compare the returned numeric owner ID as a string and stop on a mismatch or an ambiguous response. Ordinary reads don't add an identity request. The read-only restriction applies to Bird's collector CLI. The underlying session cookies still grant account access and require protection.

For older launchers only, strict mode without `BIRD_CREDENTIALS_FD` accepts a single `AUTH_TOKEN` and `CT0` environment pair. The `TWITTER_AUTH_TOKEN` and `TWITTER_CT0` aliases are disabled. A declared but invalid or failed pipe can never fall back to this compatibility path.

### Browser cookie locations

- Safari: `~/Library/Cookies/Cookies.binarycookies` (fallback: `~/Library/Containers/com.apple.Safari/Data/Library/Cookies/Cookies.binarycookies`)
- Chrome: `~/Library/Application Support/Google/Chrome/<Profile>/Cookies`
- Firefox: `~/Library/Application Support/Firefox/Profiles/<profile>/cookies.sqlite`
  - For Chromium variants (Arc/Brave/etc), pass a profile directory or cookie DB via `--chrome-profile-dir`.

## Config (JSON5)

Config precedence: CLI flags > env vars > project config > global config.

- Global: `~/.config/bird/config.json5`
- Project: `./.birdrc.json5`

Example `~/.config/bird/config.json5`:

```json5
{
  // Cookie source order for browser extraction (string or array)
  cookieSource: ["firefox", "safari"],
  chromeProfileDir: "/path/to/Chromium/Profile",
  firefoxProfile: "default-release",
  cookieTimeoutMs: 30000,
  timeoutMs: 20000,
  quoteDepth: 1
}
```

Environment shortcuts:
- `BIRD_TIMEOUT_MS`
- `BIRD_COOKIE_TIMEOUT_MS`
- `BIRD_QUOTE_DEPTH`

## Output

- `--json` prints raw tweet objects for read/replies/thread/search/mentions/user-tweets/bookmarks/likes.
- When using `--json` with pagination (`--all`, `--cursor`, `--max-pages`, or for `user-tweets` when `-n > 20`), output is `{ tweets, nextCursor }`.
- If a paginated `thread` or `replies` command encounters a cursor cycle, it returns partial results with `pageOutcome: "stalled"`, a null cursor and a nonzero exit status. Resuming a thread from a reply can require one extra lookup to identify the original conversation.
- `read` returns full text for Notes and Articles when present.
- Use `--plain` for stable, script-friendly output (no emoji, no color).

### Capture mode (Codnova fork)

For archive software, use `--capture-page` with `list-timeline`, `user-tweets`, `bookmarks` (including folders), `likes`, or `search`. Example:

```bash
bird user-tweets @handle --count 20 --capture-page --json-full
bird user-tweets @handle --user-id 123456789 --capture-page --replies-only --json-full
bird bookmarks --capture-page --cursor "<previous cursor>" --json
bird likes --all --max-pages 1 --capture-page --json-full --owner-handle "<your handle>"
```

Capture mode always prints one JSON object and reads one **whole** upstream timeline page; the count is a request-size hint, not a cap on returned records. It overrides multi-page options and ignores bookmark expansion/filtering flags to preserve actual bookmark membership. Compatibility retries may require additional upstream calls. User timelines normally look up the handle before reading a page. Keep ordinary commands for count-limited or expanded output.

The [replies comparison](docs/account-replies.md) supports an optional one-page read for a known numeric account ID. The [offline replay guide](docs/capture-structure.md) describes how to reproduce unexpected response layouts without retaining post text or requesting another page.

For a known account, `user-tweets HANDLE --capture-page --user-id ID` uses the numeric ID as the authority and skips the handle lookup. A different ID in the returned timeline stops capture. An explicit `UserUnavailable` result is reported as unavailable.

Add `--replies-only` to read the [dedicated Replies tab](docs/account-replies.md) in one request. Use `replyPostIds` to distinguish the requested account’s replies from conversation context. The older `--include-replies` experiment uses a separate combined timeline that returned 404 during testing. Neither comparison automatically retries.

List capture disables the optional translation lookup that can fail an entire page. On account, List and search pages, posts encountered only as pins appear in the optional `pinnedPostIds` array. Keep the content and exclude those IDs from chronological progress. A post that also appears as an ordinary entry on the same page remains chronological.

Search can return an explicit bottom stop alongside a bottom cursor. Bird reports `conflicting_cursors`, exits nonzero and withholds both the cursor and terminal evidence. An empty pair of added cursors may carry the legacy `pageDiagnostic.emptySearchBoundary` hint. A continued search with exactly two cursor replacements in top-to-bottom order followed by a bottom stop can also carry `pageDiagnostic.searchBoundary` set to `replace_stop_v1`. This identifies a specific response shape for measuring retries. It never establishes date coverage, absence of posts, or permission to remove saved data.

Only a recognized cursor pair with distinct values and roles can identify that replacement pattern. Blank values, conflicting roles, mixed records, repeated stops and mid-page cache resets invalidate pagination. Keep any independently parsed posts. Treat absent or unfamiliar diagnostic versions conservatively. See the [offline replay guide](docs/capture-structure.md) for the limits of structural samples.

With `BIRD_CAPTURE_METRICS=1`, capture output includes `upstreamRequests` when available. It counts actual fetch starts, including owner checks, handle lookups, compatibility attempts and automatic operation discovery. An interrupted process may exit without reporting its count.

When a response supplies a valid future `Retry-After`, Bird ends the command's remaining request budget, including fallback and discovery reads. Metered output keeps the original `upstreamStatus` and the UTC deadline in `upstreamRetryAt`. Bird accepts both delay seconds and HTTP dates. On HTTP 429 the later of that deadline and `x-rate-limit-reset` wins. The scheduler must honor the deadline across commands, including on transient errors such as HTTP 503.

Single-page capture commands and metered profile and post lookups share one command deadline and a ceiling of eight fetches. `BIRD_CAPTURE_ATTEMPTS` can lower the ceiling to any integer from one through eight. A private collection still requires a verified owner before the timeline request. The capture timeout covers response bodies and discovery, defaults to 20 seconds and is capped at 45 seconds to leave time for the final JSON response. Capture requests do not silently follow redirects. X verification and login redirects stop the read.

| `pageOutcome` | Meaning |
| --- | --- |
| `continuation` | A recognized complete page and a new nonempty `nextCursor`; the tweet array can be empty. |
| `terminal` | Recognized complete page with evidence of the end, not simply an empty result; `nextCursor` is null. |
| `stalled` | The upstream bottom cursor repeated the requested cursor. The repeated value is preserved for diagnosis. Never certify completion. |
| `invalid` | Missing, unrecognized, conflicting or incomplete page; or request failure. Never certify completion or checkpoint past this page. |

The envelope is `{ tweets, nextCursor, pageOutcome }`. Invalid results exit nonzero and also print a redacted `error` and `errorCode` drawn from `rate_limit`, `verification_required`, `auth`, `access_denied`, `unavailable` or `upstream`. An explicit verification challenge must stop unattended collection until the account owner verifies access. A generic error cannot establish that a challenge occurred. Bird checks nested GraphQL challenge codes, including errors carried by HTTP 200. Code 326 alone is ambiguous and needs an account lock message. With capture metrics enabled, other upstream GraphQL failures have the sanitized category `graphql_error`. The error code remains `upstream`. Stalled and parser-invalid results include a bounded `pageDiagnostic` of reasons and counts, without upstream body text. A stalled result exits zero because the response was readable, but its status must not be interpreted as successful completion. Preserve any observed posts separately from a confirmed cursor checkpoint. Only a proven terminal complete bookmark or Likes scan may reconcile removals.

Each Likes, Bookmarks or bookmark folder capture verifies the signed-in account before reading its page. Bird includes `owner: { id, handle }` on every valid page and every parser-invalid page with trusted membership observations. Compare the stable owner ID with the expected account before accepting membership or resuming a scan. Ambiguous identity stops the read. Likes also accepts an optional expected `--owner-handle` (or `BIRD_OWNER_HANDLE`).

Membership captures require X’s explicit bottom termination instruction to return `pageOutcome: "terminal"` with `terminalEvidence: "bottom"`. Require both fields and one consistent verified owner throughout the scan before reconciling removals. If a page contains posts but lacks both a bottom cursor and termination, Bird returns `invalid` with `pageDiagnostic.reason: "no_terminal_evidence"` and retains the observed posts.

A recognized Likes timeline entry can identify a post without returning its content; these IDs appear in `unavailablePostIds` (and are not fabricated into `tweets`). Treat those IDs as positive membership observations, including when no readable tweets appear on a page. Unknown entry shapes and conflicting IDs remain invalid; parser-invalid observations never authorize cursor advancement or removal reconciliation.

`bird whoami --json` returns `{ id, handle, name }` from the authenticated endpoints. It exits nonzero with a redacted `{ error, errorCode }` if the account cannot be determined.

For a bounded recovery check, use `BIRD_CAPTURE_METRICS=1 bird whoami --capture-page --json`. This makes at most one authenticated account-list request with no fallback or redirect follow. A single valid session returns `{ id, handle }` with `responseCategory: "identity"`, HTTP status and request metrics. The numeric ID is a string. Missing credentials cost zero requests. Ambiguous, malformed, denied or challenged responses exit nonzero with a redacted failure and metrics. The caller must match the expected numeric owner and check feed access separately before resuming collection.

`bird profile <handle> --json` returns `{ id, handle, name, raw }` on success. A failure returns `{ error, errorCode }` and exits nonzero.

### JSON Schema

When using `--json`, tweet objects include:

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Tweet ID |
| `text` | string | Full tweet text (includes Note/Article content when present) |
| `author` | object | `{ username, name }` |
| `authorId` | string? | Author's user ID |
| `createdAt` | string | Timestamp |
| `replyCount` | number | Number of replies |
| `retweetCount` | number | Number of retweets |
| `likeCount` | number | Number of likes |
| `conversationId` | string | Thread conversation ID |
| `inReplyToStatusId` | string? | Parent tweet ID (present if this is a reply) |
| `quotedTweet` | object? | Embedded quote tweet (same schema; depth controlled by `--quote-depth`) |

When using `--json` with `following`/`followers`, user objects include:

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | User ID |
| `username` | string | Username/handle |
| `name` | string | Display name |
| `description` | string? | User bio |
| `followersCount` | number? | Followers count |
| `followingCount` | number? | Following count |
| `isBlueVerified` | boolean? | Blue verified flag |
 | `profileImageUrl` | string? | Profile image URL |
 | `createdAt` | string? | Account creation timestamp |

When using `--json` with `news`/`trending`, news objects include:

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Unique identifier for the news item |
| `headline` | string | News headline or trend title |
| `category` | string? | Category (e.g., "AI · Technology", "Trending", "News") |
| `timeAgo` | string? | Relative time (e.g., "2h ago") |
| `postCount` | number? | Number of posts |
| `description` | string? | Item description |
| `url` | string? | URL to the trend or news article |
| `tweets` | array? | Related tweets (only when `--with-tweets` is used) |
| `_raw` | object? | Raw API response (only when `--json-full` is used) |


## Query IDs (GraphQL)

X rotates GraphQL “query IDs” frequently. Each GraphQL operation is addressed as:

- `operationName` (e.g. `TweetDetail`, `CreateTweet`)
- `queryId` (rotating ID baked into X’s web client bundles)

`bird` ships with a baseline mapping in `src/lib/query-ids.json` (copied into `dist/` on build). At runtime,
it can refresh that mapping by scraping X’s public web client bundles and caching the result on disk.

Runtime cache:
- Default path: `~/.config/bird/query-ids-cache.json`
- Override path: `BIRD_QUERY_IDS_CACHE=/path/to/file.json`
- The default freshness period is 24 hours. Capture reads track the last update for each operation independently.

Bird keeps IDs proven by successful reads in a separate `verified` map. Single-attempt capture and both Replies comparisons prefer a proven ID even after 24 hours. Other captures can try the shipped ID before expired values and distinct fallbacks. A manual catalog refresh cannot overwrite the verified map. Validated reads save their winning ID atomically. If an operation has changed, a limited discovery pass may supply a new candidate. Per-operation markers next to the cache limit automatic discovery to once every 15 minutes, including failed attempts. Discovery stops on a throttle, challenge or authentication error. Other CLI commands retain their normal pagination and retry behavior.

The runtime and baseline updater share a scanner for the classic client, including scripts loaded separately for Lists, Bookmarks and Home. Automatic capture repair saves a discovered candidate only after a successful read. The manual command below reports the operations found in public scripts under `refresh.found` and those retaining previous values or defaults under `refresh.unchanged`. A missing page or an unrelated script can lead to a fallback document within the existing limits. A verification prompt ends discovery. Conflicting declarations leave the previous mapping intact. Finding an ID does not establish that X will accept it.

```bash
bird query-ids --fresh --json
```

Exit codes:
- `0`: success
- `1`: runtime error (network/auth/etc)
- `2`: invalid usage/validation (e.g. bad `--user` handle)

## Version

`bird --version` prints `package.json` version plus current git sha when available, e.g. `0.3.0 (3df7969b)`.

## Media uploads

- Attach media with `--media` (repeatable) and optional `--alt` per item.
- Up to 4 images/GIFs, or 1 video (no mixing). Supported: jpg, jpeg, png, webp, gif, mp4, mov.
- Images/GIFs + 1 video supported (uploads via Twitter legacy upload endpoint + cookies; video may take longer to process).

Example:

```bash
bird tweet "hi" --media img.png --alt "desc"
```

## Development

```bash
cd ~/Projects/bird
pnpm install
pnpm run build       # dist/ + bun binary
pnpm run build:dist  # dist/ only
pnpm run build:binary

pnpm run dev tweet "Test"
pnpm run dev -- --plain check
pnpm test
pnpm run lint
```

### Maintaining the Codnova fork

This repository is the maintained source used by X Intelligence. Use Node 24.18.0 and pnpm 10 explicitly so local builds use the same lockfile semantics as CI:

```bash
cd /home/codiox/Dev/bird
fnm exec --using=24.18.0 corepack pnpm@10 install --frozen-lockfile
fnm exec --using=24.18.0 corepack pnpm@10 run lint
fnm exec --using=24.18.0 corepack pnpm@10 test
fnm exec --using=24.18.0 corepack pnpm@10 run build:dist
fnm exec --using=24.18.0 corepack pnpm@10 pack
```

Use a clean source checkout at the archive's pinned Bird revision. Record the full `git rev-parse HEAD` and SHA-256 of the inspected tarball (`sha256sum <tarball>`); a package version by itself does not identify fork-only changes. Do not compile into the running service's linked checkout during isolated verification. Build and package in a separate checkout, then verify `profile --help`, `whoami --help`, `bookmarks --help`, and `likes --help` (including `--capture-page`).

Inspect the generated tarball before installing it. A release package must contain `package.json`, `dist/cli.js`, required `dist/` assets, `README.md`, `CHANGELOG.md`, and `LICENSE`; its metadata must name this Codnova repository and declare the `bird` binary. Install only an inspected local tarball into the intended npm prefix. If installation or validation fails, leave collection paused and repair the local tarball/build; do not silently fall back to a public npm package.

Test the pinned `dist/cli.js` entry point with the archive's offline contract suite before enabling collection. Legacy standalone installations may retain a personal credential wrapper and query-ID cache. Keep these separate from the archive launcher's credentials and never log authentication data.

## Notes

- GraphQL uses internal X endpoints and can be rate limited (429).
- Query IDs rotate; refresh at runtime with `bird query-ids --fresh` (or update the baked baseline via `pnpm run graphql:update`).
