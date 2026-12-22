import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

// No --live invocation here. Unit tests must never contact a model provider.
const { base, targets } = JSON.parse(readFileSync(new URL('targets.json', import.meta.url), 'utf8'));
const run = (...args) => spawnSync(process.execPath, ['bench/review.mjs', ...args], { encoding: 'utf8' });
let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sl-grade-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const write = (name, value) => {
  const p = join(dir, name);
  writeFileSync(p, JSON.stringify(value));
  return p;
};
const report = {
  head: targets.pr28.head,
  scope: { base, baseTip: base },
  score: 2,
  coverage: { files: 39, cached: 0, reviewed: 39, failed: [] },
  sessions: ['general', 'edge-cases', 'integration', 'verify'].map((lens) => ({ lens })),
  findings: ['a', 'b', 'c', 'd'].map((id) => ({ id, priority: 'P1' })),
};

it('lists the answer key offline and counts distinct matches, duplicates and false blockers', () => {
  expect(JSON.parse(run('pr28').stdout).head).toBe(report.head);
  const path = write('result.json', report);
  const grades = write('labels.json', { a: 'mode', b: 'mode', c: 'page', d: 'other' });
  const output = run('pr28', path, grades);
  expect(output.status, output.stderr).toBe(0);
  expect(JSON.parse(output.stdout)).toMatchObject({
    detected: 1,
    duplicates: 1,
    other: 1,
    falseAlarms: 1,
    falseBlockers: 1,
    missed: expect.arrayContaining(['index', 'manifest']),
  });
  const other = run('pr28', path, write('outside.json', { a: 'other:new', b: 'other:new', c: 'false', d: 'scope' }));
  expect(JSON.parse(other.stdout)).toMatchObject({ other: 1, duplicates: 1, detected: 1 });
  expect(run('pr28', path, write('bad.json', { a: 'status', b: 'index', c: 'actor', d: 'unknown' })).status).toBe(1);
  expect(run('pr28', path, write('missing.json', { a: 'status' })).status).toBe(1);
});

it('accepts boolean and string false grades and counts only P0/P1 as false blockers', () => {
  const path = write('result.json', {
    ...report,
    findings: [
      { id: 'a', priority: 'P1' },
      { id: 'b', priority: 'P2' },
      { id: 'c', priority: 'P0' },
    ],
  });
  const grades = write('labels.json', { a: false, b: false, c: 'false' });
  const output = run('pr28', path, grades);
  expect(output.status, output.stderr).toBe(0);
  expect(JSON.parse(output.stdout)).toMatchObject({ falseAlarms: 3, falseBlockers: 2 });
  expect(run('pr28', path, write('bad.json', { a: true, b: false, c: 'false' })).status).toBe(1);
});

it('refuses to compare other snapshots, incomplete reports, non-default modes or cache hits', () => {
  for (const changes of [
    { head: targets.followup.head },
    { scope: { base: 'wrong', baseTip: base } },
    { scope: { base } },
    { scope: { base, baseTip: 'a'.repeat(40) } },
    { coverage: { ...report.coverage, files: 38, reviewed: 38 } },
    { sessions: [...report.sessions, { lens: 'notes' }] },
    { sweep: true },
    { sessions: [{ lens: 'general' }] },
    { coverage: { ...report.coverage, cached: 1, reviewed: 1 } },
    { coverage: { ...report.coverage, failed: [{ lens: 'verify' }] } },
  ]) {
    expect(run('pr28', write('input.json', { ...report, ...changes })).status).toBe(1);
  }
});
