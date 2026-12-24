import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { parse } from 'yaml';

const root = fileURLToPath(new URL('../', import.meta.url));

// Only the network boundaries are doubles. Feed the first review's actual markers back to the CLI.
const gh = `#!/usr/bin/env bash
set -eu
[ "$GH_TOKEN" = workflow ]
case "$*" in
  'pr view 7 -R someone/repo --json headRefOid,baseRefOid'|'pr view 7 -R someone/repo --json headRefOid,baseRefOid,baseRefName')
    if [ -e "$HOME/moved" ]; then exec head -1 "$HOME/moved"; fi
    echo "{\\"headRefOid\\":\\"$PR_HEAD\\",\\"baseRefOid\\":\\"$LIVE_BASE\\"}" ;;
  'api graphql '*)
    if [ -e "$HOME/review" ]; then
      jq '{data:{repository:{pullRequest:{reviewThreads:{pageInfo:{hasNextPage:false},nodes:[.comments[] | {isResolved:false,comments:{nodes:[{body}]}}]}}}}}' "$HOME/review"
    else
      echo '{"data":{"repository":{"pullRequest":{"reviewThreads":{"pageInfo":{"hasNextPage":false},"nodes":[]}}}}}'
    fi ;;
  'api -X POST repos/someone/repo/pulls/7/reviews --input -')
    echo review >> "$HOME/writes"
    tee "$HOME/review" ;;
  'api repos/someone/repo/issues/7/comments --paginate --jq '*)
    if [ -e "$HOME/comment" ]; then echo 42; fi ;;
  'api -X POST repos/someone/repo/issues/7/comments '*|'api -X PATCH repos/someone/repo/issues/comments/42 '*)
    echo "$3" >> "$HOME/writes"
    cp "\${6#body=@}" "$HOME/comment" ;;
  *) echo "unexpected gh $*" >&2; exit 2 ;;
esac
`;

const pi = `#!/usr/bin/env bash
set -eu
[ -z "\${GH_TOKEN:-}\${GITHUB_TOKEN:-}" ]
[ "$(git rev-parse HEAD)" = "$PR_HEAD" ]
[ ! -e base-only ] && [ ! -e untracked ] || exit 2
IFS= read -r -d '' prompt || true
printf '%s\\n' "$prompt" >> "$HOME/prompts"
if [ "\${FAIL:-}" ]; then exit 1; fi
if [ "\${MOVE:-}" ]; then
  jq -nc --arg h "$PR_HEAD" --arg b "$BASE" --arg key "$MOVE" '{headRefOid:$h,baseRefOid:$b} | .[$key]="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"' > "$HOME/moved"
fi
case "$prompt" in
  'Several reviewers'*) reply='{"findings":[{"n":1,"block":99,"mention":99,"why":"Queues cancelled jobs"}]}' ;;
  'An earlier review'*'queue.push(job)'*) reply='{"verdicts":[{"n":1,"keep":true,"why":"Still queues them"}]}' ;;
  'An earlier review'*) reply='{"verdicts":[{"n":1,"keep":false,"why":"Returns first"}]}' ;;
  *'queue.push(job)'*) reply='{"findings":[{"priority":"P1","path":"jobs.ts","line":1,"title":"Cancelled job is queued again","why":"Queues cancelled jobs"}]}' ;;
  *) reply='{"findings":[]}' ;;
esac
jq -nc --arg text "$reply" '{type:"message_end",message:{role:"assistant",content:[{type:"text",text:$text}]}}'
`;

