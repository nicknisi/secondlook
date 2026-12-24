import { parse } from '@babel/parser';
import type { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent';
import { main, parsePr, realDeps, type Deps, type ReviewSelection } from './cli.js';
import { deltaLine, findingDetail, findingFingerprint, reviewerLines, ruleLine, scopeLine } from './format.js';
import { highFive } from './high-five.js';
import type { PostResult } from './post.js';
import { counts } from './score.js';
import { formatElapsed } from './spinner.js';
import { orderedFindings } from './state.js';
import type { Impact, ProgressEvent, Result } from './types.js';

const STATUS = 'review';
const WIDGET = 'secondlook';
const TICK_MS = 65;
const QUIP_HOLD_TICKS = 50;
const RAIL_MAX = 22;
const COMPACT_FINDINGS = 5;
const PLAIN_PREVIEW_LINES = 12;

// Strip ANSI CSI/OSC sequences and control chars so untrusted model or diff text can never corrupt Pi's TUI.
const ANSI_RE = /\u001b(?:\[[0-9;?]*[A-Za-z]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g;

const STAGE_QUIPS: Record<string, readonly string[]> = {
  starting: ['Warming up the side-eye', 'Squinting at the diff'],
  pr: ['Checking out the receipts', 'Pulling down the PR'],
  review: ['Side-eyeing the diff', 'Hunting for quiet bugs', 'Reading between the lines', 'Checking the edge cases'],
  verify: [
    'Taking a second look',
    'Fact-checking the blockers',
    'Making sure we are not crying wolf',
    'Double-checking the receipts',
  ],
  impact: ['Weighing the blast radius', 'Sizing up what is at stake'],
  post: ['Pinning notes to the PR', 'Delivering the verdict'],
  threads: ['Tallying CodeRabbit threads', 'Reading the comment trail'],
};

const DEFAULT_QUIP = 'Taking a closer look';

type CompletionOption = { label: string; insert: string; description: string };

const SUBCOMMAND_COMPLETIONS: readonly CompletionOption[] = [
  { label: 'doctor', insert: 'doctor', description: 'Check local backend setup and model assignments' },
  { label: 'models', insert: 'models', description: 'Show the effective reviewer lineup' },
  { label: 'show', insert: 'show', description: 'Show the saved review' },
  { label: 'findings', insert: 'findings', description: 'List saved findings' },
  { label: 'fix', insert: 'fix ', description: 'Ask this agent to fix selected findings: 1, 1,3, P1 or all' },
  { label: 'dismiss', insert: 'dismiss ', description: 'Dismiss a finding by number or ID' },
  { label: 'again', insert: 'again', description: 'Run the review again' },
  { label: 'history', insert: 'history', description: 'List past reviews' },
  { label: 'status', insert: 'status', description: 'Show saved review state without running a model' },
  { label: 'post', insert: 'post ', description: 'Post the last saved review to GitHub' },
  { label: 'threads', insert: 'threads', description: 'Score open CodeRabbit review threads (no model)' },
  { label: 'review', insert: 'review', description: 'Force a review run' },
];

const FLAG_COMPLETIONS: readonly CompletionOption[] = [
  { label: '--pr', insert: '--pr ', description: 'Pull request number, owner/repo#n, URL, or current' },
  { label: '--base', insert: '--base ', description: 'Override the automatic local base' },
  { label: '--post', insert: '--post ', description: 'Post to PR: summary or inline' },
  { label: '--inline', insert: '--inline', description: 'Shorthand for --post inline' },
  { label: '--impact', insert: '--impact ', description: 'Score impact 1-5: signals or model' },
  { label: '--types', insert: '--types ', description: 'Finding types: logic, syntax, style, or all' },
  { label: '--quick', insert: '--quick', description: 'Use one logic reviewer instead of three' },
  { label: '--sweep', insert: '--sweep', description: 'Run one thorough review without editing files' },
  { label: '--fresh', insert: '--fresh', description: 'Skip cached files and re-review everything' },
  { label: '--verbose', insert: '--verbose', description: 'Include full second-look confirmations and notes' },
  { label: '--model', insert: '--model ', description: 'Model id for review sessions' },
  { label: '--thinking', insert: '--thinking ', description: 'Thinking level for review sessions' },
  {
    label: '--backend',
    insert: '--backend ',
    description: 'Model backend: auto, pi, claude, codex, anthropic, openai',
  },
  { label: '--no-tools', insert: '--no-tools', description: 'Review from diff alone without read/grep/find' },
  { label: '--no-preferences', insert: '--no-preferences', description: 'Skip personal preference notes' },
  { label: '--context', insert: '--context ', description: 'Describe what this change is meant to do' },
];

const FLAG_VALUE_COMPLETIONS: Record<string, readonly CompletionOption[]> = {
  '--post': [
    { label: 'summary', insert: 'summary', description: 'Upsert one sticky summary comment' },
    { label: 'inline', insert: 'inline', description: 'Post inline review threads + summary' },
  ],
  '--impact': [
    { label: 'signals', insert: 'signals', description: 'Deterministic diff signals (no extra session)' },
    { label: 'model', insert: 'model', description: 'Signals plus one rubric model session' },
  ],
  '--types': [
    { label: 'logic', insert: 'logic', description: 'Bugs and logic issues only (default)' },
    { label: 'all', insert: 'all', description: 'Logic, syntax, and style findings' },
    { label: 'syntax', insert: 'syntax', description: 'Syntax and API misuse notes' },
    { label: 'style', insert: 'style', description: 'Style and consistency notes' },
  ],
  '--thinking': [
    { label: 'off', insert: 'off', description: 'Disable reasoning' },
    { label: 'minimal', insert: 'minimal', description: 'Minimal reasoning' },
    { label: 'low', insert: 'low', description: 'Low reasoning' },
    { label: 'medium', insert: 'medium', description: 'Medium reasoning (default)' },
    { label: 'high', insert: 'high', description: 'High reasoning' },
    { label: 'xhigh', insert: 'xhigh', description: 'Extra-high reasoning' },
    { label: 'max', insert: 'max', description: 'Maximum reasoning' },
  ],
  '--backend': [
    { label: 'auto', insert: 'auto', description: 'Auto-detect CLI or API key (default)' },
    { label: 'pi', insert: 'pi', description: 'Isolated pi -p sessions' },
    { label: 'claude', insert: 'claude', description: 'Isolated Claude Code CLI sessions' },
    { label: 'codex', insert: 'codex', description: 'Isolated Codex CLI sessions' },
    { label: 'anthropic', insert: 'anthropic', description: 'Direct Anthropic Messages API' },
    { label: 'openai', insert: 'openai', description: 'Direct OpenAI-compatible API' },
  ],
};

interface ActiveStage {
  stage: string;
  label: string;
  startedAt: number;
}

interface CompletedStage {
  stage: string;
  label: string;
  state: 'done' | 'fail';
  ms: number;
}

interface ProgressSnapshot {
  startedAt: number;
  initialLabel: string;
  active: ActiveStage[];
  completed: CompletedStage[];
}

interface ReviewDetails {
  result?: Result;
  posted?: PostResult;
  progress?: ProgressSnapshot;
}

interface WidgetComponent {
  render(width: number): string[];
  invalidate(): void;
  dispose?(): void;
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
  quick?: boolean;
  sweep?: boolean;
  fresh?: boolean;
  noTools?: boolean;
  noPreferences?: boolean;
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
      description: 'Git base ref for local changes (default: current PR base or Git default). Cannot be used with pr.',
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
    quick: {
      type: 'boolean',
      description: 'Use one general logic reviewer instead of three. Still verifies blockers.',
    },
    sweep: { type: 'boolean', description: 'Run one thorough review without edits. Incompatible with quick.' },
    fresh: { type: 'boolean', description: 'Ignore cached unchanged files and re-review everything.' },
    noTools: { type: 'boolean', description: 'Review from the diff alone without read/grep/find tools.' },
    noPreferences: { type: 'boolean', description: 'Skip personal preference notes, keeping repository rules.' },
    verbose: { type: 'boolean', description: 'Include full second-look confirmations and syntax/style note details.' },
    threads: {
      type: 'boolean',
      description: 'Score CodeRabbit open review threads on the PR with no model instead of running a review.',
    },
  },
} as unknown as Parameters<ExtensionAPI['registerTool']>[0]['parameters'];

function sanitize(text: string): string {
  return text
    .replace(ANSI_RE, '')
    .replace(/\t/g, '  ')
    .replace(/\p{Cc}/gu, '');
}

function oneLine(text: string): string {
  return sanitize(text.replace(ANSI_RE, '').replace(/[\r\n]+/g, ' ')).trim();
}

function charWidth(cp: number): number {
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f)
  ) {
    return 0;
  }
  if (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0x303e) ||
      (cp >= 0x3040 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd))
  ) {
    return 2;
  }
  return 1;
}

