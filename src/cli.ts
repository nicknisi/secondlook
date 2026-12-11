import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { copyToClipboard, fixWithPi, openInEditor } from './actions.js';
import {
  fromThreads,
  review,
  THREADS_QUERY,
  toComment,
  toText,
  type FindingType,
  type Host,
  type ProgressEvent,
  type Result,
  type TextOptions,
  type Tool,
  type Usage,
} from './core.js';
import { postInline, postSummary, type PostMode, type PostResult, type PrTarget } from './post.js';
import { counts } from './score.js';
import { stderrSpinner, type ProgressReporter } from './spinner.js';
import {
  branchStateKey,
  CorruptStateError,
  diffHashOf,
  fileStateStore,
  findingStatus,
  formatFixPrompt,
  formatRelativeAge,
  mergeTriageOnRerun,
  openFindings,
  prStateKey,
  stalenessOf,
  withPostResult,
  type ReviewState,
  type Staleness,
  type StateStore,
} from './state.js';
import { ttyTui, type TuiOptions, type TuiOutcome, type TuiReviewRun } from './tui.js';

const require = createRequire(import.meta.url);
const PKG_VERSION: string = (require('../package.json') as { version?: string }).version ?? '0.0.0';

const USAGE = `Usage: secondlook [subcommand] [options] [<pr-number | owner/repo#number | pr-url>]

Reviews this branch against a base (commits plus uncommitted changes to tracked files), or
reviews a GitHub pull request in an isolated temporary checkout.
On an interactive terminal, opens the stateful TUI immediately: resumes the last saved review
under .git/secondlook/ (flagging if files moved since) or runs a live review right inside the
TUI. From there you can inspect diffs, triage (dismiss/done), fix with pi, open in $EDITOR,
copy a fix prompt, re-review incrementally, or post comments to GitHub.

Subcommands:
  secondlook [options] [pr]         Open stateful TUI (resume saved review, or review if none)
  secondlook review [options] [pr]  Run or incrementally re-run a review now (--fresh skips cache)
  secondlook status [options]       Show saved review score, staleness, triage counts, and last post
  secondlook post [summary|inline]  Post the last saved review to GitHub without re-running the model
  secondlook fix [n] [options]      Address open saved findings with pi, --copy, --print, or --editor
  secondlook threads [options]      Score open CodeRabbit review threads on a PR with no model

Review options:
  --pr [ref]          Review a pull request: number, owner/repo#number, GitHub URL, or omit
                      ref to use the current branch's PR. Needs gh. Leaves your working tree
                      untouched and uses the PR title and description as --context
  --base <ref>        What the change is compared against (default: origin/HEAD)
  --post [mode]       Post the review to the PR: summary (default, updates one sticky comment)
                      or inline (posts hunk findings as inline review threads + summary)
  --inline            Shorthand for --post inline
  --fresh             Ignore cached unchanged files and re-review everything
  --model <id>        Model for the sessions, as pi names it (default: pi's own)
  --thinking <level>  Thinking level for the sessions (default: medium)
  --no-tools          Review from the diff alone, without reading other files
  --types <list>      What to look for: logic, syntax, style, or all (default: logic).
                      Only logic findings count toward the score
  --impact <how>      Also say how much is at stake if the change is wrong, 1 to 5.
                      signals: from the diff, by code. model: one more session that can only raise it
  --context <text>    What this change is meant to do (sets scope, and adds Alignment to --impact model)
  --state <file>      Read/write raw v1 Result JSON here (used by CI/GitHub Action)
  --comment           Print a pull request comment (Markdown) instead of terminal text
  --json              Print the result as JSON
  --plain             Print terminal text directly instead of opening the interactive TUI
  --no-color          Disable ANSI colors in output and progress display
  -q, --quiet         Hide the live progress spinner on stderr
  -v, --verbose       Show full second-look confirmations and syntax/style note details
  --min-score <n>     Exit 1 when the score is below n
  -V, --version       Print the installed version
  -h, --help          Show this help

Run \`secondlook <subcommand> --help\` for subcommand options.
`;

const STATUS_USAGE = `Usage: secondlook status [options] [<pr-ref>]

Show the saved review state from .git/secondlook/ without calling a model: score, freshness
against your current working tree, open/dismissed/addressed counts, and last PR post.

  --pr [ref]          Inspect saved state for a pull request
  --base <ref>        Base ref the local review used (default: origin/HEAD)
  --json              Print status as JSON
  --no-color          Disable ANSI colors
  -h, --help          Show this help
`;

const POST_USAGE = `Usage: secondlook post [summary | inline] [options] [<pr-ref>]

Post the last saved review from .git/secondlook/ to GitHub without re-running the model.

  --inline            Shorthand for \`secondlook post inline\`
  --pr [ref]          Post the saved review for a pull request
  --base <ref>        Base ref the local review used (default: origin/HEAD)
  --all               Include syntax/style notes when posting inline (default: open logic findings)
  -v, --verbose       Include full second-look confirmations and note details
  --json              Print the post result as JSON
  -h, --help          Show this help
`;

