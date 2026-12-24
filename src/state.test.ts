import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findingDetail, findingFingerprint, toComment, toInlineBody, toText } from './format.js';
import {
  branchStateKey,
  diffHashOf,
  fileStateStore,
  findingStatus,
  formatFixPrompt,
  formatRelativeAge,
  isFindingPosted,
  mergeTriageOnRerun,
  openFindings,
  orderedFindings,
  prStateKey,
  reviewDelta,
  selectFindings,
  stalenessOf,
  withPostResult,
  type ReviewState,
} from './state.js';
import type { Finding, Result } from './types.js';

const DIFF_A = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 1111111..2222222 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,2 +1,3 @@',
  ' const a = 1;',
  '+const b = 2;',
  ' export { a };',
  '',
].join('\n');

const DIFF_B =
  DIFF_A +
  [
    'diff --git a/src/b.ts b/src/b.ts',
    'index 1111111..3333333 100644',
    '--- a/src/b.ts',
    '+++ b/src/b.ts',
    '@@ -1,1 +1,2 @@',
    ' export const x = 1;',
    '+export const y = 2;',
    '',
  ].join('\n');

const F1: Finding = {
  priority: 'P1',
  type: 'logic',
  path: 'src/a.ts',
  line: 2,
  title: 'Unused variable b',
  why: 'b is never read.',
  lens: 'general',
  check: 'Verified on line 2.',
};

const F2: Finding = {
  priority: 'P0',
  type: 'logic',
  path: 'src/a.ts',
  line: 1,
  title: 'Missing guard',
  why: 'Throws on empty input.',
  lens: 'general',
};

const F3: Finding = {
  priority: 'P2',
  type: 'style',
  path: 'src/a.ts',
  line: 3,
  title: 'Naming nit',
  why: 'Prefer descriptive names.',
  lens: 'notes',
};

const sampleResult = (findings: Finding[] = [F1, F2, F3]): Result => ({
  version: 1,
  head: 'a'.repeat(40),
  score: 2,
  findings,
  dropped: [],
  coverage: { files: 1, reviewed: 1, cached: 0, failed: [] },
  files: [{ path: 'src/a.ts', lines: '0123abcd' }],
  tools: ['read'],
  sources: [],
  usage: { ms: 1200, runs: 2, tokens: 100, usd: 0.02 },
});

const sampleState = (overrides: Partial<ReviewState> = {}): ReviewState => ({
  version: 1,
  target: { kind: 'branch', label: 'feat/tui', baseRef: 'origin/HEAD', base: 'b'.repeat(40) },
  reviewedAt: '2026-01-01T00:00:00.000Z',
  result: sampleResult(),
  diff: DIFF_A,
  diffHash: diffHashOf(DIFF_A),
  triage: {},
  posted: [],
  ...overrides,
});

let tempDir: string | undefined;
afterEach(async () => {
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
  tempDir = undefined;
});

describe('state keys', () => {
  it('derives filesystem-safe, distinct keys for branches and PRs', () => {
    const a = branchStateKey('feat/tui/overhaul', 'origin/HEAD');
    const b = branchStateKey('feat/tui/overhaul', 'main');
    const c = prStateKey('NickNisi/SecondLook', '42');
    const d = prStateKey('nicknisi/secondlook', '42');
    expect(a).toMatch(/^branch-feat-tui-overhaul-[0-9a-f]{12}$/);
    expect(a).not.toBe(b);
    expect(c).toBe(d);
    expect(c).toMatch(/^pr-nicknisi-secondlook-42-[0-9a-f]{12}$/);
    expect(branchStateKey('../../etc/passwd', 'origin/HEAD')).not.toContain('/');
  });
});

describe('stalenessOf', () => {
  it('treats identical diff and index-only header changes as up to date, and counts modified/added files', () => {
    const state = sampleState();
    expect(stalenessOf(state, DIFF_A)).toEqual({ stale: false, changedFiles: 0, empty: false });
    // Committing identical hunks only alters the git index line, not file content hashes.
    const committedSame = DIFF_A.replace('index 1111111..2222222', 'index 1111111..9999999');
    expect(stalenessOf(state, committedSame)).toEqual({ stale: false, changedFiles: 0, empty: false });

    expect(stalenessOf(state, DIFF_B)).toEqual({ stale: true, changedFiles: 1, empty: false });
    const modifiedA = DIFF_A.replace('+const b = 2;', '+const b = 3;');
    expect(stalenessOf(state, modifiedA)).toEqual({ stale: true, changedFiles: 1, empty: false });
    expect(stalenessOf(state, '')).toEqual({ stale: true, changedFiles: 1, empty: true });
  });
});