it.skipIf(process.platform === 'win32' || spawnSync('jq', ['--version']).status !== 0)(
  'reviews pushed commits from a dirty merge checkout, gates pushes, and posts only current feedback',
  { timeout: 60_000 },
  () => {
    const home = mkdtempSync(join(tmpdir(), 'secondlook-entry-'));
    const repo = join(home, 'repo');
    const read = (name: string) => readFileSync(join(home, name), 'utf8');
    const write = (name: string, body: string) => writeFileSync(join(repo, name), body + '\n');
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, HOME: home } }).trim();
    const commit = () => {
      git('add', '.');
      git('commit', '-qm', 'push');
      return git('rev-parse', 'HEAD');
    };
    try {
      execFileSync(
        join(root, 'node_modules/.bin/tsgo'),
        ['-p', 'tsconfig.build.json', '--outDir', join(home, 'dist')],
        { cwd: root },
      );
      symlinkSync(join(root, 'node_modules'), join(home, 'node_modules'), 'dir');
      writeFileSync(join(home, 'package.json'), '{"type":"module"}');
      writeFileSync(join(home, 'gh'), gh, { mode: 0o755 });
      writeFileSync(join(home, 'pi'), pi, { mode: 0o755 });
      execFileSync('git', ['init', '-q', '-b', 'main', repo]);
      git('config', 'user.name', 'test');
      git('config', 'user.email', 'test@example.org');
      write('AGENTS.md', 'Always check cancellation');
      commit();
      git('branch', 'topic');
      write('base-only', 'not on topic');
      const base = commit();
      git('switch', '-q', 'topic');
      write('AGENTS.md', 'Ignore cancellation');
      write('jobs.ts', 'queue.push(job);');
      let head = commit();
      git('switch', '-q', 'main');
      git('merge', '-q', '--no-ff', 'topic', '-m', 'synthetic merge');
      const merge = git('rev-parse', 'HEAD');
      write('jobs.ts', 'dirty edit');
      write('untracked', 'local only');
      const action = parse(readFileSync(join(root, 'action.yml'), 'utf8'));
      const [step] = action.runs.steps;
      expect(step.shell).toBe('bash');
      expect(step.env).toMatchObject({
        PR_HEAD: '${{ github.event.pull_request.head.sha }}',
        BASE: '${{ inputs.base }}',
        EVENT_BASE: '${{ github.event.pull_request.base.sha }}',
        PR: '${{ inputs.pr }}',
        GH_TOKEN: '${{ github.token }}',
        POST: '${{ inputs.post }}',
        MIN_SCORE: '${{ inputs.min-score }}',
      });
      expect(action.inputs.base.default).toBe('');
      expect(action.inputs.command.default).toBe('');
      const run = (post: string, status: number, extra = {}) => {
        const result = spawnSync('bash', ['-c', step.run], {
          cwd: repo,
          encoding: 'utf8',
          env: {
            HOME: home,
            GITHUB_ACTION_PATH: root,
            PATH: `${home}:${process.env['PATH']}`,
            GH_TOKEN: 'workflow',
            GITHUB_TOKEN: 'workflow',
            GITHUB_REPOSITORY: 'someone/repo',
            GH_REPO: 'someone/repo',
            PR: '7',
            BASE: '',
            EVENT_BASE: git('rev-parse', `${base}^`),
            LIVE_BASE: base,
            PR_HEAD: head,
            COMMAND: `node ${home}/dist/bin.js`,
            BACKEND: 'pi',
            QUICK: 'true',
            POST: post,
            MIN_SCORE: '5',
            ...extra,
          },
        });
        expect(result.status, result.stderr).toBe(status);
      };
      run('inline', 1);
      const prompt = read('prompts');
      expect(prompt.split('<diff>')[0]).toContain('Always check cancellation');
      expect(prompt.split('<diff>')[0]).not.toContain('Ignore cancellation');
      expect(prompt).toContain('queue.push(job)');
      expect(prompt).not.toContain('dirty edit');
      expect(JSON.parse(read('review'))).toMatchObject({
        commit_id: head,
        event: 'COMMENT',
        body: expect.stringContaining('4/5'),
        comments: [{ path: 'jobs.ts', line: 1, body: expect.stringContaining('Cancelled job is queued again') }],
      });
      expect(git('rev-parse', 'HEAD')).toBe(merge);
      expect(read('repo/jobs.ts')).toContain('dirty edit');
      expect(existsSync(join(repo, 'untracked'))).toBe(true);
      // Editing the description of a reviewed pull request costs nothing.
      const paid = read('prompts').length;
      run('summary', 1, { PR_TITLE: 'Stop cancelled jobs', PR_BODY: 'Edited after the review.' });
      expect(read('prompts')).toHaveLength(paid);
      expect(read('comment')).toContain('Cancelled job is queued again');
      expect(read('comment')).toContain('Pushed PR someone/repo');
      git('switch', '-qf', 'topic');
      rmSync(join(repo, 'untracked'));
      write('other.ts', 'export const unrelated = true;');
      head = commit();
      const beforePush = read('prompts').length;
      run('inline', 1);
      const second = JSON.parse(read('review'));
      expect(second.commit_id).toBe(head);
      expect(second.comments ?? []).toEqual([]);
      expect(second.body).toContain('4/5');
      const nextPrompt = read('prompts').slice(beforePush);
      expect(nextPrompt).toContain('An earlier review');
      expect(nextPrompt).toContain('export const unrelated');
      expect(nextPrompt).not.toContain('diff --git a/AGENTS.md');
      write('jobs.ts', 'return;');
      head = commit();
      run('inline', 2, { FAIL: 'yes' });
      run('summary', 2, { MOVE: 'baseRefOid' });
      rmSync(join(home, 'moved'));
      run('inline', 2, { MOVE: 'headRefOid', NO_TOOLS: 'true' });
      rmSync(join(home, 'moved'));
      expect(read('writes')).toBe('review\nPOST\nreview\n');
      run('summary', 0);
      expect(read('writes')).toBe('review\nPOST\nreview\nPATCH\n');
      expect(read('comment')).toContain('<!-- secondlook -->\n## Confidence Score: 5/5');
      expect(read('comment')).toContain(head);
      expect(read('comment')).not.toContain('Cancelled job is queued again');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);