const FIX_USAGE = `Usage: secondlook fix [<index>] [options]

Address open findings from the last saved review in .git/secondlook/ without re-running the model.
Defaults to launching an interactive \`pi\` session seeded with all open logic findings (or one
specific finding when <index> is given, 1-based).

  --copy              Copy the structured fix prompt to the system clipboard instead of launching pi
  --print             Print the structured fix prompt to stdout
  --editor            Open the finding at file:line in $VISUAL or $EDITOR
  --all               Include syntax/style notes alongside logic findings
  --pr [ref]          Use saved state for a pull request (supports --copy and --print)
  --base <ref>        Base ref the local review used (default: origin/HEAD)
  --model <id>        Model passed to interactive pi
  --thinking <level>  Thinking level passed to interactive pi
  -h, --help          Show this help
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
  signal?: AbortSignal;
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
  /** Interactive TUI opened on a TTY (unless --plain / --json / --comment / --post). */
  tui?: (options: Omit<TuiOptions, 'io'> & { color: boolean }) => Promise<TuiOutcome>;
  /** Terminal formatting defaults (color and wrap width) when printing plain text. */
  tty?: Pick<TextOptions, 'color' | 'width'>;
  /** Optional structured callback for callers such as the Pi tool so they need not parse formatted output. */
  onResult?: (result: Result, posted?: PostResult) => void;
  /** Automatic local review store (in `realDeps`, backed by `<git-common-dir>/secondlook`). */
  stateStore?: () => Promise<StateStore | undefined>;
  /** Resolve the active local branch name (or `'detached'`). */
  currentBranch?: () => Promise<string>;
  /** Host actions for addressing findings (fix with pi, open in $EDITOR, copy fix prompt). */
  actions?: {
    fixWithPi: (cwd: string, prompt: string, options?: { model?: string; thinking?: string }) => Promise<void>;
    openInEditor: (cwd: string, filePath: string, line: number) => Promise<void>;
    copyToClipboard: (text: string) => Promise<void>;
  };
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
    if (session.signal?.aborted) {
      reject(new Error('review cancelled'));
      return;
    }
    const useGroup = process.platform !== 'win32';
    // shortcut: macOS and Linux only. On Windows npm installs pi as pi.cmd, which spawn can't start without a shell. Use cross-spawn when someone needs it.
    const child = spawn('pi', args, { cwd: session.cwd, timeout: SESSION_MS, env, detached: useGroup });
    let stdout = '';
    let stderr = '';
    const killTree = (): void => {
      if (useGroup && child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
          return;
        } catch {
          // Process group may already have exited; fall back to direct child kill.
        }
      }
      child.kill('SIGKILL');
    };
    const onAbort = (): void => {
      killTree();
    };
    session.signal?.addEventListener('abort', onAbort, { once: true });
    const detachAbort = (): void => {
      session.signal?.removeEventListener('abort', onAbort);
    };
    // Decoded as a stream: a chunk can end in the middle of a character, and a mangled path would lose its finding.
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.on('error', (error) => {
      detachAbort();
      reject(new Error(`could not start pi: ${error.message}`));
    });
    child.on('close', (code, signal) => {
      detachAbort();
      if (session.signal?.aborted) {
        reject(new Error('review cancelled'));
        return;
      }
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
  const runGit = async (args: readonly string[], dir: string = cwd): Promise<string> =>
    (await run('git', [...args], { cwd: dir, maxBuffer: 1 << 28, env: { ...process.env, LC_ALL: 'C' } })).stdout;
  return {
    cwd,
    // LC_ALL=C keeps git's messages in the wording readBase() matches on.
    git: runGit,
    gh: (args, stdin) => runGh(args, cwd, stdin),
    session: piSession,
    write: (text) => process.stdout.write(`${text}\n`),
    ...(progress ? { progress } : {}),
    ...(interactive ? { tui: ttyTui } : {}),
    tty: {
      color: Boolean(process.stdout.isTTY) && !noColor,
      width: process.stdout.columns ? Math.min(process.stdout.columns, 100) : 100,
    },
    stateStore: async () => {
      try {
        const commonDir = (await runGit(['rev-parse', '--git-common-dir'])).trim();
        if (!commonDir) return undefined;
        return fileStateStore(join(resolvePath(cwd, commonDir), 'secondlook'));
      } catch {
        return undefined;
      }
    },
    currentBranch: async () => {
      try {
        const name = (await runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'])).trim();
        return name || 'detached';
      } catch {
        return 'detached';
      }
    },
    actions: {
      fixWithPi,
      openInEditor,
      copyToClipboard,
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

type PriorLoad = { status: 'ok'; result: Result } | { status: 'absent' } | { status: 'corrupt'; reason: string };

/** Load a raw v1 Result from `--state`, distinguishing missing files from corrupt JSON. */
async function priorFrom(path: string): Promise<PriorLoad> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'absent' };
    throw error;
  }
  let value: Partial<Result>;
  try {
    value = JSON.parse(text) as Partial<Result>;
  } catch (error) {
    return { status: 'corrupt', reason: `not valid JSON: ${message(error)}` };
  }
  return value.version === 1 && Array.isArray(value.files) && Array.isArray(value.findings)
    ? { status: 'ok', result: value as Result }
    : { status: 'corrupt', reason: 'unrecognized v1 Result format' };
}

/** Load saved workspace state, returning a typed corruption error instead of pretending it is absent. */
async function loadSavedState(
  store: StateStore | undefined,
  key: string,
): Promise<{ state?: ReviewState; corrupt?: string }> {
  if (!store) return {};
  try {
    const state = await store.load(key);
    return state ? { state } : {};
  } catch (error) {
    if (error instanceof CorruptStateError) return { corrupt: error.message };
    throw error;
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

/** Extract the GitHub `owner/name` slug from `git remote -v`, preferring `origin`. */
async function originRepoSlug(git: Deps['git'], cwd?: string): Promise<string | undefined> {
  try {
    const remotes = await git(['remote', '-v'], cwd);
    let fallback: string | undefined;
    for (const line of remotes.split('\n')) {
      const match = /^(\S+)\t(\S+)\s+\(fetch\)$/.exec(line);
      if (!match) continue;
      const [, name, url] = match;
      if (!name || !url || name.startsWith('-')) continue;
      const slug = REMOTE_REPO.exec(url)?.[1];
      if (!slug) continue;
      if (name === 'origin') return slug;
      fallback ??= slug;
    }
    return fallback;
  } catch {
    return undefined;
  }
}

/** Snapshot the local repository working tree against `baseRef`. */
async function readLocalTarget(baseRef: string, deps: Deps): Promise<Target> {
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
  return {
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

/** Opportunistically detect an open PR matching a clean local commit so TUI posting works when available. */
async function detectMatchingPr(head: string, gh: Deps['gh']): Promise<{ pr?: PrTarget; canPost: boolean }> {
  try {
    const current = await currentBranchPr(gh);
    const cleanMatch = !head.endsWith('-dirty') && (!current.headRefOid || current.headRefOid === head);
    return { pr: current.target, canPost: cleanMatch };
  } catch {
    return { canPost: false };
  }
}

interface StateIdentity {
  key: string;
  kind: 'branch' | 'pr';
  label: string;
  baseRef?: string;
  pr?: PrRef;
}

/** Resolve the state key and display label for a branch or PR reference without running a model. */
async function resolveStateIdentity(
  options: { pr?: PrRef; prCurrent?: boolean; baseRef: string; allowGhLookup?: boolean },
  deps: Deps,
): Promise<StateIdentity> {
  let pr = options.pr;
  if (options.prCurrent) {
    const current = await currentBranchPr(deps.gh);
    pr = { repo: current.target.repo, number: current.target.number };
  }
  if (pr) {
    let repoForKey = pr.repo;
    if (!repoForKey) repoForKey = await originRepoSlug(deps.git);
    if (!repoForKey && options.allowGhLookup && !options.prCurrent) {
      try {
        const meta = JSON.parse(await deps.gh(['pr', 'view', pr.number, '--json', 'url'])) as PrMeta;
        repoForKey = meta.url ? parsePr(meta.url, false)?.repo : undefined;
      } catch {
        repoForKey = undefined;
      }
    }
    const label = repoForKey ? `${repoForKey}#${pr.number}` : `#${pr.number}`;
    return {
      key: prStateKey(repoForKey ?? 'local', pr.number),
      kind: 'pr',
      label,
      pr,
    };
  }
  const branch = deps.currentBranch ? await deps.currentBranch() : 'HEAD';
  return {
    key: branchStateKey(branch, options.baseRef),
    kind: 'branch',
    label: branch,
    baseRef: options.baseRef,
  };
}