describe('triage, ordering, and post tracking', () => {
  it('orders logic findings by severity before notes and filters openFindings', () => {
    expect(orderedFindings([F3, F1, F2]).map((f) => f.title)).toEqual([
      'Missing guard',
      'Unused variable b',
      'Naming nit',
    ]);
    const state = sampleState({
      triage: { [findingFingerprint(F2)]: 'dismissed' },
    });
    expect(findingStatus(state, F2)).toBe('dismissed');
    expect(findingStatus(state, F1)).toBe('open');
    expect(openFindings(state).map((f) => f.title)).toEqual(['Unused variable b']);
    expect(openFindings(state, { includeNotes: true }).map((f) => f.title)).toEqual([
      'Unused variable b',
      'Naming nit',
    ]);
  });

  it('preserves dismissed and posted entries across re-runs while resetting still-reproducing addressed items', () => {
    const prior = sampleState({
      triage: {
        [findingFingerprint(F1)]: 'addressed',
        [findingFingerprint(F2)]: 'dismissed',
        [findingFingerprint(F3)]: 'dismissed',
      },
      posted: [findingFingerprint(F1), findingFingerprint(F3)],
    });
    // Re-run still reports F1 and F2, while F3 is gone.
    const merged = mergeTriageOnRerun(prior, [F1, F2]);
    expect(merged.triage).toEqual({ [findingFingerprint(F2)]: 'dismissed' });
    expect(merged.posted).toEqual([findingFingerprint(F1)]);

    // Migrates legacy (pre-id) fingerprints forward onto findings that now carry a stable code-anchored `id`.
    const f2WithId: Finding = { ...F2, id: 'abcdef123456' };
    const f1WithId: Finding = { ...F1, id: '123456abcdef' };
    const migrated = mergeTriageOnRerun(prior, [f1WithId, f2WithId]);
    expect(migrated.triage).toEqual({ abcdef123456: 'dismissed' });
    expect(migrated.posted).toEqual(['123456abcdef']);
  });

  it('records inline posted fingerprints and lastPost metadata', () => {
    const updated = withPostResult(
      sampleState(),
      { mode: 'inline', url: 'https://github.com/o/r/pull/1#r1', posted: 1, skipped: 0, fallback: 0 },
      [F1],
      new Date('2026-01-02T00:00:00.000Z'),
    );
    expect(isFindingPosted(updated, F1)).toBe(true);
    expect(isFindingPosted(updated, F2)).toBe(false);
    expect(updated.lastPost).toMatchObject({ mode: 'inline', posted: 1, at: '2026-01-02T00:00:00.000Z' });
  });
});

describe('review follow-ups', () => {
  it('shows fewer blockers even if the confidence band did not change', () => {
    const issues = (n: number) => Array.from({ length: n }, (_, i) => ({ ...F1, line: i + 1 }));
    const before = sampleResult([F2, ...issues(12), { ...F3, priority: 'P0' }]);
    const after = sampleResult(issues(8));
    after.delta = reviewDelta(before, after)!;
    const text = toText(after);
    expect(text).toContain('2/5 → 2/5 · P0 1→0 · P1 12→8');
    expect(text).toContain('8 blocking findings');
    expect(after.score).toBe(2);
  });
  it('tracks identities across moves and does not label missing reports as fixes', () => {
    const kept = { ...F1, id: 'abcdef123456' };
    const added = { ...F3, id: '000000012345' };
    const before = sampleResult([kept, F2]);
    const after = sampleResult([{ ...kept, line: 32 }, added]);
    expect(reviewDelta(before, after)).toEqual({
      previousScore: 2,
      previousCounts: { P0: 1, P1: 1, P2: 0 },
      added: [added.id],
      remaining: 1,
      fixed: 0,
      notReported: ['src/a.ts:1 Missing guard'],
    });
    // One bug, reported in two files and fixed in both, is one fix.
    const fixed = { finding: F2, reason: 'fixed since the last review: guarded' };
    const twin = { ...fixed, finding: { ...F2, path: 'src/twin.ts', id: 'fedcba654321' } };
    expect(reviewDelta(before, { ...after, dropped: [fixed, twin] })).toMatchObject({ fixed: 1, notReported: [] });
    expect(reviewDelta(before, { ...after, sweep: true })).toBeUndefined();
    expect(reviewDelta({ ...before, sweep: true }, after)).toBeDefined();
    expect(reviewDelta(before, { ...after, coverage: { ...after.coverage, reviewed: 0 } })).toBeUndefined();
    expect(
      reviewDelta({ ...before, coverage: { ...before.coverage, failed: [{ lens: 'general', error: 'down' }] } }, after),
    ).toBeUndefined();
  });

  it('rejects ambiguous IDs and invalid selections without picking a different finding', () => {
    const rows = [
      { ...F1, id: 'abcd12340000' },
      { ...F2, id: 'abcd12340001' },
    ];
    expect(() => selectFindings(rows, 'abcd1234')).toThrow('ambiguous');
    expect(() => selectFindings(rows, '1,')).toThrow('invalid');
    expect(selectFindings(rows, 'abcd12340001,2')).toEqual([rows[1]]);
    expect(selectFindings(rows, '1,P0')).toEqual(rows);
  });
});

