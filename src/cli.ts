import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import {
  fromThreads,
  review,
  THREADS_QUERY,
  toComment,
  toText,
  type FindingType,
  type Host,
  type Result,
  type TextOptions,
  type Tool,
  type Usage,
} from './core.js';
import { stderrSpinner, type ProgressReporter } from './spinner.js';

const USAGE = `Usage: secondlook [options] [<pr-url | owner/repo#number>]

Reviews this branch as it is on disk against a base (its commits plus uncommitted changes
to files git tracks), or reviews a GitHub pull request in an isolated temporary checkout.
The review sessions run through the pi CLI, with read-only tools.

  --pr <ref>          Review a pull request: number, owner/repo#number, or GitHub URL.
                      Needs the gh CLI. Leaves your working tree untouched and uses the PR
                      title and description as --context unless --context is also given
  --base <ref>        What the change is compared against (default: origin/HEAD)
  --model <id>        Model for the sessions, as pi names it (default: pi's own)
  --thinking <level>  Thinking level for the sessions (default: medium)
  --no-tools          Review from the diff alone, without reading other files
  --types <list>      What to look for: logic, syntax, style, or all (default: logic).
                      Only logic findings count toward the score
  --impact <how>      Also say how much is at stake if the change is wrong, 1 to 5.
                      signals: from the diff, by code. model: one more session that can only raise it
  --context <text>    What this change is meant to do (sets scope, and adds Alignment to --impact model)
  --state <file>      Keep the last result here, so a re-run reviews only what moved
  --comment           Print a pull request comment instead of terminal text
  --json              Print the result as JSON
  -v, --verbose       Show full second-look confirmations and syntax/style note details
  --min-score <n>     Exit 1 when the score is below n

secondlook threads [--pr <ref>] [--comment | --json] [--min-score <n>]

Scores a pull request from the review threads CodeRabbit has open on it, with the same
score table and no model. It gives no score until CodeRabbit has finished reviewing the
head commit. Needs the gh CLI. Without --pr it takes the current branch's pull request.
`;

const TOOLS: readonly Tool[] = ['read', 'grep', 'find'];
const TYPES: readonly FindingType[] = ['logic', 'syntax', 'style'];
const DEFAULT_TYPES: readonly FindingType[] = ['logic'];
const DEFAULT_THINKING = 'medium';
// Flags that undo what a user's git config can change about a diff: its colors, its scope, its path prefixes,
// and filters (external diff, textconv) that can show a changed file as unchanged.
const DIFF_FLAGS = [
  '-c',
  'core.quotePath=false',
  'diff',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--no-relative',
  '--src-prefix=a/',
  '--dst-prefix=b/',
] as const;

// shortcut: fixed limits, make them flags if a machine or a plan needs other numbers.
const SESSIONS_AT_ONCE = 3;
const SESSION_MS = 30 * 60_000;

export interface Session {
  prompt: string;
  tools: readonly Tool[];
  cwd: string;
  model: string | undefined;
  thinking: string | undefined;
}

/** Everything the CLI reaches outside itself for, so tests can stand in for git and for the model. */
export interface Deps {
  /** The directory being reviewed. A relative --state path is kept here, since a host such as pi can review a directory other than the process's own. */
  cwd: string;
  /** stdout of `git <args>`, run in `cwd` (defaults to `deps.cwd`). Rejects with git's own message when git fails. */
  git(args: readonly string[], cwd?: string): Promise<string>;
  /** stdout of `gh <args>`, for pull request metadata, cloning, and review threads. */
  gh(args: readonly string[]): Promise<string>;
  /** One model session: the prompt in, the final text out. */
  session(session: Session): Promise<{ text: string; usage?: Usage }>;
  write(text: string): void;
  /** Animated live progress reporter while a review runs (stderr spinner on an interactive TTY). */
  progress?: ProgressReporter;
  /** Terminal formatting defaults (color and wrap width) when printing plain text. */
  tty?: Pick<TextOptions, 'color' | 'width'>;
}

interface PiEvent {
  type?: string;
  message?: {
    role?: string;
    content?: unknown;
    stopReason?: string;
    errorMessage?: string;
    usage?: { totalTokens?: number; cost?: { total?: number } };
  };
}

