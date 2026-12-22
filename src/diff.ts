import { createHash } from 'node:crypto';

/** A hunk's range on the new side of the diff. */
export interface Hunk {
  start: number;
  lines: number;
}

export interface ChangedFile {
  /** The path after the change, or the old path of a deleted file. */
  path: string;
  /** For a rename, the path to read at the base commit. */
  oldPath?: string;
  deleted: boolean;
  hunks: Hunk[];
  /** This file's section of the diff, as given. */
  text: string;
  /** Covers the path, a mode change and the hunks with their line numbers, not blob ids, so it survives a rebase that leaves this file's hunks where they were. */
  hash: string;
}

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;
const MODE = /^(old|new|new file|deleted file) mode /;

/** `a/src/x.ts` -> `src/x.ts`; `/dev/null` -> undefined. */
function sidePath(value: string): string | undefined {
  const path = value.split('\t')[0] ?? '';
  return path === '/dev/null' ? undefined : path.replace(/^[a-z]\//, '');
}

/**
 * Split a unified diff into its files.
 * shortcut: expects unquoted paths and the default a/ b/ prefixes. Git quotes a name with a tab, newline, quote or backslash even under
 * `-c core.quotePath=false`, and a finding on such a file is set aside. Decode git's quoted form if that ever costs a real finding.
 */
export function parseDiff(diff: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  for (const text of diff.split(/^(?=diff --git )/m)) {
    if (!text.startsWith('diff --git ')) continue;
    const lines = text.split('\n');
    const firstHunk = lines.findIndex((line) => HUNK.test(line));
    // Only the header names paths: a removed line that starts with `-- ` also renders as `--- `.
    const header = firstHunk === -1 ? lines : lines.slice(0, firstHunk);
    // `a/X b/X`: when both sides name the same path, the second half is that path, even if it contains " b/".
    const sides = (lines[0] ?? '').slice('diff --git '.length);
    const half = sides.slice((sides.length + 5) / 2);
    let path = sides === `a/${half} b/${half}` ? half : (sides.split(' b/').pop() ?? '');
    let oldPath: string | undefined;
    let deleted = false;
    for (const line of header) {
      const rename = /^rename (from|to) (.+)$/.exec(line);
      if (line.startsWith('deleted file mode')) deleted = true;
      else if (rename?.[1] === 'from') oldPath = rename[2];
      else if (rename?.[1] === 'to') path = rename[2]!;
      else if (line.startsWith('--- ')) oldPath = sidePath(line.slice(4));
      else if (line.startsWith('+++ ')) path = sidePath(line.slice(4)) ?? path;
    }
    if (deleted && oldPath !== undefined) path = oldPath;
    const hunks: Hunk[] = [];
    for (const line of firstHunk === -1 ? [] : lines.slice(firstHunk)) {
      const match = HUNK.exec(line);
      if (match) hunks.push({ start: Number(match[2]), lines: match[3] === undefined ? 1 : Number(match[3]) });
    }
    // With no hunks (a binary file, a pure rename) the header is all there is, blob ids included.
    // With hunks, the header's mode lines still count: losing the executable bit is a change with no hunk of its own.
    const modes = header.filter((line) => MODE.test(line));
    const body = firstHunk === -1 ? text : [...modes, ...lines.slice(firstHunk)].join('\n');
    const hash = createHash('sha256')
      .update(`${path}\0${deleted ? 'deleted' : ''}\0${body}`)
      .digest('hex');
    files.push({ path, ...(oldPath && oldPath !== path ? { oldPath } : {}), deleted, hunks, text, hash });
  }
  return files;
}

/**
 * Prefix every diff line inside a hunk with its explicit line numbers: `[OLD:n]`, `[NEW:n]` or `[OLD:n,NEW:m]`.
 * Lets a reviewer copy the line number straight off the line instead of counting offsets from the hunk header.
 */
export function annotateDiff(text: string): string {
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  return text
    .split('\n')
    .map((line) => {
      if (line.startsWith('diff --git ')) {
        inHunk = false;
        return line;
      }
      const match = HUNK.exec(line);
      if (match) {
        oldLine = Number(match[1]);
        newLine = Number(match[2]);
        inHunk = true;
        return line;
      }
      if (!inHunk) return line;
      if (line.startsWith('+')) return `[NEW:${newLine++}] ${line}`;
      if (line.startsWith('-')) return `[OLD:${oldLine++}] ${line}`;
      if (line.startsWith(' ')) return `[OLD:${oldLine++},NEW:${newLine++}] ${line}`;
      return line;
    })
    .join('\n');
}

/**
 * True when `line` is on or near a changed hunk, the only place a review comment can attach.
 * The default slack matches the recall eval, where every labelled bug sat within 10 lines of a hunk.
 */
export function anchored(file: ChangedFile, line: number, slack = 10): boolean {
  if (!Number.isInteger(line) || line < 1) return false;
  // A deleted file, a pure rename and a binary file show no line on the new side, so the file itself is the anchor.
  if (file.deleted || file.hunks.length === 0) return true;
  return file.hunks.some(
    (hunk) => line >= hunk.start - slack && line <= hunk.start + Math.max(hunk.lines, 1) - 1 + slack,
  );
}

/**
 * True only when `line` sits strictly inside a new-side diff hunk (with zero slack).
 * Matches GitHub's inline PR review API requirement for `side: "RIGHT"` comments.
 */
export function inDiffHunk(file: ChangedFile, line: number): boolean {
  if (!Number.isInteger(line) || line < 1 || file.deleted || file.hunks.length === 0) return false;
  return file.hunks.some((hunk) => hunk.lines > 0 && line >= hunk.start && line < hunk.start + hunk.lines);
}

export interface DiffSnippetLine {
  oldLine?: number;
  newLine?: number;
  kind: 'add' | 'del' | 'ctx';
  text: string;
  isTarget: boolean;
}

const normalizeCodeLine = (text: string): string => text.trim().replace(/\s+/g, ' ');

/**
 * Extract a line-number-independent code anchor for `targetLine` inside `file`.
 * Survives line shifts above the hunk and LLM title rewording so finding identity stays stable across re-runs.
 */
export function lineAnchor(file: ChangedFile, targetLine: number): string {
  if (file.hunks.length === 0) return `file:${file.hash}`;
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  let hunkIndex = -1;
  const rows: { oldLine?: number; newLine?: number; kind: 'add' | 'del' | 'ctx'; norm: string; hunkIndex: number }[] =
    [];
  for (const raw of file.text.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      inHunk = false;
      continue;
    }
    const match = HUNK.exec(raw);
    if (match) {
      oldLine = Number(match[1]);
      newLine = Number(match[2]);
      inHunk = true;
      hunkIndex += 1;
      continue;
    }
    if (!inHunk) continue;
    if (raw.startsWith('+')) {
      rows.push({ newLine: newLine++, kind: 'add', norm: normalizeCodeLine(raw.slice(1)), hunkIndex });
    } else if (raw.startsWith('-')) {
      rows.push({ oldLine: oldLine++, kind: 'del', norm: normalizeCodeLine(raw.slice(1)), hunkIndex });
    } else if (raw.startsWith(' ')) {
      rows.push({
        oldLine: oldLine++,
        newLine: newLine++,
        kind: 'ctx',
        norm: normalizeCodeLine(raw.slice(1)),
        hunkIndex,
      });
    }
  }
  const hitIndex = rows.findIndex((row) => (file.deleted ? row.oldLine === targetLine : row.newLine === targetLine));
  if (hitIndex !== -1) {
    const hit = rows[hitIndex]!;
    let base = hit.norm;
    if (base.length < 12) {
      // Short/boilerplate lines like `}` or `return a;` include their nearest preceding non-empty line in the hunk.
      for (let i = hitIndex - 1; i >= 0 && rows[i]?.hunkIndex === hit.hunkIndex; i--) {
        if (rows[i]!.norm) {
          base = `${rows[i]!.norm}\n${base}`;
          break;
        }
      }
    }
    // Disambiguate repeated identical lines within the same file by occurrence order.
    let occurrence = 0;
    for (let i = 0; i < hitIndex; i++) {
      const prev = rows[i]!;
      let prevBase = prev.norm;
      if (prevBase.length < 12) {
        for (let j = i - 1; j >= 0 && rows[j]?.hunkIndex === prev.hunkIndex; j--) {
          if (rows[j]!.norm) {
            prevBase = `${rows[j]!.norm}\n${prevBase}`;
            break;
          }
        }
      }
      if (prevBase === base) occurrence += 1;
    }
    return `line:${base}#${occurrence}`;
  }
  // Outside the hunk (within anchor slack): tie to the nearest hunk's changed lines + relative offset from hunk start.
  let bestIndex = 0;
  let bestDist = Infinity;
  file.hunks.forEach((hunk, index) => {
    const end = hunk.start + Math.max(hunk.lines, 1) - 1;
    const dist = targetLine < hunk.start ? hunk.start - targetLine : targetLine > end ? targetLine - end : 0;
    if (dist < bestDist) {
      bestDist = dist;
      bestIndex = index;
    }
  });
  const hunk = file.hunks[bestIndex]!;
  const hunkLines = rows
    .filter((row) => row.hunkIndex === bestIndex && row.kind !== 'ctx')
    .map((row) => `${row.kind}:${row.norm}`)
    .join('\n');
  return `hunk:${hunkLines}@${targetLine - hunk.start}`;
}

