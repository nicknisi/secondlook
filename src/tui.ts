import { diffSnippet, parseDiff, type ChangedFile } from './diff.js';
import { deltaLine, findingDetail, findingFingerprint, reviewerLines, ruleLine, scopeLine } from './format.js';
import type { PostMode, PostResult } from './post.js';
import { counts } from './score.js';
import {
  findingStatus,
  formatFixPrompt,
  formatRelativeAge,
  isFindingPosted,
  orderedFindings,
  withPostResult,
  type FindingStatus,
  type ReviewState,
  type Staleness,
} from './state.js';
import { transitionTui, type TuiEffect, type TuiEvent, type TuiMode } from './tui-machine.js';
import type { Finding, Impact, ProgressEvent } from './types.js';

const ALT_ENTER = '\u001b[?1049h';
const ALT_EXIT = '\u001b[?1049l';
const HIDE_CURSOR = '\u001b[?25l';
const SHOW_CURSOR = '\u001b[?25h';
const SYNC_START = '\u001b[?2026h';
const SYNC_END = '\u001b[?2026l';
const HOME_CLEAR = '\u001b[H\u001b[2J';
const OSC_PROGRESS_INDETERMINATE = '\u001b]9;4;3;0\u0007';
const OSC_PROGRESS_CLEAR = '\u001b]9;4;0;0\u0007';

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;
const TICK_MS = 65;

type Rgb = readonly [number, number, number];
type FilterMode = 'all' | 'open' | 'handled';

const C = {
  white: [248, 250, 252] as Rgb,
  ice: [224, 242, 254] as Rgb,
  sky: [56, 189, 248] as Rgb,
  indigo: [129, 140, 248] as Rgb,
  violet: [192, 132, 252] as Rgb,
  slate: [148, 163, 184] as Rgb,
  muted: [100, 116, 139] as Rgb,
  border: [51, 65, 85] as Rgb,
  emerald: [74, 222, 128] as Rgb,
  amber: [251, 191, 36] as Rgb,
  coral: [248, 113, 113] as Rgb,
  barBg: [15, 23, 42] as Rgb,
  activeBg: [30, 41, 59] as Rgb,
  p0Bg: [69, 10, 10] as Rgb,
  p1Bg: [69, 26, 3] as Rgb,
  p2Bg: [8, 47, 73] as Rgb,
  okBg: [5, 46, 22] as Rgb,
  noteBg: [46, 16, 101] as Rgb,
  addBg: [6, 36, 22] as Rgb,
  delBg: [48, 12, 16] as Rgb,
  targetBg: [15, 36, 58] as Rgb,
} as const;

// Strip ANSI CSI/OSC sequences and control chars so untrusted model or diff text can never corrupt the TUI.
const ANSI_RE = /\u001b(?:\[[0-9;?]*[A-Za-z]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g;

const sanitize = (text: string): string =>
  text
    .replace(ANSI_RE, '')
    .replace(/\t/g, '  ')
    .replace(/\p{Cc}/gu, '');

const oneLine = (text: string): string => sanitize(text.replace(ANSI_RE, '').replace(/[\r\n]+/g, ' ')).trim();

const visibleWidth = (styled: string): number => [...styled.replace(ANSI_RE, '')].length;

/** Truncate an ANSI-styled string to at most `maxWidth` visible columns without corrupting escape sequences. */
function truncateStyled(styled: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  if (visibleWidth(styled) <= maxWidth) return styled;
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
    if (vis >= target) break;
    out += ch;
    vis += 1;
    i += ch.length;
  }
  return `${out}…${hasAnsi ? '\u001b[0m' : ''}`;
}

const clip = (text: string, max: number): string => {
  if (max <= 0) return '';
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, Math.max(0, max - 1)).join('')}…`;
};

const shortSha = (head: string): string => head.replace(/^([0-9a-f]{12})[0-9a-f]{28}(?![0-9a-f])/i, '$1');

const lerp = (a: Rgb, b: Rgb, t: number): Rgb => [
  Math.round(a[0] + (b[0] - a[0]) * t),
  Math.round(a[1] + (b[1] - a[1]) * t),
  Math.round(a[2] + (b[2] - a[2]) * t),
];

function accentAt(phase: number): Rgb {
  const p = ((phase % 1) + 1) % 1;
  if (p < 1 / 3) return lerp(C.sky, C.indigo, p * 3);
  if (p < 2 / 3) return lerp(C.indigo, C.violet, (p - 1 / 3) * 3);
  return lerp(C.violet, C.sky, (p - 2 / 3) * 3);
}

function formatElapsed(ms: number): string {
  const safe = Math.max(0, ms);
  if (safe < 60_000) return `${(safe / 1000).toFixed(1)}s`;
  const secs = Math.floor(safe / 1000);
  return `${Math.floor(secs / 60)}m ${String(secs % 60).padStart(2, '0')}s`;
}

function wrapPlain(text: string, width: number): string[] {
  const limit = Math.max(12, width);
  const words = text.split(/(?<! ) (?! )/).filter(Boolean);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let line = '';
  const pushWord = (word: string): void => {
    const chars = [...word];
    if (chars.length <= limit) {
      line = word;
      return;
    }
    for (let i = 0; i < chars.length; i += limit) {
      const chunk = chars.slice(i, i + limit).join('');
      if (i + limit < chars.length) lines.push(chunk);
      else line = chunk;
    }
  };
  for (const word of words) {
    if (!line) {
      pushWord(word);
    } else if ([...line].length + 1 + [...word].length <= limit) {
      line += ` ${word}`;
    } else {
      lines.push(line);
      line = '';
      pushWord(word);
    }
  }
  if (line) lines.push(line);
  return lines;
}

export interface TuiIO {
  write(chunk: string): void;
  size(): { cols: number; rows: number };
  color: boolean;
  truecolor: boolean;
  osc?: boolean;
  /** Subscribe to raw UTF-8 key chunks; return an unsubscribe callback. */
  onKey(handler: (key: string) => void): () => void;
  /** Subscribe to terminal resizes; return an unsubscribe callback. */
  onResize?(handler: () => void): () => void;
  /** Leave alt-screen + raw mode while an interactive subprocess (`pi`, `$EDITOR`) runs, then restore cleanly. */
  suspend?<T>(fn: () => Promise<T>): Promise<T>;
  now?: () => number;
  setInterval?: (fn: () => void, ms: number) => ReturnType<typeof globalThis.setInterval>;
  clearInterval?: (id: ReturnType<typeof globalThis.setInterval>) => void;
}

export interface DashboardPr {
  number: number;
  title: string;
  author: { login: string } | null;
  isDraft: boolean;
  updatedAt: string;
}

export interface DashboardOptions {
  repo: string;
  prs: readonly DashboardPr[];
  settings: string;
  signal?: AbortSignal;
}

/** The picker can only return a listed number or cancel. It has no access to review actions. */
export function runDashboard(options: DashboardOptions, io: TuiIO): Promise<number | undefined> {
  const { repo, prs, settings, signal } = options;
  if (signal?.aborted) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let cursor = 0;
    const fits = () => io.size().rows >= 4 && io.size().cols >= 16;
    const render = (): void => {
      const { cols, rows } = io.size();
      const style = (code: string, text: string): string => (io.color ? `\u001b[${code}m${text}\u001b[0m` : text);
      const lines = [
        style('1;36', `  (ಠ_ಠ) secondlook  ·  ${oneLine(repo)}  ·  Open PRs (${prs.length})`),
        `  ${oneLine(settings)}    ${style('2', 'sl config to change defaults')}`,
        '',
      ];
      const count = Math.max(1, Math.floor((rows - lines.length - 2) / 2));
      const start = Math.max(0, cursor - count + 1);
      const now = io.now?.() ?? Date.now();
      if (!prs.length) lines.push('  No open pull requests.');
      for (const [index, pr] of prs.slice(start, start + count).entries()) {
        const active = cursor === start + index;
        const title = `${active ? '›' : ' '} #${pr.number}  ${oneLine(pr.title)}`;
        const age = formatRelativeAge(pr.updatedAt, now);
        const meta = `    ${pr.isDraft ? 'Draft' : 'Ready'}  ·  @${oneLine(pr.author?.login ?? 'unknown')}  ·  updated ${age || 'unknown'}`;
        lines.push(active ? style('1;36', title) : title, style('2', meta));
      }
      lines.push('', prs.length ? '  ↑↓ j/k move    Enter review    q/Esc quit' : '  q/Esc quit');
      const frame = (fits() ? lines : ['Resize to select a PR, or q to quit'])
        .slice(0, rows)
        .map((line) => truncateStyled(line, cols))
        .join('\n');
      io.write(`${SYNC_START}${HOME_CLEAR}${frame}${SYNC_END}`);
    };

    const cancel = (): void => finish();
    const finish = (number?: number): void => {
      offKey();
      offResize?.();
      signal?.removeEventListener('abort', cancel);
      io.write(`${SYNC_START}${SHOW_CURSOR}${ALT_EXIT}${SYNC_END}`);
      resolve(number);
    };
    const offKey = io.onKey((key) => {
      if (key === 'q' || key === '\u001b' || key === '\u0003') return cancel();
      if (!prs.length || !fits()) return;
      if (key === '\r' || key === '\n') return finish(prs[cursor]!.number);
      if (key === 'j' || key === '\u001b[B') cursor = Math.min(cursor + 1, prs.length - 1);
      else if (key === 'k' || key === '\u001b[A') cursor = Math.max(cursor - 1, 0);
      else if (key === 'g') cursor = 0;
      else if (key === 'G') cursor = prs.length - 1;
      else return;
      render();
    });
    const offResize = io.onResize?.(render);
    signal?.addEventListener('abort', cancel, { once: true });
    io.write(`${SYNC_START}${ALT_ENTER}${HIDE_CURSOR}${SYNC_END}`);
    render();
  });
}

export interface TuiReviewRun {
  state?: ReviewState;
  staleness?: Staleness;
  emptyMessage?: string;
  untracked?: number;
  movedMessage?: string;
  warning?: string;
  postAs?: string;
  prLabel?: string;
  canPost?: boolean;
}

