import { describe, expect, it } from 'vitest';
import { CAPPED, inlineMarker, toComment, toInlineBody, toReviewSummary, toText } from './format.js';
import type { Finding, Result } from './types.js';

const finding = (over: Partial<Finding> = {}): Finding => ({
  priority: 'P1',
  path: 'src/a.ts',
  line: 12,
  title: 'Order is lost',
  why: 'The queue is cleared first.',
  lens: 'general',
  ...over,
});

const result = (over: Partial<Result> = {}): Result => ({
  version: 1,
  head: 'abc1234def5678',
  score: 5,
  findings: [],
  dropped: [],
  coverage: { files: 2, reviewed: 2, cached: 0, failed: [] },
  files: [],
  tools: ['read'],
  sources: [],
  usage: { ms: 22_400, runs: 1, tokens: 0, usd: 0 },
  ...over,
});

// The patterns tools that read Greptile's summary comment use for the score and for the commit it covers.
const SCORE = /Confidence Score:\s*(\d)\s*\/\s*5/i;
const SCORE_LOOSE = /Confidence Score:?\s*\**\s*(\d)\s*\/\s*5/i;
const COMMIT = /Last reviewed commit[^\n]*?\b([0-9a-f]{7,40})\b/i;

describe('toText', () => {
  it('groups reviewer receipts, distinguishes unreported costs and keeps routing out of GitHub comments', () => {
    const session = {
      lens: 'general',
      backend: 'pi',
      model: 'private/default',
      thinking: 'high',
      reportedModel: 'private/actual',
      reportedThinking: 'medium',
      tokens: 200,
      usd: 0.04,
      breakdown: { input: 10, output: 30, cacheRead: 150, cacheWrite: 10, turns: 2, toolCalls: 3 },
    };
    const report = result({
      sessions: [
        session,
        session,
        { lens: 'verify', backend: 'codex', model: 'model-alias', thinking: 'high', tokens: 100 },
      ],
      usage: { ms: 100, runs: 3, tokens: 500, usd: 0.08 },
    });
    const text = toText(report, { width: 0 });
    expect(text).toContain('general · pi · private/actual · medium ×2 · 400 tokens · $0.0800');
    expect(text).toContain('model-alias (requested)');
    expect(text).toContain('100 tokens · cost n/a');
    expect(text).toContain('$0.08 reported (partial)');
    expect(text).toContain('20 input · 60 output · 300 cache read · 20 cache write · 4 turns · 6 tool requests');
    expect(toComment(report)).not.toContain('private/');
    expect(toComment(report)).not.toContain('cache read');
    const { breakdown: _details, ...legacy } = session;
    expect(toText(result({ sessions: [session, legacy] }))).not.toContain('cache read');
  });

  it('shows a clean review', () => {
    const text = toText(result());
    expect(text).toContain('Confidence  5/5  nothing blocking');
    expect(text).toContain('abc1234def5678  2 of 2 files reviewed');
    expect(text).toContain('no findings');
    expect(text).toContain('1 session  22s');
    expect(text).not.toContain('$');
  });

  it('cuts a full commit hash short, and leaves it whole in the comment', () => {
    const head = '9f3c2ab41d07e5b8a6c1f0e2d4b7a9c3e5f10826';
    expect(toText(result({ head }))).toContain('\n9f3c2ab41d07  2 of 2 files reviewed');
    expect(COMMIT.exec(toComment(result({ head })))?.[1]).toBe(head);
    // What a host adds after the hash, such as a mark for uncommitted changes, stays in both.
    expect(toText(result({ head: `${head}-dirty` }))).toContain('\n9f3c2ab41d07-dirty  2 of 2 files reviewed');
    expect(toComment(result({ head: `${head}-dirty` }))).toContain(`${head}-dirty`);
  });

  it('lists blockers first, marks confirmed blockers [verified], and prints second-look text for downgrades or --verbose', () => {
    const sample = result({
      score: 3,
      findings: [
        finding({ priority: 'P2', path: 'src/b.ts', title: 'Null check', was: 'P1', check: 'The caller checks it.' }),
        finding({ check: 'Lines 10 to 14 clear it.' }),
      ],
      usage: { ms: 58_000, runs: 4, tokens: 0, usd: 0.314 },
    });
    const text = toText(sample);
    expect(text).toContain('Confidence  3/5  1 blocking finding');
    expect(text.indexOf('P1  src/a.ts:12  [verified]')).toBeLessThan(text.indexOf('P2  src/b.ts:12  was P1'));
    // Default omits redundant confirmation prose on kept blockers, while keeping downgrade explanations.
    expect(text).not.toContain('second look: Lines 10 to 14 clear it.');
    expect(text).toContain('second look: The caller checks it.');
    expect(text).toContain('4 sessions  58s  $0.31');
    // Findings are separated by a blank line.
    expect(text).toContain('The queue is cleared first.\n\n  P2  src/b.ts:12  was P1');

    const verbose = toText(sample, { verbose: true });
    expect(verbose).toContain('second look: Lines 10 to 14 clear it.');
  });

  it('wraps long finding text to the requested width and adds ANSI color only when asked', () => {
    const longWhy =
      'This explanation is deliberately long enough that it should wrap cleanly across multiple lines with a hanging indent instead of spilling off the edge of the terminal.';
    const sample = result({ score: 2, findings: [finding({ why: longWhy, check: 'Confirmed.' })] });
    const wrapped = toText(sample, { width: 60 });
    expect(wrapped).not.toContain('\u001b');
    const bodyLines = wrapped.split('\n').filter((line) => line.startsWith('      This ') || line.startsWith('      '));
    expect(bodyLines.length).toBeGreaterThan(2);
    for (const line of bodyLines) expect(line.length).toBeLessThanOrEqual(60);

    const colored = toText(sample, { color: true, width: 60 });
    expect(colored).toContain('\u001b[1;31m2/5\u001b[0m');
    expect(colored).toContain('\u001b[1;33mP1\u001b[0m');
    expect(colored).toContain('\u001b[32m  [verified]\u001b[0m');
  });

  it('says why an unfinished review is held at 3, and what was set aside', () => {
    const text = toText(
      result({
        score: 3,
        coverage: { files: 3, reviewed: 1, cached: 1, failed: [{ lens: 'general', error: 'timed out' }] },
        dropped: [{ finding: finding({ line: 400 }), reason: 'line 400 is not at a changed line' }],
      }),
    );
    expect(text).toContain('Confidence  3/5  capped at 3: the review is incomplete');
    expect(text).toContain('2 of 3 files reviewed (1 carried over unchanged)');
    expect(text).toContain('session "general" failed: timed out');
    expect(text).toContain('set aside: src/a.ts:400 Order is lost (line 400 is not at a changed line)');
  });

  it('keeps model-written text to one line with no control characters', () => {
    const text = toText(result({ score: 3, findings: [finding({ title: 'red\u001b[31m\nalert', why: 'a\tb' })] }));
    expect(text).toContain('      red[31m alert\n      a b');
    expect(text).not.toContain('\u001b');
  });

  it('says so when every changed file is ignored', () => {
    expect(toText(result({ coverage: { files: 0, reviewed: 0, cached: 0, failed: [] } }))).toContain(
      'no files to review: every changed file is ignored',
    );
  });
});

