import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const { base, context, targets } = json(new URL('targets.json', import.meta.url));

// Nothing in the scored checkout contains the answer key. Don't use the developer's saved reviews.
function run(head) {
  const dir = mkdtempSync(join(tmpdir(), 'sl-benchmark-'));
  const repo = join(dir, 'repo');
  const output = join(dir, 'result.json');
  const git = (...args) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, encoding: 'utf8' }).trim();
  try {
    if (git('merge-base', base, head) !== base) throw new Error('Wrong or missing historical base');
    git('clone', '-q', '--no-hardlinks', '--no-checkout', '.', repo);
    git('-C', repo, 'checkout', '--detach', '-q', head);
    git('-C', repo, 'remote', 'remove', 'origin');
    if (git('-C', repo, 'rev-parse', 'HEAD') !== head || git('-C', repo, 'status', '--porcelain'))
      throw new Error('Not a clean frozen checkout');
    console.error(`Running one paid review of ${head}; saving ${output}`);
    const { GH_TOKEN: _gh, GITHUB_TOKEN: _github, ...env } = process.env;
    const report = execFileSync(
      process.execPath,
      [
        join(root, 'dist/bin.js'),
        'review',
        '--fresh',
        '--no-preferences',
        '--json',
        `--context=${context}`,
        '--base',
        base,
      ],
      {
        cwd: repo,
        env: { ...env, XDG_STATE_HOME: dir },
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    );
    writeFileSync(output, report, { flag: 'wx', mode: 0o600 });
    return output;
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

function benchmark() {
  const [name, input, labels, ...extra] = process.argv.slice(2);
  if (!Object.hasOwn(targets, name) || extra.length || (input === '--live' && labels)) {
    throw new Error(`Usage: pnpm bench:review ${Object.keys(targets).join('|')} [--live | result.json [labels.json]]`);
  }
  const { head, files, defects, controls } = targets[name];
  if (!input) return { head, base, defects, controls };
  const file = input === '--live' ? run(head) : input;
  const saved = json(file);
  const result = saved.result ?? saved;
  const { coverage, findings, usage, sessions } = result;
  if (
    result.head !== head ||
    result.scope?.base !== base ||
    result.scope.baseTip !== base ||
    result.sweep ||
    result.origin ||
    coverage?.files !== files ||
    coverage.failed.length ||
    coverage.cached ||
    coverage.reviewed !== coverage.files ||
    !Array.isArray(sessions) ||
    sessions.some((s) => !['general', 'edge-cases', 'integration', 'verify'].includes(s.lens)) ||
    !['general', 'edge-cases', 'integration'].every((role) => sessions.some((s) => s.lens === role))
  )
    throw new Error('Expected a complete uncached default review of the frozen base and head.');
  const summary = { file, head, score: result.score, usage, reports: findings.length };
  if (!labels)
    return {
      ...summary,
      findings: findings.map(({ id, priority, path, line, title }) => ({ id, priority, path, line, title })),
    };
  const grades = json(labels);
  const ids = new Set(findings.map((f) => f.id));
  if (ids.size !== findings.length || Object.keys(grades).length !== ids.size)
    throw new Error('Grade every finding exactly once');
  const found = new Set(),
    falseAlarms = new Set(),
    other = new Set();
  let falseBlockers = 0,
    duplicates = 0;
  for (const { id, priority } of findings) {
    const grade = grades[id] === false ? 'false' : grades[id];
    if (!id || typeof grade !== 'string') throw new Error(`Missing grade for ${id}`);
    if (Object.hasOwn(defects, grade)) {
      if (found.has(grade)) duplicates++;
      found.add(grade);
    } else if (grade === 'other') other.add(id);
    else if (/^other:[a-z0-9-]+$/.test(grade)) {
      if (other.has(grade)) duplicates++;
      other.add(grade);
    } else if (grade === 'false' || Object.hasOwn(controls, grade)) {
      falseAlarms.add(id);
      if (priority !== 'P2') falseBlockers++;
    } else throw new Error(`Unknown grade ${grade}`);
  }
  const missed = Object.keys(defects).filter((k) => !found.has(k));
  return {
    ...summary,
    detected: found.size,
    known: Object.keys(defects).length,
    missed,
    duplicates,
    other: other.size,
    falseAlarms: falseAlarms.size,
    falseBlockers,
  };
}

try {
  console.log(JSON.stringify(benchmark(), null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
