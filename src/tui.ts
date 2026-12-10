import { diffSnippet, parseDiff, type ChangedFile } from './diff.js';
import type { PostMode, PostResult } from './post.js';
import { counts } from './score.js';
import type { Finding, Result } from './types.js';

const ALT_ENTER = '\u001b[?1049h';
const ALT_EXIT = '\u001b[?1049l';
const HIDE_CURSOR = '\u001b[?25l';
const SHOW_CURSOR = '\u001b[?25h';
const SYNC_START = '\u001b[?2026h';
const SYNC_END = '\u001b[?2026l';
const HOME_CLEAR = '\u001b[H\u001b[2J';

const RANK = { P0: 0, P1: 1, P2: 2 } as const;

const oneLine = (text: string): string =>
  text
    .replace(/\s+/g, ' ')
    .replace(/\p{Cc}/gu, '')
    .trim();

const ordered = (findings: readonly Finding[]): Finding[] => {
  const logic = findings.filter(counts);
  const notes = findings.filter((finding) => !counts(finding));
  const byRank = (a: Finding, b: Finding): number =>
    RANK[a.priority] - RANK[b.priority] || a.path.localeCompare(b.path) || a.line - b.line;
  return [...logic.sort(byRank), ...notes.sort(byRank)];
};

const clip = (text: string, max: number): string => {
  if (max <= 0) return '';
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, Math.max(0, max - 1)).join('')}…`;
};

function wrap(text: string, width: number, indent = ''): string[] {
  const limit = Math.max(20, width);
  const words = text.split(' ').filter(Boolean);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    if (!line) line = word;
    else if (indent.length + line.length + 1 + word.length <= limit) line += ` ${word}`;
    else {
      lines.push(`${indent}${line}`);
      line = word;
    }
  }
  if (line) lines.push(`${indent}${line}`);
  return lines;
}

const short = (head: string): string => head.replace(/^([0-9a-f]{12})[0-9a-f]{28}(?![0-9a-f])/i, '$1');

export interface TuiIO {
  write(chunk: string): void;
  size(): { cols: number; rows: number };
  color: boolean;
  truecolor: boolean;
  /** Subscribe to raw UTF-8 key chunks; return an unsubscribe callback. */
  onKey(handler: (key: string) => void): () => void;
  /** Subscribe to terminal resizes; return an unsubscribe callback. */
  onResize?(handler: () => void): () => void;
}

export interface TuiOptions {
  result: Result;
  diff: string;
  /** Human-readable PR label (e.g. `owner/repo#42`) when posting is available. */
  prLabel?: string;
  /** Callback invoked when the user presses `s` (summary) or `i` (inline) to post directly to the PR. */
  onPost?: (mode: PostMode, selected: readonly Finding[]) => Promise<PostResult>;
  io: TuiIO;
}

export interface TuiOutcome {
  lastPost?: PostResult;
}

/**
 * Zero-dependency interactive terminal UI for browsing findings, inspecting diff context,
 * selecting findings to post inline, and posting comments directly to a GitHub PR.
 */
