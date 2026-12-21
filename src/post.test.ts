import { describe, expect, it } from 'vitest';
import { inlineMarker } from './format.js';
import { postInline, postSummary, STICKY_MARKER, type GhRunner } from './post.js';
import type { Finding, Result } from './types.js';

const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -10,3 +10,4 @@',
  ' const before = 1;',
  '+const added = 2;',
  ' const middle = 3;',
  ' const after = 4;',
  'diff --git a/src/gone.ts b/src/gone.ts',
  'deleted file mode 100644',
  '--- a/src/gone.ts',
  '+++ /dev/null',
  '@@ -1,2 +0,0 @@',
  '-export const old = 1;',
  '-export const old2 = 2;',
  '',
].join('\n');

const finding = (over: Partial<Finding> = {}): Finding => ({
  priority: 'P1',
  path: 'src/a.ts',
  line: 11,
  title: 'Missing guard',
  why: 'Throws when input is empty.',
  lens: 'general',
  check: 'Line 11 dereferences without checking.',
  ...over,
});

const result = (findings: Finding[] = [finding()]): Result => ({
  version: 1,
  head: '1111111111111111111111111111111111111111',
  score: findings.length > 0 ? 3 : 5,
  findings,
  dropped: [],
  coverage: { files: 2, reviewed: 2, cached: 0, failed: [] },
  files: [],
  tools: ['read'],
  sources: [],
  usage: { ms: 1200, runs: 2, tokens: 0, usd: 0.05 },
});

describe('postSummary', () => {
  it('posts a new sticky comment when the viewer has none yet, ignoring spoofed markers from other users', async () => {
    const calls: { args: readonly string[]; stdin?: string }[] = [];
    const gh: GhRunner = async (args, stdin) => {
      calls.push({ args, ...(stdin !== undefined ? { stdin } : {}) });
      if (args[0] === 'api' && args[1] === 'user') return 'alice\n';
      if (args.includes('--paginate')) {
        return JSON.stringify([
          [{ id: 7, user: { login: 'mallory' }, body: `${STICKY_MARKER}\nspoofed` }],
          [{ id: 8, user: { login: 'alice' }, body: 'unrelated comment' }],
        ]);
      }
      return JSON.stringify({ html_url: 'https://github.com/o/r/pull/42#issuecomment-99' });
    };

    const posted = await postSummary({ repo: 'o/r', number: '42' }, result(), gh);
    expect(posted).toEqual({ mode: 'summary', url: 'https://github.com/o/r/pull/42#issuecomment-99', updated: false });
    const postCall = calls.at(-1);
    expect(postCall?.args).toEqual(['api', '-X', 'POST', 'repos/o/r/issues/42/comments', '--input', '-']);
    const body = (JSON.parse(postCall?.stdin ?? '{}') as { body: string }).body;
    expect(body.startsWith(`${STICKY_MARKER}\n## Confidence Score: 3/5`)).toBe(true);
    expect(body).toContain('`[verified]`');
    expect(body).not.toContain('Second look: Line 11 dereferences');
  });

  it('updates the viewer latest sticky comment in place on re-runs', async () => {
    const calls: { args: readonly string[]; stdin?: string }[] = [];
    const gh: GhRunner = async (args, stdin) => {
      calls.push({ args, ...(stdin !== undefined ? { stdin } : {}) });
      if (args[1] === 'user') return 'alice\n';
      if (args.includes('--paginate')) {
        return JSON.stringify([
          { id: 10, user: { login: 'alice' }, body: `${STICKY_MARKER}\nold 1` },
          { id: 20, user: { login: 'alice' }, body: `${STICKY_MARKER}\nold 2` },
        ]);
      }
      return JSON.stringify({ html_url: 'https://github.com/o/r/pull/42#issuecomment-20' });
    };

    const posted = await postSummary({ repo: 'o/r', number: '42' }, result([]), gh, { verbose: true });
    expect(posted).toEqual({ mode: 'summary', url: 'https://github.com/o/r/pull/42#issuecomment-20', updated: true });
    expect(calls.at(-1)?.args).toEqual(['api', '-X', 'PATCH', 'repos/o/r/issues/comments/20', '--input', '-']);
  });
});

