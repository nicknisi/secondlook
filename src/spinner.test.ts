import { describe, expect, it } from 'vitest';
import { createSpinner, formatElapsed } from './spinner.js';

const stripAnsi = (text: string): string =>
  text
    // Strip OSC sequences (`\x1b]...\x07`) and CSI sequences (`\x1b[...`).
    .replace(/\u001b\][^\u0007]*\u0007/g, '')
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');

function harness(over: { color?: boolean; truecolor?: boolean; osc?: boolean; columns?: number } = {}) {
  const writes: string[] = [];
  let time = 1_000;
  let tickFn: (() => void) | undefined;
  let cleared = 0;
  const spinner = createSpinner({
    write: (chunk) => writes.push(chunk),
    columns: () => over.columns ?? 80,
    color: over.color ?? true,
    truecolor: over.truecolor ?? true,
    osc: over.osc ?? true,
    now: () => time,
    setInterval: (fn) => {
      tickFn = fn;
      return 1 as unknown as ReturnType<typeof globalThis.setInterval>;
    },
    clearInterval: () => {
      cleared += 1;
      tickFn = undefined;
    },
  });
  return {
    spinner,
    writes,
    advance: (ms: number) => {
      time += ms;
      tickFn?.();
    },
    cleared: () => cleared,
  };
}

describe('formatElapsed', () => {
  it('formats sub-minute durations in tenths of a second and longer runs in minutes and seconds', () => {
    expect(formatElapsed(0)).toBe('0.0s');
    expect(formatElapsed(1420)).toBe('1.4s');
    expect(formatElapsed(59_900)).toBe('59.9s');
    expect(formatElapsed(65_000)).toBe('1m 05s');
    expect(formatElapsed(1390_000)).toBe('23m 10s');
  });
});

describe('createSpinner', () => {
  it('renders truecolor shimmer, glowing comet rail, synchronized output, OSC 9;4 progress, and restores cleanly on stop', () => {
    const h = harness();
    h.spinner.emit({ stage: 'review', label: 'reviewing 3 files (general)', state: 'start' });
    const first = h.writes[0] ?? '';
    expect(first).toContain('\u001b[?2026h');
    expect(first).toContain('\u001b[?2026l');
    expect(first).toContain('\u001b[?25l');
    expect(first).toContain('\u001b]9;4;3;0\u0007');
    expect(first).toContain('\u001b[38;2;');
    expect(stripAnsi(first)).toContain('(◑_◑) secondlook\n');
    expect(stripAnsi(first)).toContain('⠋ reviewing 3 files (general)  0.0s');
    expect(stripAnsi(first)).toMatch(/[─━╸]{10,}/);

    h.advance(1_200);
    expect(stripAnsi(h.writes[1] ?? '')).not.toContain('(◑_◑) secondlook');
    expect(stripAnsi(h.writes[1] ?? '')).toContain('⠙ reviewing 3 files (general)  1.2s');

    h.spinner.emit({ stage: 'review', label: 'reviewed 3 files (general)', state: 'done' });
    expect(stripAnsi(h.writes[2] ?? '')).toContain('✓ reviewed 3 files (general)  1.2s');

    h.spinner.stop();
    const last = h.writes.at(-1) ?? '';
    expect(last).toContain('\u001b[?25h');
    expect(last).toContain('\u001b]9;4;0;0\u0007');
    expect(h.cleared()).toBeGreaterThanOrEqual(1);
    // Double stop is a no-op.
    const count = h.writes.length;
    h.spinner.stop();
    expect(h.writes.length).toBe(count);
  });

  it('tracks parallel stages together and prints each completion line while the other keeps spinning', () => {
    const h = harness({ color: false, truecolor: false, osc: false });
    h.spinner.emit({ stage: 'impact', label: 'evaluating impact rubric', state: 'start' });
    h.spinner.emit({ stage: 'review', label: 'reviewing 5 files', state: 'start' });
    expect(stripAnsi(h.writes.at(-1) ?? '')).toContain('evaluating impact rubric · reviewing 5 files');

    h.advance(2_500);
    h.spinner.emit({ stage: 'impact', label: 'impact 3/5 (medium)', state: 'done' });
    const afterImpact = stripAnsi(h.writes.at(-1) ?? '');
    expect(afterImpact).toContain('✓ impact 3/5 (medium)  2.5s');
    expect(afterImpact).toContain('reviewing 5 files');
    expect(afterImpact).not.toContain('evaluating impact rubric');

    h.advance(1_000);
    h.spinner.emit({ stage: 'review', label: 'review failed', state: 'fail' });
    expect(stripAnsi(h.writes.at(-1) ?? '')).toContain('✗ review failed  3.5s');
    h.spinner.stop();
  });

  it('truncates long labels to fit narrow terminals and falls back cleanly on 16-color terminals', () => {
    const narrow = harness({ columns: 40, truecolor: false });
    narrow.spinner.emit({
      stage: 'review',
      label: 'reviewing 42 files across packages/dashboard and packages/api',
      state: 'start',
    });
    const out = narrow.writes[0] ?? '';
    expect(out).not.toContain('\u001b[38;2;');
    expect(out).toContain('\u001b[1;36m');
    const lines = stripAnsi(out).split('\n');
    const [header = '', line1 = '', line2 = ''] = lines;
    expect(header).toBe('  (◑_◑) secondlook');
    expect(line1).toContain('…');
    expect(line1.length).toBeLessThanOrEqual(40);
    expect(line2.length).toBeLessThanOrEqual(40);
    narrow.spinner.stop();
  });
});
