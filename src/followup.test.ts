import { describe, expect, it } from 'vitest';
import { review } from './review.js';
import type { Host, Priority, Result, RunRequest } from './types.js';

/** A new file whose lines are the ones given, starting at line 1. */
const added = (path: string, lines: readonly string[]) => `diff --git a/${path} b/${path}
new file mode 100644
--- /dev/null
+++ b/${path}
@@ -0,0 +1,${lines.length} @@
${lines.map((line) => `+${line}\n`).join('')}`;

const body = (name: string, count = 40) => Array.from({ length: count }, (_, i) => `${name}Step${i + 1}();`);

const isRecheck = (request: RunRequest) => request.prompt.includes('An earlier review reported');
/** How many numbered findings a prompt lists. */
const asked = (request: RunRequest) => [...request.prompt.matchAll(/^\d+\. (?:\[P\d\] )?\S+:\d+ /gm)].length;

const bug = (path: string, line: number, extra: object = {}) => ({
  priority: 'P1' as Priority,
  path,
  line,
  title: `Problem at ${path} ${line}`,
  why: `Line ${line} breaks`,
  ...extra,
});

interface Script {
  /** What the general reviewer reports on each call. */
  find: (request: RunRequest) => object[];
  /** Whether earlier finding `n` is still there. */
  holds?: (n: number, request: RunRequest) => object;
  recheck?: Error | object;
}

function scripted({ find, holds, recheck }: Script) {
  const calls: RunRequest[] = [];
  const host: Host = {
    tools: ['read'],
    readBase: async () => undefined,
    run: async (request) => {
      calls.push(request);
      if (request.lens === 'general') return { text: JSON.stringify({ findings: find(request) }) };
      if (request.lens !== 'verify') return { text: '{"findings":[]}' };
      if (isRecheck(request) && recheck instanceof Error) throw recheck;
      if (isRecheck(request) && recheck) return { text: JSON.stringify(recheck) };
      const each = (reply: (n: number) => object) => Array.from({ length: asked(request) }, (_, i) => reply(i + 1));
      const answer = isRecheck(request)
        ? { verdicts: each((n) => ({ n, keep: false, why: 'fixed by the edit', ...holds?.(n, request) })) }
        : { findings: each((n) => ({ n, block: 99, mention: 99, why: 'reachable' })) };
      return { text: JSON.stringify(answer) };
    },
  };
  return { host, calls };
}

const blockers = (result: Result) => result.findings.filter((f) => f.priority !== 'P2');

