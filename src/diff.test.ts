import { describe, expect, it } from 'vitest';
import {
  anchored,
  annotateDiff,
  diffSnippet,
  editedLines,
  inDiffHunk,
  lineAnchor,
  parseDiff,
  reviewedLines,
} from './diff.js';

const MODIFIED = `diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -10,4 +10,5 @@ export function run() {
 const a = 1;
--- a removed line that looks like a header
+const b = 2;
+const c = 3;
 return a;
@@ -40 +41,2 @@
-old();
+next();
+more();
`;

const ADDED = `diff --git a/src/new.ts b/src/new.ts
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,2 @@
+export const x = 1;
+export const y = 2;
`;

const DELETED = `diff --git a/src/gone.ts b/src/gone.ts
deleted file mode 100644
index 4444444..0000000
--- a/src/gone.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-export const x = 1;
-export const y = 2;
`;

const RENAMED = `diff --git a/src/old name.ts b/src/new name.ts
similarity index 100%
rename from src/old name.ts
rename to src/new name.ts
`;

const BINARY = `diff --git a/logo.png b/logo.png
index 5555555..6666666 100644
Binary files a/logo.png and b/logo.png differ
`;

describe('parseDiff', () => {
  it('reads each file, its hunks on the new side, and its own section of the diff', () => {
    const files = parseDiff(MODIFIED + ADDED);
    expect(files.map((file) => file.path)).toEqual(['src/app.ts', 'src/new.ts']);
    expect(files[0]?.hunks).toEqual([
      { start: 10, lines: 5 },
      { start: 41, lines: 2 },
    ]);
    expect(files[1]?.hunks).toEqual([{ start: 1, lines: 2 }]);
    expect(files[0]?.text).toBe(MODIFIED);
  });

  it('does not take a removed line that starts with "-- " for a path', () => {
    expect(parseDiff(MODIFIED)[0]?.path).toBe('src/app.ts');
  });

  it('names a deleted file by its old path', () => {
    expect(parseDiff(DELETED)).toMatchObject([{ path: 'src/gone.ts', deleted: true }]);
  });

  it('names a renamed file by its new path, and handles files with no hunks', () => {
    expect(parseDiff(RENAMED + BINARY)).toMatchObject([
      { path: 'src/new name.ts', oldPath: 'src/old name.ts', hunks: [] },
      { path: 'logo.png', hunks: [] },
    ]);
  });

  it('keeps a path that contains " b/" when no +++ line names it', () => {
    const mode = 'diff --git a/src/ b/run.sh b/src/ b/run.sh\nold mode 100644\nnew mode 100755\n';
    expect(parseDiff(mode)[0]?.path).toBe('src/ b/run.sh');
  });

  it('ignores text before the first file', () => {
    expect(parseDiff(`warning: something\n${ADDED}`)).toHaveLength(1);
    expect(parseDiff('')).toEqual([]);
  });

  it('keeps a hash through a rebase and changes it when a hunk changes', () => {
    const rebased = MODIFIED.replace('index 1111111..2222222', 'index aaaaaaa..bbbbbbb');
    const edited = MODIFIED.replace('+const c = 3;', '+const c = 4;');
    const hash = (diff: string): string | undefined => parseDiff(diff)[0]?.hash;
    expect(hash(rebased)).toBe(hash(MODIFIED));
    expect(hash(edited)).not.toBe(hash(MODIFIED));
    // A mode change has no hunk of its own, so the same hunks with a new mode are a different change.
    const chmod = MODIFIED.replace('index 1111111', 'old mode 100755\nnew mode 100644\nindex 1111111');
    expect(parseDiff(chmod)).toMatchObject([{ path: 'src/app.ts', hunks: [{ start: 10 }, { start: 41 }] }]);
    expect(hash(chmod)).not.toBe(hash(MODIFIED));
    // A binary file has no hunks, so its blob ids are all that tell two versions apart.
    expect(hash(BINARY.replace('6666666', '7777777'))).not.toBe(hash(BINARY));
  });
});

