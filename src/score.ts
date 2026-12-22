import type { Coverage, Finding, Score } from './types.js';

/** True for a finding that can lower the score. Syntax and style notes are shown to the author but never hold a change. */
export const counts = (finding: Pick<Finding, 'type'>): boolean => (finding.type ?? 'logic') === 'logic';

export function priorityCounts(findings: readonly Pick<Finding, 'priority' | 'type'>[]) {
  const totals = { P0: 0, P1: 0, P2: 0 };
  for (const f of findings) if (counts(f)) totals[f.priority]++;
  return totals;
}

/**
 * The 1-5 score, computed from the findings that count and passed the second look. No model picks this number.
 * 5: nothing blocking and at most one P2. 4: two or more P2. 3: one P1. 2: two or more P1, or one P0. 1: two or more P0.
 * A review that didn't cover every file, or had a session fail, never scores above 3.
 */
export function score(findings: readonly Pick<Finding, 'priority' | 'type'>[], coverage: Coverage): Score {
  const { P0: p0, P1: p1, P2: p2 } = priorityCounts(findings);
  const earned: Score = p0 >= 2 ? 1 : p0 === 1 || p1 >= 2 ? 2 : p1 === 1 ? 3 : p2 >= 2 ? 4 : 5;
  const complete = coverage.failed.length === 0 && coverage.reviewed + coverage.cached >= coverage.files;
  return complete || earned <= 3 ? earned : 3;
}
