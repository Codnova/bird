import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureTimelinePage } from '../src/lib/capture-page.js';
import { captureStructure, decodeCaptureStructure } from '../src/lib/capture-structure.js';

const options = { quoteDepth: 0 };
const add = (...entries: unknown[]) => ({ type: 'TimelineAddEntries', entries });
const bottom = (value: string) => ({ content: { cursorType: 'Bottom', value } });
const tweet = (id: string, author: string, text: string) => ({
  entryId: `tweet-${id}`,
  content: {
    itemContent: {
      tweet_results: {
        result: {
          rest_id: id,
          legacy: { id_str: id, user_id_str: author, full_text: text },
          core: { user_results: { result: { rest_id: author, legacy: { screen_name: text } } } },
        },
      },
    },
  },
});

function replay(input: unknown) {
  const decoded = decodeCaptureStructure(input);
  const { timeline, errors, requestCursor, root } = decoded;
  const instructions = (root as { instructions?: unknown })?.instructions;
  return {
    decoded,
    parsed: captureTimelinePage(
      instructions,
      requestCursor,
      options,
      timeline === 'list' ? undefined : timeline,
      errors,
    ),
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('offline structural capture', () => {
  it('leaves ordinary pages and default diagnostics untouched', () => {
    vi.stubEnv('BIRD_CAPTURE_SHAPES', '');
    const page = [add(tweet('89', '33', 'post'), { content: {} })];
    const plain = captureTimelinePage(page, undefined, options);
    expect(plain.pageDiagnostic?.structure).toBeUndefined();
    vi.stubEnv('BIRD_CAPTURE_SHAPES', '1');
    const traced = captureTimelinePage(page, undefined, options);
    expect(traced.pageDiagnostic?.structure).toBeDefined();
    delete traced.pageDiagnostic?.structure;
    expect(traced).toEqual(plain);
    expect(captureTimelinePage([add(bottom('private'))], undefined, options).pageDiagnostic).toBeUndefined();
  });

  it('distinguishes layouts even when both have the same normalized failure reason and counts', () => {
    vi.stubEnv('BIRD_CAPTURE_SHAPES', '1');
    const a = captureTimelinePage([{ type: 'private', privateName: ['body'] }], undefined, options);
    const b = captureTimelinePage([{ type: 'private', anotherName: { body: 'body' } }], undefined, options);
    expect(a.pageDiagnostic?.reason).toBe('malformed_instructions');
    expect(b.pageDiagnostic?.reason).toBe(a.pageDiagnostic?.reason);
    expect(a.pageDiagnostic?.entryCount).toBe(0);
    expect(b.pageDiagnostic?.entryCount).toBe(0);
    expect(a.pageDiagnostic?.structure).not.toEqual(b.pageDiagnostic?.structure);
    const { parsed, decoded } = replay(a.pageDiagnostic?.structure);
    expect(parsed.pageDiagnostic?.reason).toBe('malformed_instructions');
    expect(decoded.root).toEqual({ instructions: [{ type: 'sample', unknown1: [] }] });
  });

  it('projects only the known wrapper path if instructions disappeared upstream', () => {
    vi.stubEnv('BIRD_CAPTURE_SHAPES', '1');
    const envelope = {
      data: { list: { tweets_timeline: { timeline: { secretKey: { post: 'secret' } } } } },
      errors: [{ message: 'secret' }],
      instructions: [add(bottom('wrong route'))],
    };
    const page = captureTimelinePage(undefined, undefined, options, undefined, false, envelope);
    const { decoded, parsed } = replay(page.pageDiagnostic?.structure);
    expect(decoded.root).toMatchObject({
      envelope: { data: { list: { tweets_timeline: { timeline: { unknown1: {} } } } } },
    });
    expect(JSON.stringify(decoded)).not.toContain('secret');
    expect(parsed.pageDiagnostic?.reason).toBe('missing_instructions');
  });

  it('replays repeated cursors and identity conflicts without disclosing any values', () => {
    vi.stubEnv('BIRD_CAPTURE_SHAPES', '1');
    const sample = (id: string, author: string, text: string, cursor: string) =>
      captureTimelinePage([add(tweet(id, author, text), bottom(cursor))], cursor, options, 'account');
    const page = sample('56913515', '9268413714', 'sensitive-person', 'private-cursor');
    const sameShape = sample('6789', '9999', 'someone', 'alternate');
    expect(page.pageDiagnostic?.structure).toEqual(sameShape.pageDiagnostic?.structure);
    const { decoded, parsed } = replay(page.pageDiagnostic?.structure);
    expect(parsed.pageOutcome).toBe('stalled');
    expect(parsed.tweets).toHaveLength(1);
    for (const forbidden of ['56913515', '9268413714', 'sensitive-person', 'private-cursor']) {
      expect(JSON.stringify(decoded)).not.toContain(forbidden);
    }
    const conflict = captureTimelinePage(
      [add(tweet('123', '234', 'private'), tweet('123', '345', 'private'))],
      undefined,
      options,
      'likes',
    );
    expect(replay(conflict.pageDiagnostic?.structure).parsed.pageDiagnostic?.reason).toBe('conflicting_identity');
  });

  it('preserves contradictory search cursor evidence and optional-error classification', () => {
    vi.stubEnv('BIRD_CAPTURE_SHAPES', '1');
    const page = [
      add({ content: { cursorType: 'Top', value: 'private' } }, bottom('secret')),
      { type: 'TimelineTerminateTimeline', direction: 'Bottom' },
    ];
    const search = captureTimelinePage(page, undefined, options, 'search');
    const result = replay(search.pageDiagnostic?.structure);
    expect(result.parsed.pageDiagnostic).toMatchObject({ reason: 'conflicting_cursors', emptySearchBoundary: true });
    const optional = captureTimelinePage([add(bottom('next'))], undefined, options, 'bookmarks', [
      { message: 'secret' },
    ]);
    expect(replay(optional.pageDiagnostic?.structure).parsed.pageDiagnostic?.reason).toBe('optional_field_error');
  });

  it('bounds output, isolates malformed tail entries and never fails a capture over diagnostics', () => {
    vi.stubEnv('BIRD_CAPTURE_SHAPES', '1');
    const large = [
      add(...Array.from({ length: 500 }, (_, n) => tweet(String(1000 + n), '500', 'ok')), { content: { secret: [] } }),
    ];
    const page = captureTimelinePage(large, undefined, options);
    expect(page.tweets).toHaveLength(500);
    const { decoded, parsed } = replay(page.pageDiagnostic?.structure);
    expect(decoded.trimmed).toBe(true);
    expect(parsed.pageDiagnostic?.reason).toBe('malformed_instructions');
    const cycle: unknown[] = [];
    cycle.push(cycle);
    const shape = captureStructure([cycle, ...large], 'bookmarks', undefined, false).structure;
    expect(shape?.length).toBeLessThanOrEqual(2048);
    expect(decodeCaptureStructure(shape).trimmed).toBe(true);
    const unreadable = Object.defineProperty({}, 'entryId', {
      get: () => {
        throw new Error('sensitive');
      },
    });
    expect(captureStructure([unreadable], undefined, undefined, false)).toEqual({});
  });

  it('rejects corrupt, nested, excessively deep or oversized structures', () => {
    const empty = [1, 1, 0, 0, 0, 6, 1, 0, 5, 0];
    expect(replay(empty).parsed.pageDiagnostic?.reason).toBe('empty_instructions');
    for (const input of [
      null,
      {},
      [],
      [2, ...empty.slice(1)],
      [1, 10, 0, 0, 0, 0],
      empty.slice(0, -1),
      [1, 0, 0, 0, 0, 6, 1, 999, 0],
      [...empty, 0],
      [...empty, 'secret'],
      [...empty, [1]],
      [1, 0, 0, 0, 0, ...Array(50).fill([5, 1]).flat(), 0],
      Array(2049).fill(0),
    ]) {
      expect(() => decodeCaptureStructure(input)).toThrow('Invalid or unsupported capture structure');
    }
  });
});
