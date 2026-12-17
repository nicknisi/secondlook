/**
 * The review engine, free of pi and of any other host: it imports nothing outside this package and node itself.
 * A caller passes in a Host (how to run a model session, how to read a file at the base commit) and gets a Result back.
 */
export { review } from './review.js';
export { score } from './score.js';
export { impactOf } from './impact.js';
export { fromThreads, THREADS_QUERY } from './threads.js';
export {
  findingFingerprint,
  inlineMarker,
  toComment,
  toInlineBody,
  toReviewSummary,
  toText,
  type CommentOptions,
  type TextOptions,
} from './format.js';
export { loadRules, inScope, ignores, type DocRef, type FileRules, type Rule } from './rules.js';
export {
  parseDiff,
  annotateDiff,
  anchored,
  inDiffHunk,
  diffSnippet,
  type ChangedFile,
  type DiffSnippetLine,
  type Hunk,
} from './diff.js';
export type {
  Coverage,
  Finding,
  FindingType,
  Host,
  Impact,
  Input,
  Lens,
  Priority,
  ProgressEvent,
  Result,
  ReviewSession,
  RubricCategory,
  RubricVerdict,
  RunRequest,
  Score,
  Tool,
  Usage,
} from './types.js';
