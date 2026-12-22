import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { copyToClipboard, fixWithPi, openInEditor } from './actions.js';
import {
  modelSettings,
  piReply,
  resolveBackend,
  reviewSettings,
  runBackendSession,
  type Backend,
  type BackendChoice,
  type BackendReply,
} from './backends.js';
import { findingFingerprint, oneLine } from './format.js';
import { addPreferenceNotes, preferencePlan } from './preferences.js';
import {
  configCmd,
  describeSettings,
  readDefaults,
  reviewPlan,
  DEFAULT_THINKING,
  type Preference,
  type Reviewer,
} from './config.js';
import {
  fromThreads,
  parseDiff,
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
  type ReviewSession,
} from './core.js';
import { postInline, postSummary, viewerLogin, type PostMode, type PostResult, type PrTarget } from './post.js';
import { doctorCmd, modelsCmd } from './models.js';
import { reconcileFindingIds } from './review.js';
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
  reviewDelta,
  selectFindings,
  stalenessOf,
  type SavedTarget,
  withPostResult,
  type ReviewState,
  type Staleness,
  type StateStore,
} from './state.js';
import { ttyDashboard, ttyTui, type DashboardPr, type TuiOptions, type TuiOutcome, type TuiReviewRun } from './tui.js';

export { piReply, type Backend, type BackendChoice };

const require = createRequire(import.meta.url);
const PKG_VERSION: string = (require('../package.json') as { version?: string }).version ?? '0.0.0';

const USAGE = `Usage: secondlook [subcommand] [options] [<pr-number | owner/repo#number | pr-url>]

Reviews this branch against a base (commits plus uncommitted changes to tracked files), or
reviews a GitHub pull request in an isolated temporary checkout.
By default, review the local working tree against the current PR base or the Git default.
Use "sl browse" or -R owner/repo on a terminal to pick an open PR.

Subcommands:
  secondlook [options] [pr]         Review local changes or a specific pushed PR
  secondlook browse [-R owner/repo] Browse open PRs without starting a review
  secondlook config [options]       Show defaults or save --backend and/or --model
  secondlook models [reviewer]      Inspect or change reviewer assignments (--list, --json)
  secondlook doctor                 Check local backends, keys, and model selection (--json)
  secondlook review [options] [pr]  Run or incrementally re-run a review now (--fresh skips cache)
  secondlook show [pr]              Read the last saved review here without running a model
  secondlook findings [pr]          List open findings with numbers and IDs (--json, --all)
  secondlook history                List the latest review for each recent target here
  secondlook again [pr]             Review again with the saved options, never repost
  secondlook dismiss <selector>     Dismiss saved findings without changing the score
  secondlook status [options]       Show saved review score, staleness, triage counts, and last post
  secondlook post [summary|inline]  Post the last saved review to GitHub without re-running the model
  secondlook fix [selector]         Address open saved findings via pi/claude/codex, --copy, --print, or --editor
  secondlook threads [options]      Score open CodeRabbit review threads on a PR with no model

Review options:
  -C, --cwd <path>    Use another checkout without changing your shell directory
  -R, --repo <o/r>    Browse that GitHub repo or qualify a PR number (also outside Git)
  --branch            Resume the saved local branch review, or start one if absent
  --pr [ref]          Review a pull request: number, owner/repo#number, GitHub URL, or omit
                      ref to use the current branch's PR. Needs gh. Leaves your working tree
                      untouched and uses the PR title and description as --context
  --base <ref>        Override automatic local base detection
  --post [mode]       Post the review to the PR: summary (default, updates one sticky comment)
                      or inline (posts hunk findings as inline review threads + summary)
  --inline            Shorthand for --post inline
  --quick             Use one general logic reviewer instead of three, still verifying blockers
  --sweep             One fresh, thorough review of tracked changes or a PR, no fix loop
                      (three reviewers per batch + blocker verification; incompatible with --quick)
  --fresh             Ignore cached unchanged files and re-review everything
  --backend <name>    Model backend: auto (default), pi, claude, codex, anthropic, or openai
                      (also via SECONDLOOK_BACKEND; auto checks CLIs then API keys)
  --model <id>        Model for all sessions (also via SECONDLOOK_MODEL; required for Pi in the TUI)
  --thinking <level>  Thinking level for the sessions (default: medium)
  --no-tools          Review from the diff alone, without reading other files
  --no-preferences    Skip personal preference notes, keeping the base repository rules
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

Show saved review state without calling a model: score, freshness
against your current working tree, open/dismissed/addressed counts, and last PR post.

  --pr [ref]          Inspect saved state for a pull request
  --base <ref>        Base ref the local review used (default: latest on this branch)
  --json              Print status as JSON
  --no-color          Disable ANSI colors
  -h, --help          Show this help
`;

const POST_USAGE = `Usage: secondlook post [summary | inline] [options] [<pr-ref>]

Post the last saved review (or a raw v1 Result JSON via --state) to
GitHub without re-running the model.

  --inline            Shorthand for \`secondlook post inline\`
  --pr [ref]          Post the saved review for a pull request
  --base <ref>        Base ref the local review used (default: latest on this branch)
  --state <file>      Post from a raw v1 Result JSON file (used by CI/GitHub Action)
  --select <selector> Select open findings by ID (comma-separated), P1 or all; defaults to last review
  --all               Include syntax/style notes when posting inline (default: open logic findings)
  -v, --verbose       Include full second-look confirmations and note details
  --json              Print the post result as JSON
  -h, --help          Show this help
`;

