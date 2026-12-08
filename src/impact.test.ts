import { describe, expect, it } from 'vitest';
import { parseDiff } from './diff.js';
import { impactOf, raised, rubricPrompt } from './impact.js';

/** A diff of one file per entry: `[path, removed lines, added lines]`. */
const change = (...files: [path: string, removed?: string[], added?: string[]][]): ReturnType<typeof parseDiff> =>
  parseDiff(
    files
      .map(([path, removed = [], added = ['const x = 1;']]) =>
        [
          `diff --git a/${path} b/${path}`,
          'index 1111111..2222222 100644',
          `--- a/${path}`,
          `+++ b/${path}`,
          `@@ -1,${removed.length} +1,${added.length} @@`,
          ...removed.map((line) => `-${line}`),
          ...added.map((line) => `+${line}`),
          '',
        ].join('\n'),
      )
      .join(''),
  );

const names = (files: ReturnType<typeof parseDiff>): string[] => impactOf(files).reasons.map((reason) => reason.signal);

describe('impactOf', () => {
  it('is 1 and low for a small change that comes with a test', () => {
    expect(impactOf(change(['src/list.ts'], ['src/list.test.ts']))).toEqual({
      level: 1,
      band: 'low',
      by: 'signals',
      reasons: [],
    });
  });

  it('adds 2 for a sensitive area, matched on whole words of the path', () => {
    const impact = impactOf(change(['src/authSession/OAuth2.ts'], ['src/a.test.ts']));
    expect(impact).toMatchObject({ level: 3, band: 'medium' });
    expect(impact.reasons).toEqual([
      { signal: 'sensitive-area', detail: 'src/authSession/OAuth2.ts', from: 'signals' },
    ]);
    // Words that only contain one: an author is not auth, and a tokenizer holds no secrets.
    expect(names(change(['src/author/tokenizer.ts'], ['src/a.test.ts']))).toEqual([]);
    expect(names(change(['packages/billing/a.ts'], ['api/permissions.py'], ['t/a.test.ts']))).toEqual([
      'sensitive-area',
    ]);
  });

  it('adds 2 for a change that is hard to undo', () => {
    expect(names(change(['db/migrations/0042_drop_column.sql']))).toEqual(['one-way-change']);
    expect(names(change(['prisma/schema.prisma']))).toEqual(['one-way-change']);
    expect(impactOf(change(['db/migrations/0042.sql'])).level).toBe(3);
  });

  it('adds 1 for dependencies, CI and infra files', () => {
    for (const path of [
      'package.json',
      'apps/web/pnpm-lock.yaml',
      '.github/workflows/ci.yml',
      'Dockerfile',
      'infra/main.tf',
    ]) {
      expect(names(change([path])), path).toEqual(['dependencies-or-infra']);
    }
    expect(names(change(['docs/package.json.md']))).toEqual([]);
  });

  it('adds 1 when an exported declaration is removed or changed, not when one is added', () => {
    expect(
      names(
        change(
          ['src/a.ts', ['export function get(id: string) {'], ['export function get(id: number) {']],
          ['a.test.ts'],
        ),
      ),
    ).toEqual(['public-surface']);
    expect(names(change(['src/a.ts', [], ['export function added() {}']], ['a.test.ts']))).toEqual([]);
    expect(names(change(['api/schema.graphql']))).toEqual(['public-surface']);
  });

  it('adds 1 for more than 400 changed lines of code, not counting tests or other files', () => {
    const many = Array.from({ length: 401 }, (_, index) => `const v${index} = ${index};`);
    expect(names(change(['src/a.ts', [], many], ['src/a.test.ts']))).toEqual(['large-change']);
    expect(names(change(['src/a.ts', [], many.slice(1)], ['src/a.test.ts']))).toEqual([]);
    expect(names(change(['CHANGELOG.md', [], many], ['src/a.test.ts', [], many]))).toEqual([]);
  });

  it('adds 1 when source changed and no test did', () => {
    const impact = impactOf(change(['src/a.ts'], ['src/b.ts'], ['README.md']));
    expect(impact.reasons).toEqual([
      { signal: 'no-test-change', detail: '2 source files changed, no test file', from: 'signals' },
    ]);
    expect(names(change(['README.md'], ['docs/a.md']))).toEqual([]);
    expect(names(change(['src/a.go'], ['src/a_test.go']))).toEqual([]);
    expect(names(change(['app/a.py'], ['tests/test_a.py']))).toEqual([]);
  });

  it('stops at 5 and keeps every reason', () => {
    const impact = impactOf(change(['src/auth/login.ts'], ['db/migrations/1.sql'], ['package.json']));
    expect(impact).toMatchObject({ level: 5, band: 'high' });
    expect(impact.reasons.map((reason) => reason.signal)).toEqual([
      'sensitive-area',
      'one-way-change',
      'dependencies-or-infra',
      'no-test-change',
    ]);
  });
});

