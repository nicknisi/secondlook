import type { PostMode } from './post.js';
import type { Finding, ProgressEvent } from './types.js';

export interface StageEntry {
  readonly stage: string;
  readonly label: string;
  readonly state: 'start' | 'done' | 'fail';
  readonly startedAt: number;
  readonly endedAt?: number;
}

/** Mutually exclusive TUI lifecycle modes: each state owns only the data valid while it is active. */
export type TuiMode =
  | { readonly kind: 'browsing' }
  | { readonly kind: 'help' }
  | { readonly kind: 'search'; readonly query: string }
  | { readonly kind: 'confirmPost'; readonly postMode: PostMode; readonly chosen: readonly Finding[] }
  | {
      readonly kind: 'reviewing';
      readonly fresh: boolean;
      readonly startedAt: number;
      readonly tick: number;
      readonly stages: readonly StageEntry[];
    }
  | { readonly kind: 'busy'; readonly op: 'post' | 'triage' | 'copy' | 'open' }
  | { readonly kind: 'suspended'; readonly label: string }
  | { readonly kind: 'refreshing'; readonly label: string }
  | { readonly kind: 'closed' };

export type TuiEvent =
  | { readonly type: 'quit' }
  | { readonly type: 'openHelp' }
  | { readonly type: 'search'; readonly query: string }
  | { readonly type: 'closeModal' }
  | { readonly type: 'openConfirmPost'; readonly postMode: PostMode; readonly chosen: readonly Finding[] }
  | { readonly type: 'confirmPost' }
  | { readonly type: 'startReview'; readonly fresh: boolean; readonly startedAt: number }
  | { readonly type: 'reviewTick' }
  | { readonly type: 'reviewProgress'; readonly event: ProgressEvent; readonly at: number }
  | { readonly type: 'reviewFinished' }
  | { readonly type: 'startBusy'; readonly op: 'triage' | 'copy' | 'open' }
  | { readonly type: 'busyFinished' }
  | { readonly type: 'startExternal'; readonly label: string }
  | { readonly type: 'externalReturned' }
  | { readonly type: 'refreshFinished' };

export type TuiEffect =
  | { readonly type: 'runReview'; readonly fresh: boolean }
  | { readonly type: 'runPost'; readonly postMode: PostMode; readonly chosen: readonly Finding[] }
  | { readonly type: 'abortActive' }
  | { readonly type: 'cleanupAndResolve' };

export const IGNORE: unique symbol = Symbol('secondlook.tui.ignore');
type Ignore = typeof IGNORE;

export interface TuiStep {
  readonly state: TuiMode;
  readonly effects: readonly TuiEffect[];
}

export interface TuiTransition extends TuiStep {
  readonly handled: boolean;
}

type Handler<Current extends TuiMode, E extends TuiEvent> = ((state: Current, event: E) => TuiMode | TuiStep) | Ignore;

export type TuiMachineTable = {
  readonly [K in TuiMode['kind']]: {
    readonly [T in TuiEvent['type']]: Handler<Extract<TuiMode, { kind: K }>, Extract<TuiEvent, { type: T }>>;
  };
};

const emit = (state: TuiMode, ...effects: TuiEffect[]): TuiStep => ({ state, effects });

const isStep = (value: TuiMode | TuiStep): value is TuiStep => 'state' in value && 'effects' in value;

function applyProgress(stages: readonly StageEntry[], event: ProgressEvent, at: number): readonly StageEntry[] {
  if (event.state === 'start') {
    const idx = stages.findIndex((s) => s.stage === event.stage && s.state === 'start');
    if (idx !== -1) {
      return stages.map((entry, i) => (i === idx ? { ...entry, label: event.label } : entry));
    }
    return [...stages, { stage: event.stage, label: event.label, state: 'start', startedAt: at }];
  }
  let idx = -1;
  for (let i = stages.length - 1; i >= 0; i--) {
    if (stages[i]?.stage === event.stage && stages[i]?.state === 'start') {
      idx = i;
      break;
    }
  }
  if (idx !== -1) {
    return stages.map((entry, i) =>
      i === idx ? { ...entry, label: event.label, state: event.state, endedAt: at } : entry,
    );
  }
  const last = stages.at(-1);
  if (last && last.stage === event.stage && last.state === event.state && last.label === event.label) {
    return stages;
  }
  return [...stages, { stage: event.stage, label: event.label, state: event.state, startedAt: at, endedAt: at }];
}

