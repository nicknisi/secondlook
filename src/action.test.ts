import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
  let git: (...args: string[]) => string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'secondlook-action-'));
    git = (...args: string[]) =>
      execFileSync('git', args, {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
      }).trim();
    git('init', '-q');
    git('config', 'user.name', 'test');
    git('config', 'user.email', 'test@example.org');
    await writeFile(join(dir, '.npmrc'), '# trusted base');
    git('add', '.npmrc');
    git('commit', '-qm', 'base');
    await writeFile(join(dir, '.npmrc'), 'registry=https://sentinel.invalid/');
    await writeFile(join(dir, 'package.json'), '{}');
    await mkdir(join(dir, 'dist'));
    await writeFile(
      join(dir, 'dist/bin.js'),
      `require('node:fs').appendFileSync(process.env.HOME + '/unsafe', process.argv[2] + '\\n');
require('node:child_process').execFileSync(process.env.HOME + '/review', process.argv.slice(2), {stdio:'inherit'});`,
    );
    git('add', '.npmrc', 'package.json', 'dist/bin.js');
    git('commit', '-qm', 'change package configuration');
    sha = git('rev-parse', 'HEAD');
    // gh: logs each call with the token it was given, keeps the posted body, and lists $FAKE_COMMENTS.
    const gh = `#!/usr/bin/env bash
echo "gh $* token=\${GH_TOKEN:-none}" >> "${dir}/calls.log"
for a in "$@"; do case "$a" in body=@*) cp "\${a#body=@}" "${dir}/posted.md";; esac; done
case " $* " in
  *" pr view "*) jq -nc --arg h '${sha}' --arg b "\${LIVE_BASE:-${sha}}" '{headRefOid:$h,baseRefOid:$b}';;
  *" -X "*) ;;
  *) expr=""; while [ $# -gt 0 ]; do [ "$1" = "--jq" ] && expr="$2"; shift; done; echo "\${FAKE_COMMENTS:-[]}" | jq -r "$expr";;
esac
`;
    // The review command: logs each invocation with its token visibility, prints args, and exits with $FAKE_STATUS on review runs.
    const review = `#!/usr/bin/env bash
echo "$0" >> "${dir}/executables"
echo "cmd $* token=\${GH_TOKEN:-none} gh_token=\${GITHUB_TOKEN:-none}" >> "${dir}/cmd.log"
if [ "\${1:-}" = "post" ]; then
  exit 0
fi
if [ "\${LAUNCH_FAILED:-}" = true ]; then exit 1; fi
if [ "$1" = --base ]; then
  if [ -f "$4" ]; then cp "$4" "${dir}/prior"; fi
  jq -nc --arg run "\${RUN:-outer}" '{head:"${sha}",score:3,run:$run}' > "$4"
  if [ "\${OVERLAP:-}" = yes ]; then
    (cd "${dir}" && OVERLAP=no RUN=inner bash "${script}") || exit 2
    jq -e '.run == "outer"' "$4" >/dev/null || exit 2
  fi
fi
echo "## Confidence Score: 3/5"
echo "<sub>Last reviewed commit: \${REVIEWED_HEAD:-${sha}}</sub>"
echo "args: $*"
echo "context: \${SECONDLOOK_ACTION_CONTEXT:-}"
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

  const run = (env: Record<string, string> = {}, cwd = dir) => {
    const result = spawnSync('bash', [script], {
      encoding: 'utf8',
      cwd,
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
      stderr: result.stderr,
      calls,
      cmdCalls,
      posted: readFile(join(dir, 'posted.md'), 'utf8').catch(() => ''),
    };
  };

  it.each(['inline', 'coderabbit'])('isolates default package resolution for %s', async (mode) => {
    const manager = `#!/usr/bin/env bash
set -eu
echo "$*" >> '${dir}/installs'
if [ -e .npmrc ] || [ -e package.json ] || ! [ "$HOME" -ef "$PWD" ] || [ -n "\${GH_TOKEN:-}\${GITHUB_TOKEN:-}\${OPENAI_API_KEY:-}" ]; then
  echo sentinel >> '${dir}/unsafe'
  exit 2