describe('formatFixPrompt and formatRelativeAge', () => {
  it('marks downgraded claims clearly and asks to investigate counterevidence before acting', () => {
    const prompt = formatFixPrompt([{ ...F1, priority: 'P2', was: 'P1', check: 'Reopening triggers a new workflow.' }]);
    expect(prompt).toContain('[P2, downgraded from P1]');
    expect(prompt).toContain('Second look: Reopening triggers a new workflow.');
    expect(prompt).toContain('Do not change code for a disproven claim.');
  });
  it('formats a clean fix prompt and strips control characters from untrusted model text', () => {
    const dirty: Finding = {
      ...F1,
      title: 'Bad\u001b[31m title\nline',
      why: 'Because\u0007 reasons',
      fix: 'Drain\nfirst.\u0007',
    };
    const prompt = formatFixPrompt([dirty], { targetLabel: 'feat/tui', prLabel: 'o/r#7' });
    expect(prompt).toContain('feat/tui / PR o/r#7');
    expect(prompt).toContain('1. [P1] src/a.ts:2 - Bad[31m title line');
    expect(prompt).toContain('Why: Because reasons');
    expect(prompt).toContain('Suggested fix: Drain first.');
    expect(prompt).toContain('Second look: Verified on line 2.');
    expect(prompt).not.toContain('\u001b');
    expect(prompt).not.toContain('\u0007');
  });

  it('keeps whitespace-sensitive examples distinct in copied prompts', () => {
    const example = 'Replace "  " with " "';
    const prompt = formatFixPrompt([{ ...F1, why: example, fix: example }]);
    expect(prompt).toContain('Why: ' + example);
    expect(prompt).toContain('Suggested fix: ' + example);
  });

  it('formats compact relative ages', () => {
    const now = Date.parse('2026-01-02T12:00:00.000Z');
    expect(formatRelativeAge('2026-01-02T11:59:40.000Z', now)).toBe('just now');
    expect(formatRelativeAge('2026-01-02T11:48:00.000Z', now)).toBe('12m ago');
    expect(formatRelativeAge('2026-01-02T09:00:00.000Z', now)).toBe('3h ago');
    expect(formatRelativeAge('2025-12-31T12:00:00.000Z', now)).toBe('2d ago');
  });
});

describe('fileStateStore', () => {
  it('keeps the findings but omits malformed saved suggestions from prompts and review output', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'secondlook-state-'));
    const state = sampleState();
    const findings = [
      { ...F1, fix: true },
      { ...F2, fix: {} },
      { ...F3, fix: '  ' },
    ];
    await writeFile(join(tempDir, 'review.json'), JSON.stringify({ ...state, result: { ...state.result, findings } }));

    const saved = await fileStateStore(tempDir).load('review');
    expect(saved).toBeDefined();
    const result = saved!.result;
    expect(formatFixPrompt(result.findings)).toBe(formatFixPrompt(state.result.findings));
    expect(result.findings.map(findingDetail)).toEqual(state.result.findings.map((finding) => finding.why));
    expect(toText(result, { verbose: true })).toBe(toText(state.result, { verbose: true }));
    expect(toComment(result)).toBe(toComment(state.result));
    for (const [index, finding] of result.findings.entries()) {
      expect(toInlineBody(finding)).toBe(toInlineBody(state.result.findings[index]!));
    }
  });

  it('persists, reloads, removes state atomically and throws on corrupt files instead of returning undefined', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'secondlook-state-'));
    const store = fileStateStore(tempDir);
    const key = branchStateKey('feat/tui', 'origin/HEAD');

    expect(await store.load(key)).toBeUndefined();
    const state = sampleState();
    await store.save(key, state);
    expect(await store.load(key)).toEqual(state);

    await writeFile(join(tempDir, 'corrupt.json'), '{not json');
    await expect(store.load('corrupt')).rejects.toThrow(/corrupt/i);

    await writeFile(join(tempDir, 'badshape.json'), '{"version":99}');
    await expect(store.load('badshape')).rejects.toThrow(/corrupt/i);

    await expect(store.load('../escape')).rejects.toThrow('invalid state key');
    await store.remove?.(key);
    expect(await store.load(key)).toBeUndefined();
  });
});
