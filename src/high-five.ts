import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import {
  chmodSync,
  constants,
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { promisify } from 'node:util';
import { checkoutPr, localBaseRef, main, samePr, type Deps } from './cli.js';
import { readDefaults } from './config.js';
import { diffSnippet, parseDiff } from './diff.js';
import { ruleLine, scopeLine } from './format.js';
import { jsonObject } from './review.js';
import { counts } from './score.js';
import { diffHashOf, orderedFindings, type ReviewState } from './state.js';
import type { Finding, Result } from './types.js';

interface Controls {
  ready(): boolean;
  status(text: string): void;
  confirm(message: string): Promise<boolean>;
  propose(system: string, data: string): Promise<string>;
  isExpression(path: string, source: string, start: number, end: number): boolean;
}

const clean = (s: string) => s.replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 300);
const run = promisify(execFile);
const noFollow = constants.O_RDONLY | constants.O_NOFOLLOW;

// Keep the CLI's exact comparison and settings without reading or replacing the user's saved review.
// Each round builds on the one before, so it checks the last fix instead of starting the search over.
async function review(base: string, deps: Deps, before?: ReviewState) {
  let result: Result | undefined;
  let saved: ReviewState | undefined;
  const code = await main(['review', '--json', ...(base ? ['--base', base] : [])], {
    ...deps,
    gh: async (args, stdin, cwd) => {
      if (args[0] !== 'pr' || args[1] !== 'view') throw new Error('Local reviews only');
      return deps.gh(args, stdin, cwd);
    },
    stateStore: async () => ({
      load: async () => before,
      save: async (_, state) => {
        saved = state;
      },
    }),
    onResult: (value) => {
      result = value;
    },
  });
  if (code || !result || !saved || saved.target.kind !== 'branch') throw new Error('No current local review');
  return { result, saved };
}

async function verifyCheckoutPr(deps: Deps, saved: ReviewState) {
  const { scope } = saved.result;
  const { pr } = saved.target;
  if (!scope?.automatic || !pr) return;
  // The automatic ref is an immutable SHA, not the checkout's current PR association.
  const current = await checkoutPr(deps);
  if (
    current.state !== 'OPEN' ||
    !samePr(current.target, pr) ||
    current.baseRefName !== scope.baseRef ||
    current.baseRefOid !== scope.baseTip
  )
    throw new Error('Checkout PR changed');
}

function sourcePath(path: string) {
  if (!/^(?:(?:src|lib)\/(?:[\w-]+\/)*)?[\w-]+\.[cm]?[jt]s$/.test(path)) return false;
  // Split path segments and kebab, snake and camel case names, not words like checkout or latest.
  const tokens = path
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1-$2')
    .split(/[/_.-]+/);
  const reserved =
    /^(?:tests?|testing|specs?|configs?|configuration|checks?|lint|setup|builds?|fixtures?|reviews?|scripts?|tools?|tooling|vitest|jest|eslint|oxlint|tsconfig|jsconfig|webpack|rollup|esbuild|vite|prettier|babel)$/i;
  return !tokens.some((token) => reserved.test(token));
}

function candidate(finding: Finding, original: string, reply: string, isExpression: Controls['isExpression']) {
  const lines = original.split('\n');
  const raw = lines[finding.line - 1];
  const before = raw?.replace(/\r$/, '');
  // jsonObject also accepts prose; edits require exactly one bare or fenced object.
  const text = reply.trim();
  const body = /^```json[ \t]*\r?\n([\s\S]*)\r?\n```$/i.exec(text)?.[1]?.trim() ?? text;
  const proposal = body.startsWith('{') && body.endsWith('}') ? jsonObject(body) : undefined;
  const after = proposal && Object.keys(proposal).length === 1 ? proposal['line'] : undefined;
  // The allowlist limits the edit; parsing both versions checks its syntactic context.
  const operand = /(?:[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*|\d+(?:\.\d+)?)/;
  const prefix =
    /[ \t]*(?:(?:function \w+\([\w, :]*\) { )?return |(?:(?:export )?const |exports\.)\w+ = (?:\([\w, :]*\)|\w+) => )/;
  const operator = /[+*/%-]|[<>]=?|[!=]==|&&|\|\||\?\?/;
  const expression = new RegExp(
    `^(${prefix.source})(${operand.source}(?: (?:${operator.source}) ${operand.source})?)(;|;? })$`,
  );
  const from = before?.match(expression);
  const to = typeof after === 'string' ? after.match(expression) : null;
  if (
    !from ||
    !to ||
    typeof after !== 'string' ||
    before === after ||
    after.length > 240 ||
    from[1] !== to[1] ||
    from[3] !== to[3] ||
    /[\r\n]/.test(after)
  )
    throw new Error('Unsafe or unchanged proposal');
  lines[finding.line - 1] = raw?.endsWith('\r') ? after + '\r' : after;
  const updated = lines.join('\n');
  const start = lines.slice(0, finding.line - 1).reduce((n, line) => n + line.length + 1, 0) + from[1]!.length;
  if (
    !isExpression(finding.path, original, start, start + from[2]!.length) ||
    !isExpression(finding.path, updated, start, start + to[2]!.length)
  )
    throw new Error('Unsafe expression');
  return { before, after, updated };
}

function regular(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) throw new Error(`Missing tracked file; restore it before checks: ${path}`);
  if (stat.mode & 0o7000) throw new Error(`Unsupported special permissions: ${path}`);
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync(path) !== path)
    throw new Error(`Unsafe file or link: ${path}`);
  return stat;
}