describe('annotateDiff', () => {
  it('prefixes added, removed and context lines across hunks without touching headers', () => {
    const annotated = annotateDiff(MODIFIED);
    expect(annotated).toContain(
      'diff --git a/src/app.ts b/src/app.ts\nindex 1111111..2222222 100644\n--- a/src/app.ts\n+++ b/src/app.ts',
    );
    expect(annotated).toContain(
      [
        '@@ -10,4 +10,5 @@ export function run() {',
        '[OLD:10,NEW:10]  const a = 1;',
        '[OLD:11] --- a removed line that looks like a header',
        '[NEW:11] +const b = 2;',
        '[NEW:12] +const c = 3;',
        '[OLD:12,NEW:13]  return a;',
      ].join('\n'),
    );
    expect(annotated).toContain(
      ['@@ -40 +41,2 @@', '[OLD:40] -old();', '[NEW:41] +next();', '[NEW:42] +more();'].join('\n'),
    );
  });

  it('handles added, deleted, binary, renamed and no-newline markers cleanly', () => {
    expect(annotateDiff(ADDED)).toContain('[NEW:1] +export const x = 1;\n[NEW:2] +export const y = 2;');
    expect(annotateDiff(DELETED)).toContain('[OLD:1] -export const x = 1;\n[OLD:2] -export const y = 2;');
    expect(annotateDiff(RENAMED + BINARY)).toBe(RENAMED + BINARY);

    const noNewline = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1 +1 @@',
      '-old',
      '\\ No newline at end of file',
      '+new',
      '\\ No newline at end of file',
      '',
    ].join('\n');
    expect(annotateDiff(noNewline)).toContain(
      ['[OLD:1] -old', '\\ No newline at end of file', '[NEW:1] +new', '\\ No newline at end of file'].join('\n'),
    );
  });

  it('resets hunk state between files in a multi-file diff', () => {
    const multi = annotateDiff(MODIFIED + RENAMED + ADDED);
    expect(multi).toContain('rename from src/old name.ts\nrename to src/new name.ts');
    expect(multi).toContain('[NEW:1] +export const x = 1;');
  });
});

describe('anchored', () => {
  const [file] = parseDiff(MODIFIED);
  const [gone] = parseDiff(DELETED);

  it('accepts a line in or near a hunk and rejects one far from every hunk', () => {
    if (!file || !gone) throw new Error('fixture did not parse');
    expect(anchored(file, 12)).toBe(true);
    expect(anchored(file, 24)).toBe(true);
    expect(anchored(file, 25, 0)).toBe(false);
    expect(anchored(file, 200)).toBe(false);
    expect(anchored(gone, 1)).toBe(true);
  });

  it('rejects a line that is not a positive whole number, even on a new or deleted file', () => {
    const [added] = parseDiff(ADDED);
    if (!added || !gone) throw new Error('fixture did not parse');
    for (const line of [0, -3, 1.5, Number.NaN]) {
      expect(anchored(added, line)).toBe(false);
      expect(anchored(gone, line)).toBe(false);
    }
    expect(anchored(added, 1)).toBe(true);
  });

  it('accepts any line of a file the diff shows no lines of', () => {
    // A rename with no edits can still break whatever opens the old path, and there is no hunk to point at.
    for (const file of parseDiff(RENAMED + BINARY)) {
      expect(file.hunks).toEqual([]);
      expect(anchored(file, 7)).toBe(true);
      expect(anchored(file, 0)).toBe(false);
    }
  });
});

