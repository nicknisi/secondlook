import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = fileURLToPath(new URL('.', import.meta.url));

const PATTERNS = [
  /\.catch\(\s*\(\s*\)\s*=>\s*undefined\s*\)/gu,
  /\bcatch(?:\s*\(\s*(?:\w+\s*)?\))?\s*\{\s*return\s+undefined\s*(?:;\s*)?\}/gu,
] as const;

/**
 * Intentional probes where turning a failure into `undefined` is explicitly desired (exact per-file counts).
 * Any new silent catch, or any stale count after one is removed, fails this test.
 */
const ALLOWED: Readonly<Record<string, { count: number; reason: string }>> = {
  'cli.ts': {
    count: 2,
    reason:
      'stateStore() returns undefined outside a git repo; originRepoSlug() returns undefined when no git remote exists',
  },
  'review.ts': {
    count: 1,
    reason: 'jsonObject() probes untrusted model text for JSON; callers record a failed session on undefined',
  },
};

function findSilentFailures(text: string): number[] {
  const lines: number[] = [];
  for (const pattern of PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      lines.push(text.slice(0, match.index).split('\n').length);
    }
  }
  return lines.sort((a, b) => a - b);
}

describe('failures are not silently turned into undefined', () => {
  it('flags silent catches and accepts conforming error-handling witnesses', () => {
    expect(findSilentFailures('try { x(); } catch { return undefined; }')).toEqual([1]);
    expect(findSilentFailures('await p.catch(() => undefined);')).toEqual([1]);
    // Conforming witnesses: inspecting error code or returning a typed outcome.
    expect(
      findSilentFailures('try { x(); } catch (e) { if (e.code === "ENOENT") return undefined; throw e; }'),
    ).toEqual([]);
    expect(findSilentFailures('try { x(); } catch (e) { return { ok: false, error: String(e) }; }')).toEqual([]);
  });

  it('has no unallowlisted or stale silent-failure catches in non-test source files', () => {
    const sources = readdirSync(here)
      .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
      .sort();
    const problems: string[] = [];
    const seen = new Map<string, number[]>();

    for (const name of sources) {
      const lines = findSilentFailures(readFileSync(join(here, name), 'utf8'));
      if (lines.length > 0) seen.set(name, lines);
      const allowed = ALLOWED[name]?.count ?? 0;
      if (lines.length > allowed) {
        problems.push(
          `${name}:${lines.join(',')} has ${lines.length} silent catch(es), ${allowed} allowed (return a typed error or document a genuine probe)`,
        );
      }
    }
    for (const [name, entry] of Object.entries(ALLOWED)) {
      const actual = seen.get(name)?.length ?? 0;
      if (actual < entry.count) {
        problems.push(`${name} has ${actual} silent catch(es), fewer than allowlisted ${entry.count}; lower or remove`);
      }
    }

    expect(problems, problems.join('\n')).toEqual([]);
  });
});
