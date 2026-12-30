import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRuntimeQueryIdStore } from '../src/lib/runtime-query-ids.js';

describe('runtime-query-ids', () => {
  let cacheDir: string;
  beforeEach(async () => {
    cacheDir = await mkdtemp(path.join(os.tmpdir(), 'bird-runtime-ids-'));
  });
  afterEach(async () => {
    await rm(cacheDir, { recursive: true, force: true });
    vi.unstubAllGlobals();
    delete process.env.BIRD_QUERY_IDS_CACHE;
  });

  it('refreshes IDs by scanning discovered bundles and persists cache', async () => {
    const cachePath = path.join(cacheDir, 'query-ids.json');

    const html = `
      <html>
        <script src="https://abs.twimg.com/responsive-web/client-web/main.test.js"></script>
      </html>
    `;
    const js = [
      `e.exports={queryId:"AAA",operationName:"CreateTweet"}`,
      `e.exports={queryId:"BBB",operationName:"CreateRetweet"}`,
      `e.exports={queryId:"CCC",operationName:"FavoriteTweet"}`,
      `e.exports={queryId:"DDD",operationName:"TweetDetail"}`,
      `e.exports={queryId:"EEE",operationName:"SearchTimeline"}`,
      `e.exports={queryId:"FFF",operationName:"UserArticlesTweets"}`,
    ].join('\n');

    const fetchMock = vi.fn(async (url: string | URL) => {
      const asString = String(url);
      if (asString.startsWith('https://x.com/')) {
        return new Response(html, { status: 200 });
      }
      if (asString.startsWith('https://abs.twimg.com/')) {
        return new Response(js, { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);

    const store = createRuntimeQueryIdStore({
      cachePath,
      ttlMs: 1000,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const info = await store.refresh(
      ['CreateTweet', 'CreateRetweet', 'FavoriteTweet', 'TweetDetail', 'SearchTimeline', 'UserArticlesTweets'],
      { force: true },
    );

    expect(info?.snapshot.ids.CreateTweet).toBe('AAA');
    expect(info?.snapshot.ids.TweetDetail).toBe('DDD');
    expect(info?.cachePath).toBe(cachePath);

    const raw = await readFile(cachePath, 'utf8');
    const parsed = JSON.parse(raw) as { ids?: Record<string, string> };
    expect(parsed.ids?.SearchTimeline).toBe('EEE');
  });

  it('retains known but undiscovered IDs when refreshing part of a populated cache', async () => {
    const cachePath = path.join(cacheDir, 'query-ids.json');
    await writeFile(
      cachePath,
      JSON.stringify({
        fetchedAt: new Date(0).toISOString(),
        ttlMs: 1,
        ids: { CreateTweet: 'OLD', ListLatestTweetsTimeline: 'LIST', UserTweets: 'USER' },
        discovery: { pages: [], bundles: [] },
      }),
    );
    const fetchMock = vi.fn(async (url: string | URL) =>
      String(url).startsWith('https://x.com/')
        ? new Response('<script src="https://abs.twimg.com/responsive-web/client-web/main.test.js"></script>')
        : new Response('e.exports={queryId:"NEW",operationName:"CreateTweet"}'),
    );
    const store = createRuntimeQueryIdStore({ cachePath, fetchImpl: fetchMock as unknown as typeof fetch });
    const info = await store.refresh(['CreateTweet', 'UserTweets'], { force: true });
    expect(info?.snapshot.ids).toEqual({ CreateTweet: 'NEW', ListLatestTweetsTimeline: 'LIST', UserTweets: 'USER' });
    expect(info?.refreshedOperations).toEqual(['CreateTweet']);
    expect((await store.getSnapshotInfo())?.refreshedOperations).toBeUndefined();
    expect(JSON.parse(await readFile(cachePath, 'utf8'))).not.toHaveProperty('refreshedOperations');
    expect(info?.snapshot.updated?.UserTweets).toBe(new Date(0).toISOString());
    expect(info?.snapshot.updated?.ListLatestTweetsTimeline).toBe(new Date(0).toISOString());
    store.clearMemory();
    expect(await store.getQueryId('ListLatestTweetsTimeline')).toBe('LIST');
  });

  it('uses env cache path override and returns fresh snapshot without refreshing', async () => {
    const cachePath = path.join(cacheDir, 'query-ids-cache.json');
    process.env.BIRD_QUERY_IDS_CACHE = cachePath;

    const snapshot = {
      fetchedAt: new Date().toISOString(),
      ttlMs: 60_000,
      ids: { CreateTweet: 'AAA' },
      discovery: { pages: ['https://x.com/'], bundles: ['main.js'] },
    };
    await writeFile(cachePath, JSON.stringify(snapshot), 'utf8');

    const fetchMock = vi.fn();
    const store = createRuntimeQueryIdStore({ fetchImpl: fetchMock as unknown as typeof fetch });
    const info = await store.refresh(['CreateTweet']);

    expect(store.cachePath).toBe(cachePath);
    expect(info?.snapshot.ids.CreateTweet).toBe('AAA');
    expect(info?.refreshedOperations).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();

    store.clearMemory();
  });

  it('returns current snapshot when refresh finds no matching operations', async () => {
    const cachePath = path.join(cacheDir, 'query-ids.json');

    const snapshot = {
      fetchedAt: new Date(0).toISOString(),
      ttlMs: 1,
      ids: { CreateTweet: 'AAA' },
      discovery: { pages: ['https://x.com/'], bundles: ['main.test.js'] },
    };
    await writeFile(cachePath, JSON.stringify(snapshot), 'utf8');

    const html = `<script src="https://abs.twimg.com/responsive-web/client-web/main.test.js"></script>`;
    const js = 'console.log("no ops here")';

    const fetchMock = vi.fn(async (url: string | URL) => {
      const asString = String(url);
      if (asString.startsWith('https://x.com/')) {
        return new Response(html, { status: 200 });
      }
      if (asString.startsWith('https://abs.twimg.com/')) {
        return new Response(js, { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    const store = createRuntimeQueryIdStore({
      cachePath,
      ttlMs: 1,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const info = await store.refresh(['CreateTweet']);
    expect(info?.snapshot.ids.CreateTweet).toBe('AAA');
    expect(info?.refreshedOperations).toBeUndefined();
  });

  it('throws when no bundles can be discovered', async () => {
    const cachePath = path.join(cacheDir, 'query-ids.json');

    const fetchMock = vi.fn(async () => new Response('nope', { status: 500 }));

    const store = createRuntimeQueryIdStore({
      cachePath,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    await expect(store.refresh(['CreateTweet'], { force: true })).rejects.toThrow(
      'No client bundles discovered; x.com layout may have changed.',
    );
  });

  const host = 'https://abs.twimg.com/responsive-web/client-web/';
  const primary = 'https://x.com/i/tweetdeck';
  const main = `${host}main.123abc.js`;
  const firstPage = [
    `${host}vendor.abcd1234.js`,
    `${host}bundle.LoggedOutRoutes.abcd1234.js`,
    'https://abs.twimg.com/x-web/x-web/entry-client-logged-out-abc.js',
    main,
    main,
  ].join(' ');

  it('keeps validated winners separate from manual discoveries across process restarts', async () => {
    const cachePath = path.join(cacheDir, 'ids.json');
    const fetchMock = vi.fn(
      async (u: string) =>
        new Response(u === primary ? firstPage : 'e={queryId:"catalog",operationName:"SearchTimeline"}'),
    );
    const store = createRuntimeQueryIdStore({ cachePath, fetchImpl: fetchMock as unknown as typeof fetch });
    await store.remember('SearchTimeline', 'winner');
    await store.refresh(['SearchTimeline'], { force: true });
    const reloaded = createRuntimeQueryIdStore({ cachePath });
    expect((await reloaded.getSnapshotInfo())?.snapshot).toMatchObject({
      ids: { SearchTimeline: 'catalog' },
      verified: { SearchTimeline: 'winner' },
    });
    // Successfully reading with the newly discovered ID promotes it even
    // though the catalog itself was refreshed just now.
    await reloaded.remember('SearchTimeline', 'catalog');
    store.clearMemory();
    expect((await store.getSnapshotInfo())?.snapshot.verified).toEqual({ SearchTimeline: 'catalog' });
  });

  it('retains prior IDs when different scripts disagree and still accepts independent declarations', async () => {
    const cachePath = path.join(cacheDir, 'ids.json');
    const fetchMock = vi.fn(async (u: string) => {
      if (u === primary) {
        return new Response(`${firstPage} ${host}secondary.js ${host}tertiary.js`);
      }
      if (u === main) {
        return new Response('a={queryId:"first",operationName:"UserTweets"}');
      }
      if (u.endsWith('/secondary.js')) {
        return new Response('b={queryId:"second",operationName:"UserTweets"}');
      }
      return new Response('b={queryId:"first",operationName:"UserTweets"};c={queryId:"ok",operationName:"Likes"}');
    });
    const store = createRuntimeQueryIdStore({ cachePath, fetchImpl: fetchMock as unknown as typeof fetch });
    await store.remember('UserTweets', 'retained');
    const result = await store.refresh(['UserTweets', 'Likes'], { force: true });
    expect(result?.snapshot.ids).toEqual({ UserTweets: 'retained', Likes: 'ok' });
    expect(result?.refreshedOperations).toEqual(['Likes']);
  });

  it.each([
    'missing_page',
    'missing_script',
    'unrelated_script',
  ])('finds a usable fallback after %s within the capture transport', async (scenario) => {
    const unrelated = `${host}unrelated.js`;
    const fetchMock = vi.fn(async (u: string) => {
      if (u === primary) {
        return scenario === 'missing_page' ? new Response('', { status: 404 }) : new Response(unrelated);
      }
      if (u === unrelated) {
        return scenario === 'missing_script' ? new Response('', { status: 404 }) : new Response('/* other */');
      }
      return new Response(u === main ? 'a={queryId:"found",operationName:"UserTweets"}' : firstPage);
    });
    const store = createRuntimeQueryIdStore({ cachePath: path.join(cacheDir, 'ids.json') });
    const found = await store.refresh(['UserTweets'], {
      force: true,
      captureFetch: fetchMock as unknown as typeof fetch,
    });
    expect(found?.snapshot.ids.UserTweets).toBe('found');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      primary,
      ...(scenario === 'missing_page' ? [] : [unrelated]),
      'https://x.com/?lang=en',
      main,
    ]);
    expect(await store.getQueryId('UserTweets')).toBeNull();
  });

  it('aborts manual refresh on an HTTP 200 HTML verification prompt even after a partial discovery', async () => {
    const cachePath = path.join(cacheDir, 'ids.json');
    const fetchMock = vi.fn(async (u: string) => {
      if (u === primary) {
        return new Response(`${firstPage} ${host}secondary.js ${host}tertiary.js`);
      }
      if (u === main) {
        return new Response('a={queryId:"changed",operationName:"UserTweets"}');
      }
      return new Response('<html>Please verify your identity</html>', {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    });
    const store = createRuntimeQueryIdStore({ cachePath, fetchImpl: fetchMock as unknown as typeof fetch });
    await store.remember('UserTweets', 'prior');
    const previous = await readFile(cachePath, 'utf8');
    await expect(store.refresh(['UserTweets', 'Likes'], { force: true })).rejects.toMatchObject({
      code: 'verification_required',
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(await readFile(cachePath, 'utf8')).toBe(previous);
  });

  it('scans the classic main script first and never associates an adjacent operation or a Relay ID', async () => {
    const cachePath = path.join(cacheDir, 'ids.json');
    const fetchMock = vi.fn(async (u: string) => {
      if (u === primary) {
        return new Response(firstPage);
      }
      return new Response(
        [
          'a={operationName:"Stray"};b={queryId:"wrong"}',
          'c={queryId:"other"};d={operationName:"AlsoStray"}',
          'e={params:{id:"incompatible",metadata:{},name:"UserTweets",operationKind:"query"}}',
          'f={queryId:"not-valid?",operationName:"Likes"}',
          'g={queryId:"X",operationName:"Conflicting"};h={queryId:"Y",operationName:"Conflicting"}',
          'i={queryId:"classic_a",operationName:"UserTweetsAndReplies",metadata:{}}',
          'j={"operationName":"UserRepliesTimeline",operationType:"query",queryId:"classic_b"}',
        ].join('\n'),
      );
    });
    const store = createRuntimeQueryIdStore({ cachePath, fetchImpl: fetchMock as unknown as typeof fetch });
    await store.remember('UserTweets', 'verified');
    const result = await store.refresh(
      ['UserTweets', 'UserTweetsAndReplies', 'UserRepliesTimeline', 'Stray', 'AlsoStray', 'Conflicting', 'Likes'],
      { force: true },
    );
    expect(fetchMock.mock.calls.map(([u]) => u)).toEqual([primary, main]);
    expect(result?.snapshot.ids).toEqual({
      UserTweets: 'verified',
      UserTweetsAndReplies: 'classic_a',
      UserRepliesTimeline: 'classic_b',
    });
    expect(result?.snapshot.discovery).toEqual({ pages: [primary], bundles: ['main.123abc.js'] });
  });

  it('skips modern-only pages and uses a classic fallback page', async () => {
    const fetchMock = vi.fn(async (u: string) => {
      if (u === primary) {
        return new Response('https://abs.twimg.com/x-web/x-web/entry-client-logged-out-a.js');
      }
      return new Response(u === main ? 'e={queryId:"good",operationName:"UserTweets"}' : firstPage);
    });
    const store = createRuntimeQueryIdStore({
      cachePath: path.join(cacheDir, 'ids.json'),
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const info = await store.refresh(['UserTweets']);
    expect(info?.snapshot.ids.UserTweets).toBe('good');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([primary, 'https://x.com/?lang=en', main]);
  });

  const list = 'shared~JetfuelWrapper~bundle.AudioSpaceDetail~bundle.AudioSpaceDiscovery~bundle.NewTab';
  const home = 'shared~bundle.Compose~bundle.HomeTimeline~bundle.LoggedInMain';
  const bookmarks = 'shared~bundle.BookmarkFolders~bundle.Bookmarks~bundle.History';
  const manifest = `t.u=e=>(({1:"${list}",22:"${home}",39:"${bookmarks}",80:"unrelated"})[e]||e)+"."+({80:"eeeeeeee",22:"abcdef01",1:"12345678",39:"98765432"})[e]+"a.js"`;

  it.each([
    ['ListLatestTweetsTimeline', list, '12345678'],
    ['HomeLatestTimeline', home, 'abcdef01'],
    ['Bookmarks', bookmarks, '98765432'],
  ])('resolves %s in a matching lazy chunk with a two-fetch repair budget', async (operation, name, hash) => {
    const cachePath = path.join(cacheDir, 'ids.json');
    const replacement = `${host}${name}.${hash}a.js`;
    const fetchMock = vi.fn(
      async (u: string) =>
        new Response(
          u === primary ? `${firstPage} ${manifest}` : `module.exports={queryId:"found",operationName:"${operation}"}`,
        ),
    );
    const store = createRuntimeQueryIdStore({ cachePath });
    await store.remember(operation, 'last_good');
    const candidate = await store.refresh([operation], {
      force: true,
      captureFetch: fetchMock as unknown as typeof fetch,
    });
    expect(candidate?.snapshot.ids[operation]).toBe('found');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([primary, replacement]);
    expect(await store.getQueryId(operation)).toBe('last_good');
    expect(await createRuntimeQueryIdStore({ cachePath }).getQueryId(operation)).toBe('last_good');
  });

  it('does not request any more assets or save partial results after an explicit denial', async () => {
    const cachePath = path.join(cacheDir, 'ids.json');
    const fetchMock = vi.fn(async (u: string) => {
      if (u === primary) {
        return new Response(`${firstPage} ${manifest}`);
      }
      if (u === main) {
        return new Response('e={queryId:"changed",operationName:"UserTweets"}');
      }
      return new Response('', { status: 429 });
    });
    const store = createRuntimeQueryIdStore({ cachePath, fetchImpl: fetchMock as unknown as typeof fetch });
    await store.remember('UserTweets', 'prior');
    await expect(store.refresh(['UserTweets', 'Bookmarks', 'HomeTimeline'], { force: true })).rejects.toMatchObject({
      code: 'rate_limit',
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(await store.getQueryId('UserTweets')).toBe('prior');
  });
});