describe('postInline', () => {
  const page = (nodes: unknown[]) => {
    const reviewThreads = { nodes, pageInfo: { hasNextPage: false } };
    return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads } } } });
  };

  it.each([
    null,
    {},
    { isResolved: 'false' },
    { isResolved: null, comments: { nodes: [{ body: 'ok' }] } },
    { isResolved: false },
    { isResolved: false, comments: { nodes: [] } },
    { isResolved: false, comments: { nodes: { 0: { body: 'ok' } } } },
    { isResolved: false, comments: { nodes: [null] } },
    { isResolved: false, comments: { nodes: [{}] } },
    { isResolved: false, comments: { nodes: [{ body: null }] } },
    { isResolved: false, comments: { nodes: [{ body: 42 }] } },
    { isResolved: false, comments: { nodes: [{ body: '  ' }] } },
  ])('refuses a malformed thread %j before writing', async (thread) => {
    let writes = 0;
    const gh: GhRunner = async (args) => {
      if (args[1] === 'graphql') return page([thread]);
      writes++;
      return '{}';
    };
    await expect(postInline({ repo: 'o/r', number: '42' }, result(), DIFF, gh)).rejects.toThrow(/thread/i);
    expect(writes).toBe(0);
  });

  it('accepts an empty thread list and only publishes explicitly chosen preference notes', async () => {
    const note = finding({ type: 'style', preference: 'private-id', title: 'Personal note' });
    const outside = { ...note, line: 20, title: 'Personal fallback' };
    const report = result([finding(), note, outside]);
    report.sources = ['AGENTS.md'];
    report.preferences = [{ id: 'private-id', paths: ['private-path'], hash: 'private-hash' }];
    const payloads: string[] = [];
    const gh: GhRunner = async (args, stdin) => {
      if (args[1] === 'graphql') return page([]);
      payloads.push(stdin ?? '');
      return '{}';
    };
    const pr = { repo: 'o/r', number: '42' };
    await postInline(pr, report, DIFF, gh);
    await postInline(pr, report, DIFF, gh, { findings: [note, outside] });
    expect(payloads[0]).toContain('Missing guard');
    expect(payloads[0]).not.toMatch(/Personal|private-/);
    expect(payloads[1]).toContain('Personal note');
    expect(payloads[1]).toContain('Personal fallback');
    expect(payloads[1]).not.toContain('private-');
  });

  it.each([undefined, {}, { hasNextPage: null }, { hasNextPage: 'false' }, { hasNextPage: true }])(
    'refuses an incomplete thread page %j',
    async (pageInfo) => {
      let writes = 0;
      const gh: GhRunner = async (args) => {
        if (args[1] === 'graphql')
          return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo } } } } });
        writes++;
        return '{}';
      };
      await expect(postInline({ repo: 'o/r', number: '42' }, result(), DIFF, gh)).rejects.toThrow(/thread/i);
      expect(writes).toBe(0);
    },
  );
  it('posts hunk findings inline, skips already-open duplicates, and puts non-hunk findings in the review body', async () => {
    const fInHunk = finding({ line: 11, title: 'In hunk bug' });
    const fDup = finding({ line: 12, title: 'Already open bug' });
    const fContext = finding({ line: 20, title: 'Outside hunk context bug' });
    const fDeleted = finding({ path: 'src/gone.ts', line: 1, title: 'Deleted file bug' });

    const calls: { args: readonly string[]; stdin?: string }[] = [];
    const gh: GhRunner = async (args, stdin) => {
      calls.push({ args, ...(stdin !== undefined ? { stdin } : {}) });
      if (args[1] === 'graphql') {
        return JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    { isResolved: false, comments: { nodes: [{ body: `${inlineMarker(fDup)}\nopen` }] } },
                    // Resolved threads do not suppress re-posting if the bug returns.
                    { isResolved: true, comments: { nodes: [{ body: `${inlineMarker(fInHunk)}\nresolved` }] } },
                  ],
                },
              },
            },
          },
        });
      }
      return JSON.stringify({ html_url: 'https://github.com/o/r/pull/42#pullrequestreview-77' });
    };

    const posted = await postInline(
      { repo: 'o/r', number: '42' },
      result([fInHunk, fDup, fContext, fDeleted]),
      DIFF,
      gh,
    );
    expect(posted).toEqual({
      mode: 'inline',
      url: 'https://github.com/o/r/pull/42#pullrequestreview-77',
      posted: 1,
      skipped: 1,
      fallback: 2,
    });

    const reviewCall = calls.at(-1);
    expect(reviewCall?.args).toEqual(['api', '-X', 'POST', 'repos/o/r/pulls/42/reviews', '--input', '-']);
    const payload = JSON.parse(reviewCall?.stdin ?? '{}') as {
      commit_id: string;
      event: string;
      body: string;
      comments: { path: string; line: number; side: string; body: string }[];
    };
    expect(payload.commit_id).toBe('1111111111111111111111111111111111111111');
    expect(payload.event).toBe('COMMENT');
    expect(payload.comments).toHaveLength(1);
    expect(payload.comments[0]).toMatchObject({ path: 'src/a.ts', line: 11, side: 'RIGHT' });
    expect(payload.comments[0]?.body).toContain(inlineMarker(fInHunk));
    expect(payload.comments[0]?.body).toContain('**P1** `[verified]` **In hunk bug**');
    // Fallback findings appear in the review summary body; inline findings do not duplicate there.
    expect(payload.body).toContain('Posted 1 inline comment. Skipped 1 already-open thread.');
    expect(payload.body).toContain('Outside hunk context bug');
    expect(payload.body).toContain('Deleted file bug');
    expect(payload.body).not.toContain('In hunk bug');
  });

  it('deduplicates against already-open legacy markers when a finding now carries a code-anchored id', async () => {
    const legacy = finding({ line: 11, title: 'In hunk bug' });
    const withId = { ...legacy, id: 'abcdef123456' };
    expect(inlineMarker(withId)).toBe('<!-- secondlook:abcdef123456 -->');
    expect(inlineMarker(withId)).not.toBe(inlineMarker(legacy));
    const postedPayloads: string[] = [];
    const gh: GhRunner = async (args, stdin) => {
      if (args[1] === 'graphql') {
        return JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  // Existing thread on GitHub was posted before `finding.id` existed.
                  nodes: [{ isResolved: false, comments: { nodes: [{ body: `${inlineMarker(legacy)}\nold` }] } }],
                },
              },
            },
          },
        });
      }
      postedPayloads.push(stdin ?? '');
      return JSON.stringify({ html_url: 'https://github.com/o/r/pull/42#pullrequestreview-88' });
    };

    const posted = await postInline({ repo: 'o/r', number: '42' }, result([withId]), DIFF, gh);
    expect(posted).toMatchObject({ mode: 'inline', posted: 0, skipped: 1, fallback: 0 });
    expect(JSON.parse(postedPayloads[0] ?? '{}')).not.toHaveProperty('comments');
  });
});
