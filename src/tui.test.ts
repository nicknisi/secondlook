import { describe, expect, it, vi } from 'vitest';
import { findingFingerprint } from './format.js';
import type { PostMode, PostResult } from './post.js';
import { diffHashOf, type ReviewState } from './state.js';
import { IGNORE, TUI_STATES, transitionTui, type TuiEvent, type TuiMode } from './tui-machine.js';
import { runDashboard, runTui, ttyTui } from './tui.js';
import type { Finding, Result } from './types.js';

const stripAnsi = (text: string): string =>
  text.replace(/\u001b(?:\[[0-9;?]*[A-Za-z]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g, '');

const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ a/src/a.ts',
  '@@ -10,3 +10,4 @@',
  ' const before = 1;',
  '+const added = 2;',
  ' const middle = 3;',
  ' const after = 4;',
  '',
].join('\n');

const sampleResult = (findings?: Finding[]): Result => ({
  version: 1,
  head: '1111111111111111111111111111111111111111',
  score: findings && findings.length === 0 ? 5 : 3,
  findings: findings ?? [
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
  files: [{ path: 'src/a.ts', lines: '0123abcd' }],
  tools: ['read'],
  sources: ['AGENTS.md'],
  usage: { ms: 2000, runs: 2, tokens: 0, usd: 0.04 },
});

const sampleState = (overrides: Partial<ReviewState> = {}): ReviewState => ({
  version: 1,
  target: {
    kind: 'branch',
    label: 'feat/tui',
    baseRef: 'origin/HEAD',
    base: 'b'.repeat(40),
    pr: { repo: 'o/r', number: '42' },
  },
  reviewedAt: '2026-01-01T00:00:00.000Z',
  result: sampleResult(),
  diff: DIFF,
  diffHash: diffHashOf(DIFF),
  triage: {},
  posted: [],
  ...overrides,
});

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

describe('PR dashboard', () => {
  const prs = [
    {
      number: 7,
      title: 'Launch\n\u001b[2Jnow',
      author: { login: 'ada' },
      isDraft: false,
      updatedAt: '2026-01-01T00:00:00Z',
    },
    { number: 42, title: 'Jobs', author: { login: 'lee' }, isDraft: true, updatedAt: '2026-01-01T01:59:00Z' },
  ];
  function open(list = prs, color = false) {
    let key: ((chunk: string) => void) | undefined;
    let resize: (() => void) | undefined;
    let size = { cols: 88, rows: 18 };
    const frames: string[] = [];
    const controller = new AbortController();
    const done = runDashboard(
      { repo: 'one/jobs', settings: 'codex / test-v1', prs: list, signal: controller.signal },
      {
        color,
        truecolor: false,
        size: () => size,
        now: () => Date.parse('2026-01-01T02:00:00Z'),
        write: (chunk) => frames.push(chunk),
        onKey: (handler) => {
          key = handler;
          return () => {
            key = undefined;
          };
        },
        onResize: (handler) => {
          resize = handler;
          return () => {
            resize = undefined;
          };
        },
      },
    );
    return {
      done,
      frames,
      controller,
      frame: () => stripAnsi(frames.at(-1)!),
      press: (chunk: string) => key?.(chunk),
      resize: (cols: number, rows: number) => {
        size = { cols, rows };
        resize?.();
      },
    };
  }

  it('never submits an invisible PR after a resize', async () => {
    const ui = open();
    ui.resize(80, 3);
    ui.press('j');
    ui.press('\r');
    expect(ui.frame()).toContain('Resize');
    ui.resize(88, 18);
    ui.press('j');
    ui.press('\r');
    await expect(ui.done).resolves.toBe(42);
  });

  it('shows the repo, runner, metadata, and bounded selection; cleans up the terminal on Enter', async () => {
    const ui = open();
    expect(ui.frame()).toContain('one/jobs');
    expect(ui.frame()).toContain('codex / test-v1');
    expect(ui.frame()).toContain('› #7  Launch now');
    expect(ui.frame()).toContain('Ready  ·  @ada  ·  updated 2h ago');
    expect(ui.frame()).toContain('Draft  ·  @lee  ·  updated 1m ago');
    expect(ui.frames.at(-1)?.match(/\u001b\[2J/g)).toHaveLength(1);
    expect(ui.frames.at(-1)).not.toContain('\u001b[1;36m');
    ui.press('j');
    ui.press('\u001b[B');
    expect(ui.frame()).toContain('› #42');
    ui.press('k');
    expect(ui.frame()).toContain('› #7');
    ui.resize(38, 7);
    ui.press('G');
    expect(ui.frame()).toContain('› #42');
    expect(ui.frame()).not.toContain('#7');
    expect(ui.frame().split('\n').length).toBeLessThanOrEqual(7);
    for (const line of ui.frame().split('\n')) expect([...line].length).toBeLessThanOrEqual(38);
    ui.press('\r');
    expect(await ui.done).toBe(42);
    expect(ui.frames.at(-1)).toContain('\u001b[?25h\u001b[?1049l');
    const count = ui.frames.length;
    ui.resize(120, 32);
    ui.press('j');
    expect(ui.frames).toHaveLength(count);
  });

  it.each(['q', '\u001b', '\u0003', 'abort'])('cancels without a selection on %j', async (key) => {
    const ui = open(prs, true);
    ui.press('\u001b[B');
    if (key === 'abort') ui.controller.abort();
    else ui.press(key);
    expect(await ui.done).toBeUndefined();
    expect(ui.frames.at(-1)).toContain('\u001b[?1049l');
  });

  it('does not turn Enter or a navigation key into a review on an empty list', async () => {
    const ui = open([]);
    ui.press('j');
    ui.press('\r');
    expect(ui.frame()).toContain('No open pull requests');
    ui.press('q');
    expect(await ui.done).toBeUndefined();
  });
});

describe('runTui', () => {
  function workflow(initialState = sampleState()) {
    let send!: (key: string) => void;
    let frame = '';
    const copy = vi.fn(async (_findings: readonly Finding[], _prompt: string) => {});
    const open = vi.fn(async (_finding: Finding, _state: ReviewState) => {});
    const save = vi.fn(async (_state: ReviewState) => {});
    const done = runTui({
      initialState,
      targetLabel: initialState.target.label,
      onOpenFinding: open,
      onCopy: copy,
      onSaveState: save,
      onReview: async () => ({ state: initialState }),
      io: {
        color: false,
        truecolor: false,
        size: () => ({ cols: 132, rows: 32 }),
        write: (chunk) => {
          frame = stripAnsi(chunk);
        },
        onKey: (handler) => {
          send = handler;
          return () => {};
        },
      },
    });
    return { keys: (...keys: string[]) => keys.forEach(send), frame: () => frame, copy, open, save, done };
  }

  it('shows untracked paths from saved scope on resume and re-review', async () => {
    const state = sampleState();
    state.result.scope = {
      kind: 'local',
      label: state.target.label,
      base: state.target.base,
      baseRef: 'main',
      untracked: 2,
    };
    const ui = workflow(state);
    expect(ui.frame()).toContain('2 untracked skipped');
    ui.keys('r');
    await flush();
    expect(ui.frame()).toContain('2 untracked skipped');
    ui.keys('q');
    await ui.done;
  });

  it('shows changes from the previous review without losing spaces in the inspector', async () => {
    const state = sampleState();
    state.result.delta = { previousScore: 2, added: ['abc'], remaining: 1, notReported: ['old'] };
    for (const item of state.result.findings) item.why = 'Replace "  " with " "';
    const ui = workflow(state);
    expect(ui.frame()).toContain('0 fixed · 1 remaining · 1 new · 1 not reported again');
    expect(ui.frame()).toContain('Replace "  " with " "');
    ui.keys('q');
    await ui.done;
  });

  it('searches title, path and why, wraps in both directions and keeps input modal', async () => {
    const state = sampleState();
    const [first, second] = state.result.findings;
    second!.path = 'lib/new.ts';
    const ui = workflow(state);
    expect(ui.frame()).toContain(findingFingerprint(first!).slice(0, 8));
    ui.keys('/', 'q', 'd', 'y', 'o', '?', '\u001b');
    expect(ui.save).not.toHaveBeenCalled();
    expect(ui.open).not.toHaveBeenCalled();
    expect(ui.copy).not.toHaveBeenCalled();
    ui.keys('/', 'CAMELx', '\u007f', '\r');
    expect(ui.frame()).toContain('2/2');
    ui.keys('/', 'payload', '\r');
    expect(ui.frame()).toContain('1/2');
    ui.keys('/', 'lib/', '\r');
    expect(ui.frame()).toContain('2/2');
    ui.keys('/', '.ts', '\r', 'n');
    expect(ui.frame()).toContain('2/2');
    ui.keys('N');
    expect(ui.frame()).toContain('1/2');
    ui.keys('N');
    expect(ui.frame()).toContain('2/2');
    ui.keys('3', 'n');
    expect(ui.frame()).toContain('no matches');
    ui.keys('q');
    await ui.done;
  });

  it('jumps only to visible P0/P1 logic blockers, with split or combined keys', async () => {
    const [logic, note] = sampleResult().findings;
    const p0: Finding = { ...logic!, priority: 'P0', line: 1 };
    const ui = workflow(
      sampleState({
        result: sampleResult([p0, logic!, { ...logic!, priority: 'P2', line: 2 }, { ...note!, priority: 'P1' }]),
        triage: { [findingFingerprint(p0)]: 'dismissed' },
      }),
    );
    ui.keys(']', 'b');
    expect(ui.frame()).toContain('2/4');
    ui.keys(']b');
    expect(ui.frame()).toContain('1/4');
    ui.keys('[', 'b');
    expect(ui.frame()).toContain('2/4');
    ui.keys('2', '[b');
    expect(ui.frame()).toContain('1/3');
    ui.keys('q');
    await ui.done;
  });

  it('distinguishes current and checked copy, preserves c fallback and opens only the current PR finding', async () => {
    const state = sampleState();
    const [first, second] = state.result.findings;
    const ui = workflow(state);
    ui.keys('j', 'y', 'o'); // busy during copy
    expect(ui.open).not.toHaveBeenCalled();
    await flush();
    expect(ui.copy.mock.calls[0]?.[0]).toEqual([second]);
    ui.keys('Y');
    await flush();
    expect(ui.copy.mock.calls[1]?.[0]).toEqual([first]);
    ui.keys('o');
    await flush();
    expect(ui.open).toHaveBeenCalledWith(second, state);
    ui.keys('3', 'y', 'o', 'Y');
    expect(ui.copy).toHaveBeenCalledTimes(2);
    expect(ui.open).toHaveBeenCalledTimes(1);
    ui.keys('1', ' ', 'Y');
    expect(ui.frame()).toContain('no checked findings');
    ui.keys('c');
    await flush();
    expect(ui.copy.mock.calls[2]?.[0]).toEqual([first]);
    ui.keys('q');
    await ui.done;
    const local = sampleState();
    delete local.target.pr;
    const branch = workflow(local);
    branch.keys('o');
    expect(branch.open).not.toHaveBeenCalled();
    branch.keys('q');
    await branch.done;
  });

  it('persists undo across filter changes, restores the check and forgets undo on re-review', async () => {
    const state = sampleState();
    const fp = findingFingerprint(state.result.findings[0]!);
    const ui = workflow(state);
    ui.keys('2', 'd');
    await flush();
    expect(ui.save.mock.calls[0]?.[0].triage).toEqual({ [fp]: 'dismissed' });
    ui.keys('u');
    await flush();
    expect(ui.save.mock.calls[1]?.[0].triage).toEqual({});
    expect(ui.frame()).toContain('▸ [x]');
    ui.keys('m');
    await flush();
    ui.keys('r');
    await flush();
    ui.keys('u');
    expect(ui.frame()).toContain('no triage to undo');
    expect(ui.save).toHaveBeenCalledTimes(3);
    ui.keys('q');
    await ui.done;
  });

  it('renders wide split-pane findings, filters, help/confirm modals, inline PR posting, and saves state', async () => {
    const writes: string[] = [];
    let sendKey: ((key: string) => void) | undefined;
    const postedCalls: { mode: PostMode; titles: string[] }[] = [];
    const savedStates: ReviewState[] = [];

    const promise = runTui({
      initialState: sampleState(),
      initialStaleness: { stale: false, changedFiles: 0, empty: false },
      targetLabel: 'feat/tui',
      prLabel: 'o/r#42',
      canPost: true,
      onSaveState: async (next) => {
        savedStates.push(next);
      },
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
        size: () => ({ cols: 120, rows: 30 }),
        color: true,
        truecolor: true,
        now: () => Date.parse('2026-01-01T00:05:00.000Z'),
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
    expect(firstFrame).toContain('feat/tui');
    expect(firstFrame).toContain('●●●○○');
    expect(firstFrame).toContain('3/5 hold up');
    expect(firstFrame).toContain('✓ synced');
    expect(firstFrame).toContain('1 All (2)');
    expect(firstFrame).toContain('Missing null guard');
    expect(firstFrame).toContain('Line 11 accesses payload.id directly.');
    expect(firstFrame).toContain('╭─ diff · src/a.ts');
    expect(firstFrame).toContain('▸   11 + const added = 2;');

    // Toggle help modal with `?` and close with `Esc`.
    sendKey?.('?');
    const helpFrame = stripAnsi(writes.at(-1) ?? '');
    expect(helpFrame).toContain('Keyboard Shortcuts');
    expect(helpFrame).toContain('Fix [x] selected');
    sendKey?.('\u001b');
    expect(stripAnsi(writes.at(-1) ?? '')).not.toContain('Keyboard Shortcuts');

    // Move to the style note, check it with Space, open confirm modal with `i`, cancel with `n`, then confirm with `y`.
    sendKey?.('j');
    expect(stripAnsi(writes.at(-1) ?? '')).toContain('Prefer camelCase');
    sendKey?.(' ');
    expect(stripAnsi(writes.at(-1) ?? '')).toContain('2 selected');

    sendKey?.('i');
    expect(postedCalls).toEqual([]);
    expect(stripAnsi(writes.at(-1) ?? '')).toContain('Confirm GitHub PR Post');
    expect(stripAnsi(writes.at(-1) ?? '')).toContain('Post 2 checked findings as inline comments on o/r#42?');
    sendKey?.('n');
    expect(postedCalls).toEqual([]);
    expect(stripAnsi(writes.at(-1) ?? '')).toContain('cancelled posting');

    sendKey?.('i');
    sendKey?.('y');
    await flush();
    expect(postedCalls).toEqual([{ mode: 'inline', titles: ['Missing null guard', 'Prefer camelCase'] }]);
    expect(savedStates.at(-1)?.posted).toHaveLength(2);
    expect(stripAnsi(writes.at(-1) ?? '')).toContain('(⌐■_■) secondlook');
    expect(stripAnsi(writes.at(-1) ?? '')).toContain(
      '✓ posted 2 inline: https://github.com/o/r/pull/42#pullrequestreview-2',
    );

    // Quit cleanly.
    sendKey?.('q');
    const outcome = await promise;
    expect(outcome.lastPost?.mode).toBe('inline');
    expect(outcome.state?.posted).toHaveLength(2);
    expect(writes.at(-1)).toContain('\u001b[?25h');
    expect(writes.at(-1)).toContain('\u001b[?1049l');
  });

  it('supports local triage (dismiss/addressed), filter tabs, copy prompt, editor, and pi fix with suspend + refresh', async () => {
    const writes: string[] = [];
    let sendKey: ((key: string) => void) | undefined;
    const savedStates: ReviewState[] = [];
    const events: string[] = [];
    let copiedPrompt = '';
    let fixedPrompt = '';
    let editedTarget = '';

    const initial = sampleState();
    const firstFp = findingFingerprint(initial.result.findings[0]!);

    const promise = runTui({
      initialState: initial,
      initialStaleness: { stale: false, changedFiles: 0, empty: false },
      targetLabel: 'feat/tui',
      canEditLocal: true,
      onSaveState: async (next) => {
        savedStates.push(next);
      },
      onCopy: async (_findings, prompt) => {
        copiedPrompt = prompt;
      },
      onFix: async (_findings, prompt) => {
        events.push('fix');
        fixedPrompt = prompt;
      },
      onEdit: async (finding) => {
        events.push('edit');
        editedTarget = `${finding.path}:${finding.line}`;
      },
      onRefresh: async () => ({
        staleness: { stale: true, changedFiles: 1, empty: false },
      }),
      io: {
        write: (chunk) => writes.push(chunk),
        size: () => ({ cols: 84, rows: 24 }), // Compact stacked layout
        color: false,
        truecolor: false,
        onKey: (handler) => {
          sendKey = handler;
          return () => {};
        },
        suspend: async (fn) => {
          events.push('suspend:enter');
          const res = await fn();
          events.push('suspend:exit');
          return res;
        },
      },
    });

    // Copy fix prompt for default-selected P1 finding.
    sendKey?.('c');
    await flush();
    expect(copiedPrompt).toContain('Missing null guard');
    expect(stripAnsi(writes.at(-1) ?? '')).toContain('✓ copied fix prompt for 1 finding');

    // Launch pi fix (`f`), verify suspend/resume and stale banner after refresh.
    sendKey?.('f');
    await flush();
    expect(events.slice(0, 3)).toEqual(['suspend:enter', 'fix', 'suspend:exit']);
    expect(fixedPrompt).toContain('src/a.ts:11');
    const afterFix = stripAnsi(writes.at(-1) ?? '');
    expect(afterFix).toContain('1 file changed since last review');
    expect(afterFix).toContain('Returned from pi (1 file changed)');

    // Open in $EDITOR (`e`).
    sendKey?.('e');
    await flush();
    expect(editedTarget).toBe('src/a.ts:11');

    // Dismiss finding (`d`), switch to Open (`2`) and Handled (`3`) filters.
    sendKey?.('d');
    await flush();
    expect(savedStates.at(-1)?.triage[firstFp]).toBe('dismissed');

    sendKey?.('2');
    expect(stripAnsi(writes.at(-1) ?? '')).toContain('Prefer camelCase');
    expect(stripAnsi(writes.at(-1) ?? '')).not.toContain('Missing null guard');

    sendKey?.('3');
    expect(stripAnsi(writes.at(-1) ?? '')).toContain('Missing null guard');
    expect(stripAnsi(writes.at(-1) ?? '')).toContain('[dismissed]');

    // Mark as addressed (`m`) toggles from dismissed -> addressed.
    sendKey?.('m');
    await flush();
    expect(savedStates.at(-1)?.triage[firstFp]).toBe('addressed');
    expect(stripAnsi(writes.at(-1) ?? '')).toContain('[addressed]');

    sendKey?.('q');
    await promise;
  });

  it('runs a live review inside the TUI when no initial state exists, transitions to clean 5/5, and supports R full re-run', async () => {
    const writes: string[] = [];
    let sendKey: ((key: string) => void) | undefined;
    const reviewModes: boolean[] = [];

    const promise = runTui({
      targetLabel: 'feat/clean',
      baseLabel: 'origin/HEAD',
      onReview: async ({ fresh, onProgress }) => {
        reviewModes.push(fresh);
        onProgress({ stage: 'review', label: 'reviewing 1 file (general)', state: 'start' });
        await flush();
        onProgress({ stage: 'review', label: 'reviewed 1 file', state: 'done' });
        return {
          state: sampleState({ result: sampleResult([]) }),
          staleness: { stale: false, changedFiles: 0, empty: false },
        };
      },
      io: {
        write: (chunk) => writes.push(chunk),
        size: () => ({ cols: 110, rows: 28 }),
        color: true,
        truecolor: true,
        osc: true,
        setInterval: () => 0 as unknown as ReturnType<typeof globalThis.setInterval>,
        clearInterval: () => {},
        onKey: (handler) => {
          sendKey = handler;
          return () => {};
        },
      },
    });

    // Initial live reviewing frame.
    const during = stripAnsi(writes.join('\n'));
    expect(during).toContain('Reviewing feat/clean');
    expect(during).toContain('reviewing 1 file (general)');

    await flush();
    await flush();

    // Clean 5/5 card stays open in the TUI instead of exiting.
    const doneFrame = stripAnsi(writes.at(-1) ?? '');
    expect(doneFrame).toContain('5/5 ship it');
    expect(doneFrame).toContain('No findings reported');
    expect(doneFrame).toContain('rules: AGENTS.md');

    // Trigger full re-run with `R`.
    sendKey?.('R');
    await flush();
    await flush();
    expect(reviewModes).toEqual([false, true]);

    sendKey?.('\u0003');
    const outcome = await promise;
    expect(outcome.state?.result.score).toBe(5);
    expect(writes.join('')).toContain('\u001b]9;4;0;0\u0007');
  });

  it('refuses local fix/edit on temporary PR checkouts and strips untrusted ANSI from finding/diff text', async () => {
    const writes: string[] = [];
    let sendKey: ((key: string) => void) | undefined;
    const dirtyState = sampleState({
      result: sampleResult([
        {
          priority: 'P1',
          type: 'logic',
          path: 'src/a.ts',
          line: 11,
          title: 'Sneaky \u001b]52;c;ZGF0YQ==\u0007title',
          why: 'Contains \u001b[31mraw escape',
          lens: 'general',
        },
      ]),
      diff: DIFF.replace('+const added = 2;', '+const added = "\u001b[31mevil";'),
    });

    const promise = runTui({
      initialState: dirtyState,
      targetLabel: 'o/r#42',
      canEditLocal: false,
      onFix: async () => {
        throw new Error('should not run');
      },
      onEdit: async () => {
        throw new Error('should not run');
      },
      io: {
        write: (chunk) => writes.push(chunk),
        size: () => ({ cols: 110, rows: 28 }),
        color: false,
        truecolor: false,
        onKey: (handler) => {
          sendKey = handler;
          return () => {};
        },
      },
    });

    const frame = writes[1] ?? '';
    expect(frame).not.toContain(']52;');
    expect(frame).not.toContain('\u001b[31m');
    expect(frame).toContain('Sneaky title');

    sendKey?.('f');
    expect(writes.at(-1)).toContain('cannot fix in place inside a temporary PR checkout');
    sendKey?.('e');
    expect(writes.at(-1)).toContain('cannot edit files inside a temporary PR checkout');

    sendKey?.('q');
    await promise;
  });

  it('keeps every rendered row within viewport cols and rows across wide, compact, and narrow sizes', async () => {
    for (const [cols, rows] of [
      [120, 30],
      [84, 24],
      [58, 18],
    ] as const) {
      const writes: string[] = [];
      let sendKey: ((key: string) => void) | undefined;
      const promise = runTui({
        initialState: sampleState(),
        initialStaleness: { stale: true, changedFiles: 2, empty: false },
        targetLabel: 'feat/very-long-branch-name-for-layout-stress-testing',
        prLabel: 'nicknisi/secondlook#42',
        canPost: true,
        onPost: async () => ({ mode: 'summary', url: 'https://github.com/o/r/pull/42', updated: false }),
        onCopy: async () => {},
        onFix: async () => {},
        onEdit: async () => {},
        onReview: async () => ({ state: sampleState() }),
        io: {
          write: (chunk) => writes.push(chunk),
          size: () => ({ cols, rows }),
          color: true,
          truecolor: true,
          onKey: (handler) => {
            sendKey = handler;
            return () => {};
          },
        },
      });
      // Exercise main view, help modal, and confirm modal.
      sendKey?.('?');
      sendKey?.('\u001b');
      sendKey?.('i');
      sendKey?.('n');
      sendKey?.('q');
      await promise;

      // Skip enter/exit alt-screen control writes (first and last write).
      for (const frame of writes.slice(1, -1)) {
        const plain = stripAnsi(frame);
        const lines = plain.split('\n');
        expect(lines.length, `${cols}x${rows} row count`).toBeLessThanOrEqual(rows);
        for (const line of lines) {
          expect([...line].length, `${cols}x${rows} overflow: "${line}"`).toBeLessThanOrEqual(cols);
        }
      }
    }
  });

  it('surfaces onSaveState errors after both triage toggles and PR posting instead of overwriting them', async () => {
    const writes: string[] = [];
    let sendKey: ((key: string) => void) | undefined;
    const promise = runTui({
      initialState: sampleState(),
      targetLabel: 'feat/tui',
      prLabel: 'o/r#42',
      canPost: true,
      onSaveState: async () => {
        throw new Error('disk full');
      },
      onPost: async (): Promise<PostResult> => ({
        mode: 'summary',
        url: 'https://github.com/o/r/pull/42#issuecomment-1',
        updated: false,
      }),
      io: {
        write: (chunk) => writes.push(chunk),
        size: () => ({ cols: 120, rows: 30 }),
        color: false,
        truecolor: false,
        onKey: (handler) => {
          sendKey = handler;
          return () => {};
        },
      },
    });

    sendKey?.('d');
    await flush();
    expect(stripAnsi(writes.at(-1) ?? '')).toContain('failed to save state: disk full');

    sendKey?.('s');
    sendKey?.('y');
    await flush();
    const postFrame = stripAnsi(writes.at(-1) ?? '');
    expect(postFrame).toContain('posted summary comment, but failed to save state: disk full');

    sendKey?.('q');
    await promise;
  });

  it('does not render after exit or overlap saves when onSaveState resolves late in toggleTriage', async () => {
    const writes: string[] = [];
    let sendKey: ((key: string) => void) | undefined;
    let resolveSave: (() => void) | undefined;
    let saveCalls = 0;

    const promise = runTui({
      initialState: sampleState(),
      targetLabel: 'feat/tui',
      onSaveState: async () => {
        saveCalls += 1;
        await new Promise<void>((resolve) => {
          resolveSave = resolve;
        });
      },
      io: {
        write: (chunk) => writes.push(chunk),
        size: () => ({ cols: 120, rows: 30 }),
        color: false,
        truecolor: false,
        onKey: (handler) => {
          sendKey = handler;
          return () => {};
        },
      },
    });

    // Trigger triage save; a second keypress while in flight is ignored instead of racing.
    sendKey?.('d');
    sendKey?.('m');
    expect(saveCalls).toBe(1);

    // Exit while onSaveState is still pending, then let the save resolve late.
    sendKey?.('\u0003');
    await promise;
    const writesAfterExit = writes.length;
    expect(writes.at(-1)).toContain('\u001b[?1049l');

    resolveSave?.();
    await flush();
    expect(writes).toHaveLength(writesAfterExit);
  });

  it('ignores non-close keys while the help screen is open', async () => {
    const writes: string[] = [];
    let sendKey: ((key: string) => void) | undefined;
    const triggered: string[] = [];

    const promise = runTui({
      initialState: sampleState(),
      targetLabel: 'feat/tui',
      prLabel: 'o/r#42',
      canPost: true,
      canEditLocal: true,
      onSaveState: async () => {
        triggered.push('save');
      },
      onFix: async () => {
        triggered.push('fix');
      },
      onEdit: async () => {
        triggered.push('edit');
      },
      onCopy: async () => {
        triggered.push('copy');
      },
      onPost: async () => {
        triggered.push('post');
        return { mode: 'summary', url: 'https://github.com/o/r/pull/42', updated: false };
      },
      onReview: async () => {
        triggered.push('review');
        return { state: sampleState() };
      },
      io: {
        write: (chunk) => writes.push(chunk),
        size: () => ({ cols: 120, rows: 30 }),
        color: false,
        truecolor: false,
        onKey: (handler) => {
          sendKey = handler;
          return () => {};
        },
      },
    });

    sendKey?.('?');
    const writesAtHelp = writes.length;
    expect(stripAnsi(writes.at(-1) ?? '')).toContain('Keyboard Shortcuts');

    for (const key of ['d', 'm', ' ', 'a', 'f', 'e', 'c', 's', 'i', 'r', 'R', 'j', 'k', '2', '\t']) {
      sendKey?.(key);
    }
    await flush();

    expect(triggered).toEqual([]);
    expect(writes).toHaveLength(writesAtHelp);

    // Close help with `q`, then quit cleanly with `q`.
    sendKey?.('q');
    const afterClose = stripAnsi(writes.at(-1) ?? '');
    expect(afterClose).not.toContain('Keyboard Shortcuts');
    expect(afterClose).not.toContain('Confirm GitHub PR Post');
    expect(afterClose).toContain('1 selected');

    sendKey?.('q');
    const outcome = await promise;
    expect(outcome.state?.triage).toEqual({});
  });

  it('detaches stdout resize listener during ttyTui suspend and reattaches it on resume', async () => {
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });
    const baseResizeListeners = process.stdout.listenerCount('resize');
    let resolveEdit: (() => void) | undefined;

    try {
      const promise = ttyTui({
        initialState: sampleState(),
        targetLabel: 'feat/tui',
        canEditLocal: true,
        color: false,
        onEdit: async () => {
          await new Promise<void>((resolve) => {
            resolveEdit = resolve;
          });
        },
      });

      expect(process.stdout.listenerCount('resize')).toBe(baseResizeListeners + 1);

      // Suspend into editor: resize listener must be detached and resize must write nothing.
      process.stdin.emit('data', 'e');
      expect(process.stdout.listenerCount('resize')).toBe(baseResizeListeners);
      const writesDuringSuspend = writes.length;
      process.stdout.emit('resize');
      expect(writes).toHaveLength(writesDuringSuspend);

      // Resume from editor: resize listener is reattached and resize renders again.
      resolveEdit?.();
      await flush();
      expect(process.stdout.listenerCount('resize')).toBe(baseResizeListeners + 1);
      const writesAfterResume = writes.length;
      process.stdout.emit('resize');
      expect(writes.length).toBeGreaterThan(writesAfterResume);

      process.stdin.emit('data', 'q');
      await promise;
      expect(process.stdout.listenerCount('resize')).toBe(baseResizeListeners);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('wraps long paths and URLs following another word in finding details instead of truncating them', async () => {
    const writes: string[] = [];
    let sendKey: ((key: string) => void) | undefined;
    const longUrl = 'https://example.com/very/long/path/to/some/deeply/nested/module/file-tail-marker.ts';

    const promise = runTui({
      initialState: sampleState({
        result: sampleResult([
          {
            priority: 'P1',
            type: 'logic',
            path: 'src/a.ts',
            line: 11,
            title: 'Long URL test',
            why: `See ${longUrl} for details.`,
            lens: 'general',
          },
        ]),
      }),
      targetLabel: 'feat/tui',
      io: {
        write: (chunk) => writes.push(chunk),
        size: () => ({ cols: 70, rows: 28 }),
        color: false,
        truecolor: false,
        onKey: (handler) => {
          sendKey = handler;
          return () => {};
        },
      },
    });

    const frame = stripAnsi(writes[1] ?? '');
    const urlLine = frame.split('\n').find((line) => line.includes('https://example.com/')) ?? '';
    expect(urlLine).not.toContain('…');
    expect(frame).toContain('file-tail-marker.ts for details.');

    sendKey?.('q');
    await promise;
  });

  it('sanitizes multiline and ANSI-containing status errors to a single safe line within viewport height', async () => {
    const writes: string[] = [];
    let sendKey: ((key: string) => void) | undefined;
    const rows = 24;
    const cols = 100;

    const promise = runTui({
      initialState: sampleState(),
      targetLabel: 'feat/tui',
      onReview: async () => {
        throw new Error('gh failed\n\u001b[31mHTTP 422\u001b[0m\r\n\u001b]52;c;ZGF0YQ==\u0007check token');
      },
      io: {
        write: (chunk) => writes.push(chunk),
        size: () => ({ cols, rows }),
        color: false,
        truecolor: false,
        onKey: (handler) => {
          sendKey = handler;
          return () => {};
        },
      },
    });

    sendKey?.('r');
    await flush();

    const frame = writes.at(-1) ?? '';
    expect(frame).not.toContain('\u001b[31m');
    expect(frame).not.toContain(']52;');
    const plain = stripAnsi(frame);
    const lines = plain.split('\n');
    expect(lines.length).toBeLessThanOrEqual(rows);
    for (const line of lines) {
      expect([...line].length).toBeLessThanOrEqual(cols);
    }
    expect(plain).toContain('✗ review failed: gh failed HTTP 422 check token');

    sendKey?.('q');
    await promise;
  });

  it('aborts an in-flight review signal and drops late progress/results when quitting mid-review', async () => {
    const writes: string[] = [];
    let sendKey: ((key: string) => void) | undefined;
    let receivedSignal: AbortSignal | undefined;
    let emitProgress: ((event: { stage: string; label: string; state: 'start' | 'done' | 'fail' }) => void) | undefined;
    let resolveReview: ((value: { state?: ReviewState }) => void) | undefined;
    let timerCleared = false;

    const promise = runTui({
      targetLabel: 'feat/abort',
      onReview: async ({ onProgress, signal }) => {
        receivedSignal = signal;
        emitProgress = onProgress;
        return new Promise((resolve) => {
          resolveReview = resolve;
        });
      },
      io: {
        write: (chunk) => writes.push(chunk),
        size: () => ({ cols: 110, rows: 28 }),
        color: false,
        truecolor: false,
        osc: true,
        setInterval: () => 42 as unknown as ReturnType<typeof globalThis.setInterval>,
        clearInterval: () => {
          timerCleared = true;
        },
        onKey: (handler) => {
          sendKey = handler;
          return () => {};
        },
      },
    });

    expect(receivedSignal).toBeDefined();
    expect(receivedSignal?.aborted).toBe(false);

    // Quit mid-review: signal aborts immediately, timer & OSC clear, TUI exits.
    sendKey?.('q');
    await promise;
    expect(receivedSignal?.aborted).toBe(true);
    expect(timerCleared).toBe(true);
    const writesAtExit = writes.length;
    expect(writes.at(-1)).toContain('\u001b[?1049l');

    // Late progress and resolution from the aborted generation must never write to the terminal.
    emitProgress?.({ stage: 'review', label: 'late event', state: 'done' });
    resolveReview?.({ state: sampleState() });
    await flush();
    expect(writes).toHaveLength(writesAtExit);
  });

  it('surfaces onRefresh failures after returning from an external tool instead of swallowing them', async () => {
    const writes: string[] = [];
    let sendKey: ((key: string) => void) | undefined;

    const promise = runTui({
      initialState: sampleState(),
      targetLabel: 'feat/tui',
      canEditLocal: true,
      onEdit: async () => {},
      onRefresh: async () => {
        throw new Error('git diff failed');
      },
      io: {
        write: (chunk) => writes.push(chunk),
        size: () => ({ cols: 120, rows: 30 }),
        color: false,
        truecolor: false,
        onKey: (handler) => {
          sendKey = handler;
          return () => {};
        },
      },
    });

    sendKey?.('e');
    await flush();
    expect(stripAnsi(writes.at(-1) ?? '')).toContain('Returned from editor (could not check diff: git diff failed)');

    sendKey?.('q');
    await promise;
  });
});

describe('tuiMachine BFS exploration', () => {
  it('reaches every declared handler and holds lifecycle invariants across all reachable transitions', () => {
    const sampleFinding = sampleResult().findings[0]!;
    const events: readonly TuiEvent[] = [
      { type: 'quit' },
      { type: 'openHelp' },
      { type: 'search', query: 'payload' },
      { type: 'closeModal' },
      { type: 'openConfirmPost', postMode: 'inline', chosen: [sampleFinding] },
      { type: 'confirmPost' },
      { type: 'startReview', fresh: false, startedAt: 100 },
      { type: 'reviewTick' },
      { type: 'reviewProgress', event: { stage: 'review', label: 'reviewing', state: 'start' }, at: 120 },
      { type: 'reviewProgress', event: { stage: 'review', label: 'reviewed', state: 'done' }, at: 150 },
      { type: 'reviewFinished' },
      { type: 'startBusy', op: 'triage' },
      { type: 'busyFinished' },
      { type: 'startExternal', label: 'editor' },
      { type: 'externalReturned' },
      { type: 'refreshFinished' },
    ];

    const stateKey = (state: TuiMode): string => {
      if (state.kind === 'reviewing') {
        const last = state.stages.at(-1);
        return `reviewing:${state.tick > 0 ? 'ticked' : '0'}:${last ? `${last.stage}:${last.state}` : 'empty'}`;
      }
      if (state.kind === 'busy') return `busy:${state.op}`;
      return state.kind;
    };

    const start: TuiMode = { kind: 'browsing' };
    const seen = new Set<string>([stateKey(start)]);
    const queue: { state: TuiMode; depth: number }[] = [{ state: start, depth: 0 }];
    const taken = new Set<string>();
    const MAX_DEPTH = 10;

    while (queue.length > 0) {
      const { state: from, depth } = queue.shift()!;
      for (const event of events) {
        const step = transitionTui(from, event);
        if (step.handled) taken.add(`${from.kind}.${event.type}`);

        // Invariant 1: PR posting effect can ONLY be emitted when confirming from confirmPost.
        if (step.effects.some((effect) => effect.type === 'runPost')) {
          expect(from.kind).toBe('confirmPost');
          expect(event.type).toBe('confirmPost');
        }
        // Invariant 2: closed is strictly absorbing and emits nothing.
        if (from.kind === 'closed') {
          expect(step.state.kind).toBe('closed');
          expect(step.effects).toEqual([]);
          expect(step.handled).toBe(false);
        }
        // Invariant 3: quitting any active async mode always aborts active work and cleans up.
        if (
          event.type === 'quit' &&
          (from.kind === 'reviewing' || from.kind === 'busy' || from.kind === 'suspended' || from.kind === 'refreshing')
        ) {
          expect(step.state.kind).toBe('closed');
          expect(step.effects.map((e) => e.type)).toEqual(['abortActive', 'cleanupAndResolve']);
        }
        // Invariant 4: review ticks and progress are ignored outside reviewing.
        if ((event.type === 'reviewTick' || event.type === 'reviewProgress') && from.kind !== 'reviewing') {
          expect(step.handled).toBe(false);
          expect(step.state).toBe(from);
        }

        const key = stateKey(step.state);
        if (depth < MAX_DEPTH && !seen.has(key)) {
          seen.add(key);
          queue.push({ state: step.state, depth: depth + 1 });
        }
      }
    }

    // Completeness: every non-IGNORE handler in TUI_STATES must be reachable (no dead handlers).
    const declared = Object.entries(TUI_STATES).flatMap(([kind, row]) =>
      Object.entries(row).flatMap(([type, handler]) => (handler === IGNORE ? [] : [`${kind}.${type}`])),
    );
    const untaken = declared.filter((pair) => !taken.has(pair));
    expect(untaken).toEqual([]);
  });
});