function parseTargetRef(
  prFlag: string | undefined,
  positional: string | undefined,
  baseFlag: string | undefined,
): { pr?: PrRef; prCurrent: boolean; baseRef: string } {
  let pr: PrRef | undefined;
  let prCurrent = false;
  if (positional !== undefined) {
    if (prFlag !== undefined) throw new Error('pass a pull request once, with --pr or as an argument');
    pr = parsePr(positional, true);
    if (!pr) throw new Error(`unexpected argument "${positional}"`);
  } else if (prFlag === 'current') {
    prCurrent = true;
  } else if (prFlag !== undefined) {
    pr = parsePr(prFlag, true);
    if (!pr) throw new Error(`"${prFlag}" is not a pull request number or URL`);
  }
  if ((pr || prCurrent) && baseFlag !== undefined) throw new Error('--pr and --base cannot be used together');
  const baseRef = baseFlag ?? 'origin/HEAD';
  if (baseRef.startsWith('-')) throw new Error(`"${baseRef}" is not a ref`);
  return { ...(pr ? { pr } : {}), prCurrent, baseRef };
}

/** `secondlook status`: inspect the saved review state in `.git/secondlook/` without calling a model. */
async function statusCmd(argv: readonly string[], deps: Deps): Promise<number> {
  const { values, positionals } = parseArgs({
    args: normalizeArgv(argv),
    allowPositionals: true,
    options: {
      pr: { type: 'string' },
      base: { type: 'string' },
      json: { type: 'boolean', default: false },
      'no-color': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    deps.write(STATUS_USAGE);
    return 0;
  }
  if (positionals.length > 1) throw new Error(`unexpected argument "${positionals[1]}"`);
  const parsed = parseTargetRef(values.pr, positionals[0], values.base);
  const store = deps.stateStore ? await deps.stateStore() : undefined;
  const id = await resolveStateIdentity({ ...parsed, allowGhLookup: Boolean(store) }, deps);
  const loaded = await loadSavedState(store, id.key);
  if (loaded.corrupt) {
    if (values.json) {
      deps.write(
        JSON.stringify(
          {
            exists: true,
            corrupt: true,
            error: loaded.corrupt,
            target: { kind: id.kind, label: id.label, baseRef: id.baseRef },
          },
          null,
          2,
        ),
      );
    } else {
      deps.write(`${loaded.corrupt} (run \`secondlook review --fresh\` to replace it)`);
    }
    return 0;
  }
  const saved = loaded.state;

  if (!saved) {
    if (values.json) {
      deps.write(
        JSON.stringify({ exists: false, target: { kind: id.kind, label: id.label, baseRef: id.baseRef } }, null, 2),
      );
    } else {
      deps.write(`no saved review for ${id.label} (run \`secondlook\` to review)`);
    }
    return 0;
  }

  let staleness: Staleness | undefined;
  let stalenessError: string | undefined;
  if (saved.target.kind === 'branch') {
    try {
      const local = await readLocalTarget(saved.target.baseRef ?? parsed.baseRef, deps);
      staleness = stalenessOf(saved, local.diff);
    } catch (error) {
      stalenessError = message(error);
    }
  }

  const total = saved.result.findings.length;
  const openAll = saved.result.findings.filter((f) => findingStatus(saved, f) === 'open');
  const openBlocking = openAll.filter((f) => counts(f) && f.priority !== 'P2').length;
  const dismissed = saved.result.findings.filter((f) => findingStatus(saved, f) === 'dismissed').length;
  const addressed = saved.result.findings.filter((f) => findingStatus(saved, f) === 'addressed').length;

  if (values.json) {
    deps.write(
      JSON.stringify(
        {
          exists: true,
          target: saved.target,
          reviewedAt: saved.reviewedAt,
          head: saved.result.head,
          score: saved.result.score,
          ...(saved.result.impact
            ? { impact: { level: saved.result.impact.level, band: saved.result.impact.band } }
            : {}),
          stale: stalenessError !== undefined ? null : (staleness?.stale ?? false),
          changedFiles: staleness?.changedFiles ?? 0,
          ...(stalenessError !== undefined ? { stalenessError } : {}),
          counts: {
            total,
            open: openAll.length,
            openBlocking,
            dismissed,
            addressed,
            posted: saved.posted.length,
          },
          ...(saved.lastPost ? { lastPost: saved.lastPost } : {}),
        },
        null,
        2,
      ),
    );
    return 0;
  }

  const color = Boolean(deps.tty?.color) && !values['no-color'];
  const paint = (code: string, text: string): string => (color ? `\u001b[${code}m${text}\u001b[0m` : text);
  const scoreCode =
    saved.result.score === 5 ? '1;32' : saved.result.score === 4 ? '1;36' : saved.result.score === 3 ? '1;33' : '1;31';
  const age = formatRelativeAge(saved.reviewedAt);
  const freshText =
    stalenessError !== undefined
      ? paint('33', `freshness unknown (${stalenessError})`)
      : staleness?.stale
        ? paint(
            '33',
            `stale (${staleness.changedFiles} ${staleness.changedFiles === 1 ? 'file' : 'files'} changed since review)`,
          )
        : paint('32', 'up to date');
  const lines = [
    `Target      ${saved.target.label}${saved.target.baseRef ? ` (base ${saved.target.baseRef})` : ''}`,
    `Confidence  ${paint(scoreCode, `${saved.result.score}/5`)}${saved.result.impact ? `  ·  Impact ${saved.result.impact.level}/5 ${saved.result.impact.band}` : ''}`,
    `Reviewed    ${saved.result.head.slice(0, 12)}${saved.result.head.endsWith('-dirty') ? '-dirty' : ''}${age ? ` · ${age}` : ''} · ${freshText}`,
    `Findings    ${openAll.length} open (${openBlocking} blocking), ${dismissed} dismissed, ${addressed} addressed${saved.posted.length > 0 ? `, ${saved.posted.length} posted` : ''}`,
  ];
  if (saved.lastPost) {
    const postAge = formatRelativeAge(saved.lastPost.at);
    lines.push(
      `Last post   ${saved.lastPost.mode}${postAge ? ` (${postAge})` : ''}${saved.lastPost.url ? `: ${saved.lastPost.url}` : ''}`,
    );
  }
  lines.push(
    paint('2', 'Next: `sl` to inspect in TUI, `sl review` to re-run, `sl fix` to address, or `sl post` to comment.'),
  );
  deps.write(lines.join('\n'));
  return 0;
}

/** `secondlook post`: post the last saved review to GitHub without calling a model. */
async function postCmd(argv: readonly string[], deps: Deps): Promise<number> {
  const { values, positionals } = parseArgs({
    args: normalizeArgv(argv),
    allowPositionals: true,
    options: {
      pr: { type: 'string' },
      base: { type: 'string' },
      post: { type: 'string' },
      all: { type: 'boolean', default: false },
      verbose: { type: 'boolean', short: 'v', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    deps.write(POST_USAGE);
    return 0;
  }

  let mode: PostMode = (values.post as PostMode | undefined) ?? 'summary';
  const rest: string[] = [];
  for (const pos of positionals) {
    if ((pos === 'summary' || pos === 'inline') && rest.length === 0 && values.post === undefined) {
      mode = pos;
    } else {
      rest.push(pos);
    }
  }
  if (rest.length > 1) throw new Error(`unexpected argument "${rest[1]}"`);
  const parsed = parseTargetRef(values.pr, rest[0], values.base);
  const store = deps.stateStore ? await deps.stateStore() : undefined;
  const id = await resolveStateIdentity({ ...parsed, allowGhLookup: Boolean(store) }, deps);
  const saved = store ? await store.load(id.key) : undefined;
  if (!saved) {
    throw new Error(`no saved review for ${id.label} (run \`secondlook review\` first)`);
  }

  let prTarget: PrTarget | undefined = saved.target.kind === 'pr' ? saved.target.pr : undefined;
  if (!prTarget) {
    const local = await readLocalTarget(saved.target.baseRef ?? parsed.baseRef, deps);
    if (local.head.endsWith('-dirty')) {
      throw new Error('cannot post from a dirty working tree (commit and push first, or pass --pr)');
    }
    if (stalenessOf(saved, local.diff).stale) {
      throw new Error('working tree changed since the saved review (run `secondlook review` before posting)');
    }
    const current = await currentBranchPr(deps.gh);
    if (current.headRefOid && current.headRefOid !== local.head) {
      throw new Error(
        `cannot post to PR #${current.target.number}: local commit ${local.head.slice(0, 12)} differs from PR head ${current.headRefOid.slice(0, 12)} (push first, or pass --pr ${current.target.number})`,
      );
    }
    prTarget = current.target;
  }

  const selected = openFindings(saved, { includeNotes: values.all });
  if (mode === 'inline' && selected.length === 0) {
    throw new Error(
      'no open findings to post inline (use `secondlook post summary` to post the score summary, or pass --all for notes)',
    );
  }

  const posted =
    mode === 'inline'
      ? await postInline(prTarget, saved.result, saved.diff, deps.gh, {
          verbose: values.verbose,
          findings: selected,
        })
      : await postSummary(prTarget, saved.result, deps.gh, { verbose: values.verbose });

  const updated = withPostResult(saved, posted, mode === 'inline' ? selected : []);
  await store?.save(id.key, updated);
  deps.onResult?.(updated.result, posted);
  deps.write(values.json ? JSON.stringify(posted, null, 2) : postNotice(posted));
  return 0;
}

/** `secondlook fix`: address open findings from the last saved review via pi, clipboard, stdout, or $EDITOR. */
async function fixCmd(argv: readonly string[], deps: Deps): Promise<number> {
  const { values, positionals } = parseArgs({
    args: normalizeArgv(argv),
    allowPositionals: true,
    options: {
      pr: { type: 'string' },
      base: { type: 'string' },
      copy: { type: 'boolean', default: false },
      print: { type: 'boolean', default: false },
      editor: { type: 'boolean', default: false },
      all: { type: 'boolean', default: false },
      model: { type: 'string' },
      thinking: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    deps.write(FIX_USAGE);
    return 0;
  }
  const modeCount = Number(values.copy) + Number(values.print) + Number(values.editor);
  if (modeCount > 1) throw new Error('--copy, --print, and --editor cannot be used together');
  if (positionals.length > 1) throw new Error(`unexpected argument "${positionals[1]}"`);

  let index: number | undefined;
  if (positionals[0] !== undefined) {
    const parsedIndex = Number(positionals[0]);
    if (!Number.isInteger(parsedIndex) || parsedIndex < 1) {
      throw new Error(`finding index must be a positive whole number, not "${positionals[0]}"`);
    }
    index = parsedIndex;
  }

  const parsed = parseTargetRef(values.pr, undefined, values.base);
  const store = deps.stateStore ? await deps.stateStore() : undefined;
  const id = await resolveStateIdentity({ ...parsed, allowGhLookup: Boolean(store) }, deps);
  const saved = store ? await store.load(id.key) : undefined;
  if (!saved) {
    throw new Error(`no saved review for ${id.label} (run \`secondlook review\` first)`);
  }

  const candidates = openFindings(saved, { includeNotes: values.all });
  if (candidates.length === 0) {
    deps.write(`no open findings to address for ${saved.target.label}`);
    return 0;
  }

  let chosen = candidates;
  if (index !== undefined) {
    const picked = candidates[index - 1];
    if (!picked) {
      throw new Error(
        `finding #${index} does not exist (${candidates.length} open ${candidates.length === 1 ? 'finding' : 'findings'})`,
      );
    }
    chosen = [picked];
  }

  const prLabel = saved.target.pr ? `${saved.target.pr.repo}#${saved.target.pr.number}` : undefined;
  const prompt = formatFixPrompt(chosen, { targetLabel: saved.target.label, ...(prLabel ? { prLabel } : {}) });

  if (values.print) {
    deps.write(prompt);
    return 0;
  }
  if (values.copy) {
    if (!deps.actions) throw new Error('clipboard action is not available in this host');
    await deps.actions.copyToClipboard(prompt);
    deps.write(`copied fix prompt for ${chosen.length} ${chosen.length === 1 ? 'finding' : 'findings'} to clipboard`);
    return 0;
  }

  if (saved.target.kind === 'pr') {
    throw new Error(
      'cannot edit or launch pi against a temporary PR review (check out the branch locally, or use --copy / --print)',
    );
  }
  if (!deps.actions) throw new Error('interactive actions are not available in this host');
  const root = (await deps.git(['rev-parse', '--show-toplevel'])).trim();
  if (values.editor) {
    const first = chosen[0]!;
    await deps.actions.openInEditor(root, first.path, first.line);
    return 0;
  }
  await deps.actions.fixWithPi(root, prompt, {
    ...(values.model ? { model: values.model } : {}),
    ...(values.thinking ? { thinking: values.thinking } : {}),
  });
  return 0;
}

/** `secondlook` / `secondlook review`: stateful TUI on a TTY (resume or run), or direct CLI output. */
async function reviewCmd(argv: readonly string[], deps: Deps, mode: { forceRun: boolean }): Promise<number> {
  const { values, positionals } = parseArgs({
    args: normalizeArgv(argv),
    allowPositionals: true,
    options: {
      pr: { type: 'string' },
      base: { type: 'string' },
      post: { type: 'string' },
      fresh: { type: 'boolean', default: false },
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
  const parsed = parseTargetRef(values.pr, positionals[0], values.base);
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

  const baseRef = parsed.baseRef;
  const tty = values['no-color'] ? { ...deps.tty, color: false } : deps.tty;
  const explicitState = values.state === undefined ? undefined : resolvePath(deps.cwd, values.state);
  const store = deps.stateStore ? await deps.stateStore() : undefined;
  const useTui = deps.tui !== undefined && !values.plain && !values.json && !values.comment && postMode === undefined;

  const id = await resolveStateIdentity({ ...parsed, allowGhLookup: Boolean(store) }, deps);
  const loadedSaved = await loadSavedState(store, id.key);
  let saved = loadedSaved.state;
  const warnings: string[] = loadedSaved.corrupt ? [`ignored ${loadedSaved.corrupt}`] : [];
  let activeStateKey = id.key;
  const staleWarning = 'files changed while the review ran, so parts of it may be out of date. Run it again.';

  const executeReviewPass = async (opts: {
    fresh: boolean;
    onProgress?: (event: ProgressEvent) => void;
    signal?: AbortSignal;
    validatePost?: boolean;
  }): Promise<{
    target: Target;
    result?: Result;
    state?: ReviewState;
    moved: boolean;
    postTarget?: PrTarget;
    canPost: boolean;
    prLabel?: string;
  }> => {
    const progress: ProgressReporter | undefined = opts.onProgress
      ? { emit: opts.onProgress, stop: () => {} }
      : values.quiet
        ? undefined
        : deps.progress;

    let target: Target;
    try {
      target = id.pr ? await preparePr(id.pr, deps, progress) : await readLocalTarget(baseRef, deps);
    } catch (error) {
      progress?.stop();
      throw error;
    }

    try {
      if (!target.diff.trim()) {
        progress?.stop();
        return { target, moved: false, canPost: false };
      }

      let postTarget: PrTarget | undefined = target.pr;
      if (opts.validatePost && !postTarget) {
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
          slot(async () => {
            if (opts.signal?.aborted) throw new Error('review cancelled');
            return deps.session({
              prompt: request.prompt,
              tools: request.tools,
              cwd: target.cwd,
              model: values.model,
              thinking: values.thinking ?? DEFAULT_THINKING,
              ...(opts.signal ? { signal: opts.signal } : {}),
            });
          }),
        readBase: async (path) => {
          try {
            // `cat-file blob`, not `git show`: for a missing path with glob characters like `[id]`, `git show`
            // falls back to pathspec matching and exits 0 with empty stdout.
            return await deps.git(['cat-file', 'blob', `${target.base}:${path}`], target.gitDir);
          } catch (error) {
            if (/does not exist in|exists on disk, but not in|: bad file/.test(message(error))) return undefined;
            throw error;
          }
        },
      };

      const savedMatchesSession =
        saved !== undefined &&
        saved.options?.model === values.model &&
        (saved.options?.thinking ?? DEFAULT_THINKING) === (values.thinking ?? DEFAULT_THINKING) &&
        (values.context === undefined || saved.options?.context === values.context);
      let prior: Result | undefined;
      if (!opts.fresh) {
        if (explicitState !== undefined) {
          const loadedPrior = await priorFrom(explicitState);
          if (loadedPrior.status === 'ok') prior = loadedPrior.result;
          else if (loadedPrior.status === 'corrupt') {
            warnings.push(`ignored corrupt --state file (${loadedPrior.reason})`);
          }
        } else if (savedMatchesSession) {
          prior = saved?.result;
        }
      }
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
      const broke = result.coverage.failed.length + (result.impact?.error === undefined ? 0 : 1);
      if (result.usage.runs > 0 && broke >= result.usage.runs) {
        throw new Error(`no review ran: ${result.coverage.failed[0]?.error}`);
      }
      const moved = target.checkMoved ? await target.checkMoved() : false;
      if (opts.signal?.aborted) throw new Error('review cancelled');
      if (explicitState !== undefined && !moved) {
        await writeFile(explicitState, `${JSON.stringify(result, null, 2)}\n`);
      }

      let detectedPr = postTarget;
      let canPostNow = Boolean(postTarget);
      if (!detectedPr && !moved && useTui) {
        const match = await detectMatchingPr(target.head, deps.gh);
        detectedPr = match.pr;
        canPostNow = match.canPost;
      }

      const merged = mergeTriageOnRerun(saved, result.findings);
      const nextState: ReviewState = {
        version: 1,
        target: {
          kind: id.kind,
          label: target.pr ? `${target.pr.repo}#${target.pr.number}` : id.label,
          ...(id.kind === 'branch' ? { baseRef } : {}),
          base: target.base,
          ...(detectedPr ? { pr: detectedPr } : {}),
        },
        reviewedAt: new Date().toISOString(),
        result,
        diff: target.diff,
        diffHash: diffHashOf(target.diff),
        triage: merged.triage,
        posted: merged.posted,
        ...(saved?.lastPost ? { lastPost: saved.lastPost } : {}),
        options: {
          types: [...types],
          ...(impact ? { impact } : {}),
          ...(context ? { context } : {}),
          ...(values.model ? { model: values.model } : {}),
          ...(values.thinking ? { thinking: values.thinking } : {}),
          ...(values['no-tools'] ? { noTools: true } : {}),
        },
      };
      const stateKey = target.pr ? prStateKey(target.pr.repo, target.pr.number) : id.key;
      activeStateKey = stateKey;
      if (store && !moved) {
        await store.save(stateKey, nextState);
        saved = nextState;
      }

      const prLabel = detectedPr ? `${detectedPr.repo}#${detectedPr.number}` : undefined;
      return {
        target,
        result,
        state: nextState,
        moved,
        ...(detectedPr ? { postTarget: detectedPr } : {}),
        canPost: canPostNow,
        ...(prLabel ? { prLabel } : {}),
      };
    } catch (error) {
      await target.cleanup();
      progress?.stop();
      throw error;
    }
  };

  // ---------- Path A: Stateful TUI on TTY ----------
  if (useTui && deps.tui) {
    const hasReviewOptions = Boolean(
      values.fresh ||
      values.types !== undefined ||
      values.impact !== undefined ||
      values.context !== undefined ||
      values.model !== undefined ||
      values.thinking !== undefined ||
      values['no-tools'] ||
      explicitState !== undefined,
    );
    const initialState = !mode.forceRun && !hasReviewOptions ? saved : undefined;
    let initialStaleness: Staleness | undefined;
    let initialPr: PrTarget | undefined = initialState?.target.pr;
    let initialCanPost = Boolean(initialState?.target.kind === 'pr' && initialPr);
    let repoRoot: string | undefined;

    if (id.kind === 'branch') {
      try {
        repoRoot = (await deps.git(['rev-parse', '--show-toplevel'])).trim();
      } catch {
        repoRoot = deps.cwd;
      }
    }

    let initialWarning: string | undefined = warnings[0];
    if (initialState && id.kind === 'branch') {
      try {
        const local = await readLocalTarget(initialState.target.baseRef ?? baseRef, deps);
        initialStaleness = stalenessOf(initialState, local.diff);
        const match = await detectMatchingPr(local.head, deps.gh);
        initialPr = match.pr ?? initialPr;
        initialCanPost = match.canPost && !initialStaleness.stale;
      } catch (error) {
        initialStaleness = undefined;
        initialWarning = `could not check diff freshness: ${message(error)}`;
      }
    }

    let activePr: PrTarget | undefined = initialPr;
    let pendingFresh = values.fresh;
    const onReview = async ({
      fresh,
      onProgress,
      signal,
    }: {
      fresh: boolean;
      onProgress: (event: ProgressEvent) => void;
      signal?: AbortSignal;
    }): Promise<TuiReviewRun> => {
      const pass = await executeReviewPass({
        fresh: fresh || pendingFresh,
        onProgress,
        ...(signal ? { signal } : {}),
      });
      pendingFresh = false;
      try {
        if (!pass.state) {
          return {
            emptyMessage: pass.target.emptyMessage,
            untracked: pass.target.untracked,
          };
        }
        activePr = pass.postTarget ?? activePr;
        return {
          state: pass.state,
          staleness: { stale: false, changedFiles: 0, empty: false },
          untracked: pass.target.untracked,
          ...(pass.moved ? { movedMessage: staleWarning } : {}),
          ...(pass.prLabel ? { prLabel: pass.prLabel } : {}),
          canPost: pass.canPost && !pass.moved,
        };
      } finally {
        await pass.target.cleanup();
      }
    };

    const outcome = await deps.tui({
      ...(initialState ? { initialState } : {}),
      ...(initialStaleness ? { initialStaleness } : {}),
      ...(initialWarning ? { initialWarning } : {}),
      targetLabel: id.label,
      ...(id.kind === 'branch' ? { baseLabel: baseRef } : {}),
      ...(activePr ? { prLabel: `${activePr.repo}#${activePr.number}` } : {}),
      canPost: initialCanPost,
      canEditLocal: id.kind === 'branch',
      color: Boolean(tty?.color),
      onReview,
      onSaveState: async (next) => {
        saved = next;
        const saveKey =
          next.target.kind === 'pr' && next.target.pr
            ? prStateKey(next.target.pr.repo, next.target.pr.number)
            : activeStateKey;
        await store?.save(saveKey, next);
      },
      onRefresh: async (currentState) => {
        if (id.kind !== 'branch') {
          return {
            staleness: { stale: false, changedFiles: 0, empty: false },
            ...(activePr ? { prLabel: `${activePr.repo}#${activePr.number}` } : {}),
            canPost: Boolean(activePr),
          };
        }
        const local = await readLocalTarget(currentState.target.baseRef ?? baseRef, deps);
        const nextStale = stalenessOf(currentState, local.diff);
        const match = await detectMatchingPr(local.head, deps.gh);
        activePr = match.pr ?? activePr;
        return {
          staleness: nextStale,
          ...(activePr ? { prLabel: `${activePr.repo}#${activePr.number}` } : {}),
          canPost: match.canPost && !nextStale.stale,
        };
      },
      onPost: async (postKind, selected, currentState) => {
        let targetPr = activePr ?? currentState.target.pr;
        if (id.kind === 'branch') {
          const local = await readLocalTarget(currentState.target.baseRef ?? baseRef, deps);
          if (local.head.endsWith('-dirty')) {
            throw new Error('working tree has uncommitted changes (commit and push first)');
          }
          if (stalenessOf(currentState, local.diff).stale) {
            throw new Error('files changed since review (press r to re-review before posting)');
          }
          const current = await currentBranchPr(deps.gh);
          if (current.headRefOid && current.headRefOid !== local.head) {
            throw new Error(
              `local commit ${local.head.slice(0, 12)} differs from PR head ${current.headRefOid.slice(0, 12)} (push first)`,
            );
          }
          targetPr = current.target;
          activePr = targetPr;
        }
        if (!targetPr) throw new Error('no pull request target available');
        return postKind === 'inline'
          ? postInline(targetPr, currentState.result, currentState.diff, deps.gh, {
              verbose: values.verbose,
              findings: selected,
            })
          : postSummary(targetPr, currentState.result, deps.gh, { verbose: values.verbose });
      },
      ...(deps.actions
        ? {
            onCopy: async (_selected, prompt) => {
              await deps.actions!.copyToClipboard(prompt);
            },
            ...(id.kind === 'branch' && repoRoot
              ? {
                  onFix: async (_selected, prompt) => {
                    await deps.actions!.fixWithPi(repoRoot!, prompt, {
                      ...(values.model ? { model: values.model } : {}),
                      ...(values.thinking ? { thinking: values.thinking } : {}),
                    });
                  },
                  onEdit: async (finding) => {
                    await deps.actions!.openInEditor(repoRoot!, finding.path, finding.line);
                  },
                }
              : {}),
          }
        : {}),
    });

    const finalState = outcome.state;
    if (finalState) {
      deps.onResult?.(finalState.result, outcome.lastPost);
      deps.write(toText(finalState.result, { ...tty, verbose: values.verbose }));
      if (outcome.lastPost) deps.write(postNotice(outcome.lastPost));
      if (outcome.movedMessage) deps.write(`note: ${outcome.movedMessage}`);
      if (outcome.untracked && outcome.untracked > 0) {
        deps.write(
          `not reviewed: ${outcome.untracked} new ${outcome.untracked === 1 ? 'path' : 'paths'} git does not track yet (git add to include)`,
        );
      }
      return min !== undefined && finalState.result.score < min ? 1 : 0;
    }
    if (outcome.emptyMessage) {
      deps.write(outcome.emptyMessage);
      if (outcome.untracked && outcome.untracked > 0) {
        deps.write(
          `not reviewed: ${outcome.untracked} new ${outcome.untracked === 1 ? 'path' : 'paths'} git does not track yet (git add to include)`,
        );
      }
    }
    return 0;
  }

  // ---------- Path B: Non-interactive CLI / CI / Pi ----------
  const progress = values.quiet ? undefined : deps.progress;
  const pass = await executeReviewPass({ fresh: values.fresh, validatePost: Boolean(postMode) });
  try {
    const { target, result, moved, postTarget } = pass;
    const leftOut = `not reviewed: ${target.untracked} new ${target.untracked === 1 ? 'path' : 'paths'} git does not track yet (git add to include)`;
    if (!result) {
      progress?.stop();
      if (values.json || values.comment || postMode) throw new Error(target.emptyMessage);
      deps.write(target.emptyMessage);
      if (target.untracked > 0) deps.write(leftOut);
      return 0;
    }
    if (moved && (values.json || values.comment || postMode)) throw new Error(staleWarning);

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
        if (store && pass.state && !moved) {
          await store.save(
            activeStateKey,
            withPostResult(pass.state, posted, postMode === 'inline' ? result.findings : []),
          );
        }
      } catch (error) {
        progress?.emit({ stage: 'post', label: `failed to post to ${label}`, state: 'fail' });
        throw error;
      }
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
    if (moved) deps.write(`note: ${staleWarning}`);
    if (!values.json && !values.comment) {
      for (const warning of warnings) deps.write(`note: ${warning}`);
    }
    if (target.untracked > 0 && !values.json && !values.comment) deps.write(leftOut);
    return min !== undefined && result.score < min ? 1 : 0;
  } finally {
    progress?.stop();
    await pass.target.cleanup();
  }
}

/** The CLI. Returns the exit code: 0, or 1 when the score is under --min-score. Throws on anything that stopped the review. */
export async function main(argv: readonly string[], deps: Deps = realDeps()): Promise<number> {
  const cmd = argv[0];
  if (cmd === 'threads') return threads(argv.slice(1), deps);
  if (cmd === 'status') return statusCmd(argv.slice(1), deps);
  if (cmd === 'post') return postCmd(argv.slice(1), deps);
  if (cmd === 'fix') return fixCmd(argv.slice(1), deps);
  if (cmd === 'review') return reviewCmd(argv.slice(1), deps, { forceRun: true });
  return reviewCmd(argv, deps, { forceRun: false });
}
