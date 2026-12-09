import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { main, parsePr, realDeps, type Deps } from './cli.js';
import type { PostResult } from './post.js';
import type { Result } from './types.js';

const STATUS = 'review';

/** Split a command string into argv tokens, respecting single/double quotes and backslash escapes. */
export function tokenize(input: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  let hasToken = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i] ?? '';
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        current += input[++i] ?? '';
      } else if (ch === quote) {
        quote = undefined;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < input.length) {
      hasToken = true;
      current += input[++i] ?? '';
    } else if (ch === '"' || ch === "'") {
      hasToken = true;
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        out.push(current);
        current = '';
        hasToken = false;
      }
    } else {
      hasToken = true;
      current += ch;
    }
  }
  if (hasToken) out.push(current);
  return out;
}

/** `/review main` means `--base main`; `threads` passes through; a PR number, URL, or `owner/repo#number` means `--pr`. */
export function argvOf(args: string): string[] {
  const words = tokenize(args);
  const first = words[0];
  if (!first || first.startsWith('-') || first === 'threads') return words;
  return [parsePr(first, true) ? '--pr' : '--base', ...words];
}

interface ToolParams {
  pr?: string;
  base?: string;
  post?: 'none' | 'summary' | 'inline';
  types?: string;
  impact?: 'signals' | 'model';
  context?: string;
  model?: string;
  thinking?: string;
  noTools?: boolean;
  verbose?: boolean;
  threads?: boolean;
}

const TOOL_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    pr: {
      type: 'string',
      description: 'Pull request number, owner/repo#number, GitHub URL, or "current" for the current branch PR.',
    },
    base: {
      type: 'string',
      description: 'Git base ref to compare the working tree against (default: origin/HEAD). Cannot be used with pr.',
    },
    post: {
      type: 'string',
      enum: ['none', 'summary', 'inline'],
      description:
        'Post the review to the PR: "none" (default), "summary" (upsert one sticky comment), or "inline" (inline hunk review threads + summary).',
    },
    types: {
      type: 'string',
      description: 'Finding types: "logic" (default), "all", or comma-separated list of logic, syntax, style.',
    },
    impact: {
      type: 'string',
      enum: ['signals', 'model'],
      description: 'Also score impact 1 to 5 ("signals" is deterministic code; "model" adds one rubric session).',
    },
    context: {
      type: 'string',
      description: 'What this change is meant to do (defaults to PR title and body when reviewing a PR).',
    },
    model: { type: 'string', description: 'Model id passed to pi review sessions.' },
    thinking: { type: 'string', description: 'Thinking level for review sessions (default: medium).' },
    noTools: { type: 'boolean', description: 'Review from the diff alone without read/grep/find tools.' },
    verbose: { type: 'boolean', description: 'Include full second-look confirmations and syntax/style note details.' },
    threads: {
      type: 'boolean',
      description: 'Score CodeRabbit open review threads on the PR with no model instead of running a review.',
    },
  },
} as unknown as Parameters<ExtensionAPI['registerTool']>[0]['parameters'];

/** Build CLI argv from typed `secondlook` tool parameters. */
export function toolArgv(params: ToolParams): string[] {
  const argv: string[] = [];
  if (params.threads) {
    argv.push('threads');
    if (params.pr) argv.push('--pr', params.pr);
    if (params.post && params.post !== 'none') argv.push(`--post=${params.post}`);
    if (params.verbose) argv.push('--verbose');
    return argv;
  }
  if (params.pr) argv.push('--pr', params.pr);
  if (params.base) argv.push('--base', params.base);
  if (params.post && params.post !== 'none') argv.push(`--post=${params.post}`);
  if (params.types) argv.push('--types', params.types);
  if (params.impact) argv.push('--impact', params.impact);
  if (params.context) argv.push(`--context=${params.context}`);
  if (params.model) argv.push('--model', params.model);
  if (params.thinking) argv.push('--thinking', params.thinking);
  if (params.noTools) argv.push('--no-tools');
  if (params.verbose) argv.push('--verbose');
  return argv;
}

