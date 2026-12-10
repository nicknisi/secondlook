import type { ProgressEvent } from './types.js';

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;
const RAIL_WIDTH = 28;
const TICK_MS = 65;

// Synchronized output (DEC mode 2026) prevents frame tearing in Ghostty, Kitty, WezTerm, iTerm2, and Rex.
const SYNC_START = '\u001b[?2026h';
const SYNC_END = '\u001b[?2026l';
const HIDE_CURSOR = '\u001b[?25l';
const SHOW_CURSOR = '\u001b[?25h';
const CLEAR_LINE = '\r\u001b[2K';
const UP_ONE = '\u001b[1A';
// OSC 9;4 drives native tab/window progress bars in modern terminals.
const OSC_PROGRESS_INDETERMINATE = '\u001b]9;4;3;0\u0007';
const OSC_PROGRESS_CLEAR = '\u001b]9;4;0;0\u0007';

type Rgb = readonly [number, number, number];

const SKY: Rgb = [56, 189, 248]; // #38bdf8
const INDIGO: Rgb = [129, 140, 248]; // #818cf8
const VIOLET: Rgb = [192, 132, 252]; // #c084fc
const WHITE: Rgb = [248, 250, 252]; // #f8fafc
const ICE: Rgb = [224, 242, 254]; // #e0f2fe
const SLATE: Rgb = [148, 163, 184]; // #94a3b8
const MUTED: Rgb = [100, 116, 139]; // #64748b
const RAIL_DIM: Rgb = [51, 65, 85]; // #334155
const EMERALD: Rgb = [74, 222, 128]; // #4ade80
const CORAL: Rgb = [248, 113, 113]; // #f87171

const fgRgb = ([r, g, b]: Rgb, text: string): string => `\u001b[38;2;${r};${g};${b}m${text}\u001b[0m`;
const boldRgb = ([r, g, b]: Rgb, text: string): string => `\u001b[1;38;2;${r};${g};${b}m${text}\u001b[0m`;

/** Compact skeptical side-eye mark paired with the secondlook wordmark for the spinner header. */
function brandHeader(color: boolean, truecolor: boolean): string {
  if (!color) return '  (◑_◑) secondlook';
  if (!truecolor) return '  \u001b[36m(◑_◑)\u001b[0m \u001b[1msecond\u001b[36mlook\u001b[0m';
  const mark = `${fgRgb(INDIGO, '(')}${fgRgb(ICE, '◑')}${fgRgb(INDIGO, '_')}${fgRgb(ICE, '◑')}${fgRgb(INDIGO, ')')}`;
  return `  ${mark} ${boldRgb(WHITE, 'second')}${boldRgb(SKY, 'look')}`;
}

const lerp = (a: Rgb, b: Rgb, t: number): Rgb => [
  Math.round(a[0] + (b[0] - a[0]) * t),
  Math.round(a[1] + (b[1] - a[1]) * t),
  Math.round(a[2] + (b[2] - a[2]) * t),
];

/** Cycle smoothly through sky -> indigo -> violet -> sky for the active glyph and comet. */
function accentAt(phase: number): Rgb {
  const p = ((phase % 1) + 1) % 1;
  if (p < 1 / 3) return lerp(SKY, INDIGO, p * 3);
  if (p < 2 / 3) return lerp(INDIGO, VIOLET, (p - 1 / 3) * 3);
  return lerp(VIOLET, SKY, (p - 2 / 3) * 3);
}

