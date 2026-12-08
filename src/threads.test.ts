import { describe, expect, it } from 'vitest';
import { fromThreads } from './threads.js';

const HEAD = 'cd61ef8ec874'.padEnd(40, '0');

// The opening of a real CodeRabbit thread: a comment marker, the severity line with its icon, then the problem in bold.
const body = (severity: string, title: string): string =>
  `<!-- coderabbit-ai-generated:v1 -->\n\n**<picture><img src="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/major-16.svg" width="16" height="16" align="absmiddle" alt=""></picture> ${severity}** · **Security & Privacy** · **Quick win**\n\n**${title}**\n\n\`action.yml:24\` puts the token in the step environment. This is a Critical point only in prose.`;

const thread = (
  severity: string,
  over: { resolved?: boolean; login?: string; path?: string; line?: number | null; text?: string } = {},
): object => ({
  isResolved: over.resolved ?? false,
  path: over.path ?? 'src/cli.ts',
  line: over.line === undefined ? 10 : over.line,
  originalLine: 7,
  comments: {
    nodes: [
      {
        author: { login: over.login ?? 'coderabbitai' },
        body: over.text ?? body(severity, `A ${severity} problem.`),
        url: 'https://github.com/o/r/pull/1#discussion_r1',
      },
    ],
  },
});

const reply = (
  threads: object[],
  check: object | null = { name: 'CodeRabbit', status: 'COMPLETED', conclusion: 'SUCCESS', title: 'Finished' },
  more = false,
): object => ({
  data: {
    repository: {
      pullRequest: {
        headRefOid: HEAD,
        reviewThreads: { pageInfo: { hasNextPage: more }, nodes: threads },
        commits: {
          nodes: [
            {
              commit: {
                statusCheckRollup: {
                  contexts: {
                    nodes: [
                      { name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' },
                      {},
                      ...(check ? [check] : []),
                    ],
                  },
                },
              },
            },
          ],
        },
      },
    },
  },
});

describe('fromThreads', () => {
  it('scores the open threads with the usual table: critical is P0, major P1, minor P2', () => {
    const result = fromThreads(
      reply([thread('Major'), thread('Minor', { path: 'src/a.ts', line: 3 }), thread('Minor')]),
    );
    expect(result).toMatchObject({
      version: 1,
      head: HEAD,
      score: 3,
      origin: '3 open CodeRabbit threads (0 resolved)',
    });
    expect(result.findings[0]).toEqual({
      priority: 'P1',
      type: 'logic',
      path: 'src/cli.ts',
      line: 10,
      title: 'A Major problem.',
      why: 'https://github.com/o/r/pull/1#discussion_r1',
      lens: 'coderabbit',
    });
    expect(fromThreads(reply([thread('Critical')])).score).toBe(2);
    expect(fromThreads(reply([thread('Major'), thread('Major')])).score).toBe(2);
    expect(fromThreads(reply([thread('Minor'), thread('Minor')])).score).toBe(4);
  });

  it('reads the severity from the first line only, in the older layout too', () => {
    const old = '_⚠️ Potential issue_ | _🟡 Minor_\n\n**Use the documented flag.**\n\nA major rewrite is not needed.';
    expect(fromThreads(reply([thread('', { text: old })])).findings[0]).toMatchObject({
      priority: 'P2',
      title: 'Use the documented flag.',
    });
  });

  it('leaves out resolved threads and threads somebody else started', () => {
    const result = fromThreads(
      reply([thread('Major', { resolved: true }), thread('Critical', { login: 'a-person' }), thread('Minor')]),
    );
    expect(result.findings.map((finding) => finding.priority)).toEqual(['P2']);
    expect(result).toMatchObject({ score: 5, origin: '1 open CodeRabbit thread (1 resolved)' });
  });

  it('lists trivial and info threads as notes that do not change the score', () => {
    const result = fromThreads(reply([thread('Trivial'), thread('Info'), thread('Trivial')]));
    expect(result.findings.map((finding) => finding.type)).toEqual(['style', 'style', 'style']);
    expect(result.score).toBe(5);
  });

  it('counts a thread whose severity it cannot read as blocking', () => {
    const result = fromThreads(reply([thread('', { text: 'Something looks off here.' })]));
    expect(result.findings[0]).toMatchObject({ priority: 'P1', title: '(untitled)' });
    expect(result.findings[0]?.why).toContain('Severity not recognized');
    expect(result.score).toBe(3);
  });

  it('uses the original line for a thread on a line that has since moved', () => {
    expect(fromThreads(reply([thread('Minor', { line: null })])).findings[0]?.line).toBe(7);
  });

  it('gives a 5 for no open threads only when CodeRabbit finished reviewing the head commit', () => {
    expect(fromThreads(reply([]))).toMatchObject({
      score: 5,
      findings: [],
      origin: '0 open CodeRabbit threads (0 resolved)',
    });
    expect(() => fromThreads(reply([], null))).toThrow(
      'no score: CodeRabbit has not looked at cd61ef8ec874 (it has no check on that commit)',
    );
    expect(() => fromThreads(reply([], { name: 'CodeRabbit', status: 'IN_PROGRESS', conclusion: null }))).toThrow(
      'its check says "still running"',
    );
    // What a rate-limited review looks like: the check completes, as neutral.
    const limited = { name: 'CodeRabbit', status: 'COMPLETED', conclusion: 'NEUTRAL', title: 'Review rate limited' };
    expect(() => fromThreads(reply([], limited))).toThrow('its check says "Review rate limited"');
    expect(() => fromThreads(reply([thread('Major', { resolved: true })], limited))).toThrow('no score');
  });

  it('refuses to score from the first page of more than 100 threads, or from an answer with no pull request', () => {
    expect(() => fromThreads(reply([thread('Minor')], null, true))).toThrow('no score');
    expect(() =>
      fromThreads(reply([thread('Minor')], { name: 'CodeRabbit', status: 'COMPLETED', conclusion: 'SUCCESS' }, true)),
    ).toThrow('more than 100 review threads');
    expect(() => fromThreads({ data: { repository: { pullRequest: null } } })).toThrow('no such pull request');
    expect(() => fromThreads({ errors: [{ message: 'nope' }] })).toThrow('no such pull request');
  });
});