type Suite = 'node --test' | 'vitest run';

function testSuite(packageJson: string): Suite {
  const { scripts } = JSON.parse(packageJson);
  if (!scripts) return 'node --test';
  const command = Object.hasOwn(scripts, 'test') ? scripts.test : 'node --test';
  if (
    Object.hasOwn(scripts, 'pretest') ||
    Object.hasOwn(scripts, 'posttest') ||
    !['node --test', 'vitest run'].includes(command)
  )
    throw new Error('Unsupported test scripts; run project checks manually');
  return command;
}

export function nodeTestArgs(version: string, flags: ReadonlySet<string>) {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 8))
    throw new Error('Node 22.8 or newer required for in-process tests. Upgrade Node and restart Pi.');
  const permission = flags.has('--permission') ? '--permission' : '--experimental-permission';
  if (!flags.has(permission)) throw new Error('Node permissions unavailable. Upgrade Node and restart Pi.');
  // Early Node 22 supports the experimental isolation switch only on the command line, not in NODE_OPTIONS.
  const isolation = flags.has('--test-isolation') ? '--test-isolation=none' : '--experimental-test-isolation=none';
  return [permission, '--allow-fs-read=.', '--test', isolation, '--test-reporter=tap'];
}

function trackedFiles(index: string) {
  const files = new Map<string, string>();
  for (const entry of index.split('\0')) {
    if (!entry) continue;
    const match = /^(\d+) [a-f0-9]+ 0\t(.+)$/s.exec(entry);
    const name = match?.[2];
    const mode = match?.[1];
    if (
      !name ||
      !mode ||
      /[\\\uFFFD]/.test(name) ||
      name.split('/').some((part) => !part || part === '.' || part === '..' || part === '.git')
    )
      throw new Error('Invalid tracked path or unresolved index');
    if (mode === '160000') throw new Error(`Unsupported submodule: ${name}; run checks manually`);
    if (!['100644', '100755', '120000'].includes(mode)) throw new Error(`Unsupported tracked mode: ${name}`);
    files.set(name, mode);
  }
  return files;
}

function checkManifest(root: string, tracked: Map<string, string>) {
  if (!tracked.has('package.json') && lstatSync(join(root, 'package.json'), { throwIfNoEntry: false }))
    throw new Error('Untracked package.json; track or remove it before running checks');
}

type Patch = { path: string; original: string; updated: string; previousInputs: string };