describe('reviewing again after fixing what was reported', () => {
  it('settles instead of finding two more old problems on every run', async () => {
    // The complaint this file exists for: a reviewer that always finds something else in code it already read.
    let next = 1;
    const { host } = scripted({
      find: () => [bug('src/a.ts', next++ * 10), bug('src/a.ts', next++ * 10)],
    });
    let lines = body('a', 100);
    let prior: Result | undefined;
    const scores: number[] = [];
    for (let round = 0; round < 4; round++) {
      const result: Result = await review(
        { diff: added('src/a.ts', lines), head: `head-${round}`, ...(prior ? { prior } : {}) },
        host,
      );
      scores.push(result.score);
      // The author fixes every blocker, each on its own line.
      lines = lines.map((line, i) =>
        blockers(result).some((f) => f.line === i + 1) ? `${line} // fixed ${round}` : line,
      );
      prior = result;
    }
    expect(scores[0]).toBeLessThan(5);
    expect(scores.slice(1)).toEqual([5, 5, 5]);
  });

  /** A first review with one confirmed blocker at line 20 of a.ts, beside a clean b.ts. */
  const first = async (extra: object = {}) =>
    review(
      { diff: added('src/a.ts', body('a')) + added('src/b.ts', body('b')), head: 'one', ...extra },
      scripted({ find: () => [bug('src/a.ts', 20)] }).host,
    );
  const edit = (lines: string[], line: number, text = 'edited();') => lines.map((l, i) => (i === line - 1 ? text : l));

  it('keeps a finding the author did not fix, even when no reviewer mentions it again', async () => {
    const prior = await first();
    const { host, calls } = scripted({ find: () => [], holds: () => ({ keep: true, why: 'still there', line: 21 }) });
    // Another file is edited, and a line is added above the bug.
    const diff = added('src/a.ts', ['top();', ...body('a')]) + added('src/b.ts', edit(body('b'), 5));
    const next = await review({ diff, head: 'two', prior }, host);
    expect(next.findings).toMatchObject([{ id: prior.findings[0]!.id, title: 'Problem at src/a.ts 20', line: 21 }]);
    expect(next.score).toBe(prior.score);
    expect(next.dropped).toEqual([]);
    const recheck = calls.find(isRecheck)!;
    expect(recheck.lens).toBe('verify');
    expect(recheck.prompt).toContain('1. [P1] src/a.ts:21 Problem at src/a.ts 20');
    expect(recheck.prompt).toContain('"src/b.ts": 5');
    // It is not edited in place: the caller still has the review it passed in.
    expect(prior.findings[0]).toMatchObject({ line: 20 });
  });

  it('says what fixed a finding, and tells reviewers which lines are open', async () => {
    const prior = await first();
    const { host, calls } = scripted({ find: () => [] });
    const diff = added('src/a.ts', edit(body('a'), 20)) + added('src/b.ts', body('b'));
    const next = await review({ diff, head: 'two', prior }, host);
    expect(next).toMatchObject({ score: 5, findings: [], coverage: { files: 2, reviewed: 1, cached: 1 } });
    expect(next.dropped).toMatchObject([{ reason: 'fixed since the last review: fixed by the edit' }]);
    const discovery = calls.find((call) => call.lens === 'general')!.prompt;
    expect(discovery).toContain('"src/a.ts": 20');
    expect(discovery).toContain('Do not report them again');
    // With tools a reviewer can open any file, so only the edited one is sent.
    expect(discovery).not.toContain('+++ b/src/b.ts');
  });

  it('still counts a new bug in an edit, and one an edit causes somewhere else', async () => {
    const prior = await first();
    const { host } = scripted({
      find: () => [
        bug('src/a.ts', 20),
        bug('src/a.ts', 35, { causedBy: { path: 'src/a.ts', line: 20 } }),
        bug('src/a.ts', 5),
        bug('src/a.ts', 8, { causedBy: { path: 'src/a.ts', line: 9 } }),
      ],
    });
    const diff = added('src/a.ts', edit(body('a'), 20)) + added('src/b.ts', body('b'));
    const next = await review({ diff, head: 'two', prior }, host);
    expect(next.findings.map((f) => f.line)).toEqual([20, 35]);
    expect(next.dropped.filter((d) => d.reason === 'in code the last review already covered')).toHaveLength(2);
    expect(next.findings[0]!.id).toBeDefined();
  });

  it('tells the lead reviewer what is still open, so the same bug is not counted twice', async () => {
    const lines = body('a');
    const first = await review(
      { diff: added('src/a.ts', lines), head: 'one' },
      scripted({ find: () => [bug('src/a.ts', 10)] }).host,
    );
    const { host, calls } = scripted({
      find: () => [bug('src/a.ts', 30, { title: 'The same thing, seen from its caller' })],
      holds: () => ({ keep: true, why: 'still there' }),
    });
    await review(
      {
        diff: added(
          'src/a.ts',
          lines.map((line, i) => (i === 29 ? 'tried to fix it here();' : line)),
        ),
        head: 'two',
        prior: first,
      },
      host,
    );
    const lead = calls.find((call) => call.prompt.startsWith('Several reviewers'))!.prompt;
    expect(lead).toContain('still open. A report of the same problem gets 0 for both numbers');
    expect(lead).toContain('- src/a.ts:10 Problem at src/a.ts 10');
  });

  it('reopens old code only for something severe that the second look confirms', async () => {
    const prior = await first();
    const diff = added('src/a.ts', edit(body('a'), 20)) + added('src/b.ts', body('b'));
    const find = () => [bug('src/a.ts', 5, { priority: 'P0' })];
    const confirmed = await review({ diff, head: 'two', prior }, scripted({ find }).host);
    expect(confirmed.findings).toMatchObject([{ priority: 'P0', line: 5 }]);
    const { host } = scripted({ find });
    const run = host.run;
    host.run = async (request) =>
      request.lens === 'verify' && !isRecheck(request)
        ? { text: '{"findings":[{"n":1,"block":0,"mention":99,"why":"minor"}]}' }
        : run(request);
    const downgraded = await review({ diff, head: 'two', prior }, host);
    expect(downgraded).toMatchObject({ score: 5, findings: [] });
  });

  it('treats a rebase as no change at all', async () => {
    const prior = await first();
    const { host, calls } = scripted({ find: () => [bug('src/b.ts', 3)] });
    const file = (start: number, above: string) =>
      `diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -${start},2 +${start},3 @@\n ${above}\n+const added = compute();\n end();\n`;
    const once = await review(
      { diff: file(10, 'old();'), head: 'one' },
      scripted({ find: () => [bug('x.ts', 11)] }).host,
    );
    const rebased = await review({ diff: file(90, 'moved();'), head: 'two', prior: once }, host);
    expect(calls).toEqual([]);
    expect(rebased.findings).toMatchObject([{ id: once.findings[0]!.id, line: 91 }]);
    expect(rebased).toMatchObject({ score: once.score, coverage: { cached: 1, reviewed: 0 } });
    expect(prior.setup).toBeDefined();
  });

  it('counts taking a line out as an edit', async () => {
    const guarded = [...body('a', 10), 'if (!allowed) return;', ...body('z', 10)];
    const prior = await review({ diff: added('src/a.ts', guarded), head: 'one' }, scripted({ find: () => [] }).host);
    const { host } = scripted({ find: () => [bug('src/a.ts', 11)] });
    const diff = added(
      'src/a.ts',
      guarded.filter((_, i) => i !== 10),
    );
    expect((await review({ diff, head: 'two', prior }, host)).findings).toMatchObject([{ line: 11 }]);
  });

  it.each([
    ['throws', new Error('overloaded')],
    ['skips a finding', { verdicts: [] }],
  ])('does not take a recheck that %s for a fix, and asks again next time', async (_, recheck) => {
    const prior = await first();
    const diff = added('src/a.ts', edit(body('a'), 20)) + added('src/b.ts', body('b'));
    const broken = await review({ diff, head: 'two', prior }, scripted({ find: () => [], recheck }).host);
    expect(broken.findings).toMatchObject([{ id: prior.findings[0]!.id, priority: 'P1' }]);
    expect(broken.coverage.failed).toMatchObject([{ lens: 'verify' }]);
    expect(broken.score).toBeLessThanOrEqual(3);
    const { host, calls } = scripted({ find: () => [] });
    const retried = await review({ diff, head: 'two', prior: broken }, host);
    expect(calls.some(isRecheck)).toBe(true);
    expect(retried).toMatchObject({ score: 5, findings: [] });
  });

  it('keeps edits open when the reviewer that should read them fails', async () => {
    const prior = await first();
    const diff = added('src/a.ts', edit(body('a'), 20)) + added('src/b.ts', body('b'));
    const { host } = scripted({ find: () => [] });
    const run = host.run;
    host.run = async (request) => {
      if (request.lens === 'general') throw new Error('overloaded');
      return run(request);
    };
    const broken = await review({ diff, head: 'two', prior }, host);
    expect(broken.coverage).toMatchObject({ reviewed: 0, cached: 1 });
    const retried = await review(
      { diff, head: 'two', prior: broken },
      scripted({ find: () => [bug('src/a.ts', 20, { title: 'New bug' })] }).host,
    );
    expect(retried.findings).toMatchObject([{ title: 'New bug' }]);
  });

  it('settles a finding whose file leaves the change, and reopens its twin in another file', async () => {
    const { host } = scripted({ find: () => [bug('src/a.ts', 20), bug('src/b.ts', 20)] });
    const run = host.run;
    host.run = async (request) =>
      request.lens === 'verify'
        ? {
            text: '{"findings":[{"n":1,"block":99,"mention":99,"why":"yes"},{"n":2,"block":99,"mention":99,"why":"same bug","sameAs":1}]}',
          }
        : run(request);
    const prior = await review(
      { diff: added('src/a.ts', body('a')) + added('src/b.ts', body('b')), head: 'one' },
      host,
    );
    expect(prior.findings).toMatchObject([{ path: 'src/a.ts' }]);
    const next = await review(
      { diff: added('src/b.ts', body('b')), head: 'two', prior },
      scripted({ find: () => [], holds: () => ({ keep: true, why: 'still there' }) }).host,
    );
    expect(next.findings).toMatchObject([{ path: 'src/b.ts', priority: 'P1' }]);
    expect(next.dropped).toMatchObject([{ finding: { path: 'src/a.ts' } }]);
  });

  it('starts over when the review is set up differently, but builds on a sweep', async () => {
    const prior = await first();
    const diff = added('src/a.ts', body('a')) + added('src/b.ts', body('b'));
    const runs = async (extra: object, tools: Host['tools'] = ['read'], from: Result = prior) => {
      const { host, calls } = scripted({ find: () => [] });
      await review({ diff, head: 'one', prior: from, ...extra }, { ...host, tools });
      return calls.length;
    };
    expect(await runs({})).toBe(0);
    expect(await runs({}, ['read', 'grep'])).toBeGreaterThan(0);
    expect(await runs({ quick: true })).toBeGreaterThan(0);
    expect(await runs({ lenses: [{ name: 'security', instructions: 'Find holes.' }] })).toBeGreaterThan(0);
    expect(await runs({ types: ['logic', 'style'] })).toBeGreaterThan(0);
    expect(await runs({}, ['read'], await first({ sweep: true }))).toBe(0);
    // A result saved before reviews recorded what they read.
    const { setup: _, ...old } = prior;
    expect(await runs({}, ['read'], old)).toBeGreaterThan(0);
  });

  it('sends the callers of an edited file to reviewers that cannot open files', async () => {
    const lines = ["import { a } from './a.js';", ...body('b')];
    const input = { diff: added('src/a.ts', body('a')) + added('src/b.ts', lines), head: 'one' };
    const { host, calls } = scripted({ find: () => [] });
    const toolless = { ...host, tools: [] };
    const prior = await review(input, toolless);
    calls.length = 0;
    await review(
      { diff: added('src/a.ts', edit(body('a'), 3)) + added('src/b.ts', lines), head: 'two', prior },
      toolless,
    );
    expect(calls[0]!.prompt).toContain('+++ b/src/b.ts');
  });

  it('keeps a style note until its own line is edited', async () => {
    const note = { ...bug('src/a.ts', 20, { title: 'Naming' }), priority: 'P2', type: 'style' };
    const { host } = scripted({ find: () => [] });
    const noting: Host = {
      ...host,
      run: async (request) =>
        request.lens === 'notes' ? { text: JSON.stringify({ findings: [note] }) } : host.run(request),
    };
    const types = ['logic', 'style'] as const;
    const prior = await review({ diff: added('src/a.ts', body('a')), head: 'one', types }, noting);
    expect(prior.findings).toMatchObject([{ title: 'Naming' }]);
    const elsewhere = await review({ diff: added('src/a.ts', edit(body('a'), 3)), head: 'two', prior, types }, host);
    expect(elsewhere.findings).toMatchObject([{ title: 'Naming', line: 20 }]);
    const edited = await review({ diff: added('src/a.ts', edit(body('a'), 20)), head: 'two', prior, types }, host);
    expect(edited.findings).toEqual([]);
  });
});