describe('raised', () => {
  const floor = impactOf(change(['src/a.ts']));
  const rubric = (
    impact: number,
    verification: number,
    rollback: number,
    detection: number,
  ): Record<string, unknown> => ({
    impact: { verdict: impact, why: 'reaches every caller of src/a.ts' },
    verification: { verdict: verification, why: 'no test covers the new branch' },
    rollback: { verdict: rollback, why: 'a revert restores it' },
    detection: { verdict: detection, why: 'it throws' },
  });

  it('does the arithmetic in code, with the rubric weights and cut-offs', () => {
    expect(floor.level).toBe(2);
    // (1*2 + 1*2 + 1*1.5 + 1*1) / 6.5 = 1
    expect(raised(floor, rubric(1, 1, 1, 1))).toMatchObject({ level: 2, band: 'low', by: 'model' });
    // (2*2 + 2*2 + 1.5 + 1) / 6.5 = 1.62: medium
    expect(raised(floor, rubric(2, 2, 1, 1))).toMatchObject({ level: 3, band: 'medium' });
    // (3*2 + 2*2 + 3*1.5 + 1) / 6.5 = 2.38: high
    expect(raised(floor, rubric(3, 2, 3, 1))).toMatchObject({ level: 4, band: 'high' });
    expect(raised(floor, rubric(3, 3, 3, 3))).toMatchObject({ level: 5, band: 'high' });
  });

  it('can only raise the floor, and adds its reasons after the ones code found', () => {
    const high = impactOf(change(['src/auth/login.ts'], ['db/migrations/1.sql']));
    expect(high.level).toBe(5);
    const result = raised(high, rubric(1, 1, 1, 1));
    expect(result).toMatchObject({ level: 5, band: 'high', by: 'model' });
    expect(result?.reasons).toEqual(high.reasons);

    const up = raised(floor, rubric(3, 1, 1, 1));
    expect(up?.reasons).toEqual([
      ...floor.reasons,
      { signal: 'impact', detail: 'reaches every caller of src/a.ts', from: 'model' },
    ]);
  });

  it('does not use a reply that leaves a category out or gives a verdict off the scale', () => {
    expect(raised(floor, undefined)).toBeUndefined();
    expect(raised(floor, { impact: { verdict: 3 } })).toBeUndefined();
    expect(raised(floor, { ...rubric(1, 1, 1, 1), rollback: { verdict: 0 } })).toBeUndefined();
    expect(raised(floor, { ...rubric(1, 1, 1, 1), detection: 'low' })).toBeUndefined();
    expect(raised(floor, { ...rubric(1, 1, 1, 1), impact: { verdict: '3' } })).toBeUndefined();
  });
});

describe('rubricPrompt', () => {
  const files = change(['src/a.ts', [], ['const secret = 1;']]);
  const floor = impactOf(files);

  it('shows the diff, the signals that already stand, and the fence', () => {
    const prompt = rubricPrompt(files, floor, ['read'], 10_000, 'FENCE');
    expect(prompt).toContain('<diff>\ndiff --git a/src/a.ts');
    expect(prompt).toContain('- no-test-change: 1 source file changed, no test file');
    expect(prompt).toContain('they stand whatever you answer');
    expect(prompt).toContain('FENCE');
    expect(prompt).toContain('read-only tools: read');
  });

  it('lists the files instead when the diff is too large for one session', () => {
    const prompt = rubricPrompt(files, floor, [], 10, 'FENCE');
    expect(prompt).not.toContain('const secret');
    expect(prompt).toContain('- src/a.ts (1)');
    expect(prompt).toContain('You have no tools');
  });
});