/** The last assistant text of a `pi --mode json` run, and what the whole run used. */
export function piReply(stdout: string): { text: string; usage: Usage } {
  let text: string | undefined;
  let tokens = 0;
  let usd = 0;
  let failure: string | undefined;
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    let event: PiEvent;
    try {
      event = JSON.parse(line) as PiEvent;
    } catch {
      continue;
    }
    const message = event.message;
    if (event.type !== 'message_end' || message?.role !== 'assistant') continue;
    // pi retries a failed model call itself, so an error counts only when no reply came after it.
    failure = message.stopReason === 'error' ? (message.errorMessage ?? 'pi stopped with an error') : undefined;
    if (failure !== undefined) continue;
    tokens += message.usage?.totalTokens ?? 0;
    usd += message.usage?.cost?.total ?? 0;
    if (!Array.isArray(message.content)) continue;
    const parts = (message.content as { type?: string; text?: string }[])
      .filter((part) => part.type === 'text')
      .map((part) => part.text ?? '');
    // A turn that only calls tools has no text. Keep the last one that says something.
    if (parts.join('').trim()) text = parts.join('');
  }
  if (failure !== undefined) throw new Error(failure);
  if (text === undefined) throw new Error('pi gave no reply');
  return { text, usage: { tokens, usd } };
}

/**
 * One review session through `pi -p`. It loads nothing from the repository or from the user's pi setup:
 * a change under review could otherwise bring its own extension, skill or AGENTS.md and steer or run code in the reviewer.
 */