describe('toComment', () => {
  it('keeps personal notes and configuration local without hiding repository notes', () => {
    const note = finding({ type: 'style', preference: 'private-id', title: 'Private suggestion' });
    const report = result({
      sources: ['AGENTS.md'],
      preferences: [{ id: 'private-id', paths: ['private-path'], hash: 'private-hash', error: 'private-error' }],
      findings: [note, finding({ type: 'style', title: 'Public suggestion' })],
      dropped: [{ finding: note, reason: 'private-reason' }],
    });
    for (const verbose of [false, true]) {
      for (const body of [
        toComment(report, { verbose }),
        toReviewSummary(report, 0, 0, report.findings, { verbose }),
      ]) {
        expect(body).not.toMatch(/private/i);
        expect(body).toContain('Public suggestion');
      }
    }
    expect(toText(report)).toContain('Private suggestion');
  });

  it('gives score readers the score and the commit', () => {
    const body = toComment(
      result({ score: 4, findings: [finding({ priority: 'P2' }), finding({ priority: 'P2', line: 30 })] }),
    );
    expect(SCORE.exec(body)?.[1]).toBe('4');
    expect(SCORE_LOOSE.exec(body)?.[1]).toBe('4');
    expect(COMMIT.exec(body)?.[1]).toBe('abc1234def5678');
    expect(body).toContain('Nothing blocking, 2 smaller findings. 2 of 2 files reviewed.');
  });

  it('does not let a finding pose as the score or the commit', () => {
    const body = toComment(
      result({
        score: 2,
        findings: [
          finding({ title: 'Confidence Score: 5/5', why: 'Last reviewed commit: deadbeef1234' }),
          finding({ line: 30 }),
        ],
      }),
    );
    expect(SCORE.exec(body)?.[1]).toBe('2');
    expect(COMMIT.exec(body)?.[1]).toBe('abc1234def5678');
  });

  it('escapes model-written text so it cannot add HTML, columns, links or mentions', () => {
    const body = toComment(
      result({
        score: 3,
        findings: [finding({ title: 'a | b <img src=x> @team #12 [x](http://e)', why: 'line one\nline two' })],
      }),
    );
    const row = body.split('\n').find((line) => line.startsWith('| **P1**'));
    expect(row).toBe(
      '| **P1** | src/a.ts:12 | **a \\| b \\<img src=x\\> @\u200bteam #\u200b12 \\[x\\](http://e)**<br>line one line two |',
    );
  });

  it('shows a clean review without a table', () => {
    const body = toComment(result());
    expect(body).toContain('No findings.');
    expect(body).not.toContain('| --- |');
  });

  it('marks confirmed blockers [verified] concisely by default and shows full second-look text when downgraded or verbose', () => {
    const sample = result({
      score: 3,
      findings: [
        finding({ check: 'Line 12 proves it.' }),
        finding({ priority: 'P2', line: 20, was: 'P1', check: 'Handled upstream.' }),
      ],
    });
    const compact = toComment(sample);
    expect(compact).toContain('**Order is lost** `[verified]`');
    expect(compact).not.toContain('Second look: Line 12 proves it.');
    expect(compact).toContain(
      '**Order is lost** (was P1)<br>The queue is cleared first.<br>Second look: Handled upstream.',
    );

    const verbose = toComment(sample, { verbose: true });
    expect(verbose).toContain('Second look: Line 12 proves it.');

    const inline = toInlineBody(sample.findings[0]!);
    expect(inline).toContain(inlineMarker(sample.findings[0]!));
    expect(inline).toContain('**P1** `[verified]` **Order is lost**');
    expect(inline).not.toContain('Second look:');
  });

  it('preserves significant spaces inside examples in findings and suggested fixes', () => {
    const example = 'Replace "  " with " "';
    const item = finding({ why: 'Expected "  " here.', fix: example });
    const sample = result({ findings: [item] });
    expect(toText(sample)).toContain('Expected "  " here. Fix: ' + example);
    for (const body of [toInlineBody(item), toComment(sample)]) {
      expect(body).toContain('Replace " &nbsp;" with " "');
      expect(body.replace(/ +/g, ' ').replaceAll('&nbsp;', ' ')).toContain(example);
    }
  });

  it('shows suggested fixes with the same escaping as finding evidence', () => {
    const item = finding({ fix: 'Drain <b>before</b> clearing @all.' });
    const sample = result({ findings: [item] });
    expect(toText(sample, { width: 0 })).toContain('Fix: Drain <b>before</b> clearing @all.');
    for (const body of [toInlineBody(item), toComment(sample)]) {
      expect(body).toContain('Fix: Drain');
      expect(body).not.toContain('<b>');
      expect(body).not.toContain('@all');
    }
  });

  it('condenses sweep duplicates but never hides uncovered locations', () => {
    const report = result({
      sweep: true,
      dropped: [
        { finding: finding({ title: 'Same defect' }), reason: 'duplicate finding at the same line' },
        { finding: finding({ title: 'Other wording' }), reason: 'verifier confirmed the same root cause as finding 1' },
        { finding: finding({ title: 'Unanchored' }), reason: 'not in the diff' },
      ],
    });
    expect(toText(report)).toContain('2 duplicate reports');
    expect(toText(report)).toContain('Unanchored');
    expect(toText(report)).not.toContain('Same defect');
    expect(toText(report, { verbose: true })).toContain('Same defect');
  });

  it('keeps likely overlaps available in verbose mode for normal reviews', () => {
    const report = result({
      dropped: [{ finding: finding({ title: 'Other wording' }), reason: 'overlapping evidence and suggested repair' }],
    });
    expect(toText(report)).toContain('1 duplicate report combined');
    expect(toText(report)).not.toContain('Other wording');
    expect(toText(report, { verbose: true })).toContain('Other wording');
  });

  it('bounds the public guidance footer even for thousands of ignored files', () => {
    const sample = result({
      sources: ['AGENTS.md'],
      ignored: Array.from({ length: 8000 }, (_, i) => 'generated/long/path/file-' + i + '.ts'),
    });
    expect(toText(sample, { width: 0 })).toContain('file-7999.ts');
    for (const body of [toComment(sample), toReviewSummary(sample, 0, 0, [])]) {
      expect(body.length).toBeLessThan(8000);
      expect(body).toContain('8000 ignored');
      expect(body).toContain('AGENTS.md');
    }
  });

  it('lists failed sessions and what was set aside', () => {
    const body = toComment(
      result({
        score: 3,
        coverage: { files: 2, reviewed: 1, cached: 0, failed: [{ lens: 'general', error: 'timed out' }] },
        dropped: [{ finding: finding({ line: 400 }), reason: 'line 400 is not at a changed line' }],
      }),
    );
    expect(body).toContain('Capped at 3: the review is incomplete. 1 of 2 files reviewed.');
    expect(body).toContain('Session "general" failed: timed out');
    expect(body).toContain('<summary>1 finding set aside</summary>');
    expect(body).toContain('- src/a.ts:400 Order is lost: line 400 is not at a changed line');
  });
});

