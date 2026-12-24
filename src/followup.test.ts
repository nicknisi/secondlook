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
      `diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -${start},5 +${start},6 @@\n ${above}\n start();\n one();\n two();\n+const added = compute();\n end();\n`;
    const once = await review(
      { diff: file(10, 'old();'), head: 'one' },
      scripted({ find: () => [bug('x.ts', 14)] }).host,
    );
    const rebased = await review({ diff: file(90, 'moved();'), head: 'two', prior: once }, host);
    expect(calls).toEqual([]);
    expect(rebased.findings).toMatchObject([{ id: once.findings[0]!.id, line: 94 }]);
    expect(rebased).toMatchObject({ score: once.score, coverage: { cached: 1, reviewed: 0 } });
    expect(prior.setup).toBeDefined();
  });

  it('asks where a finding went when a rebase moves code it cannot place', async () => {
    const file = (start: number) =>
      `diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -${start},2 +${start},3 @@\n old();\n+const added = compute();\n end();\n`;
    // Line 17 is close enough to the change to count, and is not in the diff.
    const once = await review({ diff: file(10), head: 'one' }, scripted({ find: () => [bug('x.ts', 17)] }).host);
    const { host, calls } = scripted({ find: () => [], holds: () => ({ keep: true, why: 'still there', line: 91 }) });
    const rebased = await review({ diff: file(90), head: 'two', prior: once }, host);
    expect(calls.map((call) => call.lens)).toEqual(['verify']);
    expect(rebased.findings).toMatchObject([{ line: 91 }]);
    // An answer that never came is asked for again, even though nothing else moves.
    const down = await review(
      { diff: file(90), head: 'two', prior: once },
      scripted({ find: () => [], recheck: new Error('down') }).host,
    );
    const retried = await review({ diff: file(90), head: 'two', prior: down }, host);
    expect(retried.findings).toMatchObject([{ line: 91 }]);
    expect(retried.coverage.failed).toEqual([]);
  });

  it('keeps a finding in a file nobody was sent, when an edit elsewhere caused it', async () => {
    const files = (a: readonly string[]) => added('src/a.ts', a) + added('src/b.ts', body('b'));
    const lines = body('a');
    const prior = await review({ diff: files(lines), head: 'one' }, scripted({ find: () => [] }).host);
    const { host } = scripted({
      find: () => [bug('src/b.ts', 30, { causedBy: { path: 'src/a.ts', line: 5 } })],
    });
    const edited = lines.map((line, i) => (i === 4 ? 'return null;' : line));
    const next = await review({ diff: files(edited), head: 'two', prior }, host);
    expect(next.coverage).toMatchObject({ reviewed: 1, cached: 1 });
    expect(next.findings).toMatchObject([{ priority: 'P1', path: 'src/b.ts', line: 30 }]);
  });

  it('looks at the callers of a file whose change was taken back', async () => {
    const caller = added('src/b.ts', ["import { save } from './a.js';", ...body('b')]);
    const prior = await review(
      { diff: added('src/a.ts', body('a')) + caller, head: 'one' },
      scripted({ find: () => [] }).host,
    );
    const { host, calls } = scripted({ find: () => [bug('src/b.ts', 9, { causedBy: { path: 'src/a.ts', line: 1 } })] });
    const next = await review({ diff: caller, head: 'two', prior }, host);
    expect(calls[0]!.prompt).toContain('"src/a.ts": back to how it was before this change');
    expect(next.findings).toMatchObject([{ path: 'src/b.ts', line: 9 }]);
    // If they could not be read this time, the next review still knows what was taken back.
    const run = host.run;
    const down = {
      ...host,
      run: (request: RunRequest) => (isRecheck(request) ? run(request) : Promise.reject('down')),
    };
    const failed = await review({ diff: caller, head: 'two', prior }, down);
    expect(failed).toMatchObject({ findings: [], coverage: { reviewed: 0 } });
    const retried = await review({ diff: caller, head: 'two', prior: failed }, host);
    expect(retried.findings).toMatchObject([{ path: 'src/b.ts', line: 9 }]);
    expect(retried.files.map((file) => file.path)).toEqual(['src/b.ts']);
  });

  it('checks a fix again if it was seen by a review that never finished', async () => {
    const lines = body('a');
    const broken = added('src/a.ts', lines);
    const prior = await review({ diff: broken, head: 'one' }, scripted({ find: () => [bug('src/a.ts', 10)] }).host);
    const half = scripted({ find: () => [] });
    const run = half.host.run;
    half.host.run = (request) => (request.lens === 'edge-cases' ? Promise.reject(new Error('timeout')) : run(request));
    const fixed = added(
      'src/a.ts',
      lines.map((line, i) => (i === 9 ? 'fixed();' : line)),
    );
    const partial = await review({ diff: fixed, head: 'two', prior }, half.host);
    expect(partial).toMatchObject({ findings: [], coverage: { reviewed: 0 } });
    // The author takes the fix back, so the code matches what the first review read.
    const { host } = scripted({ find: () => [], holds: () => ({ keep: true, why: 'still there' }) });
    const back = await review({ diff: broken, head: 'three', prior: partial }, host);
    expect(back.findings).toMatchObject([{ priority: 'P1', title: 'Problem at src/a.ts 10' }]);
    // And once a review does finish, the fix is settled.
    const done = await review({ diff: fixed, head: 'three', prior: partial }, scripted({ find: () => [] }).host);
    expect(done).toMatchObject({ score: 5, findings: [] });
    expect(done.files.every((file) => !file.pending)).toBe(true);
  });

  it('rates a finding the last review could not, instead of taking its word for it', async () => {
    const lines = body('a');
    const failing = scripted({ find: () => [bug('src/a.ts', 10)] });
    const run = failing.host.run;
    failing.host.run = (request) => (request.lens === 'verify' ? Promise.reject(new Error('timeout')) : run(request));
    const prior = await review({ diff: added('src/a.ts', lines), head: 'one' }, failing.host);
    expect(prior.findings).toMatchObject([{ priority: 'P1' }]);
    const { host } = scripted({ find: () => [], holds: () => ({ keep: true, why: 'still there' }) });
    const answer = host.run;
    host.run = async (request) =>
      request.lens === 'verify' && !isRecheck(request)
        ? { text: '{"findings":[{"n":1,"block":0,"mention":99,"why":"cosmetic"}]}' }
        : answer(request);
    // Failing twice must not pass for a rating either.
    const again = scripted({ find: () => [], holds: () => ({ keep: true, why: 'still there' }) });
    const reply = again.host.run;
    again.host.run = (request) =>
      request.lens === 'verify' && !isRecheck(request) ? Promise.reject(new Error('timeout')) : reply(request);
    const twice = await review({ diff: added('src/a.ts', lines), head: 'one', prior }, again.host);
    for (const last of [prior, twice]) {
      const next = await review({ diff: added('src/a.ts', lines), head: 'one', prior: last }, host);
      expect(next.findings).toMatchObject([{ priority: 'P2', was: 'P1', check: 'cosmetic' }]);
    }
  });

  it('gives a new bug its own ID where a fixed one was', async () => {
    const files = (a: string) => added('src/a.ts', body(a)) + added('src/b.ts', body('b'));
    const prior = await review({ diff: files('a'), head: 'one' }, scripted({ find: () => [bug('src/b.ts', 10)] }).host);
    const { host } = scripted({
      find: () => [bug('src/b.ts', 10, { title: 'Something else', causedBy: { path: 'src/a.ts', line: 1 } })],
    });
    // Whether the first one is fixed by this edit, or was by the one before.
    const quiet = await review({ diff: files('other'), head: 'two', prior }, scripted({ find: () => [] }).host);
    expect(quiet.findings).toEqual([]);
    for (const last of [prior, quiet]) {
      const next = await review({ diff: files('changed'), head: 'three', prior: last }, host);
      expect(next.findings).toMatchObject([{ title: 'Something else' }]);
      expect(next.findings[0]!.id).not.toBe(prior.findings[0]!.id);
    }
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

  it('counts a bug once when the report that stood for it is gone and two others are left', async () => {
    const file = (path: string, start: number) =>
      `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -${start},2 +${start},3 @@\n old();\n+const added = compute();\n end();\n`;
    const paths = ['src/a.ts', 'src/b.ts', 'src/c.ts'];
    const all = (start: number) => paths.map((path) => file(path, start)).join('');
    const { host } = scripted({
      find: () => paths.map((path) => bug(path, 11)),
      holds: () => ({ keep: true, why: 'still there' }),
    });
    const run = host.run;
    host.run = async (request) =>
      request.lens === 'verify' && !isRecheck(request)
        ? {
            text: JSON.stringify({
              findings: [1, 2, 3].map((n) => ({
                n,
                block: 99,
                mention: 99,
                why: 'same',
                ...(n > 1 ? { sameAs: 1 } : {}),
              })),
            }),
          }
        : run(request);
    const first = await review({ diff: all(10), head: 'one' }, host);
    expect(first.findings).toMatchObject([{ path: 'src/a.ts' }]);
    // A rebase moves everything first, so the repeats have to be matched by more than a line number.
    const rebased = await review({ diff: all(90), head: 'two', prior: first }, host);
    expect(rebased.findings).toMatchObject([{ path: 'src/a.ts', line: 91 }]);
    const quiet = scripted({ find: () => [], holds: () => ({ keep: true, why: 'still there' }) }).host;
    const left = await review(
      { diff: file('src/b.ts', 90) + file('src/c.ts', 90), head: 'three', prior: rebased },
      quiet,
    );
    expect(left.findings).toMatchObject([{ path: 'src/b.ts', priority: 'P1' }]);
    expect(left.dropped).toContainEqual(expect.objectContaining({ sameAs: left.findings[0]!.id }));
  });

  it('keeps the other half of a bug when the file that stood for it is ignored from now on', async () => {
    const diff = added('src/a.ts', body('a')) + added('src/b.ts', body('b'));
    const { host } = scripted({
      find: () => [bug('src/a.ts', 11), bug('src/b.ts', 11)],
      holds: () => ({ keep: true, why: 'still there' }),
    });
    const run = host.run;
    const same = [1, 2].map((n) => ({ n, block: 99, mention: 99, why: 'same', ...(n > 1 ? { sameAs: 1 } : {}) }));
    host.run = async (request) =>
      request.lens === 'verify' && !isRecheck(request) ? { text: JSON.stringify({ findings: same }) } : run(request);
    const prior = await review({ diff, head: 'one' }, host);
    expect(prior.findings).toMatchObject([{ path: 'src/a.ts' }]);
    const quiet = scripted({ find: () => [], holds: () => ({ keep: true, why: 'still there' }) }).host;
    const readBase = async (path: string) =>
      path === '.greptile/config.json' ? JSON.stringify({ ignorePatterns: 'src/a.ts' }) : undefined;
    const next = await review({ diff, head: 'two', prior }, { ...quiet, readBase });
    expect(next.findings).toMatchObject([{ path: 'src/b.ts', priority: 'P1' }]);
    expect(next.dropped).toContainEqual(expect.objectContaining({ reason: 'its file is ignored now' }));
  });

  it('checks the other place a bug was in the same file, wherever a rebase moved both', async () => {
    const file = (start: number, first = 'save(a);') =>
      `diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -${start},2 +${start},3 @@\n old();\n+${first}\n end();\n@@ -${start + 19},2 +${start + 20},3 @@\n more();\n+save(b);\n done();\n`;
    const { host } = scripted({ find: () => [bug('x.ts', 11), bug('x.ts', 31)] });
    const run = host.run;
    const same = [1, 2].map((n) => ({ n, block: 99, mention: 99, why: 'same', ...(n > 1 ? { sameAs: 1 } : {}) }));
    host.run = async (request) =>
      request.lens === 'verify' && !isRecheck(request) ? { text: JSON.stringify({ findings: same }) } : run(request);
    const one = await review({ diff: file(10), head: 'one' }, host);
    expect(one.findings).toHaveLength(1);
    // It moves by as much as the two are apart, so the first is now where the second was.
    const two = await review({ diff: file(30), head: 'two', prior: one }, host);
    const quiet = scripted({
      find: () => [],
      holds: (n, request) => ({ keep: new RegExp(`^${n}\\. .*x.ts 31$`, 'm').test(request.prompt), why: 'checked' }),
    }).host;
    const three = await review({ diff: file(30, 'saved(a);'), head: 'three', prior: two }, quiet);
    expect(three.findings).toMatchObject([{ title: 'Problem at x.ts 31', line: 51 }]);
  });

  it('still counts a repeated bug once when its fix is taken back after a failed review', async () => {
    const lines = body('a');
    const broken = added('src/a.ts', lines);
    const { host } = scripted({ find: () => [bug('src/a.ts', 10), bug('src/a.ts', 20)] });
    const run = host.run;
    const same = [1, 2].map((n) => ({ n, block: 99, mention: 99, why: 'same', ...(n > 1 ? { sameAs: 1 } : {}) }));
    host.run = async (request) =>
      request.lens === 'verify' && !isRecheck(request) ? { text: JSON.stringify({ findings: same }) } : run(request);
    const prior = await review({ diff: broken, head: 'one' }, host);
    expect(prior.findings).toHaveLength(1);
    const half = scripted({ find: () => [] });
    const answer = half.host.run;
    half.host.run = (request) =>
      request.lens === 'edge-cases' ? Promise.reject(new Error('timeout')) : answer(request);
    const fixed = added(
      'src/a.ts',
      lines.map((line, i) => (i === 9 || i === 19 ? 'fixed();' : line)),
    );
    const partial = await review({ diff: fixed, head: 'two', prior }, half.host);
    const quiet = scripted({ find: () => [], holds: () => ({ keep: true, why: 'still there' }) }).host;
    const back = await review({ diff: broken, head: 'three', prior: partial }, quiet);
    expect(back).toMatchObject({ score: 4, findings: [{ title: 'Problem at src/a.ts 10' }] });
  });

  it('checks the other place even when both look the same', async () => {
    // Two identical hunks, each with the finding a few lines past the end, where nothing tells the two apart.
    const hunk = (start: number, line: string) => `@@ -${start},2 +${start},3 @@\n old();\n+${line}\n end();\n`;
    const file = (first: string) =>
      `diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n${hunk(10, first)}${hunk(40, 'save();')}`;
    const { host } = scripted({ find: () => [bug('x.ts', 17), bug('x.ts', 47)] });
    const run = host.run;
    const same = [1, 2].map((n) => ({ n, block: 99, mention: 99, why: 'same', ...(n > 1 ? { sameAs: 1 } : {}) }));
    host.run = async (request) =>
      request.lens === 'verify' && !isRecheck(request) ? { text: JSON.stringify({ findings: same }) } : run(request);
    const prior = await review({ diff: file('save();'), head: 'one' }, host);
    expect(prior.findings).toHaveLength(1);
    const quiet = scripted({
      find: () => [],
      holds: (n, request) => ({ keep: new RegExp(`^${n}\\. .*x.ts 47$`, 'm').test(request.prompt), why: 'checked' }),
    }).host;
    const next = await review({ diff: file('saved();'), head: 'two', prior }, quiet);
    expect(next.findings).toMatchObject([{ title: 'Problem at x.ts 47' }]);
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