export function runTui(options: TuiOptions): Promise<TuiOutcome> {
  const { result, io, onPost, prLabel } = options;
  const items = ordered(result.findings);
  const byPath = new Map<string, ChangedFile>(parseDiff(options.diff).map((file) => [file.path, file]));
  // Default selection: all counted logic findings checked, syntax/style notes unchecked.
  const selected = new Set<number>(items.flatMap((item, index) => (counts(item) ? [index] : [])));

  let cursor = 0;
  let listOffset = 0;
  let detailOffset = 0;
  let busy = false;
  let showHelp = false;
  let pendingPost: { mode: PostMode; chosen: readonly Finding[] } | undefined;
  let status: { kind: 'info' | 'ok' | 'err'; text: string } | undefined;
  let lastPost: PostResult | undefined;

  const paint = (code: string, text: string): string => (io.color ? `\u001b[${code}m${text}\u001b[0m` : text);
  const rgb = (r: number, g: number, b: number, text: string, bold = false): string => {
    if (!io.color) return text;
    if (!io.truecolor) return paint(bold ? '1;36' : '36', text);
    return `\u001b[${bold ? '1;' : ''}38;2;${r};${g};${b}m${text}\u001b[0m`;
  };
  const scoreCode = result.score === 5 ? '1;32' : result.score === 4 ? '1;36' : result.score === 3 ? '1;33' : '1;31';
  const scoreVibe =
    result.score === 5
      ? 'ship it'
      : result.score === 4
        ? 'minor nits'
        : result.score === 3
          ? 'hold up'
          : result.score === 2
            ? 'needs fixes'
            : 'hard stop';
  const priorityCode = (priority: Finding['priority']): string =>
    priority === 'P0' ? '1;31' : priority === 'P1' ? '1;33' : '36';

  /** Expressive mascot face that reacts to the current finding or action. */
  const mascotFace = (current: Finding | undefined): string => {
    let face = '(◑_◑)';
    let eyeRgb: readonly [number, number, number] = [224, 242, 254];
    if (busy) {
      face = '(◉_◉)';
      eyeRgb = [56, 189, 248];
    } else if (status?.kind === 'ok') {
      face = '(⌐■_■)';
      eyeRgb = [74, 222, 128];
    } else if (status?.kind === 'err') {
      face = '(×_×)';
      eyeRgb = [248, 113, 113];
    } else if (pendingPost) {
      face = '(•_•)?';
      eyeRgb = [250, 204, 21];
    } else if (showHelp) {
      face = '(•_•)?';
      eyeRgb = [56, 189, 248];
    } else if (current && counts(current) && current.priority !== 'P2') {
      face = '(ಠ_ಠ)';
      eyeRgb = current.priority === 'P0' ? [248, 113, 113] : [250, 204, 21];
    } else if (current?.was) {
      face = '(◔_◔)';
      eyeRgb = [148, 163, 184];
    }
    if (!io.color) return face;
    if (!io.truecolor) return paint('1;36', face);
    return rgb(eyeRgb[0], eyeRgb[1], eyeRgb[2], face, true);
  };

  const detailLinesFor = (finding: Finding, cols: number): string[] => {
    const out: string[] = [];
    const width = Math.max(30, cols - 2);
    const kind = counts(finding) ? finding.priority : `${finding.type ?? 'note'}`;
    const tag = finding.was ? `  was ${finding.was}` : finding.check ? '  [verified]' : '';
    out.push(
      `  ${paint(priorityCode(finding.priority), kind)}  ${paint('1', clip(`${oneLine(finding.path)}:${finding.line}`, width - 16))}${
        tag ? paint(finding.was ? '2' : '32', tag) : ''
      }`,
    );
    out.push('');
    for (const line of wrap(oneLine(finding.title), width, '  ')) out.push(paint('1', line));
    const why = oneLine(finding.why);
    if (why) {
      out.push('');
      out.push(...wrap(why, width, '  '));
    }
    if (finding.check) {
      out.push('');
      for (const line of wrap(`second look: ${oneLine(finding.check)}`, width, '  ')) out.push(paint('2', line));
    }

    const file = byPath.get(finding.path);
    const snippet = file ? diffSnippet(file, finding.line, 4) : [];
    if (snippet.length > 0) {
      const boxWidth = Math.max(24, Math.min(width - 2, 92));
      const label = ` diff: ${clip(oneLine(finding.path), Math.max(10, boxWidth - 12))} `;
      const topFill = '─'.repeat(Math.max(1, boxWidth - label.length - 3));
      const frameColor = (text: string): string => (io.truecolor ? rgb(71, 85, 105, text) : paint('2', text));
      out.push('');
      out.push(`  ${frameColor(`╭─${label}${topFill}╮`)}`);
      for (const row of snippet) {
        const num = String(row.newLine ?? row.oldLine ?? '').padStart(4);
        const marker = row.isTarget ? (io.color ? rgb(56, 189, 248, '▸', true) : '>') : ' ';
        const sigil = row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' ';
        const codeBudget = Math.max(8, boxWidth - 13);
        const rawCode = clip(row.text.replace(/\t/g, '  '), codeBudget);
        const pad = ' '.repeat(Math.max(0, codeBudget - [...rawCode].length));
        const body = `${sigil} ${rawCode}${pad}`;
        const styledBody =
          row.kind === 'add'
            ? paint('32', body)
            : row.kind === 'del'
              ? paint('31', body)
              : row.isTarget
                ? paint('1', body)
                : paint('2', body);
        out.push(`  ${frameColor('│')} ${marker} ${paint('2', num)} ${styledBody} ${frameColor('│')}`);
      }
      out.push(`  ${frameColor(`╰${'─'.repeat(boxWidth - 2)}╯`)}`);
    }
    return out;
  };

  const keycap = (key: string, desc: string): string =>
    `${io.truecolor ? rgb(56, 189, 248, key, true) : paint('1;36', key)} ${paint('2', desc)}`;

  const helpLines = (cols: number): string[] => {
    const w = Math.max(30, cols - 4);
    const row = (key: string, desc: string): string => `  ${keycap(key.padEnd(10), clip(desc, Math.max(12, w - 12)))}`;
    return [
      `  ${paint('1', 'Keyboard shortcuts')}  ${paint('2', '(press ? or Esc to return)')}`,
      '',
      row('j / k / ↑↓', 'Move between findings and inspect each diff snippet'),
      row('PgUp / Dn', 'Scroll the detail pane (or Ctrl-u / Ctrl-d)'),
      ...(onPost
        ? [
            row('Space', 'Check or uncheck the highlighted finding for inline PR posting ([x])'),
            row('a', 'Check all findings, or uncheck all when everything is checked'),
            row('s', 'Post or update ONE sticky summary comment (score + table) on the PR (asks y/n)'),
            row('i', 'Post ONLY the [x] checked findings as inline PR review comments (asks y/n)'),
          ]
        : []),
      row('?', 'Toggle this help view'),
      row('q / Esc', 'Quit TUI and print the concise summary to your terminal scrollback'),
    ];
  };

  const render = (): void => {
    const { cols: rawCols, rows: rawRows } = io.size();
    const cols = Math.max(50, rawCols);
    const rows = Math.max(14, rawRows);
    const rule = paint('2', '─'.repeat(cols));

    const current = items[cursor];
    const wordmark = io.truecolor
      ? `${rgb(248, 250, 252, 'second', true)}${rgb(56, 189, 248, 'look', true)}`
      : `${paint('1', 'second')}${paint('1;36', 'look')}`;
    const brand = `${mascotFace(current)} ${wordmark}`;
    const score = `${paint(scoreCode, `${result.score}/5`)} ${paint('2', scoreVibe)}`;
    const metaPlain = [
      short(result.head),
      prLabel,
      result.impact ? `impact ${result.impact.level}/5 ${result.impact.band}` : undefined,
      `${cursor + 1}/${items.length}`,
    ]
      .filter(Boolean)
      .join(' · ');
    const header = `  ${brand}  ${score}  ${paint('2', clip(metaPlain, Math.max(12, cols - 38)))}`;

    // Reserve: 2 header lines + 1 mid rule + 1 bottom rule + 2 footer/status lines = 6 fixed lines.
    const available = Math.max(6, rows - 6);
    const listHeight = Math.min(items.length, Math.max(3, Math.floor(available * 0.38)));
    const detailHeight = Math.max(3, available - listHeight);

    if (cursor < listOffset) listOffset = cursor;
    if (cursor >= listOffset + listHeight) listOffset = cursor - listHeight + 1;

    const listRows: string[] = [];
    for (let i = listOffset; i < listOffset + listHeight; i++) {
      const item = items[i];
      if (!item) {
        listRows.push('');
        continue;
      }
      const isActive = i === cursor;
      const pointer = isActive ? (io.truecolor ? rgb(56, 189, 248, '▸', true) : paint('1;36', '▸')) : ' ';
      const box = onPost ? (selected.has(i) ? paint('32', '[x]') : paint('2', '[ ]')) + ' ' : '';
      const badgeText = counts(item) ? item.priority : (item.type ?? 'note');
      const badge = paint(priorityCode(item.priority), badgeText.padEnd(6));
      const where = `${oneLine(item.path)}:${item.line}`;
      const suffix = item.was ? ` (was ${item.was})` : item.check ? ' [verified]' : '';
      const plainBudget = Math.max(14, cols - (onPost ? 18 : 14));
      const summary = clip(`${where}  ${oneLine(item.title)}${suffix}`, plainBudget);
      const rawLine = `  ${pointer} ${box}${badge} ${isActive ? paint('1', summary) : summary}`;
      if (isActive && io.truecolor) {
        const visibleLen = 4 + (onPost ? 4 : 0) + 7 + [...summary].length;
        const padRight = ' '.repeat(Math.max(0, cols - visibleLen));
        // Re-apply row background after inner resets so the highlight bar stays continuous across the row.
        const bg = '\u001b[48;2;30;41;59m';
        listRows.push(`${bg}${rawLine.replaceAll('\u001b[0m', `\u001b[0m${bg}`)}${padRight}\u001b[0m`);
      } else {
        listRows.push(rawLine);
      }
    }

    const allDetail = showHelp
      ? helpLines(cols)
      : current
        ? detailLinesFor(current, cols)
        : [paint('2', '  no findings')];
    const maxDetailOffset = Math.max(0, allDetail.length - detailHeight);
    if (detailOffset > maxDetailOffset) detailOffset = maxDetailOffset;
    const detailRows = allDetail.slice(detailOffset, detailOffset + detailHeight);
    while (detailRows.length < detailHeight) detailRows.push('');

    const targetName = prLabel ?? 'the PR';
    const statusLine = pendingPost
      ? `  ${paint(
          '1;33',
          clip(
            pendingPost.mode === 'summary'
              ? `Post 1 sticky summary comment (score + table) to ${targetName}?  [y] post  [n] cancel`
              : `Post ${pendingPost.chosen.length} checked finding${pendingPost.chosen.length === 1 ? '' : 's'} as inline comments on ${targetName}?  [y] post  [n] cancel`,
            cols - 4,
          ),
        )}`
      : status
        ? `  ${paint(status.kind === 'ok' ? '32' : status.kind === 'err' ? '31' : '36', clip(status.text, cols - 4))}`
        : paint(
            '2',
            clip(
              onPost
                ? `  ${selected.size}/${items.length} checked [x] for inline PR comments on ${targetName} (press ? for key help)`
                : '  read-only local view (push branch or pass --pr to enable PR posting; press ? for help)',
              cols - 2,
            ),
          );
    const footer = pendingPost
      ? `  ${keycap('y/Enter', 'confirm post')}  ${keycap('n/Esc', 'cancel')}`
      : onPost
        ? `  ${keycap('j/k', 'move')}  ${keycap('Space', 'check')}  ${keycap('a', 'all/none')}  ${keycap('s', 'summary')}  ${keycap('i', 'inline')}  ${keycap('?', 'help')}  ${keycap('q', 'quit')}`
        : `  ${keycap('j/k', 'move')}  ${keycap('PgUp/Dn', 'scroll')}  ${keycap('?', 'help')}  ${keycap('q', 'quit')}`;

    const frame = [header, rule, ...listRows, rule, ...detailRows, rule, statusLine, footer].join('\n');
    io.write(`${SYNC_START}${HOME_CLEAR}${frame}${SYNC_END}`);
  };

  return new Promise<TuiOutcome>((resolve) => {
    let closed = false;
    let offKey = () => {};
    let offResize = () => {};

    const finish = (): void => {
      if (closed) return;
      closed = true;
      offKey();
      offResize();
      io.write(`${SYNC_START}${SHOW_CURSOR}${ALT_EXIT}${SYNC_END}`);
      resolve(lastPost ? { lastPost } : {});
    };

    const executePost = async (mode: PostMode, chosen: readonly Finding[]): Promise<void> => {
      if (!onPost || busy) return;
      busy = true;
      status = {
        kind: 'info',
        text:
          mode === 'summary'
            ? `posting sticky summary comment${prLabel ? ` to ${prLabel}` : ''}...`
            : `posting ${chosen.length} inline comment${chosen.length === 1 ? '' : 's'}${prLabel ? ` to ${prLabel}` : ''}...`,
      };
      render();
      try {
        const posted = await onPost(mode, chosen);
        lastPost = posted;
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
      } catch (error) {
        status = { kind: 'err', text: `✗ post failed: ${error instanceof Error ? error.message : String(error)}` };
      } finally {
        busy = false;
        if (!closed) render();
      }
    };

    const requestPost = (mode: PostMode): void => {
      if (!onPost || busy) return;
      const chosen = items.filter((_item, index) => selected.has(index));
      if (mode === 'inline' && chosen.length === 0) {
        status = {
          kind: 'err',
          text: 'check at least one finding with Space first (or press s for a summary comment)',
        };
        render();
        return;
      }
      pendingPost = { mode, chosen };
      render();
    };

    const onKey = (key: string): void => {
      if (key === '\u0003') {
        finish();
        return;
      }
      if (pendingPost) {
        const { mode, chosen } = pendingPost;
        if (key === 'y' || key === 'Y' || key === '\r' || key === '\n') {
          pendingPost = undefined;
          void executePost(mode, chosen);
          return;
        }
        if (key === 'n' || key === 'N' || key === '\u001b' || key === 'q') {
          pendingPost = undefined;
          status = { kind: 'info', text: 'cancelled posting' };
          render();
        }
        return;
      }
      if (key === '?') {
        showHelp = !showHelp;
        detailOffset = 0;
        render();
        return;
      }
      if (showHelp && key === '\u001b') {
        showHelp = false;
        detailOffset = 0;
        render();
        return;
      }
      if (key === 'q' || key === '\u001b') {
        finish();
        return;
      }
      if (key === 'j' || key === '\u001b[B') {
        if (cursor < items.length - 1) {
          cursor += 1;
          detailOffset = 0;
          showHelp = false;
          render();
        }
        return;
      }
      if (key === 'k' || key === '\u001b[A') {
        if (cursor > 0) {
          cursor -= 1;
          detailOffset = 0;
          showHelp = false;
          render();
        }
        return;
      }
      if (key === 'g' || key === '\u001b[H') {
        cursor = 0;
        detailOffset = 0;
        showHelp = false;
        render();
        return;
      }
      if (key === 'G' || key === '\u001b[F') {
        cursor = Math.max(0, items.length - 1);
        detailOffset = 0;
        showHelp = false;
        render();
        return;
      }
      if (key === '\u001b[6~' || key === '\u0004') {
        detailOffset += 5;
        render();
        return;
      }
      if (key === '\u001b[5~' || key === '\u0015') {
        detailOffset = Math.max(0, detailOffset - 5);
        render();
        return;
      }
      if (key === ' ' && onPost) {
        if (selected.has(cursor)) selected.delete(cursor);
        else selected.add(cursor);
        render();
        return;
      }
      if (key === 'a' && onPost) {
        if (selected.size === items.length) selected.clear();
        else items.forEach((_item, index) => selected.add(index));
        render();
        return;
      }
      if (key === 's' && onPost) {
        requestPost('summary');
        return;
      }
      if (key === 'i' && onPost) {
        requestPost('inline');
      }
    };

    io.write(`${SYNC_START}${ALT_ENTER}${HIDE_CURSOR}${SYNC_END}`);
    offKey = io.onKey(onKey);
    offResize = io.onResize?.(render) ?? (() => {});
    render();
  });
}

/** Open the interactive TUI on the real process stdin/stdout TTY, restoring raw mode cleanly on exit. */
export async function ttyTui(options: Omit<TuiOptions, 'io'> & { color: boolean }): Promise<TuiOutcome> {
  const { stdin, stdout } = process;
  const colorTerm = (process.env['COLORTERM'] ?? '').toLowerCase();
  const truecolor = options.color && (colorTerm === 'truecolor' || colorTerm === '24bit');
  const wasRaw = stdin.isRaw;
  stdin.setRawMode?.(true);
  stdin.resume();
  stdin.setEncoding('utf8');
  try {
    return await runTui({
      ...options,
      io: {
        write: (chunk) => {
          stdout.write(chunk);
        },
        size: () => ({ cols: stdout.columns || 100, rows: stdout.rows || 30 }),
        color: options.color,
        truecolor,
        onKey: (handler) => {
          stdin.on('data', handler);
          return () => {
            stdin.off('data', handler);
          };
        },
        onResize: (handler) => {
          stdout.on('resize', handler);
          return () => {
            stdout.off('resize', handler);
          };
        },
      },
    });
  } finally {
    stdin.setRawMode?.(Boolean(wasRaw));
    stdin.pause();
  }
}
