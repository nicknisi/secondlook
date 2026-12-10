import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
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
import { postInline, postSummary, type PostMode, type PostResult, type PrTarget } from './post.js';
import { stderrSpinner, type ProgressReporter } from './spinner.js';
import { ttyTui, type TuiOptions, type TuiOutcome } from './tui.js';

const require = createRequire(import.meta.url);
const PKG_VERSION: string = (require('../package.json') as { version?: string }).version ?? '0.0.0';

const USAGE = `Usage: secondlook [options] [<pr-number | owner/repo#number | pr-url>]

Reviews this branch as it is on disk against a base (its commits plus uncommitted changes
to files git tracks), or reviews a GitHub pull request in an isolated temporary checkout.
On an interactive terminal with findings, opens a keyboard TUI to inspect diffs and post
comments directly; clean 5/5 runs print and exit right away.

  --pr [ref]          Review a pull request: number, owner/repo#number, GitHub URL, or omit
                      ref to use the current branch's PR. Needs gh. Leaves your working tree
                      untouched and uses the PR title and description as --context
  --base <ref>        What the change is compared against (default: origin/HEAD)
  --post [mode]       Post the review to the PR: summary (default, updates one sticky comment)
                      or inline (posts hunk findings as inline review threads + summary)
  --inline            Shorthand for --post inline
  --model <id>        Model for the sessions, as pi names it (default: pi's own)
  --thinking <level>  Thinking level for the sessions (default: medium)
  --no-tools          Review from the diff alone, without reading other files
  --types <list>      What to look for: logic, syntax, style, or all (default: logic).
                      Only logic findings count toward the score
  --impact <how>      Also say how much is at stake if the change is wrong, 1 to 5.
                      signals: from the diff, by code. model: one more session that can only raise it
  --context <text>    What this change is meant to do (sets scope, and adds Alignment to --impact model)
  --state <file>      Keep the last result here, so a re-run reviews only what moved
  --comment           Print a pull request comment (Markdown) instead of terminal text
  --json              Print the result as JSON
  --plain             Print terminal text directly instead of opening the interactive TUI
  --no-color          Disable ANSI colors in output and progress display
  -q, --quiet         Hide the live progress spinner on stderr
  -v, --verbose       Show full second-look confirmations and syntax/style note details
  --min-score <n>     Exit 1 when the score is below n
  -V, --version       Print the installed version
  -h, --help          Show this help

Subcommand:
  secondlook threads [--pr <ref>] [--post] [--comment | --json] [--min-score <n>]
  Run \`secondlook threads --help\` for details.
`;

