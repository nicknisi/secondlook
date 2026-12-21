import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../action.sh', import.meta.url));
const hasJq = spawnSync('jq', ['--version']).status === 0;

// action.sh is bash, and the stand-in for gh below answers `--jq` with the real jq.
describe.skipIf(process.platform === 'win32' || !hasJq)('action.sh', () => {
  let dir: string;
  let sha: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'secondlook-action-'));
    const git = (...args: string[]) =>
      execFileSync('git', args, {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
      }).trim();
    git('init', '-q');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', 'base');
    sha = git('rev-parse', 'HEAD');
    // gh: logs each call with the token it was given, keeps the posted body, and lists $FAKE_COMMENTS.
    const gh = `#!/usr/bin/env bash
echo "gh $* token=\${GH_TOKEN:-none}" >> "${dir}/calls.log"
for a in "$@"; do case "$a" in body=@*) cp "\${a#body=@}" "${dir}/posted.md";; esac; done
case " $* " in
  *" pr view "*) echo '{"headRefOid":"${sha}","baseRefOid":"${sha}"}';;
  *" -X "*) ;;
  *) expr=""; while [ $# -gt 0 ]; do [ "$1" = "--jq" ] && expr="$2"; shift; done; echo "\${FAKE_COMMENTS:-[]}" | jq -r "$expr";;
esac
`;
    // The review command: logs each invocation with its token visibility, prints args, and exits with $FAKE_STATUS on review runs.
    const review = `#!/usr/bin/env bash
echo "cmd $* token=\${GH_TOKEN:-none} gh_token=\${GITHUB_TOKEN:-none}" >> "${dir}/cmd.log"
if [ "\${1:-}" = "post" ]; then
  exit 0
fi
if [ "\${LAUNCH_FAILED:-}" = true ]; then exit 1; fi
if [ "$1" = --base ]; then echo '{"head":"${sha}","score":3}' > "$4"; fi
echo "## Confidence Score: 3/5"
echo "<sub>Last reviewed commit: ${sha}</sub>"
echo "args: $*"
echo "review sees: \${GH_TOKEN:-nothing} \${GITHUB_TOKEN:-nothing}"
exit "\${FAKE_STATUS:-0}"
`;
    await writeFile(join(dir, 'gh'), gh);
    await writeFile(join(dir, 'review'), review);
    await chmod(join(dir, 'gh'), 0o755);
    await chmod(join(dir, 'review'), 0o755);
    await writeFile(join(dir, 'calls.log'), '');
    await writeFile(join(dir, 'cmd.log'), '');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const run = (
    env: Record<string, string> = {},
  ): { status: number; calls: string[]; cmdCalls: string[]; posted: Promise<string> } => {
    const result = spawnSync('bash', [script], {
      encoding: 'utf8',
      cwd: dir,
      env: {
        PATH: `${dir}:${process.env['PATH']}`,
        HOME: dir,
        PR: '7',
        BASE: sha,
        PR_HEAD: sha,
        GITHUB_REPOSITORY: 'someone/repo',
        GH_TOKEN: 'ghs_workflowtoken',
        GITHUB_TOKEN: 'ghs_workflowtoken',
        COMMAND: join(dir, 'review'),
        ...env,
      },
    });
    const calls = execFileSync('cat', [join(dir, 'calls.log')], { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean);
    const cmdCalls = execFileSync('cat', [join(dir, 'cmd.log')], { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean);
    return {
      status: result.status ?? -1,
      calls,
      cmdCalls,
      posted: readFile(join(dir, 'posted.md'), 'utf8').catch(() => ''),
    };
  };

  it('posts a first comment that starts with its marker', async () => {
    const { status, calls, posted } = run();
    expect(status).toBe(0);
    expect(calls.at(-1)).toContain('gh api -X POST repos/someone/repo/issues/7/comments');
    const body = await posted;
    expect(body.startsWith('<!-- secondlook -->\n## Confidence Score: 3/5')).toBe(true);
    expect(body).not.toContain('--quick');
    expect(body).not.toContain('--no-tools');
    expect(body).toContain(`args: --base ${sha} --state ${dir}/.cache/secondlook/someone/repo/pr-7.json --comment`);
  });

  it('keeps the workflow token from the review command, and still gives it to gh', async () => {
    const { calls, posted } = run();
    // The review reads files a pull request can change, and what it writes ends up in a public comment.
    expect(await posted).toContain('review sees: nothing nothing');
    expect(calls.every((call) => call.endsWith('token=ghs_workflowtoken'))).toBe(true);
  });

  it('updates its own comment, not one somebody else started with the marker, and passes a low score on as exit 1', async () => {
    const comments = [
      { id: 11, user: { login: 'someone' }, body: '<!-- secondlook -->\n## Confidence Score: 5/5' },
      { id: 22, user: { login: 'github-actions[bot]' }, body: '<!-- secondlook -->\nold' },
      { id: 33, user: { login: 'github-actions[bot]' }, body: 'another bot comment' },
    ];
    const { status, calls, posted } = run({
      FAKE_COMMENTS: JSON.stringify(comments),
      FAKE_STATUS: '1',
      MIN_SCORE: '5',
    });
    expect(status).toBe(1);
    expect(calls.at(-1)).toContain('gh api -X PATCH repos/someone/repo/issues/comments/22');
    expect(await posted).toContain('--min-score 5');
  });

  it('passes model, thinking, types, impact, and PR context through even without impact=model', async () => {
    const { posted } = run({
      MODEL: 'some/model',
      THINKING: 'high',
      QUICK: 'true',
      TYPES: 'all',
      IMPACT: 'signals',
      PR_TITLE: 'Dev preview prototype',
    });
    const body = await posted;
    expect(body).toContain(
      '--model some/model --thinking high --quick --types all --impact signals --context=Dev preview prototype',
    );
  });

  it('passes the pull request title and body as --context without expanding shell syntax, and honors explicit CONTEXT', async () => {
    const marker = join(dir, 'ran');
    const { posted } = run({
      PR_TITLE: '- Fix auth $(touch "' + marker + '")',
      PR_BODY: 'Details with `backticks` and "quotes"',
    });
    const body = await posted;
    expect(body).toContain(`--context=- Fix auth $(touch "${marker}")\n\nDetails with \`backticks\` and "quotes"`);
    await expect(readFile(marker, 'utf8')).rejects.toThrow('ENOENT');

    const explicit = await run({
      IMPACT: 'model',
      PR_TITLE: 'Default title',
      CONTEXT: 'Custom goal',
    }).posted;
    expect(explicit).toContain('--context=Custom goal');
    expect(explicit).not.toContain('Default title');
  });

  it("scores from CodeRabbit's threads when asked to, with the token and without a base", async () => {
    const { status, posted } = run({ SOURCE: 'coderabbit', BASE: '', MIN_SCORE: '4' });
    expect(status).toBe(0);
    const body = await posted;
    expect(body).toContain('args: threads --pr 7 --comment --min-score 4');
    // This path starts no model and reads no file of the pull request. It calls gh, which needs the token.
    expect(body).toContain('review sees: ghs_workflowtoken');
  });

  it('refuses a source it does not know, and a review with no base', async () => {
    expect(run({ SOURCE: 'greptile' })).toMatchObject({ status: 2, calls: [] });
    expect(run({ BASE: '' }).status).not.toBe(0);
  });

  it('does not start a review for an obsolete event', () => {
    expect(run({ PR_HEAD: 'a'.repeat(40) })).toMatchObject({ status: 2, cmdCalls: [] });
  });

  it('does not mistake a launcher failure for a low score, even with matching cached state', () => {
    const env = { MIN_SCORE: '5', POST: 'inline' };
    const first = run({ ...env, FAKE_STATUS: '1' });
    expect(first.status).toBe(1);
    const failed = run({ ...env, LAUNCH_FAILED: 'true' });
    expect(failed.status).toBe(2);
    expect(failed.cmdCalls.filter((line) => line.startsWith('cmd post'))).toHaveLength(1);
  });

  it('posts nothing when the review could not run', async () => {
    const { status, calls, cmdCalls } = run({ FAKE_STATUS: '2' });
    expect(status).toBe(2);
    expect(calls).toEqual([expect.stringContaining('gh pr view 7')]);
    expect(cmdCalls).toHaveLength(1);
  });

  it('forwards BACKEND and supports post=inline while keeping tokens stripped during review', async () => {
    const { status, calls, cmdCalls } = run({
      BACKEND: 'anthropic',
      POST: 'inline',
      FAKE_STATUS: '1',
      MIN_SCORE: '5',
    });
    expect(status).toBe(1);
    // Inline mode delegates posting to `secondlook post inline` instead of issue-comment gh api calls.
    expect(calls).toEqual([expect.stringContaining('gh pr view 7'), expect.stringContaining('gh pr view 7')]);
    expect(cmdCalls).toHaveLength(2);
    expect(cmdCalls[0]).toContain('--backend anthropic');
    expect(cmdCalls[0]).toContain('token=none gh_token=none');
    expect(cmdCalls[1]).toContain(
      `post inline --state ${dir}/.cache/secondlook/someone/repo/pr-7.json --base ${sha} --pr someone/repo#7`,
    );
    expect(cmdCalls[1]).toContain('token=ghs_workflowtoken');
  });

  it('forwards no-tools only to the review and isolates its state from tool-enabled runs', () => {
    const { status, cmdCalls } = run({
      BACKEND: 'pi',
      NO_TOOLS: 'true',
      POST: 'inline',
      MIN_SCORE: '5',
      FAKE_STATUS: '1',
    });
    expect(status).toBe(1);
    expect(cmdCalls).toHaveLength(2);
    expect(cmdCalls[0]).toContain('--no-tools');
    expect(cmdCalls[0]).toContain('token=none gh_token=none');
    for (const call of cmdCalls)
      expect(call).toContain(`--state ${dir}/.cache/secondlook/someone/repo/no-tools/pr-7.json`);
    expect(cmdCalls[1]).toContain('post inline');
    expect(cmdCalls[1]).not.toContain('--no-tools');
  });

  it.each(['claude', 'anthropic', 'openai'])('accepts a tool-free %s summary', async (backend) => {
    const { status, posted } = run({ BACKEND: backend, NO_TOOLS: 'true' });
    expect(status).toBe(0);
    expect(await posted).toContain('--no-tools');
  });

  it.each(['', 'auto', 'codex'])('refuses no-tools with backend "%s" before running or posting', (backend) => {
    expect(run({ BACKEND: backend, NO_TOOLS: 'true' })).toMatchObject({ status: 2, calls: [], cmdCalls: [] });
  });

  it('rejects a misspelled no-tools value rather than enabling tools', () => {
    expect(run({ BACKEND: 'pi', NO_TOOLS: 'ture' })).toMatchObject({ status: 2, calls: [], cmdCalls: [] });
  });

  it('skips post=inline when the review fails with status 2', () => {
    const failed = run({ POST: 'inline', FAKE_STATUS: '2' });
    expect(failed.status).toBe(2);
    expect(failed.calls).toEqual([expect.stringContaining('gh pr view 7')]);
    expect(failed.cmdCalls).toHaveLength(1);
  });

  it('refuses invalid post modes and post=inline with source=coderabbit', () => {
    expect(run({ POST: 'invalid' })).toMatchObject({ status: 2, calls: [], cmdCalls: [] });
    expect(run({ SOURCE: 'coderabbit', POST: 'inline', BASE: '' })).toMatchObject({
      status: 2,
      calls: [],
      cmdCalls: [],
    });
  });
});
