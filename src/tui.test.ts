import { describe, expect, it } from 'vitest';
import type { PostMode, PostResult } from './post.js';
import { runTui } from './tui.js';
import type { Finding, Result } from './types.js';

const stripAnsi = (text: string): string => text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');

const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -10,3 +10,4 @@',
  ' const before = 1;',
  '+const added = 2;',
  ' const middle = 3;',
  ' const after = 4;',
  '',
].join('\n');

const sample = (): Result => ({
  version: 1,
  head: '1111111111111111111111111111111111111111',
  score: 3,
  findings: [
    {
      priority: 'P1',
      type: 'logic',
      path: 'src/a.ts',
      line: 11,
      title: 'Missing null guard',
      why: 'Throws when payload is missing.',
      lens: 'general',
      check: 'Line 11 accesses payload.id directly.',
    },
    {
      priority: 'P2',
      type: 'style',
      path: 'src/a.ts',
      line: 12,
      title: 'Prefer camelCase',
      why: 'Matches neighboring names.',
      lens: 'notes',
    },
  ],
  dropped: [],
  coverage: { files: 1, reviewed: 1, cached: 0, failed: [] },
  files: [],
  tools: ['read'],
  sources: [],
  usage: { ms: 2000, runs: 2, tokens: 0, usd: 0.04 },
});

describe('runTui', () => {
  it('renders findings with diff snippet, navigates with j/k, toggles selection, posts inline, and restores alt-screen on q', async () => {
    const writes: string[] = [];
    let sendKey: ((key: string) => void) | undefined;
    const postedCalls: { mode: PostMode; titles: string[] }[] = [];

    const promise = runTui({
      result: sample(),
      diff: DIFF,
      prLabel: 'o/r#42',
      onPost: async (mode, selected): Promise<PostResult> => {
        postedCalls.push({ mode, titles: selected.map((f: Finding) => f.title) });
        return mode === 'summary'
          ? { mode: 'summary', url: 'https://github.com/o/r/pull/42#issuecomment-1', updated: false }
          : {
              mode: 'inline',
              url: 'https://github.com/o/r/pull/42#pullrequestreview-2',
              posted: selected.length,
              skipped: 0,
              fallback: 0,
            };
      },
      io: {
        write: (chunk) => writes.push(chunk),
        size: () => ({ cols: 100, rows: 28 }),
        color: true,
        truecolor: true,
        onKey: (handler) => {
          sendKey = handler;
          return () => {
            sendKey = undefined;
          };
        },
      },
    });

    expect(writes[0]).toContain('\u001b[?1049h');
    const firstFrame = stripAnsi(writes[1] ?? '');
    expect(firstFrame).toContain('(ಠ_ಠ) secondlook');
    expect(firstFrame).toContain('3/5 hold up');
    expect(firstFrame).toContain('Missing null guard');
    expect(firstFrame).toContain('Line 11 accesses payload.id directly.');
    expect(firstFrame).toContain('╭─ diff: src/a.ts');
    expect(firstFrame).toContain('▸   11 + const added = 2;');
    expect(firstFrame).toContain('1/2 checked [x] for inline PR comments on o/r#42');
    expect(firstFrame).toContain('[ ] style  src/a.ts:12');

    // Toggle help view with `?` and dismiss with `Esc`.
    sendKey?.('?');
    expect(stripAnsi(writes.at(-1) ?? '')).toContain('(•_•)? secondlook');
    expect(stripAnsi(writes.at(-1) ?? '')).toContain('Keyboard shortcuts');
    expect(stripAnsi(writes.at(-1) ?? '')).toContain('Post ONLY the [x] checked findings');
    sendKey?.('\u001b');
    expect(stripAnsi(writes.at(-1) ?? '')).toContain('Missing null guard');

    // Move down to the style note, check it with Space, press `i`, cancel with `n`, then confirm with `y`.
    sendKey?.('j');
    expect(stripAnsi(writes.at(-1) ?? '')).toContain('(◑_◑) secondlook');
    expect(stripAnsi(writes.at(-1) ?? '')).toContain('Prefer camelCase');
    sendKey?.(' ');
    expect(stripAnsi(writes.at(-1) ?? '')).toContain('2/2 checked [x]');

    sendKey?.('i');
    expect(postedCalls).toEqual([]);
    expect(stripAnsi(writes.at(-1) ?? '')).toContain('Post 2 checked findings as inline comments on o/r#42?');
    sendKey?.('n');
    expect(postedCalls).toEqual([]);
    expect(stripAnsi(writes.at(-1) ?? '')).toContain('cancelled posting');

    sendKey?.('i');
    sendKey?.('y');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(postedCalls).toEqual([{ mode: 'inline', titles: ['Missing null guard', 'Prefer camelCase'] }]);
    expect(stripAnsi(writes.at(-1) ?? '')).toContain('(⌐■_■) secondlook');
    expect(stripAnsi(writes.at(-1) ?? '')).toContain(
      '✓ posted 2 inline: https://github.com/o/r/pull/42#pullrequestreview-2',
    );

    // Exit cleanly with `q`.
    sendKey?.('q');
    const outcome = await promise;
    expect(outcome.lastPost?.mode).toBe('inline');
    expect(writes.at(-1)).toContain('\u001b[?25h');
    expect(writes.at(-1)).toContain('\u001b[?1049l');
  });

  it('refuses inline post when nothing is selected and exits cleanly on Ctrl-C', async () => {
    const writes: string[] = [];
    let sendKey: ((key: string) => void) | undefined;
    let called = 0;

    const promise = runTui({
      result: sample(),
      diff: DIFF,
      onPost: async () => {
        called += 1;
        return { mode: 'summary', url: '', updated: false };
      },
      io: {
        write: (chunk) => writes.push(chunk),
        size: () => ({ cols: 80, rows: 24 }),
        color: false,
        truecolor: false,
        onKey: (handler) => {
          sendKey = handler;
          return () => {};
        },
      },
    });

    // Unselect the default-checked P1 finding and press `i`.
    sendKey?.(' ');
    sendKey?.('i');
    expect(called).toBe(0);
    expect(stripAnsi(writes.at(-1) ?? '')).toContain('check at least one finding with Space first');

    sendKey?.('\u0003');
    await promise;
    expect(writes.at(-1)).toContain('\u001b[?1049l');
  });
});