export interface TuiOptions {
  /** Saved state when resuming immediately, or undefined when starting fresh. */
  initialState?: ReviewState;
  initialStaleness?: Staleness;
  /** Target name shown in the header (e.g. `feat/tui` or `owner/repo#42`). */
  targetLabel: string;
  baseLabel?: string;
  postAs?: string;
  prLabel?: string;
  canPost?: boolean;
  /** True for local branch checkouts (enables `f` fix with pi and `e` open in editor). */
  canEditLocal?: boolean;
  emptyMessage?: string;
  untracked?: number;
  /** Optional non-fatal startup warning (for example, when initial staleness could not be checked). */
  initialWarning?: string;
  /** Run or re-run a review inside the TUI, streaming stage progress events. */
  onReview?: (options: {
    fresh: boolean;
    onProgress: (event: ProgressEvent) => void;
    signal?: AbortSignal;
  }) => Promise<TuiReviewRun>;
  /** Persist updated ReviewState (triage / post tracking) immediately. */
  onSaveState?: (state: ReviewState) => Promise<void>;
  /** Re-check diff staleness and PR availability after returning from an editor or `pi`. */
  onRefresh?: (state: ReviewState) => Promise<{ staleness: Staleness; prLabel?: string; canPost?: boolean }>;
  /** Post sticky summary or inline review comments to the PR. */
  onPost?: (mode: PostMode, selected: readonly Finding[], state: ReviewState) => Promise<PostResult>;
  /** Launch interactive `pi` to address the selected findings. */
  onFix?: (selected: readonly Finding[], prompt: string) => Promise<void>;
  /** Open the highlighted finding at `file:line` in `$VISUAL` / `$EDITOR`. */
  onEdit?: (finding: Finding) => Promise<void>;
  /** Open the highlighted finding on GitHub for a PR. */
  onOpenFinding?: (finding: Finding, state: ReviewState) => Promise<void>;
  /** Copy a structured fix prompt to the system clipboard. */
  onCopy?: (selected: readonly Finding[], prompt: string) => Promise<void>;
  io: TuiIO;
}

export interface TuiOutcome {
  state?: ReviewState;
  lastPost?: PostResult;
  emptyMessage?: string;
  movedMessage?: string;
  untracked?: number;
}

/**
 * Stateful, multi-stage interactive terminal UI for secondlook.
 * Supports live in-TUI reviewing, responsive split-pane finding inspection, local triage (dismiss/addressed),
 * fixing with pi, opening in $EDITOR, copying fix prompts, incremental re-reviews, and direct PR posting.
 */