/** Format milliseconds as a compact duration: `0.4s`, `14.2s`, `1m 23s`. */
export function formatElapsed(ms: number): string {
  const safe = Math.max(0, ms);
  if (safe < 60_000) return `${(safe / 1000).toFixed(1)}s`;
  const totalSeconds = Math.floor(safe / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
}

/** Truecolor shimmer wave gliding left-to-right across the active label. */
function shimmer(text: string, tick: number, truecolor: boolean, color: boolean): string {
  if (!color) return text;
  if (!truecolor) return `\u001b[1;36m${text}\u001b[0m`;
  const chars = [...text];
  const span = chars.length + 14;
  const head = ((tick * 0.85) % span) - 7;
  const accent = accentAt(tick / 45);
  let out = '';
  for (let i = 0; i < chars.length; i++) {
    const dist = Math.abs(i - head);
    let rgb: Rgb = SLATE;
    if (dist < 1.5) rgb = lerp(ICE, accent, dist / 1.5);
    else if (dist < 5.5) rgb = lerp(accent, SLATE, (dist - 1.5) / 4);
    out += `\u001b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m${chars[i]}`;
  }
  return `${out}\u001b[0m`;
}

/** Eyes on the rail that track the comet left/right and blink briefly every ~3 seconds. */
function trackingEyes(phasePos: number, tick: number, truecolor: boolean, color: boolean): string {
  const blinking = tick % 48 >= 46;
  const eye = blinking ? '-' : phasePos < 0.35 ? '◐' : phasePos > 0.65 ? '◑' : '◔';
  const raw = `(${eye}_${eye})`;
  if (!color) return raw;
  if (!truecolor) return `\u001b[36m${raw}\u001b[0m`;
  return `${fgRgb(INDIGO, '(')}${fgRgb(blinking ? SLATE : ICE, eye)}${fgRgb(INDIGO, '_')}${fgRgb(blinking ? SLATE : ICE, eye)}${fgRgb(INDIGO, ')')}`;
}

/** A 28-cell hair-thin rail with a glowing cosine-eased comet gliding smoothly back and forth. */
function cometRail(tick: number, width: number, truecolor: boolean, color: boolean): string {
  const len = Math.max(8, Math.min(RAIL_WIDTH, width - 8));
  // Smooth bounce between 0 and 1 using cosine easing.
  const unitPos = (1 - Math.cos(tick * 0.14)) / 2;
  const center = unitPos * (len - 1);
  const eyes = trackingEyes(unitPos, tick, truecolor, color);
  if (!color) {
    let plain = '';
    for (let i = 0; i < len; i++) {
      plain += Math.abs(i - center) < 2.2 ? '━' : '─';
    }
    return `${eyes}  ${plain}`;
  }
  if (!truecolor) {
    let ansi = '';
    for (let i = 0; i < len; i++) {
      const d = Math.abs(i - center);
      ansi += d < 2.2 ? '\u001b[36m━\u001b[0m' : '\u001b[2m─\u001b[0m';
    }
    return `${eyes}  ${ansi}`;
  }
  const accent = accentAt(tick / 45);
  let out = '';
  for (let i = 0; i < len; i++) {
    const d = Math.abs(i - center);
    if (d < 1.3) {
      const rgb = lerp(ICE, accent, d / 1.3);
      out += `\u001b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m━`;
    } else if (d < 3.4) {
      const rgb = lerp(accent, RAIL_DIM, (d - 1.3) / 2.1);
      out += `\u001b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m${d < 2.4 ? '━' : '╸'}`;
    } else {
      out += `\u001b[38;2;${RAIL_DIM[0]};${RAIL_DIM[1]};${RAIL_DIM[2]}m─`;
    }
  }
  return `${eyes}  ${out}\u001b[0m`;
}

export interface SpinnerIO {
  write(chunk: string): void;
  columns(): number;
  color: boolean;
  truecolor: boolean;
  osc: boolean;
  now?: () => number;
  setInterval?: (fn: () => void, ms: number) => ReturnType<typeof globalThis.setInterval>;
  clearInterval?: (id: ReturnType<typeof globalThis.setInterval>) => void;
}

export interface ProgressReporter {
  emit(event: ProgressEvent): void;
  stop(): void;
}

/**
 * Animated modern-terminal progress indicator for stderr.
 * Renders completed stage checkmarks above a flicker-free 2-line active spinner + glowing comet rail,
 * drives OSC 9;4 tab progress, hides/restores the cursor, and tears down cleanly on completion or signals.
 */
export function createSpinner(io: SpinnerIO): ProgressReporter {
  const now = io.now ?? (() => Date.now());
  const schedule = io.setInterval ?? ((fn, ms) => globalThis.setInterval(fn, ms));
  const unschedule = io.clearInterval ?? ((id) => globalThis.clearInterval(id));

  const active = new Map<string, { label: string; startedAt: number }>();
  let timer: ReturnType<typeof globalThis.setInterval> | undefined;
  let tick = 0;
  let drawnLines = 0;
  let completedCount = 0;
  let headerShown = false;
  let cursorHidden = false;
  let oscActive = false;

  const paintCheck = (ok: boolean): string => {
    const glyph = ok ? '✓' : '✗';
    if (!io.color) return glyph;
    if (io.truecolor) return fgRgb(ok ? EMERALD : CORAL, glyph);
    return `\u001b[${ok ? '32' : '31'}m${glyph}\u001b[0m`;
  };

  const paintMuted = (text: string): string => {
    if (!io.color) return text;
    return io.truecolor ? fgRgb(MUTED, text) : `\u001b[2m${text}\u001b[0m`;
  };

  const paintGlyph = (frame: string): string => {
    if (!io.color) return frame;
    return io.truecolor ? fgRgb(accentAt(tick / 45), frame) : `\u001b[36m${frame}\u001b[0m`;
  };

  const eraseActive = (): string => {
    if (drawnLines === 0) return '';
    let seq = CLEAR_LINE;
    for (let i = 1; i < drawnLines; i++) seq += `${UP_ONE}${CLEAR_LINE}`;
    drawnLines = 0;
    return seq;
  };

  const renderActive = (): string => {
    if (active.size === 0) return '';
    const entries = [...active.values()];
    const oldest = Math.min(...entries.map((entry) => entry.startedAt));
    const elapsed = formatElapsed(now() - oldest);
    const cols = Math.max(30, io.columns());
    // Reserve: `  ⠋ ` (4) + `  ` (2) + elapsed + 1 margin so line 1 never wraps onto a third row.
    const maxLabel = Math.max(10, cols - 7 - elapsed.length);
    const rawChars = [...entries.map((entry) => entry.label).join(' · ')];
    const label = rawChars.length > maxLabel ? `${rawChars.slice(0, maxLabel - 1).join('')}…` : rawChars.join('');
    const frame = FRAMES[tick % FRAMES.length] ?? FRAMES[0];
    const line1 = `  ${paintGlyph(frame)} ${shimmer(label, tick, io.truecolor, io.color)}  ${paintMuted(elapsed)}`;
    const line2 = `  ${cometRail(tick, cols - 4, io.truecolor, io.color)}`;
    drawnLines = 2;
    return `${line1}\n${line2}`;
  };

  const draw = (permanentLine?: string): void => {
    let chunk = SYNC_START + eraseActive();
    if (!headerShown) {
      headerShown = true;
      chunk += `${brandHeader(io.color, io.truecolor)}\n`;
    }
    if (permanentLine !== undefined) chunk += `${permanentLine}\n`;
    if (active.size > 0) {
      if (!cursorHidden) {
        chunk += HIDE_CURSOR;
        cursorHidden = true;
      }
      if (io.osc && !oscActive) {
        chunk += OSC_PROGRESS_INDETERMINATE;
        oscActive = true;
      }
      chunk += renderActive();
    }
    chunk += SYNC_END;
    io.write(chunk);
  };

  const ensureTimer = (): void => {
    if (timer !== undefined) return;
    timer = schedule(() => {
      tick += 1;
      if (active.size > 0) draw();
    }, TICK_MS);
    // Keep the timer from holding the process open if something exits unexpectedly.
    if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
      timer.unref();
    }
  };

  const stopTimer = (): void => {
    if (timer === undefined) return;
    unschedule(timer);
    timer = undefined;
  };

  const emit = (event: ProgressEvent): void => {
    if (event.state === 'start') {
      const existing = active.get(event.stage);
      active.set(event.stage, { label: event.label, startedAt: existing?.startedAt ?? now() });
      ensureTimer();
      draw();
      return;
    }
    const existing = active.get(event.stage);
    active.delete(event.stage);
    const duration = existing ? `  ${paintMuted(formatElapsed(now() - existing.startedAt))}` : '';
    const line = `  ${paintCheck(event.state === 'done')} ${paintMuted(event.label)}${duration}`;
    completedCount += 1;
    if (active.size === 0) stopTimer();
    draw(line);
  };

  const stop = (): void => {
    stopTimer();
    active.clear();
    let chunk = '';
    if (drawnLines > 0 || cursorHidden || oscActive) {
      chunk += SYNC_START + eraseActive();
      if (cursorHidden) {
        chunk += SHOW_CURSOR;
        cursorHidden = false;
      }
      if (oscActive) {
        chunk += OSC_PROGRESS_CLEAR;
        oscActive = false;
      }
      chunk += SYNC_END;
    }
    // Add one blank separator line between the completed stage timeline and the final review output.
    if (completedCount > 0) {
      chunk += '\n';
      completedCount = 0;
    }
    if (chunk) io.write(chunk);
  };

  return { emit, stop };
}

/** A real stderr spinner when stderr is an interactive terminal, with signal cleanup so Ctrl-C restores the cursor. */
export function stderrSpinner(): ProgressReporter | undefined {
  if (!process.stderr.isTTY || process.env['TERM'] === 'dumb') return undefined;
  const noColor = Boolean(process.env['NO_COLOR']);
  const colorTerm = (process.env['COLORTERM'] ?? '').toLowerCase();
  const truecolor = !noColor && (colorTerm === 'truecolor' || colorTerm === '24bit');
  const inner = createSpinner({
    write: (chunk) => {
      process.stderr.write(chunk);
    },
    columns: () => process.stderr.columns || 80,
    color: !noColor,
    truecolor,
    osc: true,
  });
  let listening = false;
  const onSignal = (signal: NodeJS.Signals): void => {
    cleanup();
    process.kill(process.pid, signal);
  };
  const cleanup = (): void => {
    if (listening) {
      listening = false;
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    }
    inner.stop();
  };
  return {
    emit: (event) => {
      if (!listening) {
        listening = true;
        process.once('SIGINT', onSignal);
        process.once('SIGTERM', onSignal);
      }
      inner.emit(event);
    },
    stop: cleanup,
  };
}