function visWidth(styled: string): number {
  let width = 0;
  for (const ch of styled.replace(ANSI_RE, '')) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) width += charWidth(cp);
  }
  return width;
}

/** Truncate an ANSI-styled string to at most `maxWidth` terminal columns without breaking escape codes. */
function fitLine(styled: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  if (visWidth(styled) <= maxWidth) return styled;
  const target = Math.max(0, maxWidth - 1);
  let out = '';
  let vis = 0;
  let i = 0;
  let hasAnsi = false;
  while (i < styled.length) {
    if (styled[i] === '\u001b') {
      ANSI_RE.lastIndex = i;
      const match = ANSI_RE.exec(styled);
      if (match && match.index === i) {
        out += match[0];
        hasAnsi = true;
        i += match[0].length;
        continue;
      }
    }
    const cp = styled.codePointAt(i);
    if (cp === undefined) break;
    const ch = String.fromCodePoint(cp);
    const w = charWidth(cp);
    if (vis + w > target) break;
    out += ch;
    vis += w;
    i += ch.length;
  }
  return `${out}…${hasAnsi ? '\u001b[22;39m' : ''}`;
}

function wrapPlain(text: string, width: number): string[] {
  const limit = Math.max(12, width);
  const clean = oneLine(text);
  const lines: string[] = [];
  let line = '';
  let used = 0;
  for (const [token] of clean.matchAll(/\s*\S+/g)) {
    let part = token;
    if (line && used + visWidth(part) > limit) {
      lines.push(line);
      line = '';
      used = 0;
      part = part.trimStart();
    }
    for (const ch of part) {
      const size = charWidth(ch.codePointAt(0) ?? 32);
      if (used + size > limit) {
        lines.push(line);
        line = '';
        used = 0;
      }
      line += ch;
      used += size;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function cachedComponent(renderLines: (width: number) => string[]): WidgetComponent {
  let cachedWidth: number | undefined;
  let cached: string[] | undefined;
  return {
    render(width: number): string[] {
      if (cached && cachedWidth === width) return cached;
      cachedWidth = width;
      cached = renderLines(width);
      return cached;
    },
    invalidate(): void {
      cachedWidth = undefined;
      cached = undefined;
    },
  };
}

function boxMessageLines(lines: readonly string[], outputPad: number, width: number, theme: Theme): string[] {
  const pad = Math.max(0, Math.min(outputPad, Math.floor(Math.max(0, width - 1) / 2)));
  const prefix = ' '.repeat(pad);
  const inner = Math.max(1, width - pad * 2);
  const bg = (row: string): string => {
    const fill = ' '.repeat(Math.max(0, width - visWidth(row)));
    return theme.bg('customMessageBg', `${row}${fill}`);
  };
  const blank = bg('');
  return [blank, ...lines.map((line) => bg(`${prefix}${fitLine(line, inner)}`)), blank];
}

/** Normalize dynamic stage keys like `verify-2` to their base stage name. */
function normalizeStage(stage: string): string {
  return stage.startsWith('verify') ? 'verify' : stage;
}

/** Return a brand-appropriate dry quip for a review stage, rotating slowly as `tick` advances. */
export function whimsicalStage(stage: string, tick = 0): string {
  const quips = STAGE_QUIPS[normalizeStage(stage)];
  if (!quips || quips.length === 0) return DEFAULT_QUIP;
  const index = Math.floor(Math.max(0, tick) / QUIP_HOLD_TICKS) % quips.length;
  return quips[index] ?? quips[0] ?? DEFAULT_QUIP;
}

function eyeGlyph(tick: number): { eye: string; blinking: boolean; unitPos: number } {
  const unitPos = (1 - Math.cos(tick * 0.14)) / 2;
  const blinking = tick % 48 >= 46;
  const eye = blinking ? '-' : unitPos < 0.35 ? '◐' : unitPos > 0.65 ? '◑' : '◔';
  return { eye, blinking, unitPos };
}

function styledEyes(tick: number, theme: Theme): string {
  const { eye, blinking } = eyeGlyph(tick);
  const pupil = theme.bold(theme.fg(blinking ? 'dim' : 'text', eye));
  return `${theme.fg('accent', '(')}${pupil}${theme.fg('accent', '_')}${pupil}${theme.fg('accent', ')')}`;
}

function cometRail(unitPos: number, len: number, theme: Theme): string {
  const center = unitPos * (len - 1);
  let out = '';
  for (let i = 0; i < len; i++) {
    const d = Math.abs(i - center);
    if (d < 1.2) out += theme.bold(theme.fg('accent', '━'));
    else if (d < 2.6) out += theme.fg('accent', d < 2.0 ? '━' : '╸');
    else out += theme.fg('borderMuted', '─');
  }
  return out;
}

function scoreMeta(score: Result['score']): { color: 'success' | 'accent' | 'warning' | 'error'; vibe: string } {
  if (score === 5) return { color: 'success', vibe: 'ship it' };
  if (score === 4) return { color: 'accent', vibe: 'nearly there' };
  if (score === 3) return { color: 'warning', vibe: 'hold up' };
  if (score === 2) return { color: 'error', vibe: 'needs fixes' };
  return { color: 'error', vibe: 'hard stop' };
}

function resultMascot(result: Result, theme: Theme): string {
  if (result.score === 5 && result.findings.length === 0) {
    return theme.bold(theme.fg('success', '(⌐■_■)'));
  }
  const hasP0 = result.findings.some((f) => counts(f) && f.priority === 'P0');
  if (hasP0) return theme.bold(theme.fg('error', '(ಠ_ಠ)'));
  const hasP1 = result.findings.some((f) => counts(f) && f.priority === 'P1');
  if (hasP1) return theme.bold(theme.fg('warning', '(ಠ_ಠ)'));
  return theme.bold(theme.fg('accent', '(◑_◑)'));
}

function shortSha(head: string): string {
  return head.replace(/^([0-9a-f]{12})[0-9a-f]{28}(?![0-9a-f])/i, '$1');
}

function formatPostSummary(posted: PostResult): string {
  const url = oneLine(posted.url);
  if (posted.mode === 'summary') {
    return `${posted.updated ? 'updated' : 'posted'} PR summary: ${url}`;
  }
  const parts = [`${posted.posted} inline`];
  if (posted.skipped > 0) parts.push(`${posted.skipped} already open`);
  if (posted.fallback > 0) parts.push(`${posted.fallback} in summary`);
  return `posted review (${parts.join(', ')}): ${url}`;
}

function renderImpactDetail(impact: Impact, width: number, theme: Theme): string[] {
  const color = impact.band === 'low' ? 'success' : impact.band === 'medium' ? 'warning' : 'error';
  const lines = [
    fitLine(
      `${theme.fg('muted', 'Impact')}  ${theme.bold(theme.fg(color, `${impact.level}/5 ${impact.band}`))}${
        impact.error ? theme.fg('dim', ` (signals only: ${oneLine(impact.error)})`) : ''
      }`,
      width,
    ),
  ];
  if (impact.rubric && impact.rubric.length > 0) {
    for (const entry of impact.rubric) {
      const vc = entry.verdict === 1 ? 'success' : entry.verdict === 2 ? 'warning' : 'error';
      const cat = oneLine(entry.category).padEnd(12);
      const label = oneLine(entry.label).padEnd(6);
      const why = oneLine(entry.why);
      lines.push(
        fitLine(`  ${theme.fg('dim', cat)} ${theme.bold(theme.fg(vc, label))} ${theme.fg('muted', why)}`, width),
      );
    }
  } else {
    for (const reason of impact.reasons) {
      lines.push(fitLine(`  ${theme.fg('dim', `${oneLine(reason.signal)}: ${oneLine(reason.detail)}`)}`, width));
    }
  }
  return lines;
}

function renderReviewLines(
  result: Result,
  posted: PostResult | undefined,
  expanded: boolean,
  width: number,
  theme: Theme,
  expandHint: string,
): string[] {
  const lines: string[] = [];
  const meta = scoreMeta(result.score);
  const ordered = orderedFindings(result.findings);
  const blocking = ordered.filter((f) => counts(f) && f.priority !== 'P2').length;
  const noteCount = ordered.filter((f) => !counts(f)).length;
  const headlineParts: string[] = [];
  if (blocking === 0) headlineParts.push('nothing blocking');
  else headlineParts.push(`${blocking} blocking ${blocking === 1 ? 'finding' : 'findings'}`);
  if (noteCount > 0) headlineParts.push(`${noteCount} ${noteCount === 1 ? 'note' : 'notes'}`);
  if (result.origin) headlineParts.push(oneLine(result.origin));

  lines.push(
    fitLine(
      `${resultMascot(result, theme)}  ${theme.bold(theme.fg(meta.color, `${result.score}/5 ${meta.vibe}`))}  ${theme.fg('text', headlineParts.join(' · '))}`,
      width,
    ),
  );

  const metaBits: string[] = [];
  if (result.head) metaBits.push(theme.fg('dim', oneLine(shortSha(result.head))));
  const { files, reviewed, cached } = result.coverage;
  const covText =
    files === 0
      ? '0 files'
      : `${reviewed + cached}/${files} ${files === 1 ? 'file' : 'files'}${cached > 0 ? ` (${cached} cached)` : ''}`;
  metaBits.push(theme.fg('muted', covText));
  if (result.impact) {
    const ic = result.impact.band === 'low' ? 'success' : result.impact.band === 'medium' ? 'warning' : 'error';
    metaBits.push(theme.fg(ic, `impact ${result.impact.level}/5 ${result.impact.band}`));
  }
  if (result.usage.runs > 0 || result.usage.ms > 0) {
    const runs = `${result.usage.runs} ${result.usage.runs === 1 ? 'session' : 'sessions'}`;
    metaBits.push(theme.fg('dim', `${runs} · ${formatElapsed(result.usage.ms)}`));
  }
  lines.push(fitLine(metaBits.join(theme.fg('dim', ' · ')), width));
  if (result.scope) {
    lines.push(fitLine(theme.fg('dim', scopeLine(result)), width));
    if (result.scope.untracked)
      lines.push(
        fitLine(theme.fg('warning', `${result.scope.untracked} untracked paths skipped (git add to include)`), width),
      );
  }
  const delta = deltaLine(result);
  if (delta) lines.push(fitLine(theme.fg('muted', oneLine(delta)), width));

  if (posted) {
    lines.push(fitLine(`${theme.fg('success', '✓')} ${theme.fg('muted', formatPostSummary(posted))}`, width));
  }

  const visible = expanded ? ordered : ordered.slice(0, COMPACT_FINDINGS);
  for (const finding of visible) {
    const isLogic = counts(finding);
    const badge = !isLogic
      ? theme.fg('dim', (finding.type ?? 'note').padEnd(6))
      : finding.priority === 'P0'
        ? theme.bold(theme.fg('error', 'P0'))
        : finding.priority === 'P1'
          ? theme.bold(theme.fg('warning', 'P1'))
          : theme.fg('accent', 'P2');
    const loc = theme.fg('muted', `${oneLine(finding.path)}:${finding.line}`);
    const title = expanded
      ? theme.bold(theme.fg('text', oneLine(finding.title)))
      : theme.fg('text', oneLine(finding.title));
    const tag =
      isLogic && finding.priority !== 'P2' && finding.check
        ? ` ${theme.fg('success', '[verified]')}`
        : finding.was
          ? ` ${theme.fg('dim', `(was ${finding.was})`)}`
          : '';
    const id = theme.fg('dim', findingFingerprint(finding).slice(0, 8));
    lines.push(fitLine(`  ${id}  ${badge}  ${loc}  ${title}${tag}`, width));
    if (expanded) {
      const bodyW = width - 6;
      const detail = findingDetail(finding);
      for (const row of wrapPlain(detail, bodyW)) {
        lines.push(fitLine(`      ${theme.fg('muted', row)}`, width));
      }
      if (finding.check) {
        for (const row of wrapPlain(`second look: ${finding.check}`, bodyW)) {
          lines.push(fitLine(`      ${theme.fg('dim', row)}`, width));
        }
      }
    }
  }

  if (expanded) {
    if (result.impact) {
      lines.push('');
      lines.push(...renderImpactDetail(result.impact, width, theme));
    }
    for (const session of reviewerLines(result))
      for (const row of wrapPlain(session, width)) lines.push(fitLine(theme.fg('dim', row), width));
    if (result.scope || result.sources.length) {
      for (const row of wrapPlain(ruleLine(result), width)) lines.push(fitLine(theme.fg('dim', row), width));
    }
    if (result.coverage.failed.length > 0) {
      const failed = result.coverage.failed.map((f) => `${oneLine(f.lens)}: ${oneLine(f.error)}`).join('; ');
      lines.push(fitLine(theme.fg('warning', `incomplete: ${failed}`), width));
    }
  } else {
    const hiddenCount = ordered.length - visible.length;
    const hasMoreDetail =
      hiddenCount > 0 ||
      Boolean(result.sessions?.length) ||
      ordered.length > 0 ||
      Boolean(result.impact) ||
      result.sources.length > 0 ||
      result.coverage.failed.length > 0;
    if (hasMoreDetail) {
      const parts: string[] = [];
      if (hiddenCount > 0) parts.push(`+${hiddenCount} more`);
      if (expandHint) parts.push(expandHint);
      if (parts.length > 0) lines.push(fitLine(`  ${theme.fg('dim', parts.join(' · '))}`, width));
    }
  }

  return lines;
}

function renderPlainLines(
  text: string,
  expanded: boolean,
  width: number,
  theme: Theme,
  expandHint: string,
  isError = false,
): string[] {
  const mascot = isError ? theme.bold(theme.fg('error', '(×_×)')) : theme.bold(theme.fg('accent', '(◑_◑)'));
  const rawLines = text
    .split('\n')
    .map((line) => sanitize(line))
    .filter((line, idx, all) => line.length > 0 || (idx > 0 && idx < all.length - 1));
  if (rawLines.length <= 1) {
    const single = rawLines[0] ?? (isError ? 'Review failed' : 'Done');
    const color = isError ? 'error' : 'text';
    return [fitLine(`${mascot} ${theme.bold(theme.fg('toolTitle', 'secondlook'))}  ${theme.fg(color, single)}`, width)];
  }
  const lines = [fitLine(`${mascot} ${theme.bold(theme.fg('toolTitle', 'secondlook'))}`, width)];
  const shown = expanded ? rawLines : rawLines.slice(0, PLAIN_PREVIEW_LINES);
  const bodyColor = isError ? 'error' : 'toolOutput';
  for (const row of shown) lines.push(fitLine(`  ${theme.fg(bodyColor, row)}`, width));
  const hidden = rawLines.length - shown.length;
  if (hidden > 0) {
    const hint = expandHint ? ` · ${expandHint}` : '';
    lines.push(fitLine(`  ${theme.fg('dim', `+${hidden} more lines${hint}`)}`, width));
  }
  return lines;
}

function renderProgressLines(
  snapshot: ProgressSnapshot,
  tick: number,
  width: number,
  theme: Theme,
  showRail: boolean,
): string[] {
  const lines: string[] = [];
  const elapsed = formatElapsed(Date.now() - snapshot.startedAt);
  const { eye, unitPos } = eyeGlyph(tick);

  if (showRail) {
    const eyes = styledEyes(tick, theme);
    const wordmark = width >= 52 ? ` ${theme.bold(theme.fg('toolTitle', 'secondlook'))}` : '';
    const reserved = 2 + 5 + (wordmark ? 11 : 0) + 1 + 2 + elapsed.length + 1;
    const railLen = Math.max(8, Math.min(RAIL_MAX, width - reserved));
    const rail = cometRail(unitPos, railLen, theme);
    lines.push(fitLine(`  ${eyes}${wordmark} ${rail}  ${theme.fg('dim', elapsed)}`, width));
  }

  for (const done of snapshot.completed.slice(-3)) {
    const icon = done.state === 'done' ? theme.fg('success', '✓') : theme.fg('error', '✗');
    const color = done.state === 'done' ? 'muted' : 'error';
    lines.push(
      fitLine(`  ${icon} ${theme.fg(color, oneLine(done.label))}  ${theme.fg('dim', formatElapsed(done.ms))}`, width),
    );
  }

  const activeGlyph = theme.fg('accent', eye === '-' ? '◔' : eye);
  if (snapshot.active.length === 0) {
    const finishing = snapshot.completed.length > 0;
    const quip = finishing ? 'Wrapping up the verdict' : whimsicalStage('starting', tick);
    const detail = finishing ? 'finalizing' : oneLine(snapshot.initialLabel);
    lines.push(fitLine(`  ${activeGlyph} ${theme.fg('text', quip)} ${theme.fg('dim', `(${detail})`)}`, width));
  } else {
    for (const item of snapshot.active) {
      const quip = whimsicalStage(item.stage, tick);
      lines.push(
        fitLine(`  ${activeGlyph} ${theme.fg('text', quip)} ${theme.fg('dim', `(${oneLine(item.label)})`)}`, width),
      );
    }
  }
  return lines;
}

function summarizeCallArgs(args: ToolParams): string {
  const parts: string[] = [];
  if (args.threads) parts.push('threads');
  const pr = args.pr !== undefined ? oneLine(String(args.pr)) : '';
  const base = args.base !== undefined ? oneLine(String(args.base)) : '';
  if (pr) parts.push(/^\d+$/.test(pr) ? `PR #${pr}` : `PR ${pr}`);
  else if (base) parts.push(`base ${base}`);
  else if (!args.threads) parts.push('branch');
  if (args.post && args.post !== 'none') parts.push(`--post=${oneLine(String(args.post))}`);
  if (args.impact) parts.push(`--impact=${oneLine(String(args.impact))}`);
  if (args.types) parts.push(`--types=${oneLine(String(args.types))}`);
  if (args.quick && !args.threads) parts.push('--quick');
  if (args.sweep && !args.threads) parts.push('--sweep');
  if (args.fresh) parts.push('--fresh');
  if (args.noTools) parts.push('--no-tools');
  if (args.noPreferences) parts.push('--no-preferences');
  if (args.verbose) parts.push('--verbose');
  if (args.model) parts.push(`--model=${oneLine(String(args.model))}`);
  if (args.thinking) parts.push(`--thinking=${oneLine(String(args.thinking))}`);
  return parts.join(' ');
}

function extractMessageText(content: string | readonly { type: string; text?: string }[]): string {
  if (typeof content === 'string') return content;
  return content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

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

/** Bare refs are review targets; follow-up actions default to the last review. */
export function argvOf(args: string): string[] {
  const words = tokenize(args);
  const first = words[0];
  if (first === 'fix' || first === 'dismiss') {
    if (first === 'fix' && words.some((arg) => /^--(?:editor|copy|print|backend|model|thinking)(?:=|$)/.test(arg))) {
      throw new Error('/review fix uses this agent. Use the secondlook CLI for output or model overrides.');
    }
    if (!words.some((arg) => /^--(?:base|pr|last)(?:=|$)/.test(arg))) words.push('--last');
    return words;
  }
  if (!first || first.startsWith('-') || SUBCOMMAND_COMPLETIONS.some((opt) => opt.label === first)) return words;
  return [parsePr(first, true) ? '--pr' : '--base', ...words];
}

/** Context-aware argument completions for `/review`, preserving earlier tokens in `value`. */
export function completeReviewArgs(
  argumentPrefix: string,
): { value: string; label: string; description?: string }[] | null {
  const match = /^(.*?)(\S*)$/.exec(argumentPrefix);
  const before = match?.[1] ?? '';
  const current = match?.[2] ?? '';

  // Support `--flag=val` inline value completions.
  const eq = /^(--(?:post|impact|types|thinking|backend)=)(.*)$/.exec(current);
  if (eq) {
    const flagPrefix = eq[1] ?? '';
    const valuePrefix = (eq[2] ?? '').toLowerCase();
    const flagName = flagPrefix.slice(0, -1);
    const options = FLAG_VALUE_COMPLETIONS[flagName] ?? [];
    const items = options
      .filter((opt) => opt.label.toLowerCase().startsWith(valuePrefix))
      .map((opt) => ({
        value: `${before}${flagPrefix}${opt.label}`,
        label: `${flagPrefix}${opt.label}`,
        description: opt.description,
      }));
    return items.length > 0 ? items : null;
  }

  const prior = tokenize(before);
  const prev = prior.at(-1);
  let candidates: readonly CompletionOption[];

  if (prev && prev in FLAG_VALUE_COMPLETIONS) {
    candidates = FLAG_VALUE_COMPLETIONS[prev] ?? [];
  } else if (prior.length === 1 && prior[0] === 'post' && !current.startsWith('-')) {
    candidates = FLAG_VALUE_COMPLETIONS['--post'] ?? [];
  } else if (prior.length === 0) {
    candidates = [...SUBCOMMAND_COMPLETIONS, ...FLAG_COMPLETIONS];
  } else {
    const used = new Set(prior.map((tok) => tok.split('=')[0]));
    const selection = prior[0] === 'fix' || prior[0] === 'dismiss';
    candidates = FLAG_COMPLETIONS.filter(
      (opt) => !used.has(opt.label) && (!selection || opt.label === '--base' || opt.label === '--pr'),
    );
  }

  const lower = current.toLowerCase();
  const items = candidates
    .filter((opt) => opt.label.toLowerCase().startsWith(lower))
    .map((opt) => ({
      value: `${before}${opt.insert}`,
      label: opt.label,
      description: opt.description,
    }));
  return items.length > 0 ? items : null;
}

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
  if (params.quick) argv.push('--quick');
  if (params.sweep) argv.push('--sweep');
  if (params.fresh) argv.push('--fresh');
  if (params.noTools) argv.push('--no-tools');
  if (params.noPreferences) argv.push('--no-preferences');
  if (params.verbose) argv.push('--verbose');
  return argv;
}

/** Build Pi-safe deps: never leak raw stderr spinner escapes, ANSI colors, or alt-screen TUI into Pi's TUI or transcript. */
function piSafeDeps(
  base: Deps,
  write: (text: string) => void,
  options: {
    onProgress?: (event: ProgressEvent) => void;
    onResult?: (result: Result, posted?: PostResult) => void;
    signal?: AbortSignal;
  } = {},
): Deps {
  const { progress: _dropSpinner, tui: _dropTui, actions: _dropActions, ...clean } = base;
  return {
    ...clean,
    write,
    tty: { color: false, width: 100 },
    ...(options.onProgress
      ? {
          progress: {
            emit: options.onProgress,
            stop: () => {},
          },
        }
      : {}),
    ...(options.onResult ? { onResult: options.onResult } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  };
}

interface ActiveRun {
  ctx: ExtensionContext;
  startedAt: number;
  initialLabel: string;
  active: Map<string, ActiveStage>;
  completed: CompletedStage[];
  tick: number;
  timer?: ReturnType<typeof globalThis.setInterval> | undefined;
  requestRender?: (() => void) | undefined;
}

/** Manage the animated above-editor widget and footer status across overlapping runs and shutdown. */
function createIndicatorManager() {
  const runs: ActiveRun[] = [];

  const stopTimer = (run: ActiveRun): void => {
    if (run.timer !== undefined) {
      globalThis.clearInterval(run.timer);
      run.timer = undefined;
    }
    run.requestRender = undefined;
  };

  const snapshotOf = (run: ActiveRun): ProgressSnapshot => ({
    startedAt: run.startedAt,
    initialLabel: run.initialLabel,
    active: [...run.active.values()],
    completed: [...run.completed],
  });

  const statusLineFor = (run: ActiveRun): string => {
    const current = [...run.active.values()].at(-1);
    if (!current) {
      if (run.completed.length > 0) return '(◑_◑) secondlook: Wrapping up the verdict…';
      return `(◑_◑) secondlook: ${whimsicalStage('starting')} (${run.initialLabel})…`;
    }
    return `(◑_◑) secondlook: ${whimsicalStage(current.stage)} (${oneLine(current.label)})…`;
  };

  const mountWidget = (run: ActiveRun): void => {
    const { ctx } = run;
    if (!ctx.hasUI) return;
    ctx.ui.setStatus(STATUS, statusLineFor(run));
    if (ctx.mode !== 'tui' || typeof ctx.ui.setWidget !== 'function') return;
    stopTimer(run);
    ctx.ui.setWidget(
      WIDGET,
      (tui, theme) => {
        run.requestRender = () => tui.requestRender();
        run.timer = globalThis.setInterval(() => {
          run.tick += 1;
          tui.requestRender();
        }, TICK_MS);
        if (typeof run.timer === 'object' && run.timer !== null && 'unref' in run.timer) {
          run.timer.unref();
        }
        return {
          render: (width: number) => renderProgressLines(snapshotOf(run), run.tick, width, theme, true),
          invalidate: () => {},
          dispose: () => stopTimer(run),
        };
      },
      { placement: 'aboveEditor' },
    );
  };

  const start = (ctx: ExtensionContext, initialLabel: string) => {
    const run: ActiveRun = {
      ctx,
      startedAt: Date.now(),
      initialLabel,
      active: new Map(),
      completed: [],
      tick: 0,
    };
    runs.push(run);
    mountWidget(run);

    return {
      setInitialLabel(label: string): void {
        run.initialLabel = label;
        if (runs.at(-1) === run && ctx.hasUI) {
          ctx.ui.setStatus(STATUS, statusLineFor(run));
          run.requestRender?.();
        }
      },
      emit(event: ProgressEvent): ProgressSnapshot {
        const now = Date.now();
        if (event.state === 'start') {
          const existing = run.active.get(event.stage);
          run.active.set(event.stage, {
            stage: event.stage,
            label: event.label,
            startedAt: existing?.startedAt ?? now,
          });
        } else {
          const existing = run.active.get(event.stage);
          run.active.delete(event.stage);
          run.completed.push({
            stage: event.stage,
            label: event.label,
            state: event.state,
            ms: existing ? Math.max(0, now - existing.startedAt) : 0,
          });
        }
        if (runs.at(-1) === run && ctx.hasUI) {
          ctx.ui.setStatus(STATUS, statusLineFor(run));
          run.requestRender?.();
        }
        return snapshotOf(run);
      },
      finish(): void {
        stopTimer(run);
        const idx = runs.indexOf(run);
        if (idx === -1) return;
        const wasTop = idx === runs.length - 1;
        runs.splice(idx, 1);
        if (!wasTop) return;
        const next = runs.at(-1);
        if (next) {
          mountWidget(next);
          return;
        }
        if (ctx.hasUI) {
          if (ctx.mode === 'tui' && typeof ctx.ui.setWidget === 'function') {
            ctx.ui.setWidget(WIDGET, undefined);
          }
          ctx.ui.setStatus(STATUS, undefined);
        }
      },
    };
  };

  const clearAll = (ctx?: ExtensionContext): void => {
    if (runs.length === 0) return;
    const lastCtx = ctx ?? runs.at(-1)?.ctx;
    while (runs.length > 0) {
      const run = runs.pop();
      if (run) stopTimer(run);
    }
    if (lastCtx?.hasUI) {
      if (lastCtx.mode === 'tui' && typeof lastCtx.ui.setWidget === 'function') {
        lastCtx.ui.setWidget(WIDGET, undefined);
      }
      lastCtx.ui.setStatus(STATUS, undefined);
    }
  };

  return { start, clearAll };
}

// A line inside a string or part of a continued call is not a complete return value or arrow body.
function isExpression(path: string, source: string, start: number, end: number) {
  function visit(node: unknown): boolean {
    if (Array.isArray(node)) return node.some(visit);
    if (!node || typeof node !== 'object' || !('type' in node) || node.type === 'TemplateLiteral') return false;
    const rhs =
      node.type === 'ReturnStatement' && 'argument' in node
        ? node.argument
        : node.type === 'ArrowFunctionExpression' && 'body' in node
          ? node.body
          : undefined;
    if (rhs && typeof rhs === 'object' && 'start' in rhs && 'end' in rhs && rhs.start === start && rhs.end === end)
      return true;
    return Object.values(node).some(visit);
  }
  try {
    return visit(
      parse(source, { sourceType: 'unambiguous', plugins: path.endsWith('ts') ? ['typescript'] : [] }).program,
    );
  } catch {
    return false;
  }
}

/** The /review command and `secondlook` tool. Both run the same code as the CLI, in the session's directory. */
export function register(pi: ExtensionAPI, depsFor: (cwd: string) => Deps = realDeps): void {
  const indicator = createIndicatorManager();
  const selection: ReviewSelection = {};

  pi.on('session_shutdown', (_event, ctx) => {
    delete selection.current;
    indicator.clearAll(ctx);
  });

  pi.registerMessageRenderer<ReviewDetails>('review', (message, options, theme) => {
    const details = message.details;
    const expandHint = options.keyHint('app.tools.expand', 'to expand');
    if (details?.result) {
      const { result, posted } = details;
      return cachedComponent((width) => {
        const inner = Math.max(20, width - Math.max(0, options.outputPad) * 2);
        return boxMessageLines(
          renderReviewLines(result, posted, options.expanded, inner, theme, expandHint),
          options.outputPad,
          width,
          theme,
        );
      });
    }
    const text = extractMessageText(message.content);
    return cachedComponent((width) => {
      const inner = Math.max(20, width - Math.max(0, options.outputPad) * 2);
      return boxMessageLines(
        renderPlainLines(text, options.expanded, inner, theme, expandHint),
        options.outputPad,
        width,
        theme,
      );
    });
  });

  let active: AbortController | undefined;
  pi.on('session_shutdown', () => active?.abort());
  pi.registerCommand('high-five', {
    description: 'Review, test and fix local changes, up to five reviews: /high-five [base]',
    async handler(args, ctx) {
      if (active) return ctx.ui.notify('/high-five is already running', 'warning');
      const { signal } = (active = new AbortController());
      try {
        await ctx.waitForIdle();
        if (signal.aborted) return;
        const model = ctx.model;
        const report = await highFive(
          args.trim(),
          piSafeDeps(depsFor(ctx.cwd), () => {}, { signal }),
          {
            isExpression,
            ready: () => ctx.hasUI && ctx.isProjectTrusted() && ctx.isIdle() && !signal.aborted,
            status: (text) => ctx.ui.setStatus('high-five', text),
            confirm: (message) => ctx.ui.confirm('/high-five', message, { signal }),
            propose: async (systemPrompt, content) => {
              if (!model) throw new Error('Select a Pi model to propose fixes');
              const reply = await ctx.modelRegistry.complete(
                model,
                {
                  systemPrompt,
                  messages: [{ role: 'user', content, timestamp: Date.now() }],
                },
                { signal },
              );
              if (reply.stopReason !== 'stop') throw new Error('Incomplete fix proposal');
              return extractMessageText(reply.content);
            },
          },
        );
        if (!signal.aborted)
          pi.sendMessage({ customType: 'review', content: report, display: true }, { triggerTurn: false });
      } finally {
        active = undefined;
        if (ctx.hasUI) ctx.ui.setStatus('high-five', undefined);
      }
    },
  });

  pi.registerCommand('review', {
    description:
      'Review a branch or PR: /review [base | pr | show | findings | fix | dismiss | again | history | status | post | threads | doctor | models] [--sweep]',
    getArgumentCompletions: completeReviewArgs,
    handler: async (args, ctx) => {
      const out: string[] = [];
      let captured: { result: Result; posted?: PostResult } | undefined;
      const busy = typeof ctx.isIdle === 'function' && !ctx.isIdle();
      const progress = indicator.start(ctx, busy ? 'waiting for turn to finish' : 'starting');
      try {
        // Asked for mid-turn, the review is of the work once that turn is done, not of files still being edited.
        await ctx.waitForIdle();
        if (busy) progress.setInitialLabel('reading diff');
        const deps = piSafeDeps(depsFor(ctx.cwd), (text) => out.push(text), {
          onProgress: (event) => {
            progress.emit(event);
          },
          onResult: (result, posted) => {
            captured = { result, ...(posted ? { posted } : {}) };
          },
        });
        const argv = argvOf(args);
        deps.selection = selection;
        let fix: { prompt: string; check: () => Promise<void> } | undefined;
        if (argv[0] === 'fix') {
          deps.onFixPrompt = (prompt, check) => {
            fix = { prompt, check };
          };
        }
        const code = await main(argv, deps);
        if (argv[0] === 'fix' && code !== 0) throw new Error(out.join('\n') || `fix exited with code ${code}`);
        if (fix) {
          await ctx.waitForIdle();
          await fix.check();
          pi.sendUserMessage(fix.prompt);
          return;
        }
      } catch (error) {
        // Without a UI there is nowhere to show a notice, so let pi report the failure itself.
        if (!ctx.hasUI) throw error;
        ctx.ui.notify(`Review failed: ${oneLine(error instanceof Error ? error.message : String(error))}`, 'error');
        return;
      } finally {
        progress.finish();
      }
      // In the transcript and in the model's context, so "fix these" works as the next prompt.
      // triggerTurn is spelled out: left unset, a review that ends while the agent is busy is steered into that run.
      pi.sendMessage(
        {
          customType: 'review',
          content: out.join('\n'),
          display: true,
          ...(captured ? { details: captured } : {}),
        },
        { triggerTurn: false },
      );
    },
  });

  pi.on('session_start', () => {
    if (
      typeof pi.getActiveTools !== 'function' ||
      typeof pi.getAllTools !== 'function' ||
      typeof pi.setActiveTools !== 'function'
    )
      return;
    const active = pi.getActiveTools();
    if (active.includes('tool_search') || active.includes('secondlook')) return;
    if (pi.getAllTools().some((tool) => tool.name === 'secondlook')) {
      pi.setActiveTools([...active, 'secondlook']);
    }
  });

  pi.registerTool({
    name: 'secondlook',
    label: 'secondlook',
    exposure: 'deferred',
    description:
      'Review the current branch or a GitHub pull request with secondlook, score it 1 to 5 with verified blockers, and optionally post a sticky summary comment or inline PR review comments. Pass pr (number, owner/repo#number, URL, or "current") to review a PR without touching the working tree, sweep: true for one thorough review without a fix loop, and post ("summary" or "inline") only when the user asked to post.',
    promptSnippet:
      'Review a local branch or GitHub PR (1 to 5 score) and optionally post sticky summary or inline PR review comments',
    promptGuidelines: ['secondlook: only pass post ("summary" or "inline") when the user asked to post to the PR.'],
    parameters: TOOL_PARAMETERS,
    async execute(_toolCallId, rawParams, signal, onUpdate, ctx) {
      const params = (rawParams ?? {}) as ToolParams;
      const out: string[] = [];
      let captured: { result: Result; posted?: PostResult } | undefined;
      const progress = indicator.start(ctx, 'starting');
      try {
        const deps = piSafeDeps(depsFor(ctx.cwd), (text) => out.push(text), {
          onProgress: (event) => {
            const snapshot = progress.emit(event);
            onUpdate?.({
              content: [{ type: 'text', text: event.state === 'start' ? `${event.label}…` : event.label }],
              details: { progress: snapshot },
            });
          },
          onResult: (result, posted) => {
            captured = { result, ...(posted ? { posted } : {}) };
          },
          ...(signal ? { signal } : {}),
        });
        deps.selection = selection;
        deps.approvePost = async (message) => ctx.hasUI && ctx.ui.confirm('Post to GitHub?', message);
        await main(toolArgv(params), deps);
        return {
          content: [{ type: 'text', text: out.join('\n') }],
          details: captured ?? {},
        };
      } finally {
        progress.finish();
      }
    },
    renderCall(rawArgs, theme) {
      const args = (rawArgs ?? {}) as ToolParams;
      const summary = summarizeCallArgs(args);
      return cachedComponent((width) => [
        fitLine(
          `${theme.bold(theme.fg('accent', '(◑_◑)'))} ${theme.bold(theme.fg('toolTitle', 'secondlook'))}${
            summary ? ` ${theme.fg('muted', summary)}` : ''
          }`,
          width,
        ),
      ]);
    },
    renderResult(toolResult, { expanded, isPartial }, theme, context) {
      const details = (toolResult.details ?? {}) as ReviewDetails;
      if (isPartial) {
        if (details.progress) {
          const snapshot = details.progress;
          return cachedComponent((width) => renderProgressLines(snapshot, 0, width, theme, false));
        }
        const text = extractMessageText(toolResult.content);
        return cachedComponent((width) => [
          fitLine(`  ${theme.fg('accent', '◑')} ${theme.fg('muted', oneLine(text) || 'Taking a closer look…')}`, width),
        ]);
      }
      const expandHint = context.keyHint('app.tools.expand', 'to expand');
      if (context.isError) {
        const text = extractMessageText(toolResult.content);
        return cachedComponent((width) => renderPlainLines(text, expanded, width, theme, expandHint, true));
      }
      if (details.result) {
        const { result, posted } = details;
        return cachedComponent((width) => renderReviewLines(result, posted, expanded, width, theme, expandHint));
      }
      const text = extractMessageText(toolResult.content);
      return cachedComponent((width) => renderPlainLines(text, expanded, width, theme, expandHint));
    },
  });
}

export default function reviewExtension(pi: ExtensionAPI): void {
  register(pi);
}