const ALL_IGNORED: { readonly [T in TuiEvent['type']]: Ignore } = {
  quit: IGNORE,
  openHelp: IGNORE,
  search: IGNORE,
  closeModal: IGNORE,
  openConfirmPost: IGNORE,
  confirmPost: IGNORE,
  startReview: IGNORE,
  reviewTick: IGNORE,
  reviewProgress: IGNORE,
  reviewFinished: IGNORE,
  startBusy: IGNORE,
  busyFinished: IGNORE,
  startExternal: IGNORE,
  externalReturned: IGNORE,
  refreshFinished: IGNORE,
};

const CLOSE_CLEAN = (): TuiStep => emit({ kind: 'closed' }, { type: 'cleanupAndResolve' });
const CLOSE_ABORT = (): TuiStep => emit({ kind: 'closed' }, { type: 'abortActive' }, { type: 'cleanupAndResolve' });

/**
 * Exhaustive transition table for the TUI lifecycle.
 * Every state lists a handler or IGNORE for every event, making impossible flag overlaps compile errors.
 */
export const TUI_STATES: TuiMachineTable = {
  browsing: {
    ...ALL_IGNORED,
    quit: CLOSE_CLEAN,
    openHelp: () => ({ kind: 'help' }),
    search: (_state, { query }) => ({ kind: 'search', query }),
    openConfirmPost: (_state, { postMode, chosen }) => ({ kind: 'confirmPost', postMode, chosen }),
    startReview: (_state, { fresh, startedAt }) =>
      emit({ kind: 'reviewing', fresh, startedAt, tick: 0, stages: [] }, { type: 'runReview', fresh }),
    startBusy: (_state, { op }) => ({ kind: 'busy', op }),
    startExternal: (_state, { label }) => ({ kind: 'suspended', label }),
  },
  search: {
    ...ALL_IGNORED,
    quit: CLOSE_CLEAN,
    search: (_state, { query }) => ({ kind: 'search', query }),
    closeModal: () => ({ kind: 'browsing' }),
  },
  help: {
    ...ALL_IGNORED,
    quit: CLOSE_CLEAN,
    closeModal: () => ({ kind: 'browsing' }),
  },
  confirmPost: {
    ...ALL_IGNORED,
    quit: CLOSE_CLEAN,
    closeModal: () => ({ kind: 'browsing' }),
    confirmPost: (state) =>
      emit({ kind: 'busy', op: 'post' }, { type: 'runPost', postMode: state.postMode, chosen: state.chosen }),
  },
  reviewing: {
    ...ALL_IGNORED,
    quit: CLOSE_ABORT,
    reviewTick: (state) => ({ ...state, tick: state.tick + 1 }),
    reviewProgress: (state, { event, at }) => ({ ...state, stages: applyProgress(state.stages, event, at) }),
    reviewFinished: () => ({ kind: 'browsing' }),
  },
  busy: {
    ...ALL_IGNORED,
    quit: CLOSE_ABORT,
    busyFinished: () => ({ kind: 'browsing' }),
  },
  suspended: {
    ...ALL_IGNORED,
    quit: CLOSE_ABORT,
    externalReturned: (state) => ({ kind: 'refreshing', label: state.label }),
  },
  refreshing: {
    ...ALL_IGNORED,
    quit: CLOSE_ABORT,
    refreshFinished: () => ({ kind: 'browsing' }),
  },
  closed: {
    ...ALL_IGNORED,
  },
};

/** Pure state transition: returns the next mode, any effects to run, and whether a non-IGNORE handler matched. */
export function transitionTui(state: TuiMode, event: TuiEvent): TuiTransition {
  const row = TUI_STATES[state.kind] as Record<
    TuiEvent['type'],
    ((s: TuiMode, e: TuiEvent) => TuiMode | TuiStep) | Ignore
  >;
  const handler = row[event.type];
  if (handler === IGNORE) return { state, effects: [], handled: false };
  const result = handler(state, event);
  return isStep(result)
    ? { state: result.state, effects: result.effects, handled: true }
    : { state: result, effects: [], handled: true };
}