const THREADS_USAGE = `Usage: secondlook threads [options] [<pr-number | owner/repo#number | pr-url>]

Scores a pull request from the review threads CodeRabbit has open on it, using the same
1 to 5 score table and no model. Gives no score until CodeRabbit has finished reviewing
the head commit. Needs the gh CLI. Without a PR argument, uses the current branch's PR.

  --pr <ref>          Pull request number, owner/repo#number, or GitHub URL
  --post              Post or update a sticky summary comment on the PR
  --comment           Print the pull request comment (Markdown) instead of terminal text
  --json              Print the result as JSON
  --no-color          Disable ANSI colors
  -q, --quiet         Hide the live progress spinner on stderr
  -v, --verbose       Show full details for syntax/style notes
  --min-score <n>     Exit 1 when the score is below n
  -h, --help          Show this help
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
  /** stdout of `gh <args>`, with optional stdin for safe JSON payloads (`--input -`). */
  gh(args: readonly string[], stdin?: string): Promise<string>;
  /** One model session: the prompt in, the final text out. */
  session(session: Session): Promise<{ text: string; usage?: Usage }>;
  write(text: string): void;
  /** Animated live progress reporter while a review runs (stderr spinner on an interactive TTY). */
  progress?: ProgressReporter;
  /** Interactive TUI opened on a TTY when findings exist (unless --plain / --json / --comment / --post). */
  tui?: (options: Omit<TuiOptions, 'io'> & { color: boolean }) => Promise<TuiOutcome>;
  /** Terminal formatting defaults (color and wrap width) when printing plain text. */
  tty?: Pick<TextOptions, 'color' | 'width'>;
  /** Optional structured callback for callers such as the Pi tool so they need not parse formatted output. */
  onResult?: (result: Result, posted?: PostResult) => void;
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
  // Defense-in-depth: never expose GitHub tokens to the untrusted model subprocess; posting runs in host code after sessions exit.
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env['GH_TOKEN'];
  delete env['GITHUB_TOKEN'];
  return new Promise((resolve, reject) => {
    // shortcut: macOS and Linux only. On Windows npm installs pi as pi.cmd, which spawn can't start without a shell. Use cross-spawn when someone needs it.
    const child = spawn('pi', args, { cwd: session.cwd, timeout: SESSION_MS, env });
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

/** Run `gh` with optional stdin, keeping stdout cleanly buffered. */
function runGh(args: readonly string[], cwd: string, stdin?: string): Promise<string> {
  if (stdin === undefined) return run('gh', [...args], { cwd, maxBuffer: 1 << 26 }).then((out) => out.stdout);
  return new Promise((resolve, reject) => {
    const child = spawn('gh', [...args], { cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.on('error', (error) => reject(error));
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(stderr.trim() || `gh exited with ${code}`));
      else resolve(stdout);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
  });
}

/** The real git and the real pi, with git run in `cwd`. */
export function realDeps(cwd: string = process.cwd()): Deps {
  const noColor = Boolean(process.env['NO_COLOR']);
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY && process.env['TERM'] !== 'dumb');
  const progress = stderrSpinner();
  return {
    cwd,
    // LC_ALL=C keeps git's messages in the wording readBase() matches on.
    git: async (args, dir = cwd) =>
      (await run('git', [...args], { cwd: dir, maxBuffer: 1 << 28, env: { ...process.env, LC_ALL: 'C' } })).stdout,
    gh: (args, stdin) => runGh(args, cwd, stdin),
    session: piSession,
    write: (text) => process.stdout.write(`${text}\n`),
    ...(progress ? { progress } : {}),
    ...(interactive ? { tui: ttyTui } : {}),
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

/**
 * Rewrite optional-value flags (`--post`, `--pr`, `--inline`) before Node's `parseArgs`,
 * which otherwise requires a value whenever an option has `type: 'string'`.
 */
function normalizeArgv(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (arg === '--') {
      out.push(...argv.slice(i));
      break;
    }
    if (arg === '--inline') {
      out.push('--post=inline');
      continue;
    }
    if (arg === '--post') {
      const next = argv[i + 1];
      if (next === 'summary' || next === 'inline') {
        out.push(`--post=${next}`);
        i += 1;
      } else {
        out.push('--post=summary');
      }
      continue;
    }
    if (arg === '--pr') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) {
        out.push('--pr=current');
      } else {
        out.push(arg, next);
        i += 1;
      }
      continue;
    }
    out.push(arg);
  }
  return out;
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
  number?: number;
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
  pr?: PrTarget;
  untracked: number;
  checkMoved?: () => Promise<boolean>;
  cleanup: () => Promise<void>;
}

/** Resolve the current branch's open PR via `gh pr view`. */
async function currentBranchPr(gh: Deps['gh']): Promise<{ target: PrTarget; headRefOid?: string }> {
  const meta = JSON.parse(await gh(['pr', 'view', '--json', 'number,url,headRefOid'])) as PrMeta;
  const parsed = meta.url ? parsePr(meta.url, false) : undefined;
  const number = parsed?.number ?? (meta.number !== undefined ? String(meta.number) : undefined);
  const repo = parsed?.repo;
  if (!number || !repo) throw new Error('could not determine pull request for the current branch');
  return {
    target: { repo, number },
    ...(meta.headRefOid ? { headRefOid: meta.headRefOid.trim() } : {}),
  };
}

/** Format a compact confirmation line after posting a review to a PR. */
function postNotice(posted: PostResult): string {
  if (posted.mode === 'summary') {
    return `${posted.updated ? 'updated' : 'posted'} summary comment${posted.url ? `: ${posted.url}` : ''}`;
  }
  const bits = [`posted ${posted.posted} inline comment${posted.posted === 1 ? '' : 's'}`];
  if (posted.skipped > 0) bits.push(`${posted.skipped} already open`);
  if (posted.fallback > 0) bits.push(`${posted.fallback} in summary`);
  return `${bits.join(', ')}${posted.url ? `: ${posted.url}` : ''}`;
}

/** Resolve and check out a GitHub pull request into a temporary directory, leaving the caller's working tree untouched. */
async function preparePr(pr: PrRef, deps: Deps, progress?: ProgressReporter): Promise<Target> {
  progress?.emit({
    stage: 'pr',
    label: `fetching pull request #${pr.number}${pr.repo ? ` (${pr.repo})` : ''}`,
    state: 'start',
  });
  let meta: PrMeta;
  let head = '';
  let baseOid = '';
  let baseRefName = '';
  let repo = '';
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
    head = meta.headRefOid?.trim() ?? '';
    baseOid = meta.baseRefOid?.trim() ?? '';
    baseRefName = meta.baseRefName?.trim() ?? '';
    if (!COMMIT_SHA.test(head) || !COMMIT_SHA.test(baseOid)) {
      throw new Error(`pull request #${pr.number} did not report valid base and head commits`);
    }
    if (!baseRefName || baseRefName.startsWith('-')) {
      throw new Error(`pull request #${pr.number} has an invalid base branch "${baseRefName}"`);
    }
    const resolvedRepo = pr.repo ?? (meta.url ? parsePr(meta.url, false)?.repo : undefined);
    if (!resolvedRepo) throw new Error(`could not determine repository for pull request #${pr.number}`);
    repo = resolvedRepo;
  } catch (error) {
    progress?.emit({ stage: 'pr', label: `failed to fetch pull request #${pr.number}`, state: 'fail' });
    throw error;
  }

  const context = [meta.title?.trim(), meta.body?.trim()].filter(Boolean).join('\n\n') || undefined;
  progress?.emit({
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
    progress?.emit({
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
      pr: { repo, number: pr.number },
      untracked: 0,
      cleanup,
    };
  } catch (error) {
    progress?.emit({ stage: 'pr', label: `failed to check out ${repo}#${pr.number}`, state: 'fail' });
    await cleanup();
    throw error;
  }
}

/** `secondlook threads`: a score from the review threads another bot has open, for repositories it already reviews. */
async function threads(argv: readonly string[], deps: Deps): Promise<number> {
  const { values, positionals } = parseArgs({
    args: normalizeArgv(argv),
    allowPositionals: true,
    options: {
      pr: { type: 'string' },
      post: { type: 'string' },
      comment: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      'no-color': { type: 'boolean', default: false },
      quiet: { type: 'boolean', short: 'q', default: false },
      verbose: { type: 'boolean', short: 'v', default: false },
      'min-score': { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    deps.write(THREADS_USAGE);
    return 0;
  }
  if (values.json && values.comment) throw new Error('--json and --comment cannot be used together');
  if (values.post !== undefined && values.post !== 'summary') {
    throw new Error('`secondlook threads --post` supports summary mode only');
  }
  if (positionals.length > 1) throw new Error(`unexpected argument "${positionals[1]}"`);
  if (positionals[0] !== undefined && values.pr !== undefined) {
    throw new Error('pass a pull request once, with --pr or as an argument');
  }
  const min = minOf(values['min-score']);
  const progress = values.quiet ? undefined : deps.progress;
  const tty = values['no-color'] ? { ...deps.tty, color: false } : deps.tty;
  try {
    progress?.emit({ stage: 'threads', label: 'reading CodeRabbit review threads', state: 'start' });
    const raw =
      values.pr && values.pr !== 'current'
        ? values.pr
        : (positionals[0] ?? (await deps.gh(['pr', 'view', '--json', 'number', '--jq', '.number'])).trim());
    const pr = parsePr(raw, true);
    if (!pr) throw new Error(`"${raw}" is not a pull request number or URL`);
    // gh fills in {owner} and {repo} from the repository it is run in, or from GH_REPO, unless the PR ref named a repo.
    const [owner, name] = pr.repo ? pr.repo.split('/') : ['{owner}', '{repo}'];
    const fields = ['-F', `owner=${owner}`, '-F', `name=${name}`, '-F', `number=${pr.number}`];
    const result = fromThreads(
      JSON.parse(await deps.gh(['api', 'graphql', '-f', `query=${THREADS_QUERY}`, ...fields])),
    );
    progress?.emit({ stage: 'threads', label: `read pull request #${pr.number} threads`, state: 'done' });

    let posted: PostResult | undefined;
    if (values.post === 'summary') {
      const target: PrTarget = pr.repo ? { repo: pr.repo, number: pr.number } : (await currentBranchPr(deps.gh)).target;
      progress?.emit({ stage: 'post', label: `posting summary to ${target.repo}#${target.number}`, state: 'start' });
      posted = await postSummary(target, result, deps.gh, { verbose: values.verbose });
      progress?.emit({ stage: 'post', label: postNotice(posted), state: 'done' });
    }

    progress?.stop();
    deps.onResult?.(result, posted);
    deps.write(
      values.json
        ? JSON.stringify(result, null, 2)
        : values.comment
          ? toComment(result, { verbose: values.verbose })
          : toText(result, { ...tty, verbose: values.verbose }),
    );
    if (posted && !values.json && !values.comment) deps.write(postNotice(posted));
    return min !== undefined && result.score < min ? 1 : 0;
  } finally {
    progress?.stop();
  }
}

/** The CLI. Returns the exit code: 0, or 1 when the score is under --min-score. Throws on anything that stopped the review. */
export async function main(argv: readonly string[], deps: Deps = realDeps()): Promise<number> {
  if (argv[0] === 'threads') return threads(argv.slice(1), deps);
  const { values, positionals } = parseArgs({
    args: normalizeArgv(argv),
    allowPositionals: true,
    options: {
      pr: { type: 'string' },
      base: { type: 'string' },
      post: { type: 'string' },
      model: { type: 'string' },
      thinking: { type: 'string' },
      'no-tools': { type: 'boolean', default: false },
      types: { type: 'string' },
      impact: { type: 'string' },
      context: { type: 'string' },
      state: { type: 'string' },
      comment: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      plain: { type: 'boolean', default: false },
      'no-color': { type: 'boolean', default: false },
      quiet: { type: 'boolean', short: 'q', default: false },
      verbose: { type: 'boolean', short: 'v', default: false },
      'min-score': { type: 'string' },
      version: { type: 'boolean', short: 'V', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    deps.write(USAGE);
    return 0;
  }
  if (values.version) {
    deps.write(PKG_VERSION);
    return 0;
  }
  if (values.json && values.comment) throw new Error('--json and --comment cannot be used together');
  const postMode = values.post as PostMode | undefined;
  if (postMode !== undefined && postMode !== 'summary' && postMode !== 'inline') {
    throw new Error(`--post takes summary or inline, not "${values.post}"`);
  }

  if (positionals.length > 1) throw new Error(`unexpected argument "${positionals[1]}"`);
  let pr: PrRef | undefined;
  let prCurrent = false;
  if (positionals[0] !== undefined) {
    if (values.pr !== undefined) throw new Error('pass a pull request once, with --pr or as an argument');
    pr = parsePr(positionals[0], true);
    if (!pr) throw new Error(`unexpected argument "${positionals[0]}"`);
  } else if (values.pr === 'current') {
    prCurrent = true;
  } else if (values.pr !== undefined) {
    pr = parsePr(values.pr, true);
    if (!pr) throw new Error(`"${values.pr}" is not a pull request number or URL`);
  }
  if ((pr || prCurrent) && values.base !== undefined) throw new Error('--pr and --base cannot be used together');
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

  const progress = values.quiet ? undefined : deps.progress;
  const tty = values['no-color'] ? { ...deps.tty, color: false } : deps.tty;

  let target: Target;
  try {
    if (prCurrent) {
      const current = await currentBranchPr(deps.gh);
      pr = { repo: current.target.repo, number: current.target.number };
    }
    if (pr) {
      target = await preparePr(pr, deps, progress);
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
    progress?.stop();
    throw error;
  }

  try {
    // shortcut: files git does not track yet are left out, diff them with --no-index if people expect them reviewed.
    const leftOut = `not reviewed: ${target.untracked} new ${target.untracked === 1 ? 'path' : 'paths'} git does not track yet (git add to include)`;
    if (!target.diff.trim()) {
      progress?.stop();
      // These formats have no way to say that, and a plain line would be taken for a result.
      if (values.json || values.comment || postMode) throw new Error(target.emptyMessage);
      deps.write(target.emptyMessage);
      if (target.untracked > 0) deps.write(leftOut);
      return 0;
    }

    // Validate local --post target before spending model credits so dirty or unpushed trees fail immediately.
    let postTarget: PrTarget | undefined = target.pr;
    if (postMode && !postTarget) {
      if (target.head.endsWith('-dirty')) {
        throw new Error('cannot post from a dirty working tree (commit and push first, or pass --pr)');
      }
      const current = await currentBranchPr(deps.gh);
      if (current.headRefOid && current.headRefOid !== target.head) {
        throw new Error(
          `cannot post to PR #${current.target.number}: local commit ${target.head.slice(0, 12)} differs from PR head ${current.headRefOid.slice(0, 12)} (push first, or pass --pr ${current.target.number})`,
        );
      }
      postTarget = current.target;
    }

    const slot = limited(SESSIONS_AT_ONCE);
    const host: Host = {
      tools: values['no-tools'] ? [] : TOOLS,
      ...(progress ? { progress: (event) => progress.emit(event) } : {}),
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
    if (moved && (values.json || values.comment || postMode)) throw new Error(stale);

    let posted: PostResult | undefined;
    if (postMode && postTarget) {
      const label = `${postTarget.repo}#${postTarget.number}`;
      progress?.emit({
        stage: 'post',
        label: postMode === 'inline' ? `posting inline review to ${label}` : `posting summary to ${label}`,
        state: 'start',
      });
      try {
        posted =
          postMode === 'inline'
            ? await postInline(postTarget, result, target.diff, deps.gh, { verbose: values.verbose })
            : await postSummary(postTarget, result, deps.gh, { verbose: values.verbose });
        progress?.emit({ stage: 'post', label: postNotice(posted), state: 'done' });
      } catch (error) {
        progress?.emit({ stage: 'post', label: `failed to post to ${label}`, state: 'fail' });
        throw error;
      }
    }

    progress?.stop();

    // Auto-TUI on interactive TTY when findings exist (clean 5/5 prints and exits immediately).
    const openTui =
      deps.tui !== undefined &&
      result.findings.length > 0 &&
      !values.plain &&
      !values.json &&
      !values.comment &&
      postMode === undefined;
    if (openTui && deps.tui) {
      // If reviewing a clean local branch without --pr, opportunistically detect its matching PR so TUI posting works.
      let tuiPr = postTarget;
      if (!tuiPr && !target.head.endsWith('-dirty') && !moved) {
        try {
          const current = await currentBranchPr(deps.gh);
          if (!current.headRefOid || current.headRefOid === target.head) tuiPr = current.target;
        } catch {
          // No open PR for this branch; TUI stays in clean read-only local browse mode.
        }
      }
      const outcome = await deps.tui({
        result,
        diff: target.diff,
        color: Boolean(tty?.color),
        ...(tuiPr
          ? {
              prLabel: `${tuiPr.repo}#${tuiPr.number}`,
              onPost: (mode, selected) =>
                mode === 'inline'
                  ? postInline(tuiPr, result, target.diff, deps.gh, { verbose: values.verbose, findings: selected })
                  : postSummary(tuiPr, result, deps.gh, { verbose: values.verbose }),
            }
          : {}),
      });
      if (outcome.lastPost) posted = outcome.lastPost;
    }

    deps.onResult?.(result, posted);
    deps.write(
      values.json
        ? JSON.stringify(result, null, 2)
        : values.comment
          ? toComment(result, { verbose: values.verbose })
          : toText(result, { ...tty, verbose: values.verbose }),
    );
    if (posted && !values.json && !values.comment) deps.write(postNotice(posted));
    if (moved) deps.write(`note: ${stale}`);
    if (target.untracked > 0 && !values.json && !values.comment) deps.write(leftOut);
    return min !== undefined && result.score < min ? 1 : 0;
  } finally {
    progress?.stop();
    await target.cleanup();
  }
}