function piSession(session: Session): Promise<{ text: string; usage?: Usage }> {
  const args = [
    '-p',
    '--mode',
    'json',
    '--no-session',
    '--no-extensions',
    '--no-skills',
    '--no-prompt-templates',
    '--no-context-files',
    // Empty on purpose. Left out, pi appends SYSTEM.md and APPEND_SYSTEM.md from the user's settings and from the
    // project under review, which a change can edit. Empty keeps pi's own prompt and stops both.
    '--system-prompt',
    '',
    '--append-system-prompt',
    '',
    '--no-mcp',
    '--no-approve',
    ...(session.tools.length > 0 ? ['--tools', session.tools.join(',')] : ['--no-tools']),
    ...(session.model ? ['--model', session.model] : []),
    ...(session.thinking ? ['--thinking', session.thinking] : []),
  ];
  return new Promise((resolve, reject) => {
    // shortcut: macOS and Linux only. On Windows npm installs pi as pi.cmd, which spawn can't start without a shell. Use cross-spawn when someone needs it.
    const child = spawn('pi', args, { cwd: session.cwd, timeout: SESSION_MS });
    let stdout = '';
    let stderr = '';
    // Decoded as a stream: a chunk can end in the middle of a character, and a mangled path would lose its finding.
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.on('error', (error) => reject(new Error(`could not start pi: ${error.message}`)));
    child.on('close', (code, signal) => {
      if (code !== 0) {
        reject(
          new Error(`pi ${signal ? `was stopped by ${signal}` : `exited with ${code}`}: ${stderr.trim().slice(-400)}`),
        );
        return;
      }
      try {
        resolve(piReply(stdout));
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    // A session that dies early closes its stdin. The close handler reports that, so the write error is not a second failure.
    child.stdin.on('error', () => {});
    child.stdin.end(session.prompt);
  });
}

const run = promisify(execFile);

/** The real git and the real pi, with git run in `cwd`. */
export function realDeps(cwd: string = process.cwd()): Deps {
  const noColor = Boolean(process.env['NO_COLOR']);
  const progress = stderrSpinner();
  return {
    cwd,
    // LC_ALL=C keeps git's messages in the wording readBase() matches on.
    git: async (args, dir = cwd) =>
      (await run('git', [...args], { cwd: dir, maxBuffer: 1 << 28, env: { ...process.env, LC_ALL: 'C' } })).stdout,
    gh: async (args) => (await run('gh', [...args], { cwd, maxBuffer: 1 << 26 })).stdout,
    session: piSession,
    write: (text) => process.stdout.write(`${text}\n`),
    ...(progress ? { progress } : {}),
    tty: {
      color: Boolean(process.stdout.isTTY) && !noColor,
      width: process.stdout.columns ? Math.min(process.stdout.columns, 100) : 100,
    },
  };
}

/** Runs at most `max` tasks at once, the rest in the order they came. */
function limited(max: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (task) => {
    if (active < max) active++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await task();
    } finally {
      // Hand the slot straight to the next one waiting, so a newcomer can't take it in between.
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The last Result kept in a state file, or undefined when there is none yet or it is not one. */
async function priorFrom(path: string): Promise<Result | undefined> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const value = JSON.parse(text) as Partial<Result>;
    return value.version === 1 && Array.isArray(value.files) && Array.isArray(value.findings)
      ? (value as Result)
      : undefined;
  } catch {
    return undefined;
  }
}

/** `--min-score` as a number, or undefined when it was not given. */
function minOf(value: string | undefined): number | undefined {
  const min = value === undefined ? undefined : Number(value);
  if (min !== undefined && !(Number.isInteger(min) && min >= 1 && min <= 5)) {
    throw new Error(`--min-score takes a whole number from 1 to 5, not "${value}"`);
  }
  return min;
}

export interface PrRef {
  number: string;
  /** `owner/name`, when named by a URL or `owner/name#number`. */
  repo?: string;
}

const SLUG_PART = /^[A-Za-z0-9._-]+$/;
const validRepo = (repo: string): boolean => {
  const parts = repo.split('/');
  if (parts.length !== 2) return false;
  return parts.every((part) => SLUG_PART.test(part) && part !== '.' && part !== '..' && !part.startsWith('-'));
};

/**
 * Parse a pull request reference: a GitHub URL, `owner/repo#number`, or (when `allowBareNumber` is true) a number.
 * Returns undefined for anything else so invalid input never reaches `gh` or `git`.
 */
export function parsePr(input: string, allowBareNumber = true): PrRef | undefined {
  const text = input.trim();
  const url = /^https?:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/([1-9]\d*)(?:[/?#].*)?$/.exec(text);
  if (url?.[1] && url[2] && validRepo(url[1])) return { repo: url[1], number: url[2] };
  const short = /^([^/\s#]+\/[^/\s#]+)#([1-9]\d*)$/.exec(text);
  if (short?.[1] && short[2] && validRepo(short[1])) return { repo: short[1], number: short[2] };
  if (allowBareNumber) {
    const bare = /^#?([1-9]\d*)$/.exec(text);
    if (bare?.[1]) return { number: bare[1] };
  }
  return undefined;
}

const REMOTE_REPO = /github\.com[:/]([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?)(?:\.git)?$/i;
const COMMIT_SHA = /^[0-9a-f]{40}$/i;

/** The fetch remote in `git remote -v` output pointing at `repo` (`owner/name`), preferring `origin`. */
function matchingRemote(remotes: string, repo: string): string | undefined {
  const want = repo.toLowerCase();
  let found: string | undefined;
  for (const line of remotes.split('\n')) {
    const match = /^(\S+)\t(\S+)\s+\(fetch\)$/.exec(line);
    if (!match) continue;
    const [, name, url] = match;
    if (!name || !url || name.startsWith('-')) continue;
    const slug = REMOTE_REPO.exec(url)?.[1];
    if (slug?.toLowerCase() !== want) continue;
    if (name === 'origin') return name;
    found ??= name;
  }
  return found;
}

interface PrMeta {
  title?: string;
  body?: string;
  baseRefName?: string;
  baseRefOid?: string;
  headRefOid?: string;
  url?: string;
}

interface Target {
  cwd: string;
  gitDir: string;
  base: string;
  head: string;
  diff: string;
  emptyMessage: string;
  context?: string;
  untracked: number;
  checkMoved?: () => Promise<boolean>;
  cleanup: () => Promise<void>;
}

/** Resolve and check out a GitHub pull request into a temporary directory, leaving the caller's working tree untouched. */
async function preparePr(pr: PrRef, deps: Deps): Promise<Target> {
  deps.progress?.emit({
    stage: 'pr',
    label: `fetching pull request #${pr.number}${pr.repo ? ` (${pr.repo})` : ''}`,
    state: 'start',
  });
  let meta: PrMeta;
  try {
    const viewArgs = [
      'pr',
      'view',
      pr.number,
      ...(pr.repo ? ['-R', pr.repo] : []),
      '--json',
      'number,title,body,baseRefName,baseRefOid,headRefOid,url',
    ];
    meta = JSON.parse(await deps.gh(viewArgs)) as PrMeta;
  } catch (error) {
    deps.progress?.emit({ stage: 'pr', label: `failed to fetch pull request #${pr.number}`, state: 'fail' });
    throw error;
  }
  const head = meta.headRefOid?.trim() ?? '';
  const baseOid = meta.baseRefOid?.trim() ?? '';
  const baseRefName = meta.baseRefName?.trim() ?? '';
  if (!COMMIT_SHA.test(head) || !COMMIT_SHA.test(baseOid)) {
    throw new Error(`pull request #${pr.number} did not report valid base and head commits`);
  }
  if (!baseRefName || baseRefName.startsWith('-')) {
    throw new Error(`pull request #${pr.number} has an invalid base branch "${baseRefName}"`);
  }
  const repo = pr.repo ?? (meta.url ? parsePr(meta.url, false)?.repo : undefined);
  if (!repo) throw new Error(`could not determine repository for pull request #${pr.number}`);

  const context = [meta.title?.trim(), meta.body?.trim()].filter(Boolean).join('\n\n') || undefined;
  deps.progress?.emit({
    stage: 'pr',
    label: `checking out ${repo}#${pr.number} (${head.slice(0, 12)})`,
    state: 'start',
  });
  const tmp = await mkdtemp(join(tmpdir(), 'secondlook-pr-'));
  const checkout = join(tmp, 'repo');

  const fetchPr = async (dir: string, remote: string): Promise<string> => {
    try {
      await deps.git(['fetch', '--no-tags', remote, baseOid, `refs/pull/${pr.number}/head`], dir);
      return baseOid;
    } catch {
      // Fallback for servers that refuse bare SHA fetches: fetch base branch tip and PR head without updating local refs.
      await deps.git(['fetch', '--no-tags', remote, `refs/heads/${baseRefName}`], dir);
      const baseTip = (await deps.git(['rev-parse', 'FETCH_HEAD^{commit}'], dir)).trim();
      await deps.git(['fetch', '--no-tags', remote, `refs/pull/${pr.number}/head`], dir);
      return baseTip;
    }
  };

  let cleanup: () => Promise<void> = () => rm(tmp, { recursive: true, force: true });
  try {
    let localTop: string | undefined;
    let remote: string | undefined;
    try {
      localTop = (await deps.git(['rev-parse', '--show-toplevel'])).trim();
      remote = matchingRemote(await deps.git(['remote', '-v'], localTop), repo);
    } catch {
      localTop = undefined;
    }

    let base: string;
    if (localTop && remote) {
      try {
        base = (await deps.git(['merge-base', baseOid, head], localTop)).trim();
      } catch {
        const fetchedBase = await fetchPr(localTop, remote);
        base = (await deps.git(['merge-base', fetchedBase, head], localTop)).trim();
      }
      await deps.git(['worktree', 'add', '--detach', checkout, head], localTop);
      const worktreeHost = localTop;
      cleanup = async () => {
        await deps.git(['worktree', 'remove', '--force', checkout], worktreeHost).catch(() => {});
        await rm(tmp, { recursive: true, force: true });
      };
    } else {
      await deps.gh(['repo', 'clone', repo, checkout, '--', '--filter=blob:none', '--no-checkout']);
      const fetchedBase = await fetchPr(checkout, 'origin');
      base = (await deps.git(['merge-base', fetchedBase, head], checkout)).trim();
      await deps.git(['checkout', '--detach', head], checkout);
    }

    const diff = await deps.git([...DIFF_FLAGS, base, head], checkout);
    deps.progress?.emit({
      stage: 'pr',
      label: `checked out ${repo}#${pr.number} (${head.slice(0, 12)})`,
      state: 'done',
    });
    return {
      cwd: checkout,
      gitDir: checkout,
      base,
      head,
      diff,
      emptyMessage: `nothing to review: pull request #${pr.number} has no changes`,
      ...(context ? { context } : {}),
      untracked: 0,
      cleanup,
    };
  } catch (error) {
    deps.progress?.emit({ stage: 'pr', label: `failed to check out ${repo}#${pr.number}`, state: 'fail' });
    await cleanup();
    throw error;
  }
}

/** `secondlook threads`: a score from the review threads another bot has open, for repositories it already reviews. */
async function threads(argv: readonly string[], deps: Deps): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      pr: { type: 'string' },
      comment: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      verbose: { type: 'boolean', short: 'v', default: false },
      'min-score': { type: 'string' },
    },
  });
  if (positionals.length > 1) throw new Error(`unexpected argument "${positionals[1]}"`);
  if (positionals[0] !== undefined && values.pr !== undefined) {
    throw new Error('pass a pull request once, with --pr or as an argument');
  }
  const min = minOf(values['min-score']);
  try {
    deps.progress?.emit({ stage: 'threads', label: 'reading CodeRabbit review threads', state: 'start' });
    const raw =
      values.pr ?? positionals[0] ?? (await deps.gh(['pr', 'view', '--json', 'number', '--jq', '.number'])).trim();
    const pr = parsePr(raw, true);
    if (!pr) throw new Error(`"${raw}" is not a pull request number or URL`);
    // gh fills in {owner} and {repo} from the repository it is run in, or from GH_REPO, unless the PR ref named a repo.
    const [owner, name] = pr.repo ? pr.repo.split('/') : ['{owner}', '{repo}'];
    const fields = ['-F', `owner=${owner}`, '-F', `name=${name}`, '-F', `number=${pr.number}`];
    const result = fromThreads(
      JSON.parse(await deps.gh(['api', 'graphql', '-f', `query=${THREADS_QUERY}`, ...fields])),
    );
    deps.progress?.emit({ stage: 'threads', label: `read pull request #${pr.number} threads`, state: 'done' });
    deps.progress?.stop();
    deps.write(
      values.json
        ? JSON.stringify(result, null, 2)
        : values.comment
          ? toComment(result)
          : toText(result, { ...deps.tty, verbose: values.verbose }),
    );
    return min !== undefined && result.score < min ? 1 : 0;
  } finally {
    deps.progress?.stop();
  }
}

/** The CLI. Returns the exit code: 0, or 1 when the score is under --min-score. Throws on anything that stopped the review. */
export async function main(argv: readonly string[], deps: Deps = realDeps()): Promise<number> {
  if (argv[0] === 'threads') return threads(argv.slice(1), deps);
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      pr: { type: 'string' },
      base: { type: 'string' },
      model: { type: 'string' },
      thinking: { type: 'string' },
      'no-tools': { type: 'boolean', default: false },
      types: { type: 'string' },
      impact: { type: 'string' },
      context: { type: 'string' },
      state: { type: 'string' },
      comment: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      verbose: { type: 'boolean', short: 'v', default: false },
      'min-score': { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    deps.write(USAGE);
    return 0;
  }
  if (positionals.length > 1) throw new Error(`unexpected argument "${positionals[1]}"`);
  let pr: PrRef | undefined;
  if (positionals[0] !== undefined) {
    if (values.pr !== undefined) throw new Error('pass a pull request once, with --pr or as an argument');
    pr = parsePr(positionals[0], false);
    if (!pr) throw new Error(`unexpected argument "${positionals[0]}"`);
  } else if (values.pr !== undefined) {
    pr = parsePr(values.pr, true);
    if (!pr) throw new Error(`"${values.pr}" is not a pull request number or URL`);
  }
  if (pr && values.base !== undefined) throw new Error('--pr and --base cannot be used together');
  const min = minOf(values['min-score']);

  const named =
    values.types === undefined
      ? DEFAULT_TYPES
      : values.types.trim() === 'all'
        ? TYPES
        : values.types.split(',').map((type) => type.trim());
  const types = TYPES.filter((type) => named.includes(type));
  if (types.length !== named.length || types.length === 0) {
    throw new Error(`--types takes a list of ${TYPES.join(', ')} (or all), not "${values.types}"`);
  }

  const impact = values.impact;
  if (impact !== undefined && impact !== 'signals' && impact !== 'model') {
    throw new Error(`--impact takes signals or model, not "${impact}"`);
  }

  const baseRef = values.base ?? 'origin/HEAD';
  // A ref is handed to git as an argument, so one that looks like an option must not get that far.
  if (baseRef.startsWith('-')) throw new Error(`"${baseRef}" is not a ref`);

  let target: Target;
  try {
    if (pr) {
      target = await preparePr(pr, deps);
    } else {
      const one = async (args: readonly string[]): Promise<string> => (await deps.git(args)).trim();
      const cwd = await one(['rev-parse', '--show-toplevel']);
      const commit = await one(['rev-parse', '--verify', 'HEAD^{commit}']);
      // The merge base, so the review covers what this change adds and reads its rules from before the change.
      const base = await one(['merge-base', baseRef, commit]);
      // Against the working tree, not the head commit: the sessions read files from disk, so the diff has to be of what is on disk.
      const working = [...DIFF_FLAGS, base];
      const diff = await deps.git(working);
      const status = (await deps.git(['status', '--porcelain'])).split('\n').filter(Boolean);
      const untracked = status.filter((line) => line.startsWith('??')).length;
      const head = status.length > untracked ? `${commit}-dirty` : commit;
      target = {
        cwd,
        gitDir: deps.cwd,
        base,
        head,
        diff,
        emptyMessage: `nothing to review: no changes against ${baseRef}`,
        untracked,
        checkMoved: async () => (await deps.git(working)) !== diff,
        cleanup: async () => {},
      };
    }
  } catch (error) {
    deps.progress?.stop();
    throw error;
  }

  try {
    // shortcut: files git does not track yet are left out, diff them with --no-index if people expect them reviewed.
    const leftOut = `not reviewed: ${target.untracked} new ${target.untracked === 1 ? 'path' : 'paths'} git does not track yet (git add to include)`;
    if (!target.diff.trim()) {
      deps.progress?.stop();
      // These formats have no way to say that, and a plain line would be taken for a result.
      if (values.json || values.comment) throw new Error(target.emptyMessage);
      deps.write(target.emptyMessage);
      if (target.untracked > 0) deps.write(leftOut);
      return 0;
    }

    const slot = limited(SESSIONS_AT_ONCE);
    const host: Host = {
      tools: values['no-tools'] ? [] : TOOLS,
      ...(deps.progress ? { progress: (event) => deps.progress?.emit(event) } : {}),
      run: (request) =>
        slot(() =>
          deps.session({
            prompt: request.prompt,
            tools: request.tools,
            cwd: target.cwd,
            model: values.model,
            thinking: values.thinking ?? DEFAULT_THINKING,
          }),
        ),
      readBase: async (path) => {
        try {
          // `cat-file blob`, not `git show`: for a missing path with glob characters like `[id]`, `git show`
          // falls back to pathspec matching and exits 0 with empty stdout.
          return await deps.git(['cat-file', 'blob', `${target.base}:${path}`], target.gitDir);
        } catch (error) {
          // Only a missing file (or a non-blob such as a directory) means "no such file". Any other git failure must not pass as a repo without rules.
          if (/does not exist in|exists on disk, but not in|: bad file/.test(message(error))) return undefined;
          throw error;
        }
      },
    };
    const state = values.state === undefined ? undefined : resolvePath(deps.cwd, values.state);
    const prior = state === undefined ? undefined : await priorFrom(state);
    const context = values.context ?? target.context;
    const result = await review(
      {
        diff: target.diff,
        head: target.head,
        types,
        ...(impact ? { impact } : {}),
        ...(context ? { context } : {}),
        ...(prior ? { prior } : {}),
      },
      host,
    );
    // pi missing or signed out fails every session. That is a review that did not run, not a low score to print or keep.
    const broke = result.coverage.failed.length + (result.impact?.error === undefined ? 0 : 1);
    if (result.usage.runs > 0 && broke >= result.usage.runs) {
      throw new Error(`no review ran: ${result.coverage.failed[0]?.error}`);
    }
    // The sessions read files from disk, so an edit made while they ran can leave part of the review resting on another version.
    const moved = target.checkMoved ? await target.checkMoved() : false;
    // Such a result is not kept: a later run would carry it over for a diff it may not have been made from.
    if (state !== undefined && !moved) await writeFile(state, `${JSON.stringify(result, null, 2)}\n`);
    const stale = 'files changed while the review ran, so parts of it may be out of date. Run it again.';
    if (moved && (values.json || values.comment)) throw new Error(stale);

    deps.progress?.stop();
    deps.write(
      values.json
        ? JSON.stringify(result, null, 2)
        : values.comment
          ? toComment(result)
          : toText(result, { ...deps.tty, verbose: values.verbose }),
    );
    if (moved) deps.write(`note: ${stale}`);
    if (target.untracked > 0 && !values.json && !values.comment) deps.write(leftOut);
    return min !== undefined && result.score < min ? 1 : 0;
  } finally {
    deps.progress?.stop();
    await target.cleanup();
  }
}