/** Extract up to `radius` diff lines before and after `targetLine` (new-side) from a file's unified diff. */
export function diffSnippet(file: ChangedFile, targetLine: number, radius = 4): DiffSnippetLine[] {
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  const rows: DiffSnippetLine[] = [];
  for (const raw of file.text.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      inHunk = false;
      continue;
    }
    const match = HUNK.exec(raw);
    if (match) {
      oldLine = Number(match[1]);
      newLine = Number(match[2]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (raw.startsWith('+')) {
      const line = newLine++;
      rows.push({ newLine: line, kind: 'add', text: raw.slice(1), isTarget: line === targetLine });
    } else if (raw.startsWith('-')) {
      rows.push({ oldLine: oldLine++, kind: 'del', text: raw.slice(1), isTarget: false });
    } else if (raw.startsWith(' ')) {
      const line = newLine++;
      rows.push({ oldLine: oldLine++, newLine: line, kind: 'ctx', text: raw.slice(1), isTarget: line === targetLine });
    }
  }
  if (rows.length === 0) return [];
  let pivot = rows.findIndex((row) => row.isTarget);
  if (pivot === -1) {
    // Pick the row closest to targetLine so context findings near a hunk still show relevant code.
    let bestDist = Infinity;
    rows.forEach((row, index) => {
      const num = row.newLine ?? row.oldLine;
      if (num === undefined) return;
      const dist = Math.abs(num - targetLine);
      if (dist < bestDist) {
        bestDist = dist;
        pivot = index;
      }
    });
  }
  if (pivot === -1) pivot = 0;
  const start = Math.max(0, pivot - radius);
  const end = Math.min(rows.length, pivot + radius + 1);
  return rows.slice(start, end);
}