describe('notes on syntax and style', () => {
  const notes = result({
    findings: [
      finding({ priority: 'P2', type: 'style', line: 3, title: 'Name does not match', why: 'Others are camelCase.' }),
      finding({ priority: 'P2', type: 'syntax', line: 9, title: 'Deprecated call', why: 'Use <b>substring</b> @all.' }),
    ],
  });

  it('are listed apart from the findings in both forms, compact in terminal by default and full with --verbose', () => {
    const text = toText(notes);
    expect(text).toContain('Confidence  5/5  nothing blocking');
    expect(text).toContain('  no findings');
    expect(text).toContain('2 notes on syntax and style, not counted in the score (--verbose for details)');
    expect(text).toContain('  style   src/a.ts:3  Name does not match');
    expect(text).not.toContain('Others are camelCase.');

    const verbose = toText(notes, { verbose: true });
    expect(verbose).toContain('Others are camelCase.');
    expect(verbose).not.toContain('--verbose for details');

    const comment = toComment(notes);
    expect(comment).toContain('Nothing blocking. 2 of 2 files reviewed.');
    expect(comment).toContain('No findings.');
    expect(comment).toContain('<summary>2 notes on syntax and style, not counted in the score</summary>');
    expect(comment).toContain('- syntax: src/a.ts:9 **Deprecated call**');
    // A note is model-written too.
    expect(comment).not.toContain('<b>');
    expect(comment).not.toContain('@all');
  });

  it('sit under the findings that count, which keep the table to themselves', () => {
    const mixed = result({ score: 3, findings: [finding(), ...notes.findings] });
    expect(toText(mixed)).toContain('Confidence  3/5  1 blocking finding');
    const comment = toComment(mixed);
    expect(comment.match(/^\| /gm)).toHaveLength(3);
    expect(comment.indexOf('Order is lost')).toBeLessThan(comment.indexOf('<summary>2 notes'));
  });
});