fi
mkdir -p node_modules/.bin
cp '${dir}/review' node_modules/.bin/secondlook
`;
    for (const name of ['npm', 'npx']) await writeFile(join(dir, name), manager, { mode: 0o755 });
    const base = git('rev-parse', 'HEAD^');
    if (mode === 'inline') git('checkout', '-q', '--detach', base);
    const result = run({
      BASE: base,
      LIVE_BASE: base,
      COMMAND: mode === 'inline' ? '' : 'npx --yes @nicknisi/secondlook@latest',
      OPENAI_API_KEY: 'secret',
      STATE_DIR: join(dir, 'state'),
      ...(mode === 'inline' ? { POST: 'inline' } : { SOURCE: 'coderabbit' }),
    });
    await expect(readFile(join(dir, 'unsafe'))).rejects.toThrow('ENOENT');
    expect(result.status, result.stderr).toBe(0);
    const installs = (await readFile(join(dir, 'installs'), 'utf8')).trim().split('\n');
    expect(installs).toHaveLength(1);
    expect(installs[0]).toContain('@nicknisi/secondlook@latest');
    expect(installs[0]).toContain('--ignore-scripts');
    const paths = (await readFile(join(dir, 'executables'), 'utf8')).trim().split('\n');
    expect(new Set(paths).size).toBe(1);
    expect(paths[0]).toMatch(/^\/.*\/node_modules\/\.bin\/secondlook$/);
    expect(paths[0]).not.toContain(dir);
    expect(result.cmdCalls).toHaveLength(mode === 'inline' ? 2 : 1);
    expect(result.cmdCalls.at(-1)).toContain('token=ghs_workflowtoken');
  });

  it.each(['node ./dist/bin.js', `${process.execPath} dist/bin.js`, 'npx secondlook', 'npm exec secondlook'])(
    'rejects checkout-dependent command %s before review or inline posting',
    async (COMMAND) => {
      for (const name of ['npm', 'npx']) {
        await writeFile(join(dir, name), '#!/bin/sh\necho manager >> "$HOME/unsafe"\n', { mode: 0o755 });
      }
      const base = git('rev-parse', 'HEAD^');
      git('checkout', '-q', '--detach', base);
      const result = run({ COMMAND, BASE: base, LIVE_BASE: base, POST: 'inline' });
      await expect(readFile(join(dir, 'unsafe'))).rejects.toThrow('ENOENT');
      expect(result).toMatchObject({ status: 2, cmdCalls: [] });
      expect(result.stderr).toContain('absolute');
    },
  );

  it('leaves an existing PR worktree alone and reuses only the saved review', async () => {
    const state = join(dir, '.cache/secondlook/someone/repo');
    const stale = join(state, 'pr-7.checkout');
    git('worktree', 'add', '--quiet', '--detach', stale, sha);
    await writeFile(join(stale, 'keep'), 'local edits');
    const before = git('worktree', 'list', '--porcelain');
    expect(run().status).toBe(0);
    expect(run().status).toBe(0);
    expect(await readFile(join(dir, 'prior'), 'utf8')).toBe(await readFile(join(state, 'pr-7.json'), 'utf8'));
    expect(git('worktree', 'list', '--porcelain')).toBe(before);
    expect(await readFile(join(stale, 'keep'), 'utf8')).toBe('local edits');
  });

  it('isolates overlapping runs until each publishes its own result', () => {
    const { status, stderr, cmdCalls } = run({ OVERLAP: 'yes', POST: 'inline' });
    expect(status, stderr).toBe(0);
    const states = cmdCalls.map((call) => call.match(/--state (\S+)/)?.[1]);
    expect(new Set(states).size).toBe(2);
    expect(states).toEqual([states[0], states[1], states[1], states[0]]);
  });

  it('posts a first comment that starts with its marker', async () => {
    const { status, calls, posted } = run();
    expect(status).toBe(0);
    expect(calls.at(-1)).toContain('gh api -X POST repos/someone/repo/issues/7/comments');
    const body = await posted;
    expect(body.startsWith('<!-- secondlook -->\n## Confidence Score: 3/5')).toBe(true);
    expect(body).not.toContain('--quick');
    expect(body).not.toContain('--no-tools');
    expect(body).toContain(`args: --base ${sha} --state ${dir}/.cache/secondlook/someone/repo/`);
    expect(body).toContain('/pr-7.json --comment');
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
    expect(body).toContain('--model some/model --thinking high --quick --types all --impact signals');
    // Not as --context: that would start the review over whenever the description is edited.
    expect(body).toContain('context: Dev preview prototype');
    expect(body).not.toContain('--context');
  });

  it('passes the pull request title and body without expanding shell syntax, and an explicit CONTEXT as --context', async () => {
    const marker = join(dir, 'ran');
    const { posted } = run({
      PR_TITLE: '- Fix auth $(touch "' + marker + '")',
      PR_BODY: 'Details with `backticks` and "quotes"',
    });
    const body = await posted;
    expect(body).toContain(`context: - Fix auth $(touch "${marker}")\n\nDetails with \`backticks\` and "quotes"`);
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

  it('refreshes only the event default on rerun, fetching the exact missing tip from origin', () => {
    const remote = join(dir, 'remote');
    git('clone', '-q', '.', remote);
    git(
      '-C',
      remote,
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.org',
      'commit',
      '--allow-empty',
      '-qm',
      'advance',
    );
    const live = git('-C', remote, 'rev-parse', 'HEAD');
    git('remote', 'add', 'origin', remote);
    const event = { EVENT_BASE: sha, LIVE_BASE: live };
    for (const BASE of [sha, 'HEAD']) {
      expect(run({ ...event, BASE })).toMatchObject({ status: 2, cmdCalls: [] });
    }
    const result = run({ ...event, BASE: '', POST: 'inline' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.cmdCalls).toHaveLength(2);
    for (const call of result.cmdCalls) expect(call).toContain(`--base ${live}`);
    expect(git('rev-parse', 'HEAD')).toBe(sha);
    expect(git('rev-parse', `${live}^{commit}`)).toBe(live);
  });

  it('fails clearly when the live base is unavailable', () => {
    const live = 'b'.repeat(40);
    const result = run({ EVENT_BASE: sha, BASE: '', LIVE_BASE: live });
    expect(result).toMatchObject({ status: 2, cmdCalls: [] });
    expect(result.stderr).toContain(live);
  });

  it('checks CodeRabbit output against the live head without a checkout or an event base pin', async () => {
    const empty = join(dir, 'empty');
    await mkdir(empty);
    const env = { SOURCE: 'coderabbit', BASE: '', EVENT_BASE: 'b'.repeat(40), GIT_CEILING_DIRECTORIES: dir };
    expect(run({ ...env, REVIEWED_HEAD: 'a'.repeat(40) }, empty).status).toBe(2);
    expect(run({ ...env, BASE: env.EVENT_BASE }, empty).status).toBe(2);
    expect(run(env, empty).status).toBe(0);
    expect(run({ ...env, BASE: sha }, empty).status).toBe(0);
  });

  it('resolves an explicit CodeRabbit base ref and rejects a stale tip', () => {
    git('branch', 'target');
    const env = { SOURCE: 'coderabbit', BASE: 'target' };
    expect(run({ ...env, LIVE_BASE: 'a'.repeat(40) }).status).toBe(2);
    expect(run(env).status).toBe(0);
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
    const state = cmdCalls[0]?.match(/--state (\S+)/)?.[1];
    expect(cmdCalls[1]).toContain(`post inline --state ${state} --base ${sha} --pr someone/repo#7`);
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
    for (const call of cmdCalls) expect(call).toContain(`--state ${dir}/.cache/secondlook/someone/repo/no-tools/`);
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