describe('inDiffHunk and diffSnippet', () => {
  const [file] = parseDiff(MODIFIED);
  const [gone] = parseDiff(DELETED);

  it('requires lines strictly inside a new-side hunk for inline PR comments', () => {
    if (!file || !gone) throw new Error('fixture did not parse');
    expect(inDiffHunk(file, 10)).toBe(true);
    expect(inDiffHunk(file, 11)).toBe(true);
    expect(inDiffHunk(file, 9)).toBe(false);
    expect(inDiffHunk(file, 25)).toBe(false);
    expect(inDiffHunk(gone, 1)).toBe(false);
  });

  it('extracts a bounded diff snippet centered around the target line', () => {
    if (!file) throw new Error('fixture did not parse');
    const lines = diffSnippet(file, 11, 2);
    expect(lines.some((line) => line.isTarget && line.newLine === 11)).toBe(true);
    expect(lines.length).toBeLessThanOrEqual(5);
  });

  it('produces shift-invariant line anchors that distinguish adjacent and repeated lines', () => {
    const dupDiff = [
      'diff --git a/src/d.ts b/src/d.ts',
      '--- a/src/d.ts',
      '+++ b/src/d.ts',
      '@@ -10,3 +10,5 @@',
      ' function run() {',
      '+  validate(input);',
      '+  validate(input);',
      '   return ok;',
      ' }',
      '',
    ].join('\n');
    const [orig] = parseDiff(dupDiff);
    const [shifted] = parseDiff(dupDiff.replace('@@ -10,3 +10,5 @@', '@@ -25,3 +25,5 @@'));
    if (!orig || !shifted) throw new Error('fixture did not parse');
    // Line shift above the hunk keeps identical anchors.
    expect(lineAnchor(orig, 11)).toBe(lineAnchor(shifted, 26));
    expect(lineAnchor(orig, 13)).toBe(lineAnchor(shifted, 28));
    // Repeated identical lines in the same file still get distinct occurrence anchors.
    expect(lineAnchor(orig, 11)).not.toBe(lineAnchor(orig, 12));
    // Adjacent distinct lines stay distinct.
    expect(lineAnchor(orig, 12)).not.toBe(lineAnchor(orig, 13));
  });
});

describe('editedLines', () => {
  const file = (lines: string[], header = '@@ -1,0 +1,9 @@') =>
    parseDiff(`diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n${header}\n${lines.join('\n')}\n`)[0]!;
  const since = (before: string[], after: string[]) => editedLines(file(after), reviewedLines(file(before)));

  it('is every changed line when nothing was reviewed before', () => {
    expect(editedLines(file(['+a', ' b', '+c']), undefined)).toEqual([1, 3]);
  });

  it('ignores where lines are and the code further out', () => {
    const near = [' x', ' y', ' z', '+a', '+b', ' end'];
    const before = reviewedLines(file([' far', ...near], '@@ -1,5 +1,7 @@'));
    expect(editedLines(file([' other', ...near], '@@ -80,5 +90,7 @@'), before)).toEqual([]);
  });

  it('sees a line moved past code that did not change', () => {
    expect(since(['+guard', ' write', ' end'], [' write', '+guard', ' end'])).toEqual([2]);
    // Even when the lines right next to it are the same.
    expect(since([' ', '+guard', ' ', ' write', ' ', ' end'], [' ', ' write', ' ', '+guard', ' ', ' end'])).toEqual([
      4,
    ]);
    // Only the ends of a block are tied to their neighbors, so the rest of it stays reviewed.
    const block = Array.from({ length: 20 }, (_, i) => `+line${i}`);
    expect(since([' x', ...block], [' y', ...block])).toEqual([2, 3]);
  });

  it('sees a final newline go', () => {
    expect(since(['+a', '+b'], ['+a', '+b', '\\ No newline at end of file'])).toEqual([2]);
  });

  it('finds added, changed, moved and removed lines', () => {
    expect(since(['+a', '+b', '+c'], ['+a', '+new', '+b', '+c'])).toEqual([2]);
    expect(since(['+a', '+b', '+c'], ['+a', '+B', '+c'])).toEqual(expect.arrayContaining([2]));
    expect(since(['+a', '+b', '+c', '+d'], ['+a', '+c', '+b', '+d']).length).toBeGreaterThan(0);
    expect(since(['+a', '+b', '+c'], ['+a', '+c'])).toEqual([1, 2]);
    // A base line the change now deletes.
    expect(since(['+a', ' b', '+c'], ['+a', '-b', '+c'])).toContain(2);
  });
});
