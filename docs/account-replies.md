# Reading a profile’s Replies tab

For one page of replies by a known account, use its verified numeric ID and a signed-in session with access to the timeline.

```sh
BIRD_CAPTURE_METRICS=1 bird user-tweets HANDLE --user-id NUMERIC_ID \
  --capture-page --replies-only --json-full
```

Library callers use a client with `captureMode: true` and call
`getUserTweetsPaged(id, 20, { capturePage: true, repliesOnly: true })`.

| Selection | Operation | What it reads |
| --- | --- | --- |
| Default | `UserTweets` | Ordinary account timeline |
| `--replies-only` | `UserRepliesTimeline` | Dedicated Replies tab, including conversation context |
| `--include-replies` | `UserTweetsAndReplies` | Older combined timeline experiment, which returned 404 in live tests |

The two comparison flags are mutually exclusive. Both require `--capture-page` and `--user-id`. The handle is a display label. Each comparison makes at most one request, skips the profile lookup and requests at most 20 items. A failed request ends the comparison. Bird never silently substitutes another timeline, tries another query ID or starts a discovery scan during that comparison. Keep each operation’s cursors and checkpoints separate.

## Reading the result

Check the exit status, `pageOutcome` and `timelineVariant` before comparing posts. A preflight failure can occur before Bird selects an operation. A failed comparison can include `profileFailure` to distinguish an empty 404, another HTTP 404 and an explicit query rejection. An empty 404 alone cannot identify the cause.

On a valid `UserRepliesTimeline` page, use `replyPostIds` to select the account’s own replies from `tweets`. The full page may contain more than 20 posts. It can include parents and other participants. A matching author and reply target can qualify inside a conversation. Bird excludes pins, promotions, reposts and other authors from the reply count. It rejects conflicting identities or reply targets. The `firstPage` field is false when a cursor was supplied. An explicit bottom is required to report the end of the Replies tab.

Use `replyEntryIds` for the positions of direct or focal replies in provider order. It is a subset of `replyPostIds`. A reply that appears as an older conversation parent can still be useful to archive. It cannot establish how far the page traversed. No reliable positions means no reliable date boundary. An unavailable author inside a linked quote, repost or parent can leave a partial page. Do not mark the requested account unavailable from that error alone.

Supply `--cursor` only with the same operation and numeric account. A shared library client can read another page using the returned cursor. Each page gets its own query ID candidates while the attempt ceiling and deadline remain shared. When the first page is rejected, stop the comparison and inspect the operation. Do not infer that an account was deleted.

Compare exact IDs for the same numeric author over the overlapping time interval. On a continuing page exclude the oldest second, which may straddle two pages. Missing posts outside the overlap say nothing about coverage. One page cannot establish complete history.

## Compatibility and evidence

The [classic X client](https://abs.twimg.com/responsive-web/client-web/main.b0524d472895dea6a.js) supplied the dedicated operation. On December 27, 2026 two successive live pages returned HTTP 200. The first included 20 authored replies and 20 other conversation posts. The second returned 20 additional older replies, with no overlap. X assigned conversation IDs distinct from both posts. Replaying the second response confirmed all 20 positions using ordered metadata, the required row and its parent link. A separate grouped search returned the same seven replies for the shared UTC day. The combined operation returned 404 even with the ID found in the public client. Its availability remains unresolved.

The capture parser also recognizes the newer profile envelopes used by the [Replies tab](https://abs.twimg.com/x-web/x-web/assets/c2a82b158a4f3.js) and [All tab](https://abs.twimg.com/x-web/x-web/assets/c4a4de9e4114a.js). Fixture tests check that the profile identity and requested tab agree, including when a screen name changes hands. Live requests still use the classic numeric-ID interface. Never use a query ID from a different client just because the operation names match.

Run the offline checks with `pnpm exec vitest run tests/commands.capture-page.test.ts tests/profile-timeline.test.ts tests/capture-boundaries.test.ts`.