// Fingerprint the tested bytes, including files Git may hide from a diff.
async function trackedInputs(
  root: string,
  tracked: Map<string, string>,
  signal?: AbortSignal,
  patch?: Patch,
  copyTo?: string,
) {
  const hash = createHash('sha256');
  // Check the actual bytes used to build the candidate against the previous test run.
  const unpatched = patch && createHash('sha256');
  checkManifest(root, tracked);
  const links = new Map<string, string>();
  for (const [name, indexMode] of tracked) {
    signal?.throwIfAborted();
    let parent = root;
    for (const part of name.split('/').slice(0, -1)) {
      parent = join(parent, part);
      if (!lstatSync(parent, { throwIfNoEntry: false })?.isDirectory())
        throw new Error(`Missing or unsafe tracked parent: ${name}`);
    }
    const source = join(root, name);
    if (indexMode === '120000') {
      if (!lstatSync(source, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error(`Restore tracked symlink: ${name}`);
      const target = readlinkSync(source);
      const resolved = posix.join(posix.dirname(name), target);
      // Only direct links to tracked files. Do not follow a link to validate it.
      if (
        /^\/|[\\:\uFFFD]/.test(target) ||
        posix.normalize(target) !== target.replace(/^\.\//, '') ||
        !tracked.get(resolved)?.startsWith('100')
      )
        throw new Error(`Unsupported symlink: ${name}; use a relative link to a tracked regular file`);
      links.set(name, target);
      const entry = JSON.stringify([name, 'link', target]);
      hash.update(entry);
      unpatched?.update(entry);
      continue;
    }
    const { mode } = regular(source);
    let data = await readFile(source, { flag: noFollow });
    unpatched?.update(JSON.stringify([name, mode, data.length])).update(data);
    if (patch?.path === name) {
      if (!data.equals(Buffer.from(patch.original))) throw new Error('Working tree changed');
      data = Buffer.from(patch.updated);
    }
    hash.update(JSON.stringify([name, mode, data.length])).update(data);
    if (copyTo) {
      const destination = join(copyTo, name);
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, data, { flag: 'wx' });
      await chmod(destination, mode & 0o777);
    }
  }
  if (patch && unpatched?.digest('hex') !== patch.previousInputs) throw new Error('Working tree changed');
  // Create links last, so no copied path can write through one.
  if (copyTo) {
    for (const [name, target] of links) {
      const destination = join(copyTo, name);
      await mkdir(dirname(destination), { recursive: true });
      await symlink(target, destination, 'file');
    }
  }
  checkManifest(root, tracked);
  return hash.digest('hex');
}

// Only run a fixed test command, never package hooks or model-supplied commands.
async function checks(root: string, tracked: Map<string, string>, suite: Suite, signal?: AbortSignal, patch?: Patch) {
  const cwd = await mkdtemp(join(tmpdir(), 'high-five-'));
  try {
    const inputs = await trackedInputs(root, tracked, signal, patch, cwd);
    const vitest = suite === 'vitest run';
    if (vitest) await symlink(join(root, 'node_modules'), join(cwd, 'node_modules'), 'dir');
    const reportPath = join(cwd, randomUUID() + '.json');
    const args = vitest
      ? ['node_modules/vitest/vitest.mjs', 'run', '--reporter=json', '--outputFile=' + reportPath, '--no-cache']
      : nodeTestArgs(process.versions.node, process.allowedNodeEnvironmentFlags);
    let stdout: string;
    let nonzero = false;
    try {
      ({ stdout } = await run(process.execPath, args, {
        cwd,
        env: vitest ? { HOME: cwd, PATH: process.env['PATH'], CI: '1' } : {},
        signal,
        timeout: 90000,
        killSignal: 'SIGKILL',
        maxBuffer: 1 << 24,
      }));
    } catch (error) {
      const failure = error as { code?: number; stdout?: string };
      // A broken import isn't a failing assertion that a proposed edit can safely address.
      const unavailable = /^\s*code: ['"]?(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|ERR_ACCESS_DENIED)\b/m;
      if (!vitest && unavailable.test(failure.stdout ?? ''))
        throw new Error(
          'node --test could not load a module or access a resource. The temporary tracked copy excludes installed node_modules. Check imports and run the suite in your trusted checkout.',
        );
      if (patch || failure.code !== 1 || (!vitest && !failure.stdout)) throw new Error(`${suite} failed or timed out`);
      stdout = failure.stdout ?? '';
      nonzero = true;
    }
    const report = vitest ? JSON.parse(await readFile(reportPath, 'utf8')) : undefined;
    const total = Number(report?.numTotalTests ?? /^# tests (\d+)$/m.exec(stdout)?.[1]);
    const passed = Number(report?.numPassedTests ?? /^# pass (\d+)$/m.exec(stdout)?.[1]);
    const failed = Number(report?.numFailedTests ?? /^# fail (\d+)$/m.exec(stdout)?.[1]);
    if (
      !total ||
      total !== passed + failed ||
      nonzero !== failed > 0 ||
      report?.numPendingTests ||
      report?.numTodoTests
    )
      throw new Error(`${suite} empty, skipped or incomplete`);
    return { inputs, total, failed, summary: `${suite}: ${passed} passed, ${failed} failed` };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

function apply(path: string, original: string, updated: string) {
  const temp = `${path}.${randomUUID()}`;
  const mode = regular(path).mode & 0o777;
  writeFileSync(temp, updated, { flag: 'wx', mode });
  try {
    chmodSync(temp, mode);
    if ((regular(path).mode & 0o777) !== mode) throw new Error('File mode changed before apply');
    if (!readFileSync(path, { flag: noFollow }).equals(Buffer.from(original)))
      throw new Error('File changed before apply');
    renameSync(temp, path);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}

export async function highFive(base: string, deps: Deps, ui: Controls): Promise<string> {
  const log = ['/high-five · local tracked changes only'];
  let tests = 0;
  let suite: Suite = 'node --test';
  try {
    if (base && (!/^[\w][\w./~-]*$/.test(base) || /^\d+$/.test(base)))
      throw new Error('Usage: /high-five [local-base-ref]');
    const ready = () => {
      if (!ui.ready()) throw new Error('Requires an idle, trusted interactive Pi session');
    };
    ready();
    const git = (...args: string[]) => deps.git(args);
    const root = realpathSync((await git('rev-parse', '--show-toplevel')).trim());
    if (root !== realpathSync(deps.cwd)) throw new Error('Run from the repository root');
    const index = () => git('ls-files', '--stage', '-z');
    const initialIndex = await index();
    const tracked = trackedFiles(initialIndex);
    checkManifest(root, tracked);
    const untracked = (await git('ls-files', '--others', '--exclude-standard', '-z')).split('\0').filter(Boolean);
    if (untracked.length) log.push(`Skipped untracked: ${untracked.map(clean).join(', ')}`);
    const identity = async (entries: string) =>
      JSON.stringify([
        await git('rev-parse', 'HEAD'),
        await git('branch', '--show-current'),
        entries,
        await readDefaults(deps.configPath),
      ]);
    let mergeBase: string | undefined;
    let baseTip: string | undefined;
    let resolvedBase = base;
    const initial = await identity(initialIndex);
    const snapshot = async () => {
      if ((await identity(await index())) !== initial) throw new Error('HEAD, branch, index or settings changed');
      if (
        mergeBase &&
        (!baseTip ||
          !resolvedBase ||
          (await git('rev-parse', '--verify', `${resolvedBase}^{commit}`)).trim() !== baseTip ||
          (await git('merge-base', baseTip, 'HEAD')).trim() !== mergeBase)
      )
        throw new Error('Base changed');
      const hash = diffHashOf(await git('diff', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD'));
      checkManifest(root, tracked);
      return hash;
    };
    let expected = await snapshot();
    const unchanged = async () => {
      if ((await snapshot()) !== expected) throw new Error('Working tree changed');
      ready();
    };
    let testedInputs: string | undefined;
    const verifyInputs = async (patch?: Patch) => {
      if ((await trackedInputs(root, tracked, deps.signal, patch)) !== testedInputs)
        throw new Error('Working tree changed');
      ready();
    };
    const seen = new Set([expected]);
    let basis: string | undefined;
    let previous: { score: number; count: number } | undefined;
    let before: ReviewState | undefined;
    for (let round = 1; round <= 5; round++) {
      ui.status(`/high-five · review ${round}/5`);
      const { result, saved } = await review(base, deps, before);
      before = saved;
      const { score, findings, coverage, files } = result;
      baseTip = result.scope?.baseTip;
      const current = JSON.stringify([saved.target, baseTip, result.scope?.baseRef, saved.options, result.tools]);
      if (basis && basis !== current) throw new Error('Review basis or settings changed');
      basis = current;
      resolvedBase = localBaseRef(saved.target.baseRef ?? base, result.scope?.automatic);
      mergeBase = saved.target.base;
      await unchanged();
      if (round === 1) log.push(scopeLine(result), ruleLine(result));
      const changed = parseDiff(saved.diff);
      const skipped = changed.filter((f) => !files.some((file) => file.path === f.path));
      if (skipped.length) log.push(`Not reviewed: ${skipped.map((f) => clean(f.path)).join(', ')}`);
      if (
        !coverage.files ||
        coverage.failed.length ||
        coverage.reviewed + coverage.cached !== coverage.files ||
        files.length !== coverage.files ||
        skipped.length
      )
        throw new Error('Incomplete review');
      log.push(
        `Review ${round}: ${score}/5 · ${findings.length} finding${findings.length === 1 ? '' : 's'} · ${coverage.reviewed} fresh file${coverage.reviewed === 1 ? '' : 's'}`,
      );
      const ordered = orderedFindings(findings);
      const counted = ordered.filter(counts);
      const finding = counted[0];
      for (const item of ordered) log.push(clean(`${item.priority} ${item.path}:${item.line} ${item.title}`));
      const done = score === 5 && !finding;
      if (!done && round === 5) throw new Error('Five-review limit reached');
      if (previous && (score < previous.score || (score === previous.score && counted.length >= previous.count)))
        throw new Error('No review progress');
      const file = changed.find((f) => f.path === finding?.path);
      const added =
        file && finding
          ? diffSnippet(file, finding.line, 0).find((row) => row.isTarget && row.kind === 'add')
          : undefined;
      if (!done && (!finding || !added || !tracked.has(finding.path) || !sourcePath(finding.path)))
        throw new Error('No safe changed source line');
      if (!testedInputs) {
        const basePackage = await git('ls-tree', '--name-only', '-z', mergeBase, '--', 'package.json');
        if (Boolean(basePackage) !== tracked.has('package.json')) throw new Error('package.json presence changed');
        if (basePackage) {
          const manifest = join(root, 'package.json');
          regular(manifest);
          suite = testSuite(await git('cat-file', 'blob', mergeBase + ':package.json'));
          if (suite !== testSuite(await readFile(manifest, { encoding: 'utf8', flag: noFollow })))
            throw new Error('Test command changed');
        }
        const runner =
          suite === 'vitest run'
            ? 'vitest run using installed dependencies (not sandboxed)'
            : 'node --test without per-file isolation';
        if (
          !(await ui.confirm(
            `Run ${runner} in a temporary tracked copy? Approve only if this is the full suite and you trust the code.`,
          ))
        )
          throw new Error('Checks declined');
        await unchanged();
        const baseline = await checks(root, tracked, suite, deps.signal);
        log.push(baseline.summary);
        tests = baseline.total;
        testedInputs = baseline.inputs;
        await unchanged();
        if (done && baseline.failed) throw new Error('Tests failed despite the review score');
      }
      if (done) {
        await verifyCheckoutPr(deps, saved);
        await verifyInputs();
        await unchanged();
        log.push('Clean 5/5. Next: inspect the local diff and run any other project checks.');
        break;
      }
      if (!finding || !file || !added) throw new Error('Missing changed line');
      const path = join(root, finding.path);
      regular(path);
      const original = await readFile(path, { encoding: 'utf8', flag: noFollow });
      const prompt = await readFile(new URL('../prompts/high-five.md', import.meta.url), 'utf8');
      const reply = await ui.propose(prompt, JSON.stringify({ finding, diff: file.text }));
      const patch = candidate(finding, original, reply, ui.isExpression);
      if (patch.before !== added.text.replace(/\r$/, '')) throw new Error('Source does not match the reviewed diff');
      const label = `${finding.path}:${finding.line}`;
      if (!(await ui.confirm(`Test and apply if passing? ${label}\n- ${patch.before}\n+ ${patch.after}`)))
        throw new Error('Patch declined');
      await unchanged();
      ui.status('/high-five · ' + suite);
      const proposed = { path: finding.path, original, updated: patch.updated, previousInputs: testedInputs };
      const validated = await checks(root, tracked, suite, deps.signal, proposed);
      log.push(validated.summary);
      if (validated.failed || validated.total < tests) throw new Error('Tests failed or test count decreased');
      tests = validated.total;
      testedInputs = validated.inputs;
      await verifyCheckoutPr(deps, saved);
      await unchanged();
      await verifyInputs(proposed);
      await unchanged();
      apply(path, original, patch.updated);
      log.push(`Applied ${label}: ${patch.after}`);
      previous = { score, count: counted.length };
      const next = await snapshot();
      await verifyInputs();
      if (seen.has(next)) throw new Error('No tracked progress');
      seen.add(next);
      expected = next;
    }
  } catch (error) {
    log.push(`Stopped: ${clean(error instanceof Error ? error.message : String(error))}`);
    if (!tests) log.push('Checks skipped or unavailable.');
    log.push('Next: inspect the diff, resolve remaining issues and run project checks manually.');
  }
  return log.join('\n');
}