const FIX_USAGE = `Usage: secondlook fix [selector] [options]

Address open findings from the last saved review without re-running the model.
Defaults to launching an interactive coding CLI (pi, claude, or codex) seeded with all open logic
findings. Select by number (1-based), list (1,3), priority (P1), finding ID, or all.

  --last              Use the most recent review here (default without --base or --pr)

  --copy              Copy the structured fix prompt to the system clipboard instead of launching a CLI
  --print             Print the structured fix prompt to stdout
  --editor            Open the finding at file:line in $VISUAL or $EDITOR
  --all               Include syntax/style notes alongside logic findings
  --pr [ref]          Use saved state for a pull request (supports --copy and --print)
  --base <ref>        Base ref the local review used (default: last target)
  --backend <name>    Interactive CLI to launch: pi, claude, or codex (default: auto)
  --model <id>        Model passed to the interactive CLI
  --thinking <level>  Thinking level passed to the interactive CLI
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

// shortcut: fixed limit, make it a flag if a machine or a plan needs another number.
const SESSIONS_AT_ONCE = 3;

export interface Session {
  prompt: string;
  tools: readonly Tool[];
  cwd: string;
  model: string | undefined;
  thinking: string | undefined;
  backend?: BackendChoice;
  signal?: AbortSignal;
}

/** Everything the CLI reaches outside itself for, so tests can stand in for git and for the model. */
/** Pin follow-ups in a Pi session to the displayed target, not another terminal's last review. */
export interface ReviewSelection {
  current?: { key: string; revision: string; target: ReviewState['target'] };
}

export interface Deps {
  /** The directory being reviewed. A relative --state path is kept here, since a host such as pi can review a directory other than the process's own. */
  cwd: string;
  /** stdout of `git <args>`, run in `cwd` (defaults to `deps.cwd`). Rejects with git's own message when git fails. */
  git(args: readonly string[], cwd?: string): Promise<string>;
  /** stdout of `gh <args>`, with optional stdin for safe JSON payloads (`--input -`). */
  gh(args: readonly string[], stdin?: string, cwd?: string): Promise<string>;
  configPath?: string;
  resolveSettings?: typeof reviewSettings;
  requireBackend?: (backend: BackendChoice) => void;
  ghRepo?: string;
  dashboard?: typeof ttyDashboard;
  /** One model session: the prompt in, the final text out. */
  session(session: Session): Promise<BackendReply>;
  write(text: string): void;
  /** Animated live progress reporter while a review runs (stderr spinner on an interactive TTY). */
  progress?: ProgressReporter;
  /** Interactive TUI opened on a TTY (unless --plain / --json / --comment / --post). */
  tui?: (options: Omit<TuiOptions, 'io'> & { color: boolean }) => Promise<TuiOutcome>;
  /** Terminal formatting defaults (color and wrap width) when printing plain text. */
  tty?: Pick<TextOptions, 'color' | 'width'>;
  /** Optional structured callback for callers such as the Pi tool so they need not parse formatted output. */
  onResult?: (result: Result, posted?: PostResult) => void;
  /** A host such as Pi can handle an explicit fix in the current session. */
  onFixPrompt?: (prompt: string, check: () => Promise<void>) => void;
  selection?: ReviewSelection;
  /** Model-initiated posts require separate human approval. */
  approvePost?: (message: string) => Promise<boolean>;
  /** Optional cancellation signal for non-interactive callers such as Pi tools. */
  signal?: AbortSignal;
  /** Branch state belongs to a checkout, PR state to a qualified GitHub target. */
  stateStore?: (pr?: PrTarget, cwd?: string) => Promise<StateStore | undefined>;
  prHistory?: () => Promise<SavedTarget[]>;
  /** Resolve the active local branch name (or `'detached'`). */
  currentBranch?: (cwd?: string) => Promise<string>;
  /** Host actions for addressing findings (fix with interactive CLI, open in $EDITOR, copy fix prompt). */
  actions?: {
    openUrl?: (url: string) => Promise<void>;
    fixWithPi: (
      cwd: string,
      prompt: string,
      options?: { model?: string; thinking?: string; backend?: BackendChoice },
    ) => Promise<void>;
    openInEditor: (cwd: string, filePath: string, line: number) => Promise<void>;
    copyToClipboard: (text: string) => Promise<void>;
  };
}

const run = promisify(execFile);

/** Run `gh` with optional stdin, keeping stdout cleanly buffered. */
function runGh(args: readonly string[], cwd: string, stdin?: string, scoped = false): Promise<string> {
  const env = { ...process.env };
  if (scoped) delete env['GH_REPO'];
  if (stdin === undefined) return run('gh', [...args], { cwd, env, maxBuffer: 1 << 26 }).then((out) => out.stdout);
  return new Promise((resolve, reject) => {
    const child = spawn('gh', [...args], { cwd, env });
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

/** The real git, gh, and model backend runner, with git run in `cwd`. */
export function realDeps(cwd: string = process.cwd()): Deps {
  const noColor = Boolean(process.env['NO_COLOR']);
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY && process.env['TERM'] !== 'dumb');
  const progress = stderrSpinner();
  const runGit = async (args: readonly string[], dir: string = cwd): Promise<string> =>
    (await run('git', [...args], { cwd: dir, maxBuffer: 1 << 28, env: { ...process.env, LC_ALL: 'C' } })).stdout;
  const localStore = async (dir: string): Promise<StateStore | undefined> => {
    try {
      const commonDir = (await runGit(['rev-parse', '--git-common-dir'], dir)).trim();
      return commonDir ? fileStateStore(join(resolvePath(dir, commonDir), 'secondlook')) : undefined;
    } catch {
      return undefined;
    }
  };
  const root = process.env['XDG_STATE_HOME'] || join(homedir(), '.local', 'state');
  const shared = fileStateStore(join(root, 'secondlook'));
  return {
    cwd,
    prHistory: () => shared.list!(),
    // LC_ALL=C keeps git's messages in the wording readBase() matches on.
    git: runGit,
    gh: (args, stdin, dir) => runGh(args, dir ?? cwd, stdin, dir !== undefined),
    ...(process.env['GH_REPO'] ? { ghRepo: process.env['GH_REPO'] } : {}),
    configPath: join(process.env['XDG_CONFIG_HOME'] || join(homedir(), '.config'), 'secondlook', 'config.json'),
    resolveSettings: reviewSettings,
    requireBackend: resolveBackend,
    session: (session) => runBackendSession(session),
    write: (text) => process.stdout.write(`${text}\n`),
    ...(progress ? { progress } : {}),
    ...(interactive ? { tui: ttyTui, dashboard: ttyDashboard } : {}),
    tty: {
      color: Boolean(process.stdout.isTTY) && !noColor,
      width: process.stdout.columns ? Math.min(process.stdout.columns, 100) : 100,
    },
    stateStore: async (pr, dir = cwd) => {
      if (!pr) return localStore(dir);
      return {
        ...shared,
        async load(key) {
          const saved = await shared.load(key);
          if (saved) return saved;
          // Older versions saved PR triage in the matching checkout.
          const remotes = await runGit(['remote', '-v'], dir).catch(() => '');
          if (!githubRemotes(remotes).has(pr.repo.toLowerCase())) return undefined;
          return (await localStore(dir))?.load(key);
        },
      };
    },
    currentBranch: async (dir = cwd) => {
      try {
        const name = (await runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], dir)).trim();
        return name || 'detached';
      } catch {
        return 'detached';
      }
    },
    actions: {
      openUrl: async (url) => {
        const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'rundll32' : 'xdg-open';
        await run(command, process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url]);
      },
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

type PriorLoad =
  | { status: 'ok'; result: Result & { secondlookCacheKey?: string } }
  | { status: 'absent' }
  | { status: 'corrupt'; reason: string };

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

async function stateFor(id: StateIdentity): Promise<ReviewState | undefined> {
  const state = await id.store?.load(id.key);
  if (!state || state.target.kind !== id.kind) return undefined;
  if (
    id.kind === 'branch' &&
    (state.target.label !== id.label || (state.target.baseRef ?? 'origin/HEAD') !== id.baseRef)
  )
    return undefined;
  if (
    id.pr &&
    (state.target.pr?.repo?.toLowerCase() !== id.pr.repo.toLowerCase() || state.target.pr.number !== id.pr.number)
  )
    return undefined;
  return state;
}

/** Load saved workspace state, returning a typed corruption error instead of pretending it is absent. */
async function loadSavedState(id: StateIdentity): Promise<{ state?: ReviewState; corrupt?: string }> {
  try {
    const state = await stateFor(id);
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

const REMOTE_REPO =
  /^(?:(?:https?|ssh|git):\/\/)?(?:[^/@\s]+@)?github\.com[:/]([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\/?$/i;
const COMMIT_SHA = /^[0-9a-f]{40}$/i;

function githubRemotes(remotes: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const line of remotes.split('\n')) {
    const match = /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(line);
    const name = match?.[1];
    const repo = REMOTE_REPO.exec(match?.[2] ?? '')?.[1]?.toLowerCase();
    if (!name || name.startsWith('-') || !repo || !validRepo(repo)) continue;
    if (name === 'origin' || !result.has(repo)) result.set(repo, name);
  }
  return result;
}

async function checkoutRepo(deps: Deps): Promise<string> {
  if (deps.ghRepo) {
    const repo = deps.ghRepo.replace(/^github\.com\//i, '');
    if (!validRepo(repo)) throw new Error('invalid GH_REPO; specify --repo owner/repo');
    return repo;
  }
  const hint = 'use --repo owner/repo or owner/repo#42';
  let remotes: Map<string, string>;
  try {
    remotes = githubRemotes(await deps.git(['remote', '-v']));
  } catch (error) {
    const reason = message(error).trim();
    if (reason.includes('not a git repository')) throw new Error(`not a Git checkout: ${deps.cwd}; ${hint}`);
    throw new Error(`cannot resolve repository in ${deps.cwd}: ${reason}; ${hint}`);
  }
  const [repo] = remotes.keys();
  if (repo && remotes.size === 1) return repo;
  const reason = remotes.size ? 'multiple GitHub repositories' : 'no GitHub repository';
  throw new Error(`${reason} in ${deps.cwd}; ${hint}`);
}

function inDirectory(deps: Deps, path: string): Deps {
  if (!path.trim()) throw new Error('--cwd requires a checkout directory');
  const cwd = resolvePath(deps.cwd, path);
  const { ghRepo: _ambientRepo, ...local } = deps;
  return {
    ...local,
    cwd,
    git: (args, dir = cwd) => deps.git(args, dir),
    gh: (args, stdin) => deps.gh(args, stdin, cwd),
    ...(deps.stateStore ? { stateStore: (pr) => deps.stateStore!(pr, cwd) } : {}),
    ...(deps.currentBranch ? { currentBranch: () => deps.currentBranch!(cwd) } : {}),
  };
}

async function openPrs(repo: string, gh: Deps['gh']): Promise<DashboardPr[]> {
  try {
    const list = JSON.parse(
      await gh([
        'pr',
        'list',
        '-R',
        repo,
        '--state',
        'open',
        '--limit',
        '1000',
        '--json',
        'number,title,author,isDraft,updatedAt',
      ]),
    );
    if (
      !Array.isArray(list) ||
      !list.every(
        (pr) =>
          Number.isSafeInteger(pr?.number) &&
          pr.number > 0 &&
          typeof pr.title === 'string' &&
          (pr.author === null || typeof pr.author?.login === 'string') &&
          typeof pr.isDraft === 'boolean' &&
          typeof pr.updatedAt === 'string',
      )
    )
      throw new Error('invalid pull request list');
    return list;
  } catch (error) {
    throw new Error(
      `cannot list PRs for ${repo}: ${message(error)}. Check gh auth status or run sl review for the local branch.`,
    );
  }
}

interface PrMeta {
  number?: number;
  title?: string;
  body?: string;
  baseRefName?: string;
  baseRefOid?: string;
  headRefOid?: string;
  state?: string;
  url?: string;
}

interface Target {
  cwd: string;
  gitDir: string;
  base: string;
  head: string;
  diff: string;
  emptyMessage: string;
  baseName?: string;
  baseTip?: string;
  context?: string;
  pr?: PrTarget;
  untracked: number;
  checkMoved?: () => Promise<boolean>;
  cleanup: () => Promise<void>;
}

export function samePr(a: PrTarget, b: PrTarget): boolean {
  return a.repo.toLowerCase() === b.repo.toLowerCase() && a.number === b.number;
}

function sameAssociation(previous?: PrTarget, current?: PrTarget): boolean {
  return previous && current ? samePr(previous, current) : previous === current;
}

/** Resolve the current branch's open PR via `gh pr view`. */
async function currentBranchPr(gh: Deps['gh']) {
  const meta = JSON.parse(
    await gh(['pr', 'view', '--json', 'number,url,headRefOid,baseRefOid,baseRefName,state,title,body']),
  ) as PrMeta;
  if (meta.state && meta.state !== 'OPEN') throw new Error('no open PR for this branch');
  const parsed = meta.url ? parsePr(meta.url, false) : undefined;
  const number = parsed?.number ?? (meta.number !== undefined ? String(meta.number) : undefined);
  const repo = parsed?.repo;
  if (!number || !repo || String(meta.number) !== number)
    throw new Error('could not determine pull request for the current branch');
  return { ...meta, target: { repo, number } };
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
async function preparePr(pr: PrTarget, deps: Deps, progress?: ProgressReporter): Promise<Target> {
  progress?.emit({
    stage: 'pr',
    label: `fetching pull request #${pr.number} (${pr.repo})`,
    state: 'start',
  });
  let meta: PrMeta;
  let head = '';
  let baseOid = '';
  let baseRefName = '';
  const { repo } = pr;
  try {
    const viewArgs = [
      'pr',
      'view',
      pr.number,
      '-R',
      pr.repo,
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
    const resolved = meta.url ? parsePr(meta.url, false) : undefined;
    if (
      resolved?.repo?.toLowerCase() !== pr.repo.toLowerCase() ||
      resolved.number !== pr.number ||
      String(meta.number) !== pr.number
    ) {
      throw new Error(`gh returned a different pull request than ${pr.repo}#${pr.number}`);
    }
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

  const fetchPr = async (dir: string, remote: string): Promise<void> => {
    const fetch = ['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', remote];
    try {
      await deps.git([...fetch, baseOid, `refs/pull/${pr.number}/head`], dir);
    } catch {
      // Some servers refuse SHA fetches. Fetch by name but still compare the advertised commits.
      await deps.git([...fetch, `refs/heads/${baseRefName}`], dir);
      await deps.git([...fetch, `refs/pull/${pr.number}/head`], dir);
    }
  };

  let cleanup: () => Promise<void> = () => rm(tmp, { recursive: true, force: true });
  try {
    let localTop: string | undefined;
    let remote: string | undefined;
    try {
      localTop = (await deps.git(['rev-parse', '--show-toplevel'])).trim();
      remote = githubRemotes(await deps.git(['remote', '-v'], localTop)).get(repo.toLowerCase());
    } catch {
      localTop = undefined;
    }

    let base: string;
    if (localTop && remote) {
      try {
        base = (await deps.git(['merge-base', baseOid, head], localTop)).trim();
      } catch {
        await fetchPr(localTop, remote);
        base = (await deps.git(['merge-base', baseOid, head], localTop)).trim();
      }
      await deps.git(['worktree', 'add', '--detach', checkout, head], localTop);
      const worktreeHost = localTop;
      cleanup = async () => {
        await deps.git(['worktree', 'remove', '--force', checkout], worktreeHost).catch(() => {});
        await rm(tmp, { recursive: true, force: true });
      };
    } else {
      await deps.gh(['repo', 'clone', repo, checkout, '--', '--filter=blob:none', '--no-checkout']);
      await fetchPr(checkout, 'origin');
      base = (await deps.git(['merge-base', baseOid, head], checkout)).trim();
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
      baseName: baseRefName,
      baseTip: baseOid,
      base,
      checkMoved: async () => {
        const latest = await prTips(pr, deps);
        return latest.headRefOid !== head || latest.baseRefOid !== baseOid || latest.baseRefName !== baseRefName;
      },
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
    if (deps.signal?.aborted) throw new Error('review cancelled');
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
    const response = JSON.parse(await deps.gh(['api', 'graphql', '-f', `query=${THREADS_QUERY}`, ...fields]));
    const result = fromThreads(response);
    progress?.emit({ stage: 'threads', label: `read pull request #${pr.number} threads`, state: 'done' });

    let posted: PostResult | undefined;
    if (deps.signal?.aborted) throw new Error('review cancelled');
    if (values.post === 'summary') {
      // gh may resolve a configured upstream even when the checkout also has a fork.
      const resolved = response.data?.repository?.nameWithOwner;
      if (
        typeof resolved !== 'string' ||
        !validRepo(resolved) ||
        (pr.repo && pr.repo.toLowerCase() !== resolved.toLowerCase())
      )
        throw new Error('Cannot confirm the repository for these review threads. Not posting.');
      const target: PrTarget = { repo: resolved, number: pr.number };
      progress?.emit({ stage: 'post', label: `posting summary to ${target.repo}#${target.number}`, state: 'start' });
      posted = await postChecked(deps, target, result, 'summary', values.verbose);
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

type BranchPr = Awaited<ReturnType<typeof currentBranchPr>>;

export function checkoutPr(deps: Deps) {
  return currentBranchPr((args) => deps.gh(args, undefined, deps.cwd));
}

const fallbackRefs = new Map([
  ['origin/HEAD', 'refs/remotes/origin/HEAD'],
  ['origin/main', 'refs/remotes/origin/main'],
  ['origin/master', 'refs/remotes/origin/master'],
  ['main', 'refs/heads/main'],
  ['master', 'refs/heads/master'],
  ['HEAD', 'HEAD'],
]);

/** Resolve the checkout's PR even when the user chose the local diff base. */
async function localBase(
  deps: Deps,
  explicit: string | undefined,
  needPr: boolean,
  fetchMissing = true,
): Promise<{ ref: string; current?: BranchPr; fallback?: string }> {
  const remotes = githubRemotes(await deps.git(['remote', '-v']).catch(() => ''));
  let fallback = remotes.size ? 'no matching open PR' : 'no GitHub remote';
  let current: BranchPr | undefined;
  if ((remotes.size || needPr) && (await deps.currentBranch?.()) !== 'detached') {
    try {
      current = await checkoutPr(deps);
    } catch (error) {
      if (!/no (open |pull )?(pr|requests?)/i.test(message(error)))
        fallback = 'GitHub unavailable; check gh auth status';
    }
    if (current && remotes.size && !remotes.has(current.target.repo.toLowerCase())) current = undefined;
  }
  if (explicit !== undefined) return { ref: explicit, ...(current ? { current } : {}) };
  if (current?.baseRefOid && COMMIT_SHA.test(current.baseRefOid) && remotes.size) {
    const ref = current.baseRefOid;
    if (!fetchMissing) return { ref, current };
    const exists = await deps.git(['rev-parse', '--verify', ref + '^{commit}']).catch(() => '');
    if (!exists) {
      const remote = remotes.get(current.target.repo.toLowerCase())!;
      await deps
        .git(['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', remote, ref])
        .catch(() => {
          throw new Error(
            `Missing base for ${current.target.repo}#${current.target.number}. Fetch ${remote} or pass --base explicitly.`,
          );
        });
    }
    return { ref, current };
  }
  for (const [ref, full] of fallbackRefs) {
    if (await deps.git(['rev-parse', '--verify', full + '^{commit}']).catch(() => ''))
      return { ref, fallback, ...(needPr && current ? { current } : {}) };
  }
  await deps.git(['rev-parse', '--show-toplevel']);
  throw new Error('No local commit to review. Run sl in a checkout with a commit, or pass a PR URL.');
}

export function localBaseRef(ref: string, automatic = false) {
  return automatic ? (fallbackRefs.get(ref) ?? ref) : ref;
}

function readSavedLocal(saved: ReviewState, deps: Deps) {
  return readLocalTarget(saved.target.baseRef ?? 'origin/HEAD', deps, saved.result.scope?.automatic);
}

async function readLocalTarget(baseRef: string, deps: Deps, automatic = false): Promise<Target> {
  const one = async (args: readonly string[]): Promise<string> => (await deps.git(args)).trim();
  const cwd = await one(['rev-parse', '--show-toplevel']);
  const commit = await one(['rev-parse', '--verify', 'HEAD^{commit}']);
  // The merge base, so the review covers what this change adds and reads its rules from before the change.
  const ref = localBaseRef(baseRef, automatic);
  const resolveBase = () => one(['rev-parse', '--verify', `${ref}^{commit}`]);
  const baseTip = await resolveBase();
  const base = await one(['merge-base', baseTip, commit]);
  // Against the working tree, not the head commit: the sessions read files from disk, so the diff has to be of what is on disk.
  const working = [...DIFF_FLAGS, base];
  const diff = await deps.git(working);
  const status = (await deps.git(['status', '--porcelain'])).split('\n').filter(Boolean);
  const untracked = status.filter((line) => line.startsWith('??')).length;
  const head = status.length > untracked ? `${commit}-dirty` : commit;
  return {
    cwd,
    gitDir: deps.cwd,
    baseTip,
    base,
    head,
    diff,
    emptyMessage: `nothing to review: no changes against ${baseRef}`,
    untracked,
    checkMoved: async () =>
      (await one(['rev-parse', '--verify', 'HEAD^{commit}'])) !== commit ||
      (await resolveBase()) !== baseTip ||
      (await deps.git(working)) !== diff,
    cleanup: async () => {},
  };
}

function localStaleness(saved: ReviewState, local: Target) {
  const status = stalenessOf(saved, local.diff);
  const tip = saved.result.scope?.baseTip;
  status.stale ||=
    local.base !== saved.target.base ||
    local.head !== saved.result.head ||
    (tip !== undefined && local.baseTip !== tip);
  return status;
}

interface StateIdentity {
  store: StateStore | undefined;
  key: string;
  kind: 'branch' | 'pr';
  label: string;
  baseRef?: string;
  pr?: PrTarget;
}

/** Qualify once, before consulting state. A number alone must never reach gh pr view. */
async function resolveStateIdentity(
  options: { pr?: PrRef; prCurrent?: boolean; baseRef: string; lastBranch?: boolean },
  deps: Deps,
): Promise<StateIdentity> {
  const pr = options.prCurrent ? (await currentBranchPr(deps.gh)).target : options.pr;
  if (pr) {
    const repo = pr.repo ?? (await checkoutRepo(deps));
    const target = { repo, number: pr.number };
    return {
      store: await deps.stateStore?.(target),
      key: prStateKey(repo, pr.number),
      kind: 'pr',
      label: `${repo}#${pr.number}`,
      pr: target,
    };
  }
  const branch = deps.currentBranch ? await deps.currentBranch() : 'HEAD';
  const store = await deps.stateStore?.();
  const baseRef = options.lastBranch
    ? ((await store?.list?.())
        ?.filter(({ target }) => target.kind === 'branch' && target.label === branch)
        .sort((a, b) => b.reviewedAt.localeCompare(a.reviewedAt))[0]?.target.baseRef ?? options.baseRef)
    : options.baseRef;
  return {
    store,
    key: branchStateKey(branch, baseRef),
    kind: 'branch',
    label: branch,
    baseRef,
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

/** Inspect recent targets without reviewing anything. Branch state is shared by worktrees. */
async function recentReviews(deps: Deps): Promise<SavedTarget[]> {
  const local = await deps.stateStore?.();
  const entries = [...((await local?.list?.()) ?? []), ...((await deps.prHistory?.()) ?? [])];
  // Older saved PRs have no workspace. Only infer ownership from a unique GitHub remote.
  const remotes =
    local && entries.some((e) => e.target.kind === 'pr' && !e.workspace)
      ? [...githubRemotes(await deps.git(['remote', '-v'])).keys()]
      : [];
  const repo = remotes.length === 1 ? remotes[0] : undefined;
  return entries
    .filter(({ target, workspace }) => {
      if (target.kind === 'branch') return true;
      if (target.kind !== 'pr' || !target.pr) return false;
      const pr = parsePr(target.label, false);
      if (!pr?.repo || pr.repo !== target.pr.repo || pr.number !== target.pr.number) return false;
      return workspace ? workspace === deps.cwd : repo?.toLowerCase() === pr.repo.toLowerCase();
    })
    .sort((a, b) => b.reviewedAt.localeCompare(a.reviewedAt));
}

async function savedTarget(deps: Deps, pr?: string, base?: string, last = false): Promise<StateIdentity> {
  if (!last) return resolveStateIdentity(parseTargetRef(pr, undefined, base), deps);
  if (pr !== undefined || base !== undefined) throw new Error('--last cannot be combined with --pr or --base');
  const pinned = deps.selection?.current;
  if (pinned) {
    const target = pinned.target;
    const id =
      target.kind === 'pr' ? await savedTarget(deps, target.label) : await savedTarget(deps, undefined, target.baseRef);
    if (id.key !== pinned.key) throw new Error('The active branch changed. Select a review again.');
    return id;
  }
  const branch = (await deps.currentBranch?.()) ?? 'HEAD';
  const recent = (await recentReviews(deps)).find(({ target }) => target.kind === 'pr' || target.label === branch);
  if (!recent) throw new Error('no saved review here (run `sl review` first)');
  const { target } = recent;
  return target.kind === 'pr' ? savedTarget(deps, target.label) : savedTarget(deps, undefined, target.baseRef);
}

async function prHead(pr: PrTarget, deps: Deps): Promise<string> {
  const meta = JSON.parse(await deps.gh(['pr', 'view', pr.number, '-R', pr.repo, '--json', 'headRefOid'])) as PrMeta;
  if (!meta.headRefOid || !COMMIT_SHA.test(meta.headRefOid)) throw new Error('GitHub did not return a valid PR head');
  return meta.headRefOid;
}

async function prTips(pr: PrTarget, deps: Deps) {
  const { headRefOid, baseRefOid, baseRefName } = JSON.parse(
    await deps.gh(['pr', 'view', pr.number, '-R', pr.repo, '--json', 'headRefOid,baseRefOid,baseRefName']),
  ) as PrMeta;
  if (!headRefOid || !baseRefOid || !COMMIT_SHA.test(headRefOid) || !COMMIT_SHA.test(baseRefOid))
    throw new Error('Cannot verify PR head and base. Review again before posting.');
  return { headRefOid, baseRefOid, ...(baseRefName ? { baseRefName } : {}) };
}

// A local --base or an Action SHA is not a GitHub branch name.
function prBaseChanged(scope: NonNullable<Result['scope']>, latest: PrMeta) {
  const named = scope.kind === 'pr' ? scope.baseRef !== scope.baseTip : scope.automatic && scope.pr && !scope.fallback;
  return scope.baseTip !== latest.baseRefOid || Boolean(named && scope.baseRef !== latest.baseRefName);
}

async function projectPreferences(deps: Deps, preferences: Preference[] = [], repo?: string, local = false) {
  if (!preferences.length) return [];
  const root = local ? (await deps.git(['rev-parse', '--show-toplevel'])).trim() : undefined;
  if (local && !repo) {
    const remotes = githubRemotes(await deps.git(['remote', '-v']).catch(() => ''));
    if (remotes.size === 1) repo = [...remotes.keys()][0];
  }
  return preferences.filter(
    (p) => p.enabled !== false && (p.project === root || p.project.toLowerCase() === repo?.toLowerCase()),
  );
}

async function preferencesChanged(deps: Deps, result: Result, selected?: readonly string[]) {
  if (selected?.length === 0) return false;
  if (!result.scope || result.preferencesDisabled) return !!selected;
  const settings = await readDefaults(deps.configPath);
  const applicable = await projectPreferences(
    deps,
    settings.preferences,
    result.scope.pr?.split('#')[0],
    result.scope.kind === 'local',
  );
  const plan = preferencePlan(applicable, result);
  if (selected) {
    return selected.some((id) => {
      const saved = result.preferences?.find((pref) => pref.id === id);
      return !saved || saved.hash !== plan.find((pref) => pref.id === id)?.hash;
    });
  }
  return (
    plan.length !== (result.preferences?.length ?? 0) ||
    plan.some((entry, i) => entry.hash !== result.preferences?.[i]?.hash)
  );
}

/** Revalidate after fetching existing comments/threads, immediately before the mutation. */
async function postChecked(
  deps: Deps,
  pr: PrTarget,
  result: Result,
  mode: PostMode,
  verbose: boolean,
  diff = '',
  findings?: readonly Result['findings'][number][],
  saved?: { id: StateIdentity; state: ReviewState; actor?: string },
) {
  const scope = result.scope;
  if (scope?.pr && scope.pr.toLowerCase() !== `${pr.repo}#${pr.number}`.toLowerCase())
    throw new Error('PR target changed. Review again before posting.');
  const actor = saved?.actor ?? (deps.approvePost ? await viewerLogin(deps.gh) : undefined);
  const beforeWrite = async () => {
    const visible =
      mode === 'inline' && findings ? findings : result.findings.filter((f) => f.preference === undefined);
    if (
      deps.approvePost &&
      !(await deps.approvePost(
        `${pr.repo}#${pr.number} at ${result.head.slice(0, 12)}: post ${mode} review (${result.score}/5, ${visible.length} finding${visible.length === 1 ? '' : 's'}) as @${actor}?`,
      ))
    )
      throw new Error('Posting not approved. No comment was sent.');
    const preferences = visible.flatMap((f) => (f.preference ? [f.preference] : []));
    if (await preferencesChanged(deps, result, preferences))
      throw new Error('Preferences changed. Review again before posting.');
    const latest = await prTips(pr, deps);
    if (latest.headRefOid !== result.head)
      throw new Error('PR head changed since review. Review again before posting.');
    if (!result.origin) {
      if (!scope?.baseTip) throw new Error('Cannot verify the saved base. Review again before posting.');
      if (prBaseChanged(scope, latest)) throw new Error('PR base changed since review. Review again before posting.');
    }
    if (actor && (await viewerLogin(deps.gh)) !== actor)
      throw new Error('GitHub account changed. Re-review and confirm again.');
    if (saved) await checkSavedSelection(saved.id, saved.state);
    if (deps.signal?.aborted) throw new Error('review cancelled');
  };
  return mode === 'inline'
    ? postInline(pr, result, diff, deps.gh, { verbose, beforeWrite, ...(findings ? { findings } : {}) })
    : postSummary(pr, result, deps.gh, { verbose, beforeWrite, ...(actor ? { actor } : {}) });
}

async function savedCmd(
  cmd: 'show' | 'findings' | 'history' | 'again',
  argv: readonly string[],
  deps: Deps,
): Promise<number> {
  const { values, positionals } = parseArgs({
    args: normalizeArgv(argv),
    allowPositionals: true,
    options: {
      pr: { type: 'string' },
      base: { type: 'string' },
      json: { type: 'boolean' },
      all: { type: 'boolean' },
      verbose: { type: 'boolean', short: 'v' },
      plain: { type: 'boolean' },
      fresh: { type: 'boolean' },
      'no-preferences': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    deps.write(
      `Usage: sl ${cmd}${cmd === 'history' ? '' : ' [pr | --pr ref | --base ref]'} [--json]${cmd === 'findings' ? ' [--all]' : ''}${cmd === 'again' ? ' [--fresh] [--plain]' : ''}`,
    );
    return 0;
  }
  if (values['no-preferences'] && cmd !== 'again') throw new Error('--no-preferences is only for new reviews');
  if (values.all && cmd !== 'findings') throw new Error('--all is only for findings');
  if ((values.fresh || values.plain) && cmd !== 'again') throw new Error('--fresh and --plain are only for again');
  if (cmd === 'history') {
    if (positionals.length || values.pr || values.base) throw new Error('history takes no target');
    const entries = (await recentReviews(deps))
      .slice(0, 20)
      .map(({ target, score, reviewedAt }) => ({ target, score, reviewedAt }));
    deps.write(
      values.json
        ? JSON.stringify(entries, null, 2)
        : entries
            .map(
              ({ target, score, reviewedAt }) =>
                `${formatRelativeAge(reviewedAt)}  ${score}/5  ${oneLine(target.label)}${target.baseRef ? ' vs ' + oneLine(target.baseRef) : ''}`,
            )
            .join('\n') || 'no saved reviews here',
    );
    return 0;
  }
  if (positionals.length > 1 || (positionals.length && values.pr)) throw new Error('pass one review target');
  const pr = values.pr ?? positionals[0];
  const id = await savedTarget(deps, pr, values.base, pr === undefined && values.base === undefined);
  const saved = await stateFor(id);
  if (!saved) throw new Error(`no saved review for ${id.label}`);
  const result = saved.result;
  if (deps.selection)
    deps.selection.current = { key: id.key, revision: selectionRevision(saved), target: saved.target };
  if (cmd === 'again') {
    const options = saved.options;
    // Rebuild an allowlisted invocation. Never replay a post, a state path, or stale PR metadata.
    const args = id.pr ? [`--pr=${id.label}`] : saved.result.scope?.automatic ? [] : [`--base=${id.baseRef}`];
    if (options?.quick) args.push('--quick');
    if (options?.sweep) args.push('--sweep');
    if (options?.noTools) args.push('--no-tools');
    if (options?.noPreferences || values['no-preferences']) args.push('--no-preferences');
    if (options?.types?.length) args.push('--types=' + options.types.join(','));
    if (options?.context && (options.customContext || (!id.pr && !saved.result.scope?.automatic)))
      args.push('--context=' + options.context);
    // Don't turn an inherited default into a global override on replay.
    if (options?.explicitRunner) {
      if (options.backend) args.push('--backend=' + options.backend);
      if (options.model) args.push('--model=' + options.model);
    }
    if (options?.thinking) args.push('--thinking=' + options.thinking);
    if (options?.impact) args.push('--impact=' + options.impact);
    for (const flag of ['fresh', 'verbose', 'plain', 'json'] as const) if (values[flag]) args.push('--' + flag);
    return reviewCmd(args, deps, { forceRun: true });
  }
  if (cmd === 'show') {
    deps.write(
      values.json
        ? JSON.stringify(result, null, 2)
        : `Saved review: ${oneLine(id.label)} · ${formatRelativeAge(saved.reviewedAt)}\n${toText(result, { ...deps.tty, verbose: !!values.verbose })}`,
    );
    deps.onResult?.(result);
    return 0;
  }
  const rows = openFindings(saved, { includeNotes: !!values.all }).map((finding, i) => ({
    ...finding,
    index: i + 1,
    id: findingFingerprint(finding),
  }));
  deps.write(
    values.json
      ? JSON.stringify(rows, null, 2)
      : rows.length
        ? `Open findings: ${oneLine(id.label)}\n` +
          rows
            .map(
              (f) =>
                `${f.index}. ${f.id.slice(0, 8)} [${counts(f) ? f.priority : f.type}] ${oneLine(f.path)}:${f.line} ${oneLine(f.title)}`,
            )
            .join('\n')
        : `no open findings for ${oneLine(id.label)}`,
  );
  return 0;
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
  const id = await resolveStateIdentity({ ...parsed, lastBranch: values.base === undefined }, deps);
  const loaded = await loadSavedState(id);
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
      deps.write(`no saved review for ${id.label} (run \`sl review${id.pr ? ` ${id.label}` : ''}\` to review)`);
    }
    return 0;
  }

  let staleness: Staleness | undefined;
  let stalenessError: string | undefined;
  if (saved.target.kind === 'branch') {
    try {
      const local = await readSavedLocal(saved, deps);
      staleness = localStaleness(saved, local);
      // The automatic PR base is stored by SHA. Re-reading that object cannot detect a moving branch.
      if (!staleness.stale && saved.result.scope?.automatic && saved.target.pr) {
        const current = await checkoutPr(deps);
        if (!samePr(current.target, saved.target.pr)) staleness.stale = true;
        else if (!current.baseRefOid || !COMMIT_SHA.test(current.baseRefOid)) throw new Error('Cannot verify PR base');
        else staleness.stale = prBaseChanged(saved.result.scope, current);
      } else if (!staleness.stale && saved.result.scope?.automatic) {
        const current = await localBase(deps, undefined, false, false);
        staleness.stale = Boolean(current.current) || current.ref !== saved.target.baseRef;
      }
    } catch (error) {
      stalenessError = message(error);
    }
  } else if (id.pr) {
    try {
      const scope = saved.result.scope;
      const latest = scope?.baseTip ? await prTips(id.pr, deps) : { headRefOid: await prHead(id.pr, deps) };
      staleness = {
        stale: latest.headRefOid !== saved.result.head || Boolean(scope?.baseTip && prBaseChanged(scope, latest)),
        changedFiles: 0,
        empty: false,
      };
    } catch (error) {
      stalenessError = message(error);
    }
  }

  const changedPreferences = await preferencesChanged(deps, saved.result);
  if (staleness && changedPreferences) staleness.stale = true;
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
          changedFiles: id.pr ? null : (staleness?.changedFiles ?? 0),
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
      : changedPreferences
        ? paint('33', 'stale (preferences changed)')
        : id.pr
          ? staleness?.stale
            ? paint('33', saved.result.scope?.baseTip ? 'stale (PR head or base changed)' : 'stale (PR head changed)')
            : paint('32', 'PR head matches')
          : staleness?.stale
            ? paint(
                '33',
                staleness.changedFiles
                  ? `stale (${staleness.changedFiles} ${staleness.changedFiles === 1 ? 'file' : 'files'} changed since review)`
                  : 'stale (commit, base or PR changed)',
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
  const target = id.pr ? ` --pr ${id.label}` : ` --base ${oneLine(id.baseRef ?? 'origin/HEAD')}`;
  lines.push(
    paint(
      '2',
      `Next: sl show${target} · sl review${target} · sl fix${target}${id.pr ? ' --copy' : ''} · sl post${target}`,
    ),
  );
  deps.write(lines.join('\n'));
  return 0;
}

// Dismissals can renumber a displayed list without changing its review timestamp.
function selectionRevision(state: ReviewState) {
  return diffHashOf(
    JSON.stringify([
      state.reviewedAt,
      state.diffHash,
      state.result.head,
      state.result.scope,
      openFindings(state, { includeNotes: true }).map(findingFingerprint),
    ]),
  );
}

function checkSelection(deps: Deps, id: StateIdentity, saved: ReviewState) {
  const pinned = deps.selection?.current;
  if (pinned?.key === id.key && pinned.revision !== selectionRevision(saved))
    throw new Error('This saved review changed. Run /review findings to check the selection.');
}

async function checkSavedSelection(id: StateIdentity, saved: ReviewState) {
  if (!id.store) return;
  const current = await stateFor(id);
  if (!current || selectionRevision(current) !== selectionRevision(saved))
    throw new Error('This saved review changed. Select the findings again.');
}

async function recordPost(id: StateIdentity, saved: ReviewState, posted: PostResult, selected?: Result['findings']) {
  if (!id.store) return;
  const current = await stateFor(id);
  // The remote write succeeded. Merge its receipt into the same review, never a replacement.
  if (
    current &&
    current.reviewedAt === saved.reviewedAt &&
    current.diffHash === saved.diffHash &&
    JSON.stringify(current.result) === JSON.stringify(saved.result)
  )
    await id.store.save(id.key, withPostResult(current, posted, selected));
}

function postingSelection(state: ReviewState, mode: PostMode, includeNotes = false, select?: string, pinned = false) {
  const selected = selectFindings(openFindings(state, { includeNotes }), select, pinned);
  if (mode === 'inline' && !selected.length && state.result.findings.some(counts)) {
    throw new Error(
      'no open findings to post inline (use `secondlook post summary` to post the score summary, or pass --all for notes)',
    );
  }
  return selected;
}

/** `secondlook post`: post the last saved review (or a `--state` Result JSON) to GitHub without calling a model. */
async function postCmd(argv: readonly string[], deps: Deps): Promise<number> {
  const { values, positionals } = parseArgs({
    args: normalizeArgv(argv),
    allowPositionals: true,
    options: {
      pr: { type: 'string' },
      base: { type: 'string' },
      state: { type: 'string' },
      post: { type: 'string' },
      select: { type: 'string' },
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
  if (mode !== 'summary' && mode !== 'inline') {
    throw new Error(`--post takes summary or inline, not "${values.post}"`);
  }
  if (rest.length > 1) throw new Error(`unexpected argument "${rest[1]}"`);

  if (values.select !== undefined && (mode !== 'inline' || values.state !== undefined || !values.select.trim()))
    throw new Error('Use --select with sl post inline and a saved review (see sl findings).');

  // CI / standalone mode: post directly from a raw v1 Result JSON file with zero model calls.
  if (values.state !== undefined) {
    const loaded = await priorFrom(resolvePath(deps.cwd, values.state));
    if (loaded.status === 'absent') throw new Error(`state file not found: ${values.state}`);
    if (loaded.status === 'corrupt') throw new Error(`corrupt state file: ${loaded.reason}`);
    const result = loaded.result;

    let prTarget: PrTarget;
    if (rest[0] !== undefined && values.pr !== undefined) {
      throw new Error('pass a pull request once, with --pr or as an argument');
    }
    const rawPr = rest[0] ?? (values.pr && values.pr !== 'current' ? values.pr : undefined);
    if (rawPr !== undefined) {
      const pr = parsePr(rawPr, true);
      if (!pr) throw new Error(`"${rawPr}" is not a pull request number or URL`);
      const repo = pr.repo ?? (await checkoutRepo(deps));
      prTarget = { repo, number: pr.number };
    } else {
      prTarget = (await currentBranchPr(deps.gh)).target;
    }

    let posted: PostResult;
    if (mode === 'inline') {
      const baseRef = values.base ?? result.scope?.baseTip ?? 'origin/HEAD';
      if (baseRef.startsWith('-')) throw new Error(`"${baseRef}" is not a ref`);
      const local = await readLocalTarget(baseRef, deps);
      if (local.head.endsWith('-dirty')) {
        throw new Error('cannot post from a dirty working tree (commit and push first)');
      }
      if (local.head !== result.head) {
        throw new Error(
          `cannot post: checked-out commit ${local.head.slice(0, 12)} differs from state file commit ${result.head.slice(0, 12)}`,
        );
      }
      const selected = values.all ? result.findings : result.findings.filter(counts);
      if (result.scope?.base !== local.base || result.scope.baseTip !== local.baseTip)
        throw new Error('Reviewed base changed. Review again before posting.');
      posted = await postChecked(deps, prTarget, result, mode, values.verbose, local.diff, selected);
    } else {
      posted = await postChecked(deps, prTarget, result, mode, values.verbose);
    }
    deps.onResult?.(result, posted);
    deps.write(values.json ? JSON.stringify(posted, null, 2) : postNotice(posted));
    return 0;
  }

  const parsed = parseTargetRef(values.pr, rest[0], values.base);
  const useLast = values.select !== undefined && !parsed.pr && !parsed.prCurrent && values.base === undefined;
  const id = useLast
    ? await savedTarget(deps, undefined, undefined, true)
    : await resolveStateIdentity({ ...parsed, lastBranch: values.base === undefined }, deps);
  const saved = await stateFor(id);
  if (!saved) {
    throw new Error(`no saved review for ${id.label} (run \`secondlook review\` first)`);
  }

  if (values.select !== undefined) checkSelection(deps, id, saved);
  let prTarget: PrTarget | undefined = saved.target.kind === 'pr' ? saved.target.pr : undefined;
  if (!prTarget) {
    const local = await readSavedLocal(saved, deps);
    if (local.head.endsWith('-dirty')) {
      throw new Error('cannot post from a dirty working tree (commit and push first, or pass --pr)');
    }
    if (localStaleness(saved, local).stale) {
      throw new Error('working tree changed since the saved review (run `secondlook review` before posting)');
    }
    const current = await checkoutPr(deps);
    if (saved.target.pr && !samePr(saved.target.pr, current.target))
      throw new Error('PR target changed. Review again before posting.');
    if (current.headRefOid && current.headRefOid !== local.head) {
      throw new Error(
        `cannot post to PR #${current.target.number}: local commit ${local.head.slice(0, 12)} differs from PR head ${current.headRefOid.slice(0, 12)} (push first, or pass --pr ${current.target.number})`,
      );
    }
    prTarget = current.target;
  }

  if (id.pr && (await prHead(id.pr, deps)) !== saved.result.head)
    throw new Error('PR head changed since review. Run sl again before posting.');
  const selected = postingSelection(saved, mode, values.all, values.select, deps.selection?.current?.key === id.key);

  const posted = await postChecked(deps, prTarget, saved.result, mode, values.verbose, saved.diff, selected, {
    id,
    state: saved,
  });

  await recordPost(id, saved, posted, mode === 'inline' ? selected : []);
  deps.onResult?.(saved.result, posted);
  deps.write(values.json ? JSON.stringify(posted, null, 2) : postNotice(posted));
  return 0;
}

/** `secondlook fix`: address open findings from the last saved review via pi, clipboard, stdout, or $EDITOR. */
async function fixCmd(argv: readonly string[], deps: Deps, dismiss = false): Promise<number> {
  const { values, positionals } = parseArgs({
    args: normalizeArgv(argv),
    allowPositionals: true,
    options: {
      pr: { type: 'string' },
      base: { type: 'string' },
      last: { type: 'boolean', default: false },
      copy: { type: 'boolean', default: false },
      print: { type: 'boolean', default: false },
      editor: { type: 'boolean', default: false },
      all: { type: 'boolean', default: false },
      backend: { type: 'string' },
      model: { type: 'string' },
      thinking: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    deps.write(
      dismiss ? 'Usage: sl dismiss <1,3 | P1 | ID | all> [--last | --base ref | --pr ref] [--all]' : FIX_USAGE,
    );
    return 0;
  }
  const modeCount = Number(values.copy) + Number(values.print) + Number(values.editor);
  if (modeCount > 1) throw new Error('--copy, --print, and --editor cannot be used together');
  if (positionals.length > 1) throw new Error(`unexpected argument "${positionals[1]}"`);

  if (dismiss && (!positionals[0] || modeCount || values.model || values.thinking || values.backend)) {
    throw new Error('use sl dismiss <number, ID, priority or all>');
  }
  if (deps.onFixPrompt && !positionals[0]?.trim())
    throw new Error('Choose findings: /review fix 1,3, P1, an ID, or all.');
  const last = values.last || (values.pr === undefined && values.base === undefined);
  const id = await savedTarget(deps, values.pr, values.base, last);
  const saved = await stateFor(id);
  if (!saved) {
    throw new Error(`no saved review for ${id.label} (run \`secondlook review\` first)`);
  }

  checkSelection(deps, id, saved);
  const candidates = openFindings(saved, { includeNotes: values.all });
  if (candidates.length === 0) {
    deps.write(`no open findings to address for ${saved.target.label}`);
    return 0;
  }

  const chosen = selectFindings(candidates, positionals[0]);
  if (dismiss) {
    const triage = { ...saved.triage };
    for (const finding of chosen) triage[findingFingerprint(finding)] = 'dismissed';
    await id.store!.save(id.key, { ...saved, triage });
    deps.write(`Dismissed ${chosen.length} for ${oneLine(id.label)}. The review score is unchanged.`);
    return 0;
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

  const check = () => checkEdit(deps, id, saved, chosen);
  if (deps.onFixPrompt) {
    deps.onFixPrompt(prompt, check);
    return 0;
  }

  if (saved.target.kind === 'pr') {
    throw new Error(
      'cannot edit or launch pi against a temporary PR review (check out the branch locally, or use --copy / --print)',
    );
  }
  if (!deps.actions) throw new Error('interactive actions are not available in this host');
  await check();
  const root = (await deps.git(['rev-parse', '--show-toplevel'])).trim();
  if (values.editor) {
    const first = chosen[0]!;
    await deps.actions.openInEditor(root, first.path, first.line);
    return 0;
  }
  const settings = modelSettings(await readDefaults(deps.configPath), values);
  await deps.actions.fixWithPi(root, prompt, fixOptions(settings, values.thinking));
  return 0;
}

// Run at handoff, including after Pi has waited for the current turn to finish.
async function checkEdit(deps: Deps, id: StateIdentity, saved: ReviewState, selected: Readonly<Result['findings']>) {
  const { scope, head } = saved.result;
  const linked = saved.target.pr;
  if (!scope?.baseTip || scope.base !== saved.target.base)
    throw new Error('Cannot verify the saved base. Review again before fixing.');
  if (scope.pr?.toLowerCase() !== (linked && `${linked.repo}#${linked.number}`.toLowerCase()))
    throw new Error('PR target changed. Review again before fixing.');
  if (id.pr) {
    const { ghRepo: _ambientRepo, ...localDeps } = deps;
    const repo = await checkoutRepo(localDeps);
    const tips = await prTips(id.pr, deps);
    if (prBaseChanged(scope, tips)) throw new Error('PR base changed. Review again before fixing.');
    if (
      repo.toLowerCase() !== id.pr.repo.toLowerCase() ||
      tips.headRefOid !== head ||
      (await deps.git(['rev-parse', '--verify', 'HEAD^{commit}'])).trim() !== head ||
      (await deps.git(['status', '--porcelain', '--untracked-files=no'])).trim()
    )
      throw new Error(
        'Check out the reviewed PR head with no tracked edits, or run /review on your local changes first.',
      );
  } else {
    const local = await readSavedLocal(saved, deps);
    if (((await deps.currentBranch?.()) ?? 'HEAD') !== id.label || localStaleness(saved, local).stale)
      throw new Error('Files, base or branch changed since this review. Review again before fixing.');
    if (linked) {
      const current = await checkoutPr(deps);
      if (!samePr(current.target, linked) || (scope.automatic && prBaseChanged(scope, current)))
        throw new Error('PR target or base changed. Review again before fixing.');
    }
  }
  const preferences = selected.flatMap((f) => (f.preference ? [f.preference] : []));
  if (await preferencesChanged(deps, saved.result, preferences))
    throw new Error('Preferences changed. Review again before fixing.');
  await checkSavedSelection(id, saved);
  checkSelection(deps, id, saved);
}

function fixOptions(settings: { backend: BackendChoice; model?: string }, thinking?: string) {
  if (settings.backend === 'anthropic' || settings.backend === 'openai') {
    throw new Error(
      `--backend "${settings.backend}" is a direct API backend and has no interactive fix CLI (use --backend pi, claude, codex, or --copy / --print / --editor)`,
    );
  }
  return { ...settings, ...(thinking ? { thinking } : {}) };
}

async function reusablePrReview(prior: Result, target: Target, pr: PrTarget, deps: Deps) {
  const scope = prior.scope;
  if (
    scope?.kind !== 'pr' ||
    scope.pr?.toLowerCase() !== `${pr.repo}#${pr.number}`.toLowerCase() ||
    scope.base !== target.base ||
    scope.baseTip !== target.baseTip ||
    (target.baseName !== undefined && scope.baseRef !== target.baseName)
  )
    return false;
  if (prior.head === target.head) return true;
  const coverage = prior.coverage;
  if (
    !COMMIT_SHA.test(prior.head) ||
    !coverage?.files ||
    coverage.failed.length ||
    coverage.reviewed + coverage.cached !== coverage.files
  )
    return false;
  // Never transfer cache entries across force-pushes, missing history or unverified ancestry.
  try {
    await deps.git(['merge-base', '--is-ancestor', prior.head, target.head], target.gitDir);
    return true;
  } catch {
    return false;
  }
}

/** `secondlook` / `secondlook review`: dashboard, stateful TUI, or direct CLI output. */
async function reviewCmd(
  argv: readonly string[],
  deps: Deps,
  mode: { forceRun: boolean; browse?: boolean },
): Promise<number> {
  const { values, positionals } = parseArgs({
    args: normalizeArgv(argv),
    allowPositionals: true,
    options: {
      pr: { type: 'string' },
      base: { type: 'string' },
      post: { type: 'string' },
      cwd: { type: 'string', short: 'C' },
      repo: { type: 'string', short: 'R' },
      branch: { type: 'boolean' },
      quick: { type: 'boolean', default: false },
      sweep: { type: 'boolean', default: false },
      fresh: { type: 'boolean', default: false },
      backend: { type: 'string' },
      model: { type: 'string' },
      thinking: { type: 'string' },
      'no-tools': { type: 'boolean', default: false },
      'no-preferences': { type: 'boolean', default: false },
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

  if (values.sweep && values.quick) throw new Error('--sweep and --quick cannot be combined');
  if (values.sweep && !types.includes('logic')) throw new Error('--sweep requires logic reviews');
  const impact = values.impact;
  if (impact !== undefined && impact !== 'signals' && impact !== 'model') {
    throw new Error(`--impact takes signals or model, not "${impact}"`);
  }
  const defaults = await readDefaults(deps.configPath);
  const roles: Reviewer[] = [];
  if (types.includes('logic')) {
    roles.push('general', 'verify');
    if (!values.quick) roles.push('edge-cases', 'integration');
  }
  if (types.some((t) => t !== 'logic')) roles.push('notes');
  if (impact === 'model') roles.push('impact');
  const planFor = (config: typeof defaults) => {
    const { base: settings, fallback, routes } = reviewPlan(config, values, deps.resolveSettings ?? ((s) => s));
    const { backend, model } = settings;
    const runners = roles.map((role) => routes[role] ?? fallback);
    const endpoints = ['openai', 'anthropic'].flatMap((name) => {
      const endpoint = process.env[name.toUpperCase() + '_BASE_URL']?.trim().replace(/\/+$/, '');
      return endpoint && runners.some((r) => r.backend === name) ? [[name, endpoint]] : [];
    });
    const endpointHash = endpoints.length ? diffHashOf(JSON.stringify(endpoints)) : undefined;
    const matchesSettings = (state: ReviewState): boolean =>
      state.options?.backend === backend &&
      state.options?.model === model &&
      state.options?.endpointHash === endpointHash &&
      JSON.stringify(state.options?.reviewers ?? {}) === JSON.stringify(routes) &&
      (state.options?.thinking ?? DEFAULT_THINKING) === fallback.thinking;
    return { settings, fallback, routes, runners, endpointHash, matchesSettings };
  };
  const plan = planFor(defaults);
  if (values.cwd !== undefined) deps = inDirectory(deps, values.cwd);
  const tty = values['no-color'] ? { ...deps.tty, color: false } : deps.tty;
  const explicitState = values.state === undefined ? undefined : resolvePath(deps.cwd, values.state);
  const useTui = deps.tui !== undefined && !values.plain && !values.json && !values.comment && postMode === undefined;
  const repo = values.repo;
  if (repo !== undefined && !validRepo(repo)) throw new Error('--repo requires owner/repo');
  if (values.branch && (parsed.pr || parsed.prCurrent || repo)) throw new Error('--branch cannot target a PR');
  if (repo && values.base !== undefined) throw new Error('--repo cannot be combined with --base');
  if (repo && parsed.prCurrent) {
    parsed.pr = (await currentBranchPr(deps.gh)).target;
    parsed.prCurrent = false;
  }
  if (repo && parsed.pr) {
    if (parsed.pr.repo && parsed.pr.repo.toLowerCase() !== repo.toLowerCase()) {
      throw new Error('--repo conflicts with the named pull request');
    }
    parsed.pr.repo = repo;
  }
  if (mode.browse && (parsed.pr || parsed.prCurrent || values.branch || values.base !== undefined || !useTui))
    throw new Error('sl browse requires an interactive terminal and no target; use sl owner/repo#42 --plain instead.');
  if (!parsed.pr && !parsed.prCurrent && !values.branch && values.base === undefined) {
    if (useTui && (mode.browse || (repo && !mode.forceRun && !values.sweep))) {
      const selectedRepo = repo ?? (await checkoutRepo(deps));
      if (!deps.dashboard) throw new Error('PR dashboard unavailable in this host');
      if (deps.signal?.aborted) return 0;
      const prs = await openPrs(selectedRepo, deps.gh);
      if (deps.signal?.aborted) return 0;
      const number = await deps.dashboard({
        repo: selectedRepo,
        prs,
        settings: describeSettings(plan.settings) + (Object.keys(plan.routes).length ? ' · reviewer overrides' : ''),
        color: Boolean(tty?.color),
        ...(deps.signal ? { signal: deps.signal } : {}),
      });
      if (number === undefined || deps.signal?.aborted) return 0;
      if (!prs.some((pr) => pr.number === number)) throw new Error('select a listed pull request');
      parsed.pr = { repo: selectedRepo, number: String(number) };
    } else if (repo) {
      throw new Error(`pass a pull request number, e.g. ${repo}#42`);
    }
  }

  const actionPr =
    explicitState && values.comment && values.base && COMMIT_SHA.test(values.base)
      ? parsePr(process.env['SECONDLOOK_ACTION_PR'] ?? '', false)
      : undefined;
  const warnings: string[] = [];
  const resolvePass = async (config: typeof defaults, currentPlan = planFor(config)) => {
    const local =
      !parsed.pr && !parsed.prCurrent && !actionPr
        ? await localBase(deps, values.base, Boolean(postMode) || (values.base !== undefined && useTui))
        : undefined;
    const automatic = values.base === undefined ? local : undefined;
    const baseRef = local?.ref ?? parsed.baseRef;
    const id = await resolveStateIdentity({ ...parsed, baseRef }, deps);
    const preferences = values['no-preferences']
      ? []
      : await projectPreferences(
          deps,
          config.preferences,
          id.pr?.repo ?? actionPr?.repo ?? local?.current?.target.repo,
          !id.pr && !actionPr,
        );
    const loadedSaved = await loadSavedState(id);

    if (loadedSaved.corrupt) warnings.push(`ignored ${loadedSaved.corrupt}`);
    const saved = loadedSaved.state;
    let historyId = id;
    // Automatic branch snapshots use the resolved SHA as key. Carry triage, not cache entries, across a moving base.
    if (automatic?.current && !automatic.fallback && id.store?.list) {
      const latest = (await id.store.list())
        .filter(
          ({ target }) =>
            target.kind === 'branch' &&
            target.label === id.label &&
            target.pr &&
            samePr(target.pr, automatic.current!.target) &&
            target.baseRef &&
            COMMIT_SHA.test(target.baseRef),
        )
        .sort((a, b) => b.reviewedAt.localeCompare(a.reviewedAt))[0];
      if (
        latest?.target.baseRef &&
        latest.target.baseRef !== baseRef &&
        (!saved || latest.reviewedAt > saved.reviewedAt)
      ) {
        historyId = { ...id, baseRef: latest.target.baseRef, key: branchStateKey(id.label, latest.target.baseRef) };
      }
    }
    return { automatic, current: local?.current, baseRef, id, preferences, saved, historyId, plan: currentPlan };
  };
  const initial = await resolvePass(defaults, plan);
  const { id, baseRef, preferences, saved } = initial;

  const executeReviewPass = async (
    opts: {
      fresh: boolean;
      onProgress?: (event: ProgressEvent) => void;
      signal?: AbortSignal;
      validatePost?: boolean;
    },
    source = initial,
  ): Promise<{
    target: Target;
    result?: Result;
    state?: ReviewState;
    moved?: string;
    postTarget?: PrTarget;
    canPost: boolean;
    prLabel?: string;
  }> => {
    const { automatic, baseRef, id, preferences, saved, historyId } = source;
    const { settings, fallback, routes, runners, endpointHash, matchesSettings } = source.plan;
    const { backend } = settings;
    const signal =
      opts.signal && deps.signal ? AbortSignal.any([opts.signal, deps.signal]) : (opts.signal ?? deps.signal);
    const progress: ProgressReporter | undefined = opts.onProgress
      ? { emit: opts.onProgress, stop: () => {} }
      : values.quiet
        ? undefined
        : deps.progress;

    if (signal?.aborted) throw new Error('review cancelled');

    let target: Target;
    try {
      target = id.pr
        ? await preparePr(id.pr, deps, progress)
        : await readLocalTarget(baseRef, deps, Boolean(automatic));
    } catch (error) {
      progress?.stop();
      throw error;
    }

    try {
      if (signal?.aborted) throw new Error('review cancelled');
      if (!target.diff.trim()) {
        progress?.stop();
        return { target, canPost: false };
      }

      if (opts.validatePost && !target.pr) {
        if (target.head.endsWith('-dirty')) {
          throw new Error('cannot post from a dirty working tree (commit and push first, or pass --pr)');
        }
        const current = source.current;
        if (!current) throw new Error('Cannot verify an open PR for this branch. Check gh auth status or pass --pr.');
        if (current.headRefOid && current.headRefOid !== target.head) {
          throw new Error(
            `cannot post to PR #${current.target.number}: local commit ${target.head.slice(0, 12)} differs from PR head ${current.headRefOid.slice(0, 12)} (push first, or pass --pr ${current.target.number})`,
          );
        }
      }

      const slot = limited(SESSIONS_AT_ONCE);
      const sessions: ReviewSession[] = [];
      let checked = false;
      const host: Host = {
        tools: values['no-tools'] ? [] : TOOLS,
        ...(progress ? { progress: (event) => progress.emit(event) } : {}),
        run: (request) =>
          slot(async () => {
            if (signal?.aborted) throw new Error('review cancelled');
            // Wait for a real cache miss, but check the entire lineup before paying for any lens.
            if (!checked) {
              for (const candidate of runners) {
                if (useTui && candidate.backend === 'pi' && !candidate.model)
                  throw new Error(
                    'choose a Pi model with sl config --backend pi --model provider/id or --model provider/id',
                  );
                deps.requireBackend?.(candidate.backend);
              }
              checked = true;
            }
            const runner = routes[request.lens as Reviewer] ?? fallback;
            const session: ReviewSession = { lens: request.lens, ...runner };
            sessions.push(session);
            try {
              const reply = await deps.session({
                prompt: request.prompt,
                tools: request.tools,
                cwd: target.cwd,
                model: runner.model,
                thinking: runner.thinking,
                backend: runner.backend,
                ...(signal ? { signal } : {}),
              });
              if (reply.reportedModel) session.reportedModel = reply.reportedModel;
              if (reply.reportedThinking) session.reportedThinking = reply.reportedThinking;
              if (reply.usage?.tokens !== undefined) session.tokens = reply.usage.tokens;
              if (reply.usage?.breakdown) session.breakdown = reply.usage.breakdown;
              if (reply.usage?.usd !== undefined) session.usd = reply.usage.usd;
              return {
                ...reply,
                onInvalid: () => {
                  session.failed = true;
                },
              };
            } catch (error) {
              session.failed = true;
              throw error;
            }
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

      const localPr = automatic?.current;
      const context =
        values.context ??
        target.context ??
        ([localPr?.title?.trim(), localPr?.body?.trim()].filter(Boolean).join('\n\n') || undefined);
      const ciPr = actionPr?.repo ? { repo: actionPr.repo, number: actionPr.number } : undefined;
      const pushed = target.pr ?? ciPr;
      const linked = pushed ?? source.current?.target;
      const savedMatchesSession =
        saved &&
        matchesSettings(saved) &&
        Boolean(saved.result.scope?.automatic) === Boolean(automatic) &&
        saved.options?.context === context &&
        saved.target.base === target.base &&
        sameAssociation(saved.target.pr, linked);
      // Raw --state files have no surrounding ReviewState to identify the repo or runner.
      const secondlookCacheKey =
        explicitState === undefined
          ? undefined
          : diffHashOf(
              JSON.stringify([
                // Actions use a disposable worktree per run, not a stable checkout path.
                pushed
                  ? [prStateKey(pushed.repo, pushed.number), target.base, target.baseTip]
                  : [target.cwd, target.base, linked],
                settings,
                routes,
                endpointHash,
                fallback.thinking,
                context,
              ]),
            );
      let prior: Result | undefined;
      if (!opts.fresh && !values.sweep) {
        if (explicitState !== undefined) {
          const loadedPrior = await priorFrom(explicitState);
          if (loadedPrior.status === 'ok' && loadedPrior.result.secondlookCacheKey === secondlookCacheKey)
            prior = loadedPrior.result;
          else if (loadedPrior.status === 'corrupt') {
            warnings.push(`ignored corrupt --state file (${loadedPrior.reason})`);
          }
        } else if (savedMatchesSession) {
          prior = saved?.result;
        }
        if (prior && pushed && !(await reusablePrReview(prior, target, pushed, deps))) prior = undefined;
      }
      const result = await review(
        {
          diff: target.diff,
          head: target.head,
          quick: values.quick,
          sweep: values.sweep,
          types,
          ...(impact ? { impact } : {}),
          ...(context ? { context } : {}),
          ...(prior ? { prior } : {}),
        },
        host,
      );
      if (signal?.aborted) throw new Error('review cancelled');
      const broke = result.coverage.failed.length + (result.impact?.error === undefined ? 0 : 1);
      if (result.usage.runs > 0 && broke >= result.usage.runs) {
        throw new Error(`no review ran: ${result.coverage.failed[0]?.error}`);
      }
      if (values['no-preferences']) result.preferencesDisabled = true;
      else if (preferences.length) await addPreferenceNotes(preferences, result, prior, target.diff, host, backend);
      if (signal?.aborted) throw new Error('review cancelled');
      result.sessions = sessions;
      result.scope = {
        kind: id.pr || ciPr ? 'pr' : 'local',
        label: ciPr ? `${ciPr.repo}#${ciPr.number}` : id.label,
        base: target.base,
        baseRef: target.baseName ?? localPr?.baseRefName ?? baseRef,
        ...(target.baseTip ? { baseTip: target.baseTip } : {}),
        ...(linked ? { pr: `${linked.repo}#${linked.number}` } : {}),
        untracked: target.untracked,
        ...(automatic ? { automatic: true } : {}),
        ...(automatic?.fallback ? { fallback: automatic.fallback } : {}),
      };
      // A review can take minutes. Keep intervening triage, but don't replace a newer review.
      const currentSaved = ciPr ? saved : (await loadSavedState(id)).state;
      if (currentSaved?.reviewedAt !== saved?.reviewedAt)
        throw new Error('The saved review changed while reviewing. Review again.');
      const history = historyId === id ? currentSaved : await stateFor(historyId);
      const previous =
        sameAssociation(history?.target.pr, linked) && (historyId === id || history?.result.scope?.automatic)
          ? history
          : undefined;
      // Fresh runs and sweeps may still have local triage. Reconcile IDs only after all model calls.
      if (previous && (!prior || prior.sweep) && explicitState === undefined)
        reconcileFindingIds(result.findings, previous.result.findings);
      let moved: string | undefined;
      if (await target.checkMoved?.()) {
        moved = id.pr
          ? 'PR head or base changed during review. Run it again.'
          : 'files changed while the review ran, so parts of it may be out of date. Run it again.';
      } else if (localPr && !automatic?.fallback) {
        try {
          const current = await checkoutPr(deps);
          if (!samePr(current.target, localPr.target) || prBaseChanged(result.scope, current))
            moved = 'Checkout PR or base changed during review. Run it again.';
        } catch (error) {
          moved = `could not confirm the checkout PR: ${oneLine(message(error))}. Run the review again.`;
        }
      }
      if (signal?.aborted) throw new Error('review cancelled');
      if (
        saved &&
        sameAssociation(saved.target.pr, linked) &&
        !moved &&
        saved.diffHash !== diffHashOf(target.diff) &&
        saved.options?.quick === values.quick &&
        saved.options.types?.join(',') === types.join(',')
      ) {
        // Personal definitions can change independently of the code, even under the same ID.
        const withoutNotes = (pass: Result) => ({ ...pass, findings: pass.findings.filter((f) => !f.preference) });
        const delta = reviewDelta(withoutNotes(saved.result), withoutNotes(result));
        if (delta) result.delta = delta;
      }
      if (explicitState !== undefined && !moved) {
        await writeFile(explicitState, `${JSON.stringify({ ...result, secondlookCacheKey }, null, 2)}\n`);
      }

      const canPostNow = Boolean(
        target.pr || (source.current?.headRefOid === target.head && source.current.baseRefOid === target.baseTip),
      );

      const merged = mergeTriageOnRerun(previous, result.findings, result.preferences);
      const nextState: ReviewState = {
        version: 1,
        target: {
          kind: id.kind,
          label: target.pr ? `${target.pr.repo}#${target.pr.number}` : id.label,
          ...(id.kind === 'branch' ? { baseRef } : {}),
          base: target.base,
          ...(linked ? { pr: linked } : {}),
        },
        reviewedAt: new Date().toISOString(),
        ...(id.pr ? { workspace: deps.cwd } : {}),
        result,
        diff: target.diff,
        diffHash: diffHashOf(target.diff),
        ...merged,
        ...(previous?.lastPost ? { lastPost: previous.lastPost } : {}),
        options: {
          types: [...types],
          quick: values.quick,
          ...(values.sweep ? { sweep: true } : {}),
          ...(impact ? { impact } : {}),
          ...(context ? { context } : {}),
          ...(values.context !== undefined ? { customContext: true } : {}),
          ...settings,
          ...(Object.keys(routes).length ? { reviewers: routes } : {}),
          ...(endpointHash ? { endpointHash } : {}),
          ...(values.model !== undefined || values.backend !== undefined ? { explicitRunner: true } : {}),
          ...(values.thinking ? { thinking: values.thinking } : {}),
          ...(values['no-tools'] ? { noTools: true } : {}),
          ...(values['no-preferences'] ? { noPreferences: true } : {}),
        },
      };
      if (id.store && !moved && !ciPr) {
        await id.store.save(id.key, nextState);
        if (deps.selection)
          deps.selection.current = { key: id.key, revision: selectionRevision(nextState), target: nextState.target };
      }

      const prLabel = result.scope.pr;
      return {
        target,
        result,
        state: nextState,
        ...(moved ? { moved } : {}),
        ...(linked ? { postTarget: linked } : {}),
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
      values.sweep ||
      values.quick ||
      values.types !== undefined ||
      values.impact !== undefined ||
      values.context !== undefined ||
      values.backend !== undefined ||
      values.model !== undefined ||
      values.thinking !== undefined ||
      values['no-tools'] ||
      values['no-preferences'] ||
      preferences.length ||
      saved?.result.preferences ||
      saved?.options?.noPreferences ||
      explicitState !== undefined,
    );
    // A saved PR may have moved. Re-check GitHub, the merge base and the rules first.
    // Older branch reviews, like --quick, had only one logic reviewer.
    const initialState =
      values.branch &&
      !mode.forceRun &&
      !hasReviewOptions &&
      initial.historyId === id &&
      saved?.options?.quick === false &&
      plan.matchesSettings(saved) &&
      Boolean(saved.result.scope?.automatic) === Boolean(initial.automatic) &&
      (!initial.automatic?.current ||
        !saved.result.scope ||
        !prBaseChanged(saved.result.scope, initial.automatic.current)) &&
      sameAssociation(saved.target.pr, initial.current?.target)
        ? saved
        : undefined;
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
        const local = await readSavedLocal(initialState, deps);
        initialStaleness = localStaleness(initialState, local);
        initialPr = initial.current?.target ?? initialPr;
        initialCanPost =
          initial.current?.headRefOid === local.head &&
          initial.current.baseRefOid === local.baseTip &&
          !initialStaleness.stale;
      } catch (error) {
        initialStaleness = undefined;
        initialWarning = `could not check diff freshness: ${message(error)}`;
      }
    }

    let activePr: PrTarget | undefined = initialPr;
    const account = async (): Promise<{ postAs?: string; warning?: string }> => {
      try {
        return { postAs: await viewerLogin(deps.gh) };
      } catch (error) {
        return { warning: 'Posting disabled: ' + oneLine(message(error)) };
      }
    };
    let identity = initialCanPost ? await account() : {};
    initialWarning ??= identity.warning;
    let pendingFresh = values.fresh;
    let activeId = id;
    let activeState = initialState;
    let activeSettings = plan.settings;
    const checkActiveEdit = async (selected: Readonly<Result['findings']>) => {
      if (!activeState) throw new Error('Review again before fixing.');
      await checkEdit(deps, activeId, activeState, selected);
    };
    let firstRun = !initialState;
    const onReview = async ({
      fresh,
      onProgress,
      signal,
    }: {
      fresh: boolean;
      onProgress: (event: ProgressEvent) => void;
      signal?: AbortSignal;
    }): Promise<TuiReviewRun> => {
      // A retry can target a new PR base. Only switch the displayed state after a successful pass.
      const source = firstRun ? initial : await resolvePass(await readDefaults(deps.configPath));
      firstRun = false;
      if (source.id.label !== id.label) throw new Error('The active branch changed. Start a new review.');
      const pass = await executeReviewPass(
        {
          fresh: fresh || pendingFresh,
          onProgress,
          ...(signal ? { signal } : {}),
        },
        source,
      );
      pendingFresh = false;
      try {
        if (!pass.state) {
          return {
            emptyMessage: pass.target.emptyMessage,
            untracked: pass.target.untracked,
          };
        }
        activeId = source.id;
        activeState = pass.moved ? undefined : pass.state;
        if (!pass.moved) activeSettings = source.plan.settings;
        activePr = pass.postTarget;
        identity = pass.canPost && !pass.moved ? await account() : {};
        return {
          state: pass.state,
          staleness: { stale: Boolean(pass.moved), changedFiles: 0, empty: false },
          untracked: pass.target.untracked,
          ...(pass.moved ? { movedMessage: pass.moved } : {}),
          ...(pass.prLabel ? { prLabel: pass.prLabel } : {}),
          ...(pass.state.result.preferences?.some((pref) => pref.error)
            ? { warning: 'Some personal preferences were skipped. See sl show for details.' }
            : {}),
          ...identity,
          canPost: Boolean(identity.postAs),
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
      ...(identity.postAs ? { postAs: identity.postAs } : {}),
      canPost: Boolean(identity.postAs),
      canEditLocal: id.kind === 'branch',
      color: Boolean(tty?.color),
      onReview,
      onSaveState: async (next) => {
        if (!activeState || next.reviewedAt !== activeState.reviewedAt)
          throw new Error('Review again before saving changes.');
        await checkSavedSelection(activeId, activeState);
        await activeId.store?.save(activeId.key, next);
        activeState = next;
      },
      onRefresh: async (currentState) => {
        if (id.kind !== 'branch') {
          return {
            staleness: { stale: false, changedFiles: 0, empty: false },
            ...(activePr ? { prLabel: `${activePr.repo}#${activePr.number}` } : {}),
            canPost: Boolean(activePr),
          };
        }
        const local = await readSavedLocal(currentState, deps);
        const nextStale = localStaleness(currentState, local);
        if (!currentState.target.pr) return { staleness: nextStale, canPost: false };
        let current: BranchPr;
        try {
          current = await checkoutPr(deps);
        } catch {
          return { staleness: nextStale, canPost: false };
        }
        const scope = currentState.result.scope;
        nextStale.stale ||=
          !samePr(current.target, currentState.target.pr) || Boolean(scope?.automatic && prBaseChanged(scope, current));
        return {
          staleness: nextStale,
          ...(activePr ? { prLabel: `${activePr.repo}#${activePr.number}` } : {}),
          canPost:
            Boolean(identity.postAs) &&
            current.headRefOid === local.head &&
            current.baseRefOid === local.baseTip &&
            !nextStale.stale,
        };
      },
      onPost: async (postKind, selected, currentState) => {
        let targetPr = activePr ?? currentState.target.pr;
        if (id.kind === 'branch') {
          const local = await readSavedLocal(currentState, deps);
          if (local.head.endsWith('-dirty')) {
            throw new Error('working tree has uncommitted changes (commit and push first)');
          }
          if (localStaleness(currentState, local).stale) {
            throw new Error('files changed since review (press r to re-review before posting)');
          }
          const current = await checkoutPr(deps);
          if (current.headRefOid && current.headRefOid !== local.head) {
            throw new Error(
              `local commit ${local.head.slice(0, 12)} differs from PR head ${current.headRefOid.slice(0, 12)} (push first)`,
            );
          }
          if (
            !targetPr ||
            !samePr(current.target, targetPr) ||
            (currentState.target.pr && !samePr(current.target, currentState.target.pr))
          )
            throw new Error('PR target changed. Review again before posting.');
          activePr = targetPr;
        }
        if (!targetPr) throw new Error('no pull request target available');
        if (!identity.postAs) throw new Error('GitHub account changed. Re-review and confirm again.');
        if (id.pr && (await prHead(id.pr, deps)) !== currentState.result.head)
          throw new Error('PR head changed since review. Re-review before posting.');
        return postChecked(deps, targetPr, currentState.result, postKind, values.verbose, currentState.diff, selected, {
          id: activeId,
          state: currentState,
          actor: identity.postAs,
        });
      },
      ...(deps.actions
        ? {
            ...(deps.actions.openUrl
              ? {
                  onOpenFinding: async (finding, currentState) => {
                    const pr = activePr ?? currentState.target.pr;
                    if (!pr || !validRepo(pr.repo) || !/^[1-9]\d*$/.test(pr.number))
                      throw new Error('no valid PR target');
                    if (
                      currentState.result.head.endsWith('-dirty') ||
                      (await prHead(pr, deps)) !== currentState.result.head
                    )
                      throw new Error('This review does not match the PR head. Push and review again first.');
                    const file = parseDiff(currentState.diff).find((f) => f.path === finding.path);
                    if (!file || !Number.isSafeInteger(finding.line) || finding.line < 1)
                      throw new Error('invalid finding location');
                    await deps.actions!.openUrl!(
                      `https://github.com/${pr.repo}/pull/${pr.number}/files#diff-${diffHashOf(file.path)}${file.deleted ? 'L' : 'R'}${finding.line}`,
                    );
                  },
                }
              : {}),
            onCopy: async (_selected, prompt) => {
              await deps.actions!.copyToClipboard(prompt);
            },
            ...(id.kind === 'branch' && repoRoot
              ? {
                  onFix: async (selected, prompt) => {
                    await checkActiveEdit(selected);
                    await deps.actions!.fixWithPi(repoRoot!, prompt, fixOptions(activeSettings, values.thinking));
                  },
                  onEdit: async (finding) => {
                    await checkActiveEdit([finding]);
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
  const pass = await executeReviewPass({
    fresh: values.fresh,
    validatePost: Boolean(postMode),
  });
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
    if (moved && (values.json || values.comment || postMode)) throw new Error(moved);
    if (deps.signal?.aborted) throw new Error('review cancelled');

    let posted: PostResult | undefined;
    if (postMode && postTarget) {
      const label = `${postTarget.repo}#${postTarget.number}`;
      progress?.emit({
        stage: 'post',
        label: postMode === 'inline' ? `posting inline review to ${label}` : `posting summary to ${label}`,
        state: 'start',
      });
      try {
        const selected = postMode === 'inline' ? postingSelection(pass.state!, postMode) : undefined;
        posted = await postChecked(deps, postTarget, result, postMode, values.verbose, target.diff, selected, {
          id,
          state: pass.state!,
        });
        progress?.emit({ stage: 'post', label: postNotice(posted), state: 'done' });
        if (id.store && pass.state && !moved) {
          await recordPost(id, pass.state, posted, selected);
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
    if (moved) deps.write(`note: ${moved}`);
    if (!values.json && !values.comment) {
      for (const warning of warnings) deps.write(`note: ${warning}`);
    }
    return min !== undefined && result.score < min ? 1 : 0;
  } finally {
    progress?.stop();
    await pass.target.cleanup();
  }
}

/** The CLI. Returns the exit code: 0, or 1 when the score is under --min-score. Throws on anything that stopped the review. */
export async function main(argv: readonly string[], deps: Deps = realDeps()): Promise<number> {
  const cmd = argv[0];
  if (cmd === 'doctor') {
    const result = await doctorCmd(argv.slice(1), deps.configPath);
    deps.write(result.text);
    return result.ok ? 0 : 1;
  }
  if (cmd === 'models') {
    deps.write(await modelsCmd(argv.slice(1), deps.configPath, Boolean(deps.tui)));
    return 0;
  }
  if (cmd === 'config') {
    deps.write(await configCmd(argv.slice(1), deps.configPath));
    return 0;
  }
  if (cmd === 'threads') return threads(argv.slice(1), deps);
  if (cmd === 'show' || cmd === 'history' || cmd === 'findings' || cmd === 'again')
    return savedCmd(cmd, argv.slice(1), deps);
  if (cmd === 'dismiss') return fixCmd(argv.slice(1), deps, true);
  if (cmd === 'status') return statusCmd(argv.slice(1), deps);
  if (cmd === 'post') return postCmd(argv.slice(1), deps);
  if (cmd === 'fix') return fixCmd(argv.slice(1), deps);
  if (cmd === 'browse') return reviewCmd(argv.slice(1), deps, { forceRun: false, browse: true });
  if (cmd === 'review') return reviewCmd(argv.slice(1), deps, { forceRun: true });
  return reviewCmd(argv, deps, { forceRun: false });
}
