import { inDiffHunk, parseDiff } from './diff.js';
import { inlineMarker, legacyFindingFingerprint, toComment, toInlineBody, toReviewSummary } from './format.js';
import type { Finding, Result } from './types.js';

/** Marker shared with action.sh so CLI --post and GitHub Actions update the same sticky comment. */
export const STICKY_MARKER = '<!-- secondlook -->';

export type PostMode = 'summary' | 'inline';

export interface PrTarget {
  /** `owner/name` */
  repo: string;
  number: string;
}

/** Runs `gh <args>` with optional stdin (for safe JSON payloads via `--input -`). */
export type GhRunner = (args: readonly string[], stdin?: string) => Promise<string>;

export type PostResult =
  | { mode: 'summary'; url: string; updated: boolean }
  | { mode: 'inline'; url: string; posted: number; skipped: number; fallback: number };

interface IssueComment {
  id?: number;
  body?: string;
  html_url?: string;
  user?: { login?: string };
}

const OPEN_MARKERS_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          isResolved
          comments(first: 1) {
            nodes { body }
          }
        }
      }
    }
  }
}
`;

const MARKER_RE = /<!-- secondlook:[0-9a-f]{12} -->/g;

export async function viewerLogin(gh: GhRunner): Promise<string> {
  try {
    const login = (await gh(['api', 'user', '--jq', '.login'])).trim();
    if (login) return login;
  } catch {
    // GitHub Actions installation tokens cannot query `/user`; fall back to the bot login in CI.
    if (process.env['GITHUB_ACTIONS'] === 'true') return 'github-actions[bot]';
  }
  throw new Error('could not determine authenticated GitHub user (run `gh auth login`)');
}

function flattenComments(raw: string): IssueComment[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  if (parsed.length > 0 && Array.isArray(parsed[0])) {
    return (parsed as IssueComment[][]).flat();
  }
  return parsed as IssueComment[];
}

/** Post or update a single sticky `<!-- secondlook -->` summary comment authored by the current GitHub user. */
export async function postSummary(
  pr: PrTarget,
  result: Result,
  gh: GhRunner,
  options: { verbose?: boolean; actor?: string; beforeWrite?: () => Promise<void> } = {},
): Promise<PostResult> {
  const actor = options.actor ?? (await viewerLogin(gh));
  const raw = await gh(['api', `repos/${pr.repo}/issues/${pr.number}/comments`, '--paginate', '--slurp']);
  const comments = flattenComments(raw);
  const existing = comments
    .filter(
      (comment) =>
        comment.user?.login === actor && typeof comment.body === 'string' && comment.body.startsWith(STICKY_MARKER),
    )
    .at(-1);

  const payload = JSON.stringify({
    body: `${STICKY_MARKER}\n${toComment(result, { verbose: Boolean(options.verbose) })}`,
  });
  await options.beforeWrite?.();
  if (existing?.id !== undefined) {
    const reply = JSON.parse(
      await gh(['api', '-X', 'PATCH', `repos/${pr.repo}/issues/comments/${existing.id}`, '--input', '-'], payload),
    ) as { html_url?: string };
    return { mode: 'summary', url: reply.html_url ?? existing.html_url ?? '', updated: true };
  }
  const reply = JSON.parse(
    await gh(['api', '-X', 'POST', `repos/${pr.repo}/issues/${pr.number}/comments`, '--input', '-'], payload),
  ) as { html_url?: string };
  return { mode: 'summary', url: reply.html_url ?? '', updated: false };
}

interface ThreadsPage {
  data?: {
    repository?: {
      pullRequest?: {
        reviewThreads?: {
          pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
          nodes?: { isResolved?: boolean; comments?: { nodes?: { body?: string }[] } }[];
        };
      };
    };
  };
}

/** Collect markers from unresolved secondlook review threads so re-runs do not post duplicate inline comments. */
async function openMarkers(pr: PrTarget, gh: GhRunner): Promise<Set<string>> {
  const [owner, name] = pr.repo.split('/');
  if (!owner || !name) return new Set();
  const found = new Set<string>();
  let cursor: string | undefined;
  // Cap pagination at 10 pages (1,000 threads) so a pathological PR cannot loop forever.
  for (let page = 0; page < 10; page++) {
    const args = [
      'api',
      'graphql',
      '-f',
      `query=${OPEN_MARKERS_QUERY}`,
      '-F',
      `owner=${owner}`,
      '-F',
      `name=${name}`,
      '-F',
      `number=${pr.number}`,
      ...(cursor ? ['-F', `cursor=${cursor}`] : []),
    ];
    const reply = JSON.parse(await gh(args)) as ThreadsPage;
    const threads = reply.data?.repository?.pullRequest?.reviewThreads;
    if (!Array.isArray(threads?.nodes)) throw new Error('Could not check existing PR threads; not posting.');
    for (const thread of threads.nodes) {
      if (typeof thread?.isResolved !== 'boolean') throw new Error('Invalid thread resolution; not posting.');
      if (thread.isResolved) continue;
      const comments = thread.comments?.nodes;
      const body = Array.isArray(comments) ? comments[0]?.body : undefined;
      if (typeof body !== 'string' || !body.trim()) throw new Error('Missing thread comment body; not posting.');
      for (const match of body.matchAll(MARKER_RE)) found.add(match[0]);
    }
    if (typeof threads.pageInfo?.hasNextPage !== 'boolean') throw new Error('Incomplete thread list; not posting.');
    if (!threads.pageInfo.hasNextPage) break;
    if (typeof threads.pageInfo.endCursor !== 'string' || !threads.pageInfo.endCursor || page === 9)
      throw new Error('Incomplete thread list; not posting.');
    cursor = threads.pageInfo.endCursor;
  }
  return found;
}

/**
 * Post a GitHub PR review (`event: "COMMENT"`) with inline comments on findings inside diff hunks,
 * skipping already-open duplicate threads and folding non-hunk findings into the review summary body.
 */
export async function postInline(
  pr: PrTarget,
  result: Result,
  diff: string,
  gh: GhRunner,
  options: { verbose?: boolean; findings?: readonly Finding[]; beforeWrite?: () => Promise<void> } = {},
): Promise<PostResult> {
  const byPath = new Map(parseDiff(diff).map((file) => [file.path, file]));
  const selected = options.findings ?? result.findings.filter((finding) => finding.preference === undefined);
  const existing = selected.length > 0 ? await openMarkers(pr, gh) : new Set<string>();

  const comments: { path: string; line: number; side: 'RIGHT'; body: string }[] = [];
  const fallback: Finding[] = [];
  let skipped = 0;

  for (const finding of selected) {
    const file = byPath.get(finding.path);
    if (file && inDiffHunk(file, finding.line)) {
      const marker = inlineMarker(finding);
      const legacyMarker = `<!-- secondlook:${legacyFindingFingerprint(finding)} -->`;
      if (existing.has(marker) || existing.has(legacyMarker)) {
        skipped += 1;
      } else {
        comments.push({
          path: finding.path,
          line: finding.line,
          side: 'RIGHT',
          body: toInlineBody(finding, { verbose: Boolean(options.verbose) }),
        });
      }
    } else {
      fallback.push(finding);
    }
  }

  const summary = toReviewSummary(result, comments.length, skipped, fallback, {
    verbose: Boolean(options.verbose),
    includePreferences: options.findings !== undefined,
  });
  const body = `${STICKY_MARKER}\n${summary}`;
  const payload = JSON.stringify({
    commit_id: result.head,
    event: 'COMMENT',
    body,
    ...(comments.length > 0 ? { comments } : {}),
  });
  await options.beforeWrite?.();
  const reply = JSON.parse(
    await gh(['api', '-X', 'POST', `repos/${pr.repo}/pulls/${pr.number}/reviews`, '--input', '-'], payload),
  ) as { html_url?: string };
  return {
    mode: 'inline',
    url: reply.html_url ?? '',
    posted: comments.length,
    skipped,
    fallback: fallback.length,
  };
}