/** Build Pi-safe deps: never leak raw stderr spinner escapes, ANSI colors, or alt-screen TUI into Pi's TUI or transcript. */
function piSafeDeps(
  base: Deps,
  write: (text: string) => void,
  onProgress?: (label: string, stage: string, state: 'start' | 'done' | 'fail') => void,
  onResult?: (result: Result, posted?: PostResult) => void,
): Deps {
  const { progress: _dropSpinner, tui: _dropTui, ...clean } = base;
  return {
    ...clean,
    write,
    tty: { color: false, width: 100 },
    ...(onProgress
      ? {
          progress: {
            emit: (event) => onProgress(event.label, event.stage, event.state),
            stop: () => {},
          },
        }
      : {}),
    ...(onResult ? { onResult } : {}),
  };
}

/** The /review command and `secondlook` tool. Both run the same code as the CLI, in the session's directory. */
export function register(pi: ExtensionAPI, depsFor: (cwd: string) => Deps = realDeps): void {
  pi.registerCommand('review', {
    description:
      'Review this branch or a pull request and score it 1 to 5: /review [base | pr] [--post [inline]] [--model id]',
    handler: async (args, ctx) => {
      const out: string[] = [];
      if (ctx.hasUI) ctx.ui.setStatus(STATUS, 'secondlook: starting…');
      try {
        // Asked for mid-turn, the review is of the work once that turn is done, not of files still being edited.
        await ctx.waitForIdle();
        const deps = piSafeDeps(
          depsFor(ctx.cwd),
          (text) => out.push(text),
          ctx.hasUI
            ? (label, _stage, state) => {
                if (state === 'start') ctx.ui.setStatus(STATUS, `secondlook: ${label}…`);
              }
            : undefined,
        );
        await main(argvOf(args), deps);
      } catch (error) {
        // Without a UI there is nowhere to show a notice, so let pi report the failure itself.
        if (!ctx.hasUI) throw error;
        ctx.ui.notify(`Review failed: ${error instanceof Error ? error.message : String(error)}`, 'error');
        return;
      } finally {
        if (ctx.hasUI) ctx.ui.setStatus(STATUS, undefined);
      }
      // In the transcript and in the model's context, so "fix these" works as the next prompt.
      // triggerTurn is spelled out: left unset, a review that ends while the agent is busy is steered into that run.
      pi.sendMessage({ customType: 'review', content: out.join('\n'), display: true }, { triggerTurn: false });
    },
  });

  pi.registerTool({
    name: 'secondlook',
    label: 'secondlook',
    description:
      'Review the current branch or a GitHub pull request with secondlook, score it 1 to 5 with verified blockers, and optionally post a sticky summary comment or inline PR review comments.',
    promptSnippet:
      'Review a local branch or GitHub PR (1 to 5 score) and optionally post sticky summary or inline PR review comments',
    promptGuidelines: [
      'Pass pr (number, owner/repo#number, URL, or "current") to review a GitHub PR without touching the working tree.',
      'Use post: "summary" to upsert a sticky PR comment or post: "inline" to post line-by-line review threads; only post when the user asked to post to the PR.',
    ],
    parameters: TOOL_PARAMETERS,
    async execute(_toolCallId, rawParams, _signal, onUpdate, ctx) {
      const params = (rawParams ?? {}) as ToolParams;
      const out: string[] = [];
      let captured: { result: Result; posted?: PostResult } | undefined;
      const deps = piSafeDeps(
        depsFor(ctx.cwd),
        (text) => out.push(text),
        (label, stage, state) => {
          if (state === 'start') {
            onUpdate?.({ content: [{ type: 'text', text: `${label}…` }], details: { stage, state } });
          }
        },
        (result, posted) => {
          captured = { result, ...(posted ? { posted } : {}) };
        },
      );
      await main(toolArgv(params), deps);
      return {
        content: [{ type: 'text', text: out.join('\n') }],
        details: captured ?? {},
      };
    },
  });
}

export default function reviewExtension(pi: ExtensionAPI): void {
  register(pi);
}
