# Comparing account timelines

The archive can sample one page from the account’s replies tab. Ordinary
`user-tweets` calls continue to use `UserTweets`.

```sh
BIRD_CAPTURE_METRICS=1 bird user-tweets HANDLE --user-id NUMERIC_ID \
  --capture-page --include-replies --json-full
```

Use a previously verified numeric account ID. The handle is a display label.
The command requires a signed-in account with access to the timeline. Pass
both `--capture-page` and `--user-id` so the command can skip the profile
lookup. Library callers use a client with `captureMode: true` and call
`getUserTweetsPaged(id, 20, { capturePage: true, includeReplies: true })`.

## Request and response

Bird makes at most one upstream request. It uses the same transport limits,
identity checks, parsing rules and error categories as ordinary account
capture. It requests up to 20 records and returns the entire page, which may
include additional conversation context. If X rejects the operation, the
comparison ends immediately. There is no second query ID attempt, discovery
scan, or retry through the default timeline.

The capture envelope for this operation includes
`"timelineVariant": "UserTweetsAndReplies"`. A preflight failure such as
missing credentials can occur before an operation is selected. Check the
exit status, outcome and variant before using a comparison. Keep the two
timelines’ cursors and checkpoints separate.

## Evaluating the sample

Compare distinct post IDs for the same numeric author over the overlapping
time interval. Exclude `pinnedPostIds` and `contextPostIds`. Treat
`threadPostIds` separately because conversations can include older parents
and other authors. A thread row with a matching author and a reply target
can provide evidence of a reply. Check how many ordinary posts and replies
each method finds, along with the request cost. A single page cannot
establish that a timeline is complete.

The initial query ID, variables and response path come from the
[public X web client](https://abs.twimg.com/responsive-web/client-web/main.3d2ae552387d4bfca.js)
referenced by a previous Bird discovery run. Operation IDs can rotate.
Validate availability through a budgeted sample before widening deployment.

Run the offline fixtures with
`pnpm exec vitest run tests/commands.capture-page.test.ts tests/twitter-client.user-tweets.test.ts`.