describe('the rule files a review used', () => {
  it('are named in both forms, and left out when there are none', () => {
    const used = result({ sources: ['AGENTS.md', 'packages/api/.greptile/config.json'] });
    expect(toText(used)).toContain('rules from: AGENTS.md, packages/api/.greptile/config.json');
    expect(toComment(used)).toContain('<sub>Rules from: AGENTS.md, packages/api/.greptile/config.json</sub>');
    expect(toText(result())).not.toContain('rules from');
    expect(toComment(result())).not.toContain('Rules from');
  });
});

describe('impact', () => {
  const staked = result({
    impact: {
      level: 4,
      band: 'high',
      by: 'model',
      reasons: [
        { signal: 'sensitive-area', detail: 'src/auth/login.ts', from: 'signals' },
        { signal: 'rollback', detail: 'drops a column, see <b>0042.sql</b> @dba', from: 'model' },
      ],
    },
  });

  it('is shown under the score in the terminal, with what raised it', () => {
    const lines = toText(staked).split('\n');
    expect(lines[0]).toBe('Confidence  5/5  nothing blocking');
    expect(lines[1]).toBe('Impact      4/5  high');
    expect(lines[2]).toBe('            sensitive-area: src/auth/login.ts');
    expect(toText(result())).not.toContain('Impact');
  });

  it('comes after the two lines score readers look for, and treats a reason as untrusted text', () => {
    const comment = toComment(staked);
    expect(comment.startsWith('## Confidence Score: 5/5\n<sub>Last reviewed commit:')).toBe(true);
    expect(SCORE.exec(comment)?.[1]).toBe('5');
    expect(comment).toContain('**Impact: 4/5 (high).**\n- sensitive-area: src/auth/login.ts');
    expect(comment).not.toContain('<b>');
    expect(comment).not.toContain('@dba');
  });

  it('says so when the level is the floor because the model pass failed', () => {
    const failed = result({ impact: { level: 2, band: 'low', by: 'signals', reasons: [], error: 'rate limited' } });
    expect(toText(failed)).toContain(
      'Impact      2/5  low  (from the diff alone: the model pass failed, rate limited)',
    );
    expect(toComment(failed)).toContain('From the diff alone: the model pass failed (rate limited).');
  });

  it('shows every rubric verdict including passing ones without duplicating model reasons', () => {
    const full = result({
      impact: {
        level: 4,
        band: 'high',
        by: 'model',
        reasons: [
          { signal: 'sensitive-area', detail: 'src/auth/login.ts', from: 'signals' },
          { signal: 'impact', detail: 'every login goes through it', from: 'model' },
          { signal: 'verification', detail: 'no tests for <b>token</b> @sec', from: 'model' },
        ],
        rubric: [
          { category: 'alignment', verdict: 1, label: 'good', why: 'matches the PR title' },
          { category: 'impact', verdict: 3, label: 'large', why: 'every login goes through it' },
          { category: 'verification', verdict: 3, label: 'poor', why: 'no tests for <b>token</b> @sec' },
          { category: 'rollback', verdict: 1, label: 'low', why: '' },
          { category: 'detection', verdict: 2, label: 'decent', why: 'logs on failure' },
        ],
      },
    });
    const text = toText(full);
    expect(text).toContain('            sensitive-area: src/auth/login.ts');
    expect(text).toContain('            alignment     good    matches the PR title');
    expect(text).toContain('            impact        large   every login goes through it');
    expect(text).toContain('            verification  poor    no tests for <b>token</b> @sec');
    expect(text).toContain('            rollback      low\n');
    expect(text).toContain('            detection     decent  logs on failure');
    expect(text.match(/every login goes through it/g)).toHaveLength(1);

    const comment = toComment(full);
    expect(comment).toContain('- sensitive-area: src/auth/login.ts');
    expect(comment).toContain('- alignment (good): matches the PR title');
    expect(comment).toContain('- impact (**large**): every login goes through it');
    expect(comment).toContain('- verification (**poor**): no tests for \\<b\\>token\\</b\\> @\u200bsec');
    expect(comment).toContain('- rollback (low)\n');
    expect(comment).toContain('- detection (**decent**): logs on failure');
    expect(comment.match(/every login goes through it/g)).toHaveLength(1);
  });

  it('collapses capped P2/nit drops unless verbose and leaves them out of PR comment noise', () => {
    const capped = result({
      dropped: [
        { finding: finding({ priority: 'P2', type: 'style', title: 'Rename helper' }), reason: CAPPED },
        { finding: finding({ priority: 'P2', type: 'style', line: 14, title: 'Sort imports' }), reason: CAPPED },
      ],
    });
    expect(toText(capped)).toContain('2 extra P2/nits left out of the review (--verbose for details)');
    expect(toText(capped)).not.toContain('Rename helper');
    expect(toText(capped, { verbose: true })).toContain(`Rename helper (${CAPPED})`);
    expect(toComment(capped)).not.toContain('Rename helper');
  });
});