export function runTui(options: TuiOptions): Promise<TuiOutcome> {
  const { io } = options;
  const now = io.now ?? (() => Date.now());
  const schedule = io.setInterval ?? ((fn, ms) => globalThis.setInterval(fn, ms));
  const unschedule = io.clearInterval ?? ((id) => globalThis.clearInterval(id));

  let state: ReviewState | undefined = options.initialState;
  let staleness: Staleness | undefined = options.initialStaleness;
  let prLabel: string | undefined =
    options.prLabel ?? (state?.target.pr ? `${state.target.pr.repo}#${state.target.pr.number}` : undefined);
  let postAs = options.postAs;
  let canPost = Boolean(options.canPost && options.onPost);
  const canEditLocal = options.canEditLocal ?? true;
  let emptyMessage = options.emptyMessage;
  let untracked = options.untracked ?? state?.result.scope?.untracked ?? 0;
  let movedMessage: string | undefined;
  let lastPost: PostResult | undefined;

  let byPath = new Map<string, ChangedFile>();
  let allItems: Finding[] = [];
  const selected = new Set<string>(); // finding fingerprints

  let lastTriage: { finding: Finding; previous: FindingStatus; checked: boolean } | undefined;
  let search = '';
  let prefix = '';
  let filter: FilterMode = 'all';
  let cursor = 0;
  let listOffset = 0;
  let detailOffset = 0;
  let mode: TuiMode = { kind: 'browsing' };
  let status: { kind: 'info' | 'ok' | 'err'; text: string } | undefined = options.initialWarning
    ? { kind: 'err', text: options.initialWarning }
    : undefined;

  let timer: ReturnType<typeof globalThis.setInterval> | undefined;
  let oscActive = false;

  const syncFromState = (next: ReviewState | undefined, resetSelection: boolean): void => {
    state = next;
    lastTriage = undefined;
    search = '';
    if (!next) {
      byPath = new Map();
      allItems = [];
      selected.clear();
      cursor = 0;
      listOffset = 0;
      detailOffset = 0;
      return;
    }
    byPath = new Map<string, ChangedFile>(parseDiff(next.diff).map((file) => [file.path, file]));
    allItems = orderedFindings(next.result.findings);
    const activeFps = new Set(allItems.map(findingFingerprint));
    if (resetSelection) {
      selected.clear();
      for (const finding of allItems) {
        if (counts(finding) && findingStatus(next, finding) === 'open') {
          selected.add(findingFingerprint(finding));
        }
      }
    } else {
      for (const fp of selected) {
        if (!activeFps.has(fp)) selected.delete(fp);
      }
    }
    cursor = Math.min(cursor, Math.max(0, visibleItems().length - 1));
    detailOffset = 0;
  };

  const visibleItems = (): Finding[] => {
    if (!state) return [];
    if (filter === 'all') return allItems;
    if (filter === 'open') return allItems.filter((f) => findingStatus(state!, f) === 'open');
    return allItems.filter((f) => findingStatus(state!, f) !== 'open');
  };

  syncFromState(state, true);

  // ---------- Styling primitives ----------
  const paint = (code: string, text: string): string => (io.color ? `\u001b[${code}m${text}\u001b[0m` : text);
  const fg = (rgb: Rgb, text: string, bold = false, fallback = '36'): string => {
    if (!io.color) return text;
    if (!io.truecolor) return paint(bold ? `1;${fallback}` : fallback, text);
    return `\u001b[${bold ? '1;' : ''}38;2;${rgb[0]};${rgb[1]};${rgb[2]}m${text}\u001b[0m`;
  };
  const bgSeq = (rgb: Rgb): string => (io.color && io.truecolor ? `\u001b[48;2;${rgb[0]};${rgb[1]};${rgb[2]}m` : '');
  const pill = (text: string, fgColor: Rgb, bgColor: Rgb, fallback = '1;36'): string => {
    if (!io.color) return `[${text}]`;
    if (!io.truecolor) return paint(fallback, `[${text}]`);
    return `\u001b[1;38;2;${fgColor[0]};${fgColor[1]};${fgColor[2]};48;2;${bgColor[0]};${bgColor[1]};${bgColor[2]}m ${text} \u001b[0m`;
  };
  const fillBg = (line: string, width: number, rgb?: Rgb): string => {
    const fitted = visibleWidth(line) > width ? truncateStyled(line, width) : line;
    const pad = ' '.repeat(Math.max(0, width - visibleWidth(fitted)));
    if (!rgb || !io.color || !io.truecolor) return `${fitted}${pad}`;
    const bg = bgSeq(rgb);
    return `${bg}${fitted.replaceAll('\u001b[0m', `\u001b[0m${bg}`)}${pad}\u001b[0m`;
  };
  const joinRow = (left: string, right: string, width: number, rgb?: Rgb): string => {
    const rw = visibleWidth(right);
    const maxLeft = Math.max(0, width - rw - (rw > 0 ? 1 : 0));
    const safeLeft = visibleWidth(left) > maxLeft && rw > 0 ? truncateStyled(left, maxLeft) : left;
    const lw = visibleWidth(safeLeft);
    const gap = width - lw - rw;
    const raw = gap >= 1 ? `${safeLeft}${' '.repeat(gap)}${right}` : truncateStyled(left, width);
    return fillBg(raw, width, rgb);
  };

  const scorePalette = (score: number): { fg: Rgb; bg: Rgb; ansi: string; vibe: string } => {
    if (score === 5) return { fg: C.emerald, bg: C.okBg, ansi: '1;32', vibe: 'ship it' };
    if (score === 4) return { fg: C.sky, bg: C.p2Bg, ansi: '1;36', vibe: 'nearly there' };
    if (score === 3) return { fg: C.amber, bg: C.p1Bg, ansi: '1;33', vibe: 'hold up' };
    if (score === 2) return { fg: C.coral, bg: C.p0Bg, ansi: '1;31', vibe: 'needs fixes' };
    return { fg: C.coral, bg: C.p0Bg, ansi: '1;31', vibe: 'hard stop' };
  };

  const priorityPalette = (finding: Finding): { label: string; fg: Rgb; bg: Rgb; ansi: string } => {
    if (!counts(finding)) {
      return { label: finding.type ?? 'note', fg: C.violet, bg: C.noteBg, ansi: '35' };
    }
    if (finding.priority === 'P0') return { label: 'P0', fg: C.coral, bg: C.p0Bg, ansi: '1;31' };
    if (finding.priority === 'P1') return { label: 'P1', fg: C.amber, bg: C.p1Bg, ansi: '1;33' };
    return { label: 'P2', fg: C.sky, bg: C.p2Bg, ansi: '36' };
  };

  const mascot = (current: Finding | undefined): string => {
    let face = '(◑_◑)';
    let color: Rgb = C.ice;
    if (mode.kind === 'reviewing') {
      const blinking = mode.tick % 48 >= 46;
      const pos = (1 - Math.cos(mode.tick * 0.14)) / 2;
      const eye = blinking ? '-' : pos < 0.35 ? '◐' : pos > 0.65 ? '◑' : '◔';
      face = `(${eye}_${eye})`;
      color = accentAt(mode.tick / 45);
    } else if (mode.kind === 'busy' || mode.kind === 'refreshing') {
      face = '(◉_◉)';
      color = C.sky;
    } else if (status?.kind === 'err') {
      face = '(×_×)';
      color = C.coral;
    } else if (mode.kind === 'confirmPost' || mode.kind === 'help') {
      face = '(•_•)?';
      color = mode.kind === 'confirmPost' ? C.amber : C.sky;
    } else if (status?.kind === 'ok' || (state && state.result.score === 5 && allItems.length === 0)) {
      face = '(⌐■_■)';
      color = C.emerald;
    } else if (
      current &&
      counts(current) &&
      current.priority !== 'P2' &&
      state &&
      findingStatus(state, current) === 'open'
    ) {
      face = '(ಠ_ಠ)';
      color = current.priority === 'P0' ? C.coral : C.amber;
    } else if (current?.was) {
      face = '(◔_◔)';
      color = C.slate;
    }
    if (!io.color) return face;
    if (!io.truecolor) return paint('1;36', face);
    return fg(color, face, true);
  };

  /** Draw a rounded framed panel of exact `width` x `height` rows with optional border scroll thumb. */
  const drawPanel = (
    titleLeft: string,
    titleRight: string,
    bodyLines: readonly string[],
    width: number,
    height: number,
    accentBorder = false,
    footerRight = '',
    scroll?: { offset: number; visible: number; total: number },
  ): string[] => {
    const innerW = Math.max(4, width - 2);
    const innerH = Math.max(1, height - 2);
    const b = (text: string): string => (accentBorder ? fg(C.sky, text, false, '36') : fg(C.border, text, false, '2'));

    let leftTag = titleLeft ? ` ${titleLeft} ` : '';
    let rightTag = titleRight ? ` ${titleRight} ` : '';
    const topBudget = Math.max(0, innerW - 2);
    if (visibleWidth(leftTag) + visibleWidth(rightTag) > topBudget) {
      rightTag = '';
      if (visibleWidth(leftTag) > topBudget) leftTag = truncateStyled(leftTag, topBudget);
    }
    const fillTop = Math.max(0, topBudget - visibleWidth(leftTag) - visibleWidth(rightTag));
    const top = `${b('╭─')}${leftTag}${b('─'.repeat(fillTop))}${rightTag}${b('─╮')}`;

    let thumbStart = -1;
    let thumbEnd = -1;
    if (scroll && scroll.total > scroll.visible && innerH >= 3) {
      const thumbSize = Math.max(1, Math.round((scroll.visible / scroll.total) * innerH));
      const maxScroll = Math.max(1, scroll.total - scroll.visible);
      thumbStart = Math.min(innerH - thumbSize, Math.round((scroll.offset / maxScroll) * (innerH - thumbSize)));
      thumbEnd = thumbStart + thumbSize;
    }

    const rows: string[] = [top];
    for (let i = 0; i < innerH; i++) {
      const raw = bodyLines[i] ?? '';
      const padded = fillBg(raw, innerW);
      const rightEdge = i >= thumbStart && i < thumbEnd ? fg(C.sky, '┃', false, '36') : b('│');
      rows.push(`${b('│')}${padded}${rightEdge}`);
    }

    let footTag = footerRight ? ` ${footerRight} ` : '';
    const footBudget = Math.max(0, innerW - 1);
    if (visibleWidth(footTag) > footBudget) footTag = truncateStyled(footTag, footBudget);
    const fillBot = Math.max(0, footBudget - visibleWidth(footTag));
    const bot = footTag ? `${b('╰')}${b('─'.repeat(fillBot))}${footTag}${b('─╯')}` : `${b(`╰${'─'.repeat(innerW)}╯`)}`;
    rows.push(bot);
    return rows;
  };

  const hstack = (left: readonly string[], right: readonly string[], gap = 1): string[] => {
    const spacer = ' '.repeat(gap);
    const count = Math.max(left.length, right.length);
    const out: string[] = [];
    for (let i = 0; i < count; i++) {
      out.push(`${left[i] ?? ''}${spacer}${right[i] ?? ''}`);
    }
    return out;
  };

  const cometRail = (width: number, tick: number): string => {
    const len = Math.max(10, Math.min(34, width));
    const unitPos = (1 - Math.cos(tick * 0.14)) / 2;
    const center = unitPos * (len - 1);
    if (!io.color) {
      let plain = '';
      for (let i = 0; i < len; i++) plain += Math.abs(i - center) < 2.2 ? '━' : '─';
      return plain;
    }
    if (!io.truecolor) {
      let ansi = '';
      for (let i = 0; i < len; i++) ansi += Math.abs(i - center) < 2.2 ? paint('36', '━') : paint('2', '─');
      return ansi;
    }
    const accent = accentAt(tick / 45);
    let out = '';
    for (let i = 0; i < len; i++) {
      const d = Math.abs(i - center);
      if (d < 1.3) {
        const c = lerp(C.ice, accent, d / 1.3);
        out += `\u001b[38;2;${c[0]};${c[1]};${c[2]}m━`;
      } else if (d < 3.4) {
        const c = lerp(accent, C.border, (d - 1.3) / 2.1);
        out += `\u001b[38;2;${c[0]};${c[1]};${c[2]}m${d < 2.4 ? '━' : '╸'}`;
      } else {
        out += `\u001b[38;2;${C.border[0]};${C.border[1]};${C.border[2]}m─`;
      }
    }
    return `${out}\u001b[0m`;
  };

  // ---------- Stage body renderers ----------
  const renderReviewing = (review: Extract<TuiMode, { kind: 'reviewing' }>, cols: number, height: number): string[] => {
    const cardW = Math.max(44, Math.min(cols - 4, 76));
    const innerW = cardW - 4;
    const elapsed = formatElapsed(now() - review.startedAt);
    const frame = SPINNER_FRAMES[review.tick % SPINNER_FRAMES.length] ?? '⠋';
    const modeNote = review.fresh
      ? 'full review (ignoring cache)'
      : state
        ? 'incremental review (reusing unchanged files)'
        : 'initial review';

    const lines: string[] = [];
    lines.push('');
    lines.push(
      `  ${mascot(undefined)}  ${fg(C.white, clip(`Reviewing ${options.targetLabel}`, innerW - 16), true, '1')}  ${fg(C.muted, elapsed, false, '2')}`,
    );
    lines.push(
      `  ${fg(C.muted, clip(`${options.baseLabel ? `base ${options.baseLabel} · ` : ''}${modeNote}`, innerW - 2), false, '2')}`,
    );
    lines.push('');
    lines.push(`  ${cometRail(innerW - 4, review.tick)}`);
    lines.push('');

    if (review.stages.length === 0) {
      lines.push(
        `  ${fg(accentAt(review.tick / 45), frame, true, '36')} ${fg(C.slate, 'preparing diff and repository rules…', false, '2')}`,
      );
    } else {
      for (const entry of review.stages.slice(-Math.max(4, height - 10))) {
        const dur = formatElapsed((entry.endedAt ?? now()) - entry.startedAt);
        const icon =
          entry.state === 'done'
            ? fg(C.emerald, '✓', true, '32')
            : entry.state === 'fail'
              ? fg(C.coral, '✗', true, '31')
              : fg(accentAt(review.tick / 45), frame, true, '36');
        const labelText = clip(oneLine(entry.label), Math.max(12, innerW - 14));
        const styledLabel =
          entry.state === 'start'
            ? fg(C.white, labelText, false, '1')
            : entry.state === 'fail'
              ? fg(C.coral, labelText, false, '31')
              : fg(C.slate, labelText, false, '2');
        lines.push(`  ${icon} ${styledLabel}  ${fg(C.muted, dur, false, '2')}`);
      }
    }
    lines.push('');

    const cardH = Math.min(height, Math.max(10, lines.length + 2));
    const card = drawPanel(
      fg(C.sky, 'Reviewing', true, '1;36'),
      fg(C.muted, elapsed, false, '2'),
      lines,
      cardW,
      cardH,
      true,
    );
    const topPad = Math.max(0, Math.floor((height - card.length) / 2));
    const leftPad = ' '.repeat(Math.max(0, Math.floor((cols - cardW) / 2)));
    const out: string[] = [];
    for (let i = 0; i < topPad; i++) out.push('');
    for (const row of card) out.push(`${leftPad}${row}`);
    while (out.length < height) out.push('');
    return out.slice(0, height);
  };

  const renderImpactLines = (impact: Impact, width: number): string[] => {
    const bandFg = impact.band === 'low' ? C.emerald : impact.band === 'medium' ? C.amber : C.coral;
    const out = [
      `  ${fg(C.slate, 'Impact', true, '1')}  ${fg(bandFg, `${impact.level}/5 ${impact.band}`, true, '33')}`,
    ];
    if (impact.rubric && impact.rubric.length > 0) {
      for (const entry of impact.rubric) {
        const vc = entry.verdict === 1 ? C.emerald : entry.verdict === 2 ? C.amber : C.coral;
        const why = clip(oneLine(entry.why), Math.max(12, width - 26));
        out.push(
          `    ${fg(C.muted, entry.category.padEnd(12), false, '2')} ${fg(vc, entry.label.padEnd(6), true, '33')} ${fg(C.slate, why, false, '0')}`,
        );
      }
    } else {
      for (const reason of impact.reasons.slice(0, 4)) {
        out.push(
          `    ${fg(C.muted, clip(`${oneLine(reason.signal)}: ${oneLine(reason.detail)}`, width - 6), false, '2')}`,
        );
      }
    }
    return out;
  };

  const renderCleanOrEmpty = (cols: number, height: number): string[] => {
    const cardW = Math.max(46, Math.min(cols - 4, 82));
    const innerW = cardW - 4;
    const lines: string[] = [''];

    if (!state) {
      const msg = emptyMessage ?? `Nothing to review against ${options.baseLabel ?? 'origin/HEAD'}`;
      lines.push(`  ${mascot(undefined)}  ${fg(C.white, clip(msg, innerW - 10), true, '1')}`);
      if (untracked > 0) {
        lines.push(
          `  ${fg(C.amber, `${untracked} untracked ${untracked === 1 ? 'path' : 'paths'} not included (git add to include)`, false, '33')}`,
        );
      }
      lines.push('');
      lines.push(`  ${fg(C.muted, 'Make changes or switch branches, then press r to run a review.', false, '2')}`);
    } else {
      const sp = scorePalette(state.result.score);
      const { files, reviewed, cached } = state.result.coverage;
      lines.push(
        `  ${mascot(undefined)}  ${pill(`${state.result.score}/5 ${sp.vibe}`, sp.fg, sp.bg, sp.ansi)}  ${fg(C.white, 'No findings reported', true, '1')}`,
      );
      lines.push('');
      const cov =
        files === 0
          ? 'every changed file is ignored by repository rules'
          : `${reviewed + cached} of ${files} ${files === 1 ? 'file' : 'files'} reviewed${cached > 0 ? ` (${cached} cached)` : ''}`;
      lines.push(`  ${fg(C.slate, clip(cov, innerW - 4), false, '0')}`);
      if (state.result.sources.length > 0) {
        lines.push(
          `  ${fg(C.muted, clip(`rules: ${state.result.sources.map(oneLine).join(', ')}`, innerW - 4), false, '2')}`,
        );
      }
      if (state.result.impact) {
        lines.push('');
        lines.push(...renderImpactLines(state.result.impact, innerW));
      }
      for (const session of reviewerLines(state.result))
        for (const row of wrapPlain(session, innerW - 4)) lines.push(`  ${fg(C.muted, row, false, '2')}`);
      if (state.lastPost) {
        lines.push('');
        lines.push(
          `  ${fg(C.emerald, '✓', true, '32')} ${fg(C.slate, clip(`last posted ${state.lastPost.mode} (${formatRelativeAge(state.lastPost.at, now())}): ${state.lastPost.url}`, innerW - 6), false, '2')}`,
        );
      }
      lines.push('');
      const hintBits = [
        `${fg(C.sky, 'r', true, '1;36')} ${fg(C.muted, 're-run incremental', false, '2')}`,
        `${fg(C.sky, 'R', true, '1;36')} ${fg(C.muted, 'full re-run', false, '2')}`,
        ...(canPost ? [`${fg(C.sky, 's', true, '1;36')} ${fg(C.muted, 'post summary to PR', false, '2')}`] : []),
        `${fg(C.sky, 'q', true, '1;36')} ${fg(C.muted, 'quit', false, '2')}`,
      ];
      lines.push(`  ${hintBits.join('   ')}`);
    }
    lines.push('');

    const cardH = Math.min(height, Math.max(10, lines.length + 2));
    const card = drawPanel(
      fg(state ? C.emerald : C.sky, state ? 'Review Summary' : 'Workspace', true, '1;32'),
      fg(C.muted, state ? shortSha(state.result.head) : options.targetLabel, false, '2'),
      lines,
      cardW,
      cardH,
      false,
    );
    const topPad = Math.max(0, Math.floor((height - card.length) / 2));
    const leftPad = ' '.repeat(Math.max(0, Math.floor((cols - cardW) / 2)));
    const out: string[] = [];
    for (let i = 0; i < topPad; i++) out.push('');
    for (const row of card) out.push(`${leftPad}${row}`);
    while (out.length < height) out.push('');
    return out.slice(0, height);
  };

  const renderDetailLines = (finding: Finding, innerW: number): string[] => {
    const out: string[] = [];
    const contentW = Math.max(24, innerW - 4);
    const pp = priorityPalette(finding);
    const fStatus = state ? findingStatus(state, finding) : 'open';
    const posted = state ? isFindingPosted(state, finding) : false;

    const badges: string[] = [pill(pp.label, pp.fg, pp.bg, pp.ansi)];
    if (finding.was) badges.push(fg(C.muted, `was ${finding.was}`, false, '2'));
    else if (finding.check) badges.push(pill('verified', C.emerald, C.okBg, '32'));
    if (fStatus === 'dismissed') badges.push(pill('dismissed', C.slate, C.activeBg, '2'));
    if (fStatus === 'addressed') badges.push(pill('addressed', C.emerald, C.okBg, '32'));
    if (posted) badges.push(pill('posted', C.sky, C.p2Bg, '36'));

    if (visibleWidth(badges.join(' ')) + 11 <= innerW)
      badges.push(fg(C.muted, findingFingerprint(finding).slice(0, 8), false, '2'));
    out.push(`  ${badges.join(' ')}`);
    out.push('');

    for (const line of wrapPlain(oneLine(finding.title), contentW)) {
      out.push(`  ${fg(fStatus === 'open' ? C.white : C.slate, line, true, '1')}`);
    }
    const where = `${oneLine(finding.path)}:${finding.line}`;
    out.push(`  ${fg(C.sky, clip(where, contentW), false, '36')}`);

    const why = oneLine(findingDetail(finding));
    if (why) {
      out.push('');
      for (const line of wrapPlain(why, contentW)) {
        out.push(`  ${fg(C.ice, line, false, '0')}`);
      }
    }

    if (finding.check) {
      out.push('');
      const barColor = finding.was ? C.muted : C.emerald;
      const bar = fg(barColor, '┃', true, finding.was ? '2' : '32');
      out.push(
        `  ${bar} ${fg(barColor, finding.was ? 'Second look (downgraded)' : 'Second look (verified)', true, finding.was ? '2' : '32')}`,
      );
      for (const line of wrapPlain(oneLine(finding.check), Math.max(16, contentW - 3))) {
        out.push(`  ${bar} ${fg(C.slate, line, false, '2')}`);
      }
    }

    const file = byPath.get(finding.path);
    const snippet = file ? diffSnippet(file, finding.line, 6) : [];
    if (snippet.length > 0) {
      const boxW = Math.max(26, contentW);
      const frame = (t: string): string => fg(C.border, t, false, '2');
      const label = ` diff · ${clip(oneLine(finding.path), Math.max(10, boxW - 14))} `;
      const topFill = '─'.repeat(Math.max(1, boxW - 3 - [...label].length));
      out.push('');
      out.push(`  ${frame('╭─')}${fg(C.slate, label, false, '2')}${frame(`${topFill}╮`)}`);
      for (const row of snippet) {
        const num = String(row.newLine ?? row.oldLine ?? '').padStart(4);
        const marker = row.isTarget ? fg(C.sky, '▸', true, '1;36') : ' ';
        const sigil = row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' ';
        const codeBudget = Math.max(8, boxW - 12);
        const rawCode = clip(sanitize(row.text), codeBudget);
        const rowBg = row.isTarget
          ? C.targetBg
          : row.kind === 'add'
            ? C.addBg
            : row.kind === 'del'
              ? C.delBg
              : undefined;
        const styledCode =
          row.kind === 'add'
            ? fg(C.emerald, `${sigil} ${rawCode}`, row.isTarget, '32')
            : row.kind === 'del'
              ? fg(C.coral, `${sigil} ${rawCode}`, false, '31')
              : row.isTarget
                ? fg(C.white, `${sigil} ${rawCode}`, true, '1')
                : fg(C.slate, `${sigil} ${rawCode}`, false, '2');
        const inner = ` ${marker} ${fg(C.muted, num, false, '2')} ${styledCode}`;
        out.push(`  ${frame('│')}${fillBg(inner, boxW - 2, rowBg)}${frame('│')}`);
      }
      out.push(`  ${frame(`╰${'─'.repeat(boxW - 2)}╯`)}`);
    }

    if (state) {
      for (const session of reviewerLines(state.result))
        for (const row of wrapPlain(session, contentW)) out.push(`  ${fg(C.muted, row, false, '2')}`);
    }
    if (state?.result.impact) {
      out.push('');
      out.push(...renderImpactLines(state.result.impact, contentW));
    }

    out.push('');
    return out;
  };

  const renderListBody = (
    items: readonly Finding[],
    innerW: number,
    innerH: number,
    twoLineCards: boolean,
  ): string[] => {
    if (items.length === 0) {
      const empty = [
        '',
        `  ${fg(C.muted, 'No findings in this filter.', false, '2')}`,
        `  ${fg(C.muted, 'Press 1 for All or r to re-review.', false, '2')}`,
      ];
      return empty.slice(0, innerH);
    }

    const rowH = twoLineCards ? 2 : 1;
    const visibleSlots = Math.max(1, Math.floor(innerH / rowH));
    if (cursor < listOffset) listOffset = cursor;
    if (cursor >= listOffset + visibleSlots) listOffset = cursor - visibleSlots + 1;
    listOffset = Math.max(0, Math.min(listOffset, Math.max(0, items.length - visibleSlots)));

    const rows: string[] = [];
    for (let i = listOffset; i < Math.min(items.length, listOffset + visibleSlots); i++) {
      const item = items[i];
      if (!item || !state) continue;
      const fp = findingFingerprint(item);
      const isActive = i === cursor;
      const isChecked = selected.has(fp);
      const fStatus = findingStatus(state, item);
      const posted = isFindingPosted(state, item);
      const pp = priorityPalette(item);
      const dimmed = fStatus !== 'open';

      const pointer = isActive ? fg(C.sky, '▸', true, '1;36') : ' ';
      const box = isChecked ? fg(C.emerald, '[x]', true, '32') : fg(C.muted, '[ ]', false, '2');
      const badge = fg(dimmed ? C.muted : pp.fg, pp.label.padEnd(5), !dimmed && counts(item), pp.ansi);

      const icons: string[] = [];
      if (fStatus === 'dismissed') icons.push(fg(C.muted, '⊘', false, '2'));
      else if (fStatus === 'addressed') icons.push(fg(C.emerald, '✔', true, '32'));
      else if (item.check && !item.was) icons.push(fg(C.emerald, '✓', false, '32'));
      if (posted) icons.push(fg(C.sky, '↗', false, '36'));
      if (innerW >= 42) icons.push(fg(C.muted, fp.slice(0, 8), false, '2'));
      const rightIcons = icons.join(' ');
      const rightW = visibleWidth(rightIcons);

      const where = `${oneLine(item.path)}:${item.line}`;
      const rowBg = isActive ? C.activeBg : undefined;

      if (twoLineCards) {
        const whereBudget = Math.max(8, innerW - 15 - rightW);
        const line1Left = ` ${pointer} ${box} ${badge} ${fg(dimmed ? C.muted : isActive ? C.white : C.ice, clip(where, whereBudget), isActive && !dimmed, isActive ? '1' : '0')}`;
        const line1 = joinRow(line1Left, rightIcons ? `${rightIcons} ` : '', innerW, rowBg);
        const titleBudget = Math.max(10, innerW - 5);
        const line2 = fillBg(
          `   ${fg(dimmed ? C.muted : isActive ? C.ice : C.slate, clip(oneLine(item.title), titleBudget), false, '2')}`,
          innerW,
          rowBg,
        );
        rows.push(line1, line2);
      } else {
        const summaryBudget = Math.max(12, innerW - 16 - rightW);
        const combined = clip(`${where}  ${oneLine(item.title)}`, summaryBudget);
        const lineLeft = ` ${pointer} ${box} ${badge} ${fg(dimmed ? C.muted : isActive ? C.white : C.ice, combined, isActive && !dimmed, isActive ? '1' : '0')}`;
        rows.push(joinRow(lineLeft, rightIcons ? `${rightIcons} ` : '', innerW, rowBg));
      }
    }
    return rows;
  };

  // ---------- Modal overlays ----------
  const renderOverlay = (
    baseRows: string[],
    cols: number,
    rows: number,
    title: string,
    modalLines: readonly string[],
    accent: Rgb,
  ): string[] => {
    const modalW = Math.max(46, Math.min(cols - 6, 76));
    const modalH = Math.min(rows - 4, modalLines.length + 2);
    const innerLines = modalLines.slice(0, modalH - 2).map((line) => fillBg(line, modalW - 2, C.barBg));
    const borderColor = (text: string): string => fg(accent, text, false, '36');
    const titleTag = ` ${fg(accent, title, true, '1;36')} `;
    const fillTop = Math.max(0, modalW - 3 - visibleWidth(titleTag));
    const box = [
      `${borderColor('╭─')}${titleTag}${borderColor(`${'─'.repeat(fillTop)}╮`)}`,
      ...innerLines.map((line) => `${borderColor('│')}${line}${borderColor('│')}`),
      `${borderColor(`╰${'─'.repeat(modalW - 2)}╯`)}`,
    ];

    const top = Math.max(1, Math.floor((rows - box.length) / 2));
    const left = Math.max(0, Math.floor((cols - modalW) / 2));
    const padLeft = ' '.repeat(left);
    const out = [...baseRows];
    for (let i = 0; i < box.length; i++) {
      const targetRow = top + i;
      if (targetRow >= 0 && targetRow < out.length) {
        // Keep the modal centered on a clean row so ANSI sequences from underlying panes cannot bleed through.
        out[targetRow] = `${padLeft}${box[i]}`;
      }
    }
    return out;
  };

  const buildHelpModal = (): string[] => {
    const row = (key: string, desc: string): string =>
      `  ${fg(C.sky, key.padEnd(11), true, '1;36')} ${fg(C.ice, desc, false, '0')}`;
    const section = (label: string): string => `  ${fg(C.slate, label, true, '1')}`;
    return [
      section('Navigate & Filter'),
      row('j / k / ↑↓', 'Move between findings'),
      row('g / G', 'Jump to first / last finding'),
      row('/  n / N', 'Search title/file/why · next / previous match'),
      row(']b / [b', 'Next / previous P0 or P1 logic blocker'),
      row('PgUp / Dn', 'Scroll inspector pane (or Ctrl-u / Ctrl-d, J / K)'),
      row('Tab  1/2/3', 'Filter: All / Open / Handled (dismissed + addressed)'),
      section('Select & Triage (saved to .git/secondlook/)'),
      row('Space / a', 'Toggle [x] selection on current / all in filter'),
      row('d / m', 'Toggle dismissed / addressed on current finding'),
      row('u', 'Undo last triage'),
      section('Address & Post'),
      row('f', canEditLocal ? 'Fix [x] selected (or current) finding(s) with pi' : 'Fix with pi (local branches only)'),
      row(
        'e',
        canEditLocal ? 'Open highlighted finding at file:line in $EDITOR' : 'Open in $EDITOR (local branches only)',
      ),
      row('o', 'Open current finding on GitHub (PR only)'),
      row('y / Y', 'Copy current / checked in filter only'),
      row('c', 'Copy fix prompt for all checked, or current if none'),
      row(
        's / i',
        canPost
          ? 'Post sticky summary (s) or [x] inline comments (i) to PR'
          : 'PR posting (requires clean pushed PR or --pr)',
      ),
      row('r / R', 'Re-run incremental review (r) or full uncached review (R)'),
      row('? / Esc', 'Close help'),
    ];
  };

  const buildConfirmModal = (pending: Extract<TuiMode, { kind: 'confirmPost' }>): string[] => {
    const targetName = prLabel ?? 'the PR';
    const lines: string[] = [postAs ? '  Posting as @' + oneLine(postAs) + ' via gh' : ''];
    if (pending.postMode === 'summary') {
      lines.push(`  ${fg(C.white, `Post or update 1 sticky summary comment on ${targetName}?`, true, '1')}`);
      lines.push(
        `  ${fg(C.slate, 'Includes the 1-5 confidence score, impact (if run), and findings table.', false, '2')}`,
      );
    } else {
      lines.push(
        `  ${fg(C.white, `Post ${pending.chosen.length} checked ${pending.chosen.length === 1 ? 'finding' : 'findings'} as inline comments on ${targetName}?`, true, '1')}`,
      );
      lines.push('  Includes the score and a summary, not unchecked findings.');
      for (const finding of pending.chosen.slice(0, 4)) {
        lines.push(
          `  ${fg(C.sky, '•', true, '36')} ${fg(C.amber, finding.priority, true, '33')} ${fg(C.ice, clip(`${oneLine(finding.path)}:${finding.line}  ${oneLine(finding.title)}`, 58), false, '0')}`,
        );
      }
      if (pending.chosen.length > 4) {
        lines.push(`  ${fg(C.muted, `  …and ${pending.chosen.length - 4} more`, false, '2')}`);
      }
    }
    lines.push('');
    lines.push(
      `  ${pill('y / Enter', C.emerald, C.okBg, '1;32')} ${fg(C.slate, 'confirm post', false, '0')}    ${pill('n / Esc', C.coral, C.p0Bg, '1;31')} ${fg(C.slate, 'cancel', false, '0')}`,
    );
    lines.push('');
    return lines;
  };

  // ---------- Main frame renderer ----------
  const render = (): void => {
    const { cols: rawCols, rows: rawRows } = io.size();
    const cols = Math.max(54, rawCols);
    const rows = Math.max(16, rawRows);

    const items = visibleItems();
    if (cursor >= items.length) cursor = Math.max(0, items.length - 1);
    const current = items[cursor];

    // Row 1: Top App Bar
    const wordmark = `${fg(C.white, 'second', true, '1')}${fg(C.sky, 'look', true, '1;36')}`;
    const targetChip = fg(C.ice, clip(options.targetLabel, Math.max(10, Math.floor(cols * 0.3))), false, '0');
    const prChip = prLabel && prLabel !== options.targetLabel ? `  ${fg(C.muted, `PR ${prLabel}`, false, '2')}` : '';
    const leftTop = `  ${mascot(current)} ${wordmark}  ${fg(C.muted, '·', false, '2')}  ${targetChip}${prChip}`;

    let rightTop = '';
    if (mode.kind === 'reviewing') {
      const frame = SPINNER_FRAMES[mode.tick % SPINNER_FRAMES.length] ?? '⠋';
      rightTop = `${fg(accentAt(mode.tick / 45), `${frame} reviewing…`, true, '1;36')}  ${fg(C.muted, formatElapsed(now() - mode.startedAt), false, '2')}  `;
    } else if (state) {
      const sp = scorePalette(state.result.score);
      const pips = `${fg(sp.fg, '●'.repeat(state.result.score), false, sp.ansi)}${fg(C.border, '○'.repeat(5 - state.result.score), false, '2')}`;
      const scoreBadge = `${pips} ${pill(`${state.result.score}/5 ${sp.vibe}`, sp.fg, sp.bg, sp.ansi)}`;
      const impactColor = state.result.impact
        ? state.result.impact.band === 'low'
          ? C.emerald
          : state.result.impact.band === 'medium'
            ? C.amber
            : C.coral
        : C.muted;
      const impactBadge = state.result.impact
        ? ` ${fg(impactColor, `impact ${state.result.impact.level}/5`, false, '33')}`
        : '';
      const freshBadge =
        staleness?.stale || movedMessage
          ? ` ${pill(movedMessage ? 'stale' : `stale · ${staleness?.changedFiles}f`, C.amber, C.p1Bg, '33')}`
          : ` ${fg(C.emerald, '✓ synced', false, '32')}`;
      rightTop = `${scoreBadge}${impactBadge}${freshBadge}  `;
    } else {
      rightTop = `${fg(C.muted, 'no review yet', false, '2')}  `;
    }
    const headerRow1 = joinRow(leftTop, rightTop, cols, C.barBg);

    // Row 2: Filter & Summary Ribbon
    const openCount = state ? allItems.filter((f) => findingStatus(state!, f) === 'open').length : 0;
    const handledCount = allItems.length - openCount;
    const tab = (id: FilterMode, num: string, label: string, count: number): string => {
      const active = filter === id;
      const text = `${num} ${label} (${count})`;
      return active ? pill(text, C.sky, C.p2Bg, '1;36') : fg(C.muted, text, false, '2');
    };
    const p0 = allItems.filter((f) => counts(f) && f.priority === 'P0').length;
    const p1 = allItems.filter((f) => counts(f) && f.priority === 'P1').length;
    const p2 = allItems.filter((f) => counts(f) && f.priority === 'P2').length;
    const notes = allItems.filter((f) => !counts(f)).length;
    const sevBits = [
      p0 > 0 ? fg(C.coral, `${p0} P0`, true, '31') : '',
      p1 > 0 ? fg(C.amber, `${p1} P1`, true, '33') : '',
      p2 > 0 ? fg(C.sky, `${p2} P2`, false, '36') : '',
      notes > 0 ? fg(C.violet, `${notes} ${notes === 1 ? 'note' : 'notes'}`, false, '35') : '',
    ].filter(Boolean);
    const sevSummary =
      cols >= 100 && sevBits.length > 0
        ? `   ${fg(C.border, '│', false, '2')}   ${sevBits.join(fg(C.muted, ' · ', false, '2'))}`
        : '';
    const leftRow2 = state
      ? `  ${tab('all', '1', 'All', allItems.length)}  ${tab('open', '2', 'Open', openCount)}  ${tab('handled', '3', 'Handled', handledCount)}${sevSummary}`
      : `  ${fg(C.muted, options.baseLabel ? `base: ${options.baseLabel}` : 'ready', false, '2')}`;

    const metaParts: string[] = [];
    if (state && allItems.length > 0) metaParts.push(`${selected.size} selected`);
    if (state) {
      metaParts.push(shortSha(state.result.head));
      const age = formatRelativeAge(state.reviewedAt, now());
      if (age) metaParts.push(age);
      if (state.result.usage.usd > 0)
        metaParts.push(
          `$${state.result.usage.usd.toFixed(2)}${Array.isArray(state.result.sessions) && state.result.sessions.some((s) => s?.usd === undefined) ? ' partial' : ''}`,
        );
    }
    const rightRow2 = `${fg(C.muted, clip(metaParts.join(' · '), Math.max(12, cols - visibleWidth(leftRow2) - 4)), false, '2')}  `;
    const headerRow2 = joinRow(leftRow2, rightRow2, cols);

    const delta = state && mode.kind !== 'reviewing' ? deltaLine(state.result) : undefined;
    const scope = state?.result.scope;
    const details =
      state && scope
        ? [
            scopeLine(state.result),
            ...(untracked ? [`${untracked} untracked skipped`] : []),
            ruleLine(state.result),
          ].join(' · ')
        : '';
    // Staleness takes precedence over the review comparison.
    const headerRow3 =
      staleness?.stale && mode.kind !== 'reviewing'
        ? fillBg(
            `  ${fg(C.amber, '⚠', true, '1;33')} ${fg(C.amber, clip(`${staleness.changedFiles} ${staleness.changedFiles === 1 ? 'file' : 'files'} changed since last review · press r to re-review incrementally, R for full`, cols - 6), false, '33')}`,
            cols,
            C.p1Bg,
          )
        : movedMessage && mode.kind !== 'reviewing'
          ? fillBg(
              `  ${fg(C.amber, '⚠', true, '1;33')} ${fg(C.amber, clip(movedMessage, cols - 6), false, '33')}`,
              cols,
              C.p1Bg,
            )
          : delta
            ? fg(C.sky, '  ' + clip(oneLine(delta), cols - 3))
            : details && mode.kind !== 'reviewing'
              ? fg(C.slate, '  ' + clip(details, cols - 3))
              : fg(C.border, '─'.repeat(cols), false, '2');

    // Main body height: total rows - 3 header - 2 footer
    const bodyHeight = Math.max(8, rows - 5);
    let bodyRows: string[];

    if (mode.kind === 'reviewing') {
      bodyRows = renderReviewing(mode, cols, bodyHeight);
    } else if (mode.kind === 'help') {
      const helpLines = buildHelpModal();
      const cardW = Math.max(46, Math.min(cols - 4, 78));
      const cardH = Math.min(bodyHeight, helpLines.length + 2);
      const card = drawPanel(
        fg(C.sky, 'Keyboard Shortcuts', true, '1;36'),
        fg(C.muted, 'Esc to close', false, '2'),
        helpLines,
        cardW,
        cardH,
        true,
      );
      const topPad = Math.max(0, Math.floor((bodyHeight - card.length) / 2));
      const leftPad = ' '.repeat(Math.max(0, Math.floor((cols - cardW) / 2)));
      bodyRows = [];
      for (let i = 0; i < topPad; i++) bodyRows.push('');
      for (const row of card) bodyRows.push(`${leftPad}${row}`);
      while (bodyRows.length < bodyHeight) bodyRows.push('');
      bodyRows = bodyRows.slice(0, bodyHeight);
    } else if (!state || allItems.length === 0) {
      bodyRows = renderCleanOrEmpty(cols, bodyHeight);
    } else if (cols >= 100) {
      // Wide terminal: crisp two-pane master-detail split
      const leftW = Math.max(36, Math.min(50, Math.floor(cols * 0.38)));
      const rightW = cols - leftW - 1;
      const listInnerH = Math.max(2, bodyHeight - 2);
      const twoLine = listInnerH >= 6;
      const listSlots = Math.max(1, Math.floor(listInnerH / (twoLine ? 2 : 1)));
      const listBody = renderListBody(items, leftW - 2, listInnerH, twoLine);
      const leftPane = drawPanel(
        fg(C.sky, 'Findings', true, '1;36'),
        fg(C.muted, items.length > 0 ? `${cursor + 1}/${items.length}` : '0/0', false, '2'),
        listBody,
        leftW,
        bodyHeight,
        true,
        '',
        { offset: listOffset, visible: listSlots, total: items.length },
      );

      const detailInnerW = rightW - 2;
      const detailInnerH = Math.max(2, bodyHeight - 2);
      const allDetail = current
        ? renderDetailLines(current, detailInnerW)
        : ['', `  ${fg(C.muted, 'Select a finding to inspect details and diff context.', false, '2')}`];
      const maxDetail = Math.max(0, allDetail.length - detailInnerH);
      if (detailOffset > maxDetail) detailOffset = maxDetail;
      const slice = allDetail.slice(detailOffset, detailOffset + detailInnerH);
      const scrollHint =
        maxDetail > 0
          ? fg(C.muted, `${detailOffset > 0 ? '↑' : ' '}${detailOffset < maxDetail ? '↓' : ' '} PgUp/Dn`, false, '2')
          : '';
      const rightTitle = current
        ? fg(C.white, clip(`${oneLine(current.path)}:${current.line}`, Math.max(12, detailInnerW - 22)), true, '1')
        : fg(C.muted, 'Inspector', false, '2');
      const rightMeta = current ? fg(C.muted, `lens: ${oneLine(current.lens)}`, false, '2') : '';
      const rightPane = drawPanel(rightTitle, rightMeta, slice, rightW, bodyHeight, false, scrollHint, {
        offset: detailOffset,
        visible: detailInnerH,
        total: allDetail.length,
      });
      bodyRows = hstack(leftPane, rightPane, 1);
    } else {
      // Compact terminal: clean stacked split
      const topH = Math.max(5, Math.min(items.length + 2, Math.floor(bodyHeight * 0.38)));
      const botH = Math.max(5, bodyHeight - topH);
      const listBody = renderListBody(items, cols - 2, topH - 2, false);
      const topPane = drawPanel(
        fg(C.sky, 'Findings', true, '1;36'),
        fg(C.muted, items.length > 0 ? `${cursor + 1}/${items.length}` : '0/0', false, '2'),
        listBody,
        cols,
        topH,
        true,
      );
      const detailInnerH = Math.max(2, botH - 2);
      const allDetail = current
        ? renderDetailLines(current, cols - 2)
        : ['', `  ${fg(C.muted, 'No finding selected.', false, '2')}`];
      const maxDetail = Math.max(0, allDetail.length - detailInnerH);
      if (detailOffset > maxDetail) detailOffset = maxDetail;
      const slice = allDetail.slice(detailOffset, detailOffset + detailInnerH);
      const scrollHint = maxDetail > 0 ? fg(C.muted, 'PgUp/Dn', false, '2') : '';
      const botPane = drawPanel(
        current
          ? fg(C.white, clip(`${oneLine(current.path)}:${current.line}`, Math.max(12, cols - 18)), true, '1')
          : fg(C.muted, 'Inspector', false, '2'),
        '',
        slice,
        cols,
        botH,
        false,
        scrollHint,
      );
      bodyRows = [...topPane, ...botPane];
    }

    // Footer Row 1: Status bar
    const defaultStatus =
      mode.kind === 'reviewing'
        ? 'review in progress… press q or Ctrl-C to exit'
        : state
          ? [
              `${selected.size}/${allItems.length} selected`,
              canPost && prLabel
                ? `PR ${prLabel} ready`
                : prLabel
                  ? `PR ${prLabel} (push clean commit to post)`
                  : 'local review',
              state.lastPost
                ? `last post: ${state.lastPost.mode} (${formatRelativeAge(state.lastPost.at, now())})`
                : undefined,
            ]
              .filter(Boolean)
              .join(' · ')
          : 'press r to run a review or q to quit';

    const statusRow =
      mode.kind === 'search'
        ? `  /${[...mode.query].slice(4 - cols).join('')}▏`
        : status
          ? `  ${fg(status.kind === 'ok' ? C.emerald : status.kind === 'err' ? C.coral : C.sky, clip(oneLine(status.text), cols - 4), status.kind === 'err', status.kind === 'ok' ? '32' : status.kind === 'err' ? '31' : '36')}`
          : `  ${fg(C.muted, clip(oneLine(defaultStatus), cols - 4), false, '2')}`;

    // Footer Row 2: Dynamic Keycap Bar (always keeps `? help` and `q quit` visible on the right!)
    const keycap = (k: string, d: string): string => `${fg(C.sky, k, true, '1;36')} ${fg(C.slate, d, false, '2')}`;
    const rightHintDefs: readonly [string, string][] =
      mode.kind === 'confirmPost' || mode.kind === 'search'
        ? []
        : mode.kind === 'help'
          ? [
              ['?/Esc', 'close'],
              ['q', 'quit'],
            ]
          : mode.kind === 'reviewing'
            ? [['q/Ctrl-C', 'exit']]
            : [
                ['?', 'help'],
                ['q', 'quit'],
              ];

    const leftHintDefs: readonly [string, string][] =
      mode.kind === 'search'
        ? [
            ['Enter', 'find title/file/why'],
            ['Esc', 'cancel'],
          ]
        : mode.kind === 'confirmPost'
          ? [
              ['y/Enter', 'confirm post'],
              ['n/Esc', 'cancel'],
            ]
          : mode.kind === 'help' || mode.kind === 'reviewing'
            ? []
            : [
                ...(allItems.length > 0
                  ? [
                      ['j/k', 'move'] as [string, string],
                      ['/', 'search'] as [string, string],
                      ...(search ? [['n/N', 'match'] as [string, string]] : []),
                      ...(lastTriage ? [['u', 'undo'] as [string, string]] : []),
                      ['Space', 'check'] as [string, string],
                      ...(options.onCopy ? [['y/Y', 'current/checked'] as [string, string]] : []),
                      ...(options.onOpenFinding && prLabel ? [['o', 'GitHub'] as [string, string]] : []),
                      [']b/[b', 'blocker'] as [string, string],
                      ...(canEditLocal && options.onFix ? [['f', 'fix(pi)'] as [string, string]] : []),
                      ...(canEditLocal && options.onEdit ? [['e', 'edit'] as [string, string]] : []),
                      ...(options.onCopy ? [['c', 'copy'] as [string, string]] : []),
                      ['d', 'dismiss'] as [string, string],
                      ['m', 'done'] as [string, string],
                    ]
                  : []),
                ...(canPost
                  ? [
                      ['s', 'summary'] as [string, string],
                      ...(allItems.length > 0 ? [['i', 'inline'] as [string, string]] : []),
                    ]
                  : []),
                ...(options.onReview ? [['r', 'rerun'] as [string, string]] : []),
              ];

    const rightKeys = rightHintDefs.length > 0 ? `${rightHintDefs.map(([k, d]) => keycap(k, d)).join('  ')}  ` : '';
    const leftBudget = Math.max(0, cols - visibleWidth(rightKeys) - 2);
    let leftKeys = ' ';
    for (const [k, d] of leftHintDefs) {
      const chip = ` ${keycap(k, d)} `;
      if (visibleWidth(leftKeys) + visibleWidth(chip) > leftBudget) break;
      leftKeys += chip;
    }
    const footerRow = joinRow(leftKeys, rightKeys, cols, C.barBg);

    let frameRows = [headerRow1, headerRow2, headerRow3, ...bodyRows, statusRow, footerRow];
    if (mode.kind === 'confirmPost') {
      frameRows = renderOverlay(frameRows, cols, rows, 'Confirm GitHub PR Post', buildConfirmModal(mode), C.amber);
    }

    io.write(`${SYNC_START}${HOME_CLEAR}${frameRows.slice(0, rows).join('\n')}${SYNC_END}`);
  };

  return new Promise<TuiOutcome>((resolve) => {
    let offKey = () => {};
    let offResize = () => {};
    let activeController: AbortController | undefined;

    const setOsc = (on: boolean): void => {
      if (!io.osc) return;
      if (on && !oscActive) {
        oscActive = true;
        io.write(OSC_PROGRESS_INDETERMINATE);
      } else if (!on && oscActive) {
        oscActive = false;
        io.write(OSC_PROGRESS_CLEAR);
      }
    };

    const stopTimer = (): void => {
      if (timer !== undefined) {
        unschedule(timer);
        timer = undefined;
      }
    };

    const startTimer = (): void => {
      if (timer !== undefined) return;
      timer = schedule(() => {
        if (mode.kind !== 'reviewing') return;
        dispatch({ type: 'reviewTick' });
        if (mode.kind === 'reviewing') render();
      }, TICK_MS);
    };

    const isClosed = (): boolean => mode.kind === 'closed';
    const isStale = (signal: AbortSignal): boolean => signal.aborted || isClosed();

    const beginGeneration = (): AbortController => {
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      return controller;
    };

    const abortGeneration = (): void => {
      activeController?.abort();
      activeController = undefined;
    };

    const cleanupAndResolve = (): void => {
      stopTimer();
      setOsc(false);
      offKey();
      offResize();
      io.write(`${SYNC_START}${SHOW_CURSOR}${ALT_EXIT}${SYNC_END}`);
      resolve({
        ...(state ? { state } : {}),
        ...(lastPost ? { lastPost } : {}),
        ...(emptyMessage ? { emptyMessage } : {}),
        ...(movedMessage ? { movedMessage } : {}),
        ...(untracked > 0 ? { untracked } : {}),
      });
    };

    const persistState = async (next: ReviewState): Promise<string | undefined> => {
      state = next;
      try {
        await options.onSaveState?.(next);
        return undefined;
      } catch (error) {
        return `failed to save state: ${error instanceof Error ? error.message : String(error)}`;
      }
    };

    const runReviewEffect = async (fresh: boolean): Promise<void> => {
      if (!options.onReview) {
        dispatch({ type: 'reviewFinished' });
        if (!isClosed()) render();
        return;
      }
      const controller = beginGeneration();
      status = undefined;
      setOsc(true);
      startTimer();
      render();
      try {
        const runResult = await options.onReview({
          fresh,
          signal: controller.signal,
          onProgress: (event) => {
            if (isStale(controller.signal) || mode.kind !== 'reviewing') return;
            dispatch({ type: 'reviewProgress', event, at: now() });
            if (mode.kind === 'reviewing') render();
          },
        });
        if (isStale(controller.signal)) return;
        emptyMessage = runResult.emptyMessage;
        untracked = runResult.untracked ?? runResult.state?.result.scope?.untracked ?? 0;
        movedMessage = runResult.movedMessage;
        const pr = runResult.state?.target.pr;
        prLabel = runResult.prLabel ?? (pr ? `${pr.repo}#${pr.number}` : undefined);
        postAs = runResult.postAs;
        if (runResult.canPost !== undefined) canPost = runResult.canPost && Boolean(options.onPost);
        if (runResult.staleness !== undefined) staleness = runResult.staleness;
        if (runResult.state) {
          syncFromState(runResult.state, true);
          staleness = runResult.staleness ?? { stale: false, changedFiles: 0, empty: false };
          status = {
            kind: 'ok',
            text:
              runResult.state.result.findings.length === 0
                ? `✓ review complete: ${runResult.state.result.score}/5, no findings`
                : `✓ review complete: ${runResult.state.result.score}/5 (${runResult.state.result.findings.length} ${runResult.state.result.findings.length === 1 ? 'finding' : 'findings'})`,
          };
          if (runResult.state.result.coverage.failed.length)
            status = { kind: 'err', text: 'Incomplete review. Press R to retry.' };
          else if (runResult.warning) status = { kind: 'err', text: runResult.warning };
        } else {
          syncFromState(undefined, true);
        }
      } catch (error) {
        if (!isStale(controller.signal)) {
          status = { kind: 'err', text: `✗ review failed: ${error instanceof Error ? error.message : String(error)}` };
        }
      } finally {
        if (activeController === controller) activeController = undefined;
        stopTimer();
        setOsc(false);
        dispatch({ type: 'reviewFinished' });
        if (!isClosed()) render();
      }
    };

    const executePost = async (postMode: PostMode, chosen: readonly Finding[]): Promise<void> => {
      if (!options.onPost || !state) {
        dispatch({ type: 'busyFinished' });
        if (!isClosed()) render();
        return;
      }
      const controller = beginGeneration();
      status = {
        kind: 'info',
        text:
          postMode === 'summary'
            ? `posting sticky summary comment${prLabel ? ` to ${prLabel}` : ''}…`
            : `posting ${chosen.length} inline ${chosen.length === 1 ? 'comment' : 'comments'}${prLabel ? ` to ${prLabel}` : ''}…`,
      };
      render();
      try {
        const posted = await options.onPost(postMode, chosen, state);
        if (isStale(controller.signal)) return;
        lastPost = posted;
        const nextState = withPostResult(state, posted, postMode === 'inline' ? chosen : [], new Date(now()));
        const saveError = await persistState(nextState);
        if (isStale(controller.signal)) return;
        if (saveError) {
          const postedLabel =
            posted.mode === 'summary'
              ? `${posted.updated ? 'updated' : 'posted'} summary comment`
              : `posted ${posted.posted} inline`;
          status = { kind: 'err', text: `${postedLabel}, but ${saveError}` };
        } else {
          status =
            posted.mode === 'summary'
              ? {
                  kind: 'ok',
                  text: `✓ ${posted.updated ? 'updated' : 'posted'} summary comment${posted.url ? `: ${posted.url}` : ''}`,
                }
              : {
                  kind: 'ok',
                  text: `✓ posted ${posted.posted} inline${posted.skipped ? `, ${posted.skipped} duplicate skipped` : ''}${posted.fallback ? `, ${posted.fallback} in summary` : ''}${posted.url ? `: ${posted.url}` : ''}`,
                };
        }
      } catch (error) {
        if (!isStale(controller.signal)) {
          status = { kind: 'err', text: `✗ post failed: ${error instanceof Error ? error.message : String(error)}` };
        }
      } finally {
        if (activeController === controller) activeController = undefined;
        dispatch({ type: 'busyFinished' });
        if (!isClosed()) render();
      }
    };

    const runEffect = (effect: TuiEffect): void => {
      switch (effect.type) {
        case 'abortActive':
          abortGeneration();
          break;
        case 'cleanupAndResolve':
          cleanupAndResolve();
          break;
        case 'runReview':
          void runReviewEffect(effect.fresh);
          break;
        case 'runPost':
          void executePost(effect.postMode, effect.chosen);
          break;
      }
    };

    const dispatch = (event: TuiEvent): boolean => {
      const next = transitionTui(mode, event);
      mode = next.state;
      for (const effect of next.effects) runEffect(effect);
      return next.handled;
    };

    const chosenFindings = (): Finding[] => {
      const checked = allItems.filter((f) => selected.has(findingFingerprint(f)));
      if (checked.length > 0) return checked;
      const current = visibleItems()[cursor];
      return current ? [current] : [];
    };

    const refreshAfterExternal = async (label: string, signal: AbortSignal): Promise<void> => {
      if (!state || !options.onRefresh) {
        status = { kind: 'info', text: `Returned from ${label}` };
        return;
      }
      try {
        const refreshed = await options.onRefresh(state);
        if (isStale(signal)) return;
        staleness = refreshed.staleness;
        if (refreshed.prLabel !== undefined) prLabel = refreshed.prLabel;
        if (refreshed.canPost !== undefined) canPost = refreshed.canPost && Boolean(options.onPost);
        status = refreshed.staleness.stale
          ? {
              kind: 'ok',
              text: `Returned from ${label} (${refreshed.staleness.changedFiles} ${refreshed.staleness.changedFiles === 1 ? 'file' : 'files'} changed) · press r to re-review`,
            }
          : { kind: 'info', text: `Returned from ${label} (no tracked changes detected)` };
      } catch (error) {
        if (isStale(signal)) return;
        status = {
          kind: 'err',
          text: `Returned from ${label} (could not check diff: ${error instanceof Error ? error.message : String(error)})`,
        };
      }
    };

    const runSuspended = async (label: string, fn: () => Promise<void>): Promise<void> => {
      if (!dispatch({ type: 'startExternal', label })) return;
      const controller = beginGeneration();
      try {
        if (io.suspend) await io.suspend(fn);
        else await fn();
        if (isStale(controller.signal)) return;
        dispatch({ type: 'externalReturned' });
        await refreshAfterExternal(label, controller.signal);
      } catch (error) {
        if (!isStale(controller.signal)) {
          status = {
            kind: 'err',
            text: `✗ ${label} failed: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
      } finally {
        if (activeController === controller) activeController = undefined;
        if (mode.kind === 'suspended') dispatch({ type: 'externalReturned' });
        dispatch({ type: 'refreshFinished' });
        if (!isClosed()) render();
      }
    };

    const toggleTriage = async (targetStatus: 'dismissed' | 'addressed' | 'undo'): Promise<void> => {
      if (!state) return;
      const undo = targetStatus === 'undo' ? lastTriage : undefined;
      const current = targetStatus === 'undo' ? undo?.finding : visibleItems()[cursor];
      if (!current) return;
      if (!dispatch({ type: 'startBusy', op: 'triage' })) return;
      const controller = beginGeneration();
      try {
        const fp = findingFingerprint(current);
        const currentStatus = findingStatus(state, current);
        const nextStatus =
          targetStatus === 'undo' ? undo!.previous : currentStatus === targetStatus ? 'open' : targetStatus;
        lastTriage = undo ? undefined : { finding: current, previous: currentStatus, checked: selected.has(fp) };
        const nextTriage = { ...state.triage };
        if (nextStatus === 'open') delete nextTriage[fp];
        else nextTriage[fp] = nextStatus;
        if (undo?.checked) selected.add(fp);
        else if (undo || nextStatus !== 'open') selected.delete(fp);
        detailOffset = 0;
        const saveError = await persistState({ ...state, triage: nextTriage });
        if (isStale(controller.signal)) return;
        if (saveError) {
          status = { kind: 'err', text: saveError };
        } else {
          const label = nextStatus === 'open' ? 'reopened' : nextStatus;
          status = {
            kind: 'info',
            text: `${undo ? 'undid triage · ' : ''}${label}: ${oneLine(current.path)}:${current.line}`,
          };
        }
      } finally {
        if (activeController === controller) activeController = undefined;
        dispatch({ type: 'busyFinished' });
        if (!isClosed()) render();
      }
    };

    const runAction = async (op: 'copy' | 'open', action: () => Promise<void>, success: string): Promise<void> => {
      if (!dispatch({ type: 'startBusy', op })) return;
      const controller = beginGeneration();
      try {
        await action();
        if (isStale(controller.signal)) return;
        status = { kind: 'ok', text: success };
      } catch (error) {
        if (!isStale(controller.signal)) {
          status = {
            kind: 'err',
            text: `✗ ${op} failed: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
      } finally {
        if (activeController === controller) activeController = undefined;
        dispatch({ type: 'busyFinished' });
        if (!isClosed()) render();
      }
    };

    const jump = (direction: 1 | -1, blocker: boolean): void => {
      const items = visibleItems();
      const query = search.toLowerCase();
      const label = blocker ? 'blocker' : `/${search}`;
      for (let step = 1; step <= items.length; step++) {
        const index = (cursor + direction * step + items.length) % items.length;
        const item = items[index]!;
        const matches = blocker
          ? counts(item) && (item.priority === 'P0' || item.priority === 'P1')
          : [item.title, item.path, item.why].some((field) => oneLine(field).toLowerCase().includes(query));
        if (!matches) continue;
        cursor = index;
        detailOffset = 0;
        status = { kind: 'info', text: label };
        render();
        return;
      }
      status = {
        kind: 'info',
        text: blocker ? 'no blockers in this filter' : `no matches for ${label} in this filter`,
      };
      render();
    };

    const onKey = (key: string): void => {
      if (key === '\u0003') {
        dispatch({ type: 'quit' });
        return;
      }

      if (mode.kind === 'reviewing') {
        if (key === 'q') dispatch({ type: 'quit' });
        return;
      }
      if (mode.kind === 'busy' || mode.kind === 'suspended' || mode.kind === 'refreshing' || mode.kind === 'closed') {
        return;
      }
      if (mode.kind === 'confirmPost') {
        if (key === 'y' || key === 'Y' || key === '\r' || key === '\n') {
          dispatch({ type: 'confirmPost' });
          return;
        }
        if (key === 'n' || key === 'N' || key === '\u001b' || key === 'q') {
          dispatch({ type: 'closeModal' });
          status = { kind: 'info', text: 'cancelled posting' };
          render();
        }
        return;
      }
      if (mode.kind === 'help') {
        if (key === '?' || key === '\u001b' || key === 'q') {
          dispatch({ type: 'closeModal' });
          render();
        }
        return;
      }

      if (mode.kind === 'search') {
        if (key === '\u001b') dispatch({ type: 'closeModal' });
        else if (key === '\r' || key === '\n') {
          search = mode.query.trim();
          dispatch({ type: 'closeModal' });
          status = undefined;
          if (search) return jump(1, false);
        } else if (key === '\u007f' || key === '\b') {
          dispatch({ type: 'search', query: [...mode.query].slice(0, -1).join('') });
        } else if (!/\p{Cc}/u.test(key)) {
          dispatch({ type: 'search', query: mode.query + key });
        }
        render();
        return;
      }

      // mode.kind === 'browsing'
      const chord = prefix + key;
      prefix = '';
      if (chord === ']b' || chord === '[b') return jump(chord === ']b' ? 1 : -1, true);
      if (key === ']' || key === '[') {
        prefix = key;
        return;
      }
      if (key === '/') {
        dispatch({ type: 'search', query: '' });
        render();
        return;
      }
      if (key === 'n' || key === 'N') {
        if (search) return jump(key === 'n' ? 1 : -1, false);
        status = { kind: 'info', text: 'press / to search first' };
        render();
        return;
      }
      if (key === '?') {
        dispatch({ type: 'openHelp' });
        render();
        return;
      }
      if (key === 'q' || key === '\u001b') {
        dispatch({ type: 'quit' });
        return;
      }

      if (key === 'r' && options.onReview) {
        dispatch({ type: 'startReview', fresh: false, startedAt: now() });
        return;
      }
      if (key === 'R' && options.onReview) {
        dispatch({ type: 'startReview', fresh: true, startedAt: now() });
        return;
      }

      // Filter tabs
      if (key === '\t') {
        filter = filter === 'all' ? 'open' : filter === 'open' ? 'handled' : 'all';
        cursor = 0;
        listOffset = 0;
        detailOffset = 0;
        render();
        return;
      }
      if (key === '1' || key === '2' || key === '3') {
        filter = key === '1' ? 'all' : key === '2' ? 'open' : 'handled';
        cursor = 0;
        listOffset = 0;
        detailOffset = 0;
        render();
        return;
      }

      const items = visibleItems();

      // Navigation
      if (key === 'j' || key === '\u001b[B') {
        if (cursor < items.length - 1) {
          cursor += 1;
          detailOffset = 0;
          render();
        }
        return;
      }
      if (key === 'k' || key === '\u001b[A') {
        if (cursor > 0) {
          cursor -= 1;
          detailOffset = 0;
          render();
        }
        return;
      }
      if (key === 'g' || key === '\u001b[H' || key === '\u001b[1~') {
        cursor = 0;
        detailOffset = 0;
        render();
        return;
      }
      if (key === 'G' || key === '\u001b[F' || key === '\u001b[4~') {
        cursor = Math.max(0, items.length - 1);
        detailOffset = 0;
        render();
        return;
      }
      if (key === '\u001b[6~' || key === '\u0004' || key === 'J') {
        detailOffset += 6;
        render();
        return;
      }
      if (key === '\u001b[5~' || key === '\u0015' || key === 'K') {
        detailOffset = Math.max(0, detailOffset - 6);
        render();
        return;
      }

      // Selection
      if (key === ' ' && items[cursor]) {
        const fp = findingFingerprint(items[cursor]!);
        if (selected.has(fp)) selected.delete(fp);
        else selected.add(fp);
        render();
        return;
      }
      if (key === 'a' && items.length > 0) {
        const allChecked = items.every((item) => selected.has(findingFingerprint(item)));
        for (const item of items) {
          const fp = findingFingerprint(item);
          if (allChecked) selected.delete(fp);
          else selected.add(fp);
        }
        render();
        return;
      }

      // Triage
      if (key === 'u') {
        if (lastTriage) void toggleTriage('undo');
        else {
          status = { kind: 'info', text: 'no triage to undo' };
          render();
        }
        return;
      }
      if (key === 'd') {
        void toggleTriage('dismissed');
        return;
      }
      if (key === 'm') {
        void toggleTriage('addressed');
        return;
      }

      // Address actions
      if (key === 'f') {
        if (!canEditLocal || !options.onFix) {
          status = {
            kind: 'err',
            text: 'cannot fix in place inside a temporary PR checkout -- check out the branch locally',
          };
          render();
          return;
        }
        const targetFindings = chosenFindings();
        if (targetFindings.length === 0) {
          status = { kind: 'err', text: 'no finding selected to fix' };
          render();
          return;
        }
        const prompt = formatFixPrompt(targetFindings, {
          targetLabel: options.targetLabel,
          ...(prLabel ? { prLabel } : {}),
        });
        void runSuspended('pi', () => options.onFix!(targetFindings, prompt));
        return;
      }
      if (key === 'e') {
        if (!canEditLocal || !options.onEdit) {
          status = {
            kind: 'err',
            text: 'cannot edit files inside a temporary PR checkout -- check out the branch locally',
          };
          render();
          return;
        }
        const current = items[cursor];
        if (!current) return;
        void runSuspended('editor', () => options.onEdit!(current));
        return;
      }
      const current = items[cursor];
      if (key === 'o') {
        const { onOpenFinding } = options;
        const review = state;
        if (!review || !current) return;
        if (!prLabel || !onOpenFinding) {
          status = { kind: 'err', text: 'opening on GitHub requires an available PR' };
          render();
          return;
        }
        void runAction('open', () => onOpenFinding(current, review), '✓ opened current finding on GitHub');
        return;
      }
      const { onCopy } = options;
      if ((key === 'c' || key === 'y' || key === 'Y') && onCopy) {
        const targetFindings =
          key === 'c'
            ? chosenFindings()
            : key === 'Y'
              ? items.filter((item) => selected.has(findingFingerprint(item)))
              : current
                ? [current]
                : [];
        if (targetFindings.length === 0) {
          status = {
            kind: 'err',
            text: key === 'Y' ? 'no checked findings in this filter' : 'no finding selected to copy',
          };
          render();
          return;
        }
        const prompt = formatFixPrompt(targetFindings, {
          targetLabel: options.targetLabel,
          ...(prLabel ? { prLabel } : {}),
        });
        void runAction(
          'copy',
          () => onCopy(targetFindings, prompt),
          `✓ copied fix prompt for ${targetFindings.length} ${targetFindings.length === 1 ? 'finding' : 'findings'} to clipboard`,
        );
        return;
      }

      // PR posting
      if (key === 's') {
        if (!canPost || !options.onPost || !state) {
          status = { kind: 'err', text: 'PR posting unavailable (push a clean branch with an open PR, or pass --pr)' };
          render();
          return;
        }
        dispatch({ type: 'openConfirmPost', postMode: 'summary', chosen: [] });
        render();
        return;
      }
      if (key === 'i') {
        if (!canPost || !options.onPost || !state) {
          status = { kind: 'err', text: 'PR posting unavailable (push a clean branch with an open PR, or pass --pr)' };
          render();
          return;
        }
        const chosen = allItems.filter((item) => selected.has(findingFingerprint(item)));
        if (chosen.length === 0) {
          status = {
            kind: 'err',
            text: 'check at least one finding with Space first (or press s for a summary comment)',
          };
          render();
          return;
        }
        dispatch({ type: 'openConfirmPost', postMode: 'inline', chosen });
        render();
      }
    };

    io.write(`${SYNC_START}${ALT_ENTER}${HIDE_CURSOR}${SYNC_END}`);
    offKey = io.onKey(onKey);
    offResize =
      io.onResize?.(() => {
        if (mode.kind !== 'closed' && mode.kind !== 'suspended' && mode.kind !== 'refreshing') render();
      }) ?? (() => {});

    if (!state && !emptyMessage && options.onReview) {
      dispatch({ type: 'startReview', fresh: false, startedAt: now() });
    } else {
      render();
    }
  });
}

/** Open the interactive TUI on the real process stdin/stdout TTY, restoring raw mode cleanly on exit and across subprocesses. */
export function ttyTui(options: Omit<TuiOptions, 'io'> & { color: boolean }): Promise<TuiOutcome> {
  return withTty(options.color, (io) => runTui({ ...options, io }));
}

export function ttyDashboard(options: DashboardOptions & { color: boolean }): Promise<number | undefined> {
  return withTty(options.color, (io) => runDashboard(options, io));
}

async function withTty<T>(color: boolean, run: (io: TuiIO) => Promise<T>): Promise<T> {
  const { stdin, stdout } = process;
  const colorTerm = (process.env['COLORTERM'] ?? '').toLowerCase();
  const truecolor = color && (colorTerm === 'truecolor' || colorTerm === '24bit');
  const osc = Boolean(stdout.isTTY && !process.env['CI']);
  const wasRaw = stdin.isRaw;
  let activeKeyHandler: ((key: string) => void) | undefined;
  let activeResizeHandler: (() => void) | undefined;

  const enterRaw = (): void => {
    stdin.setRawMode?.(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    if (activeKeyHandler) stdin.on('data', activeKeyHandler);
  };
  const leaveRaw = (): void => {
    if (activeKeyHandler) stdin.off('data', activeKeyHandler);
    stdin.setRawMode?.(Boolean(wasRaw));
    stdin.pause();
  };

  enterRaw();
  try {
    return await run({
      write: (chunk) => {
        stdout.write(chunk);
      },
      size: () => ({ cols: stdout.columns || 120, rows: stdout.rows || 32 }),
      color,
      truecolor,
      osc,
      onKey: (handler) => {
        activeKeyHandler = handler;
        stdin.on('data', handler);
        return () => {
          if (activeKeyHandler === handler) activeKeyHandler = undefined;
          stdin.off('data', handler);
        };
      },
      onResize: (handler) => {
        activeResizeHandler = handler;
        stdout.on('resize', handler);
        return () => {
          if (activeResizeHandler === handler) activeResizeHandler = undefined;
          stdout.off('resize', handler);
        };
      },
      suspend: async (fn) => {
        if (activeResizeHandler) stdout.off('resize', activeResizeHandler);
        leaveRaw();
        stdout.write(`${SYNC_START}${SHOW_CURSOR}${ALT_EXIT}${SYNC_END}`);
        try {
          return await fn();
        } finally {
          stdout.write(`${SYNC_START}${ALT_ENTER}${HIDE_CURSOR}${SYNC_END}`);
          enterRaw();
          if (activeResizeHandler) stdout.on('resize', activeResizeHandler);
        }
      },
    });
  } finally {
    if (activeResizeHandler) stdout.off('resize', activeResizeHandler);
    leaveRaw();
  }
}
