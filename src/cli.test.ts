import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main, parsePr, piReply, realDeps, type Deps, type Session } from './cli.js';
import { branchStateKey, fileStateStore, prStateKey, type ReviewState } from './state.js';

const HEAD = 'a1b2c3d4'.repeat(5);
const BASE = 'b'.repeat(40);

const DIFF = [
  'diff --git a/src/jobs.ts b/src/jobs.ts',
  'index 1111111..2222222 100644',
  '--- a/src/jobs.ts',
  '+++ b/src/jobs.ts',
  '@@ -10,3 +10,4 @@ export function cancel(job) {',
  '   job.state = "cancelled";',
  '+  queue.push(job);',
  '   return job;',
  ' }',
  '',
].join('\n');

const clean = (): string => '{"findings":[]}';
const recheck = (keep: boolean): string => JSON.stringify({ verdicts: [{ n: 1, keep, why: 'Line 11 decides it.' }] });
const blocker = (session: Session): string =>
  session.prompt.startsWith('An earlier review')
    ? recheck(true)
    : session.prompt.startsWith('Several reviewers')
      ? '{"findings":[{"n":1,"block":99,"mention":99,"why":"Line 11 pushes it."}]}'
      : '{"findings":[{"priority":"P1","path":"src/jobs.ts","line":11,"title":"Cancelled job is queued again","why":"cancel() pushes the job back."}]}';

interface Fake {
  cwd?: string;
  gh?: (args: readonly string[], stdin?: string, cwd?: string) => string;
  git?: (args: readonly string[], cwd?: string) => string;
  diff?: string | (() => string);
  files?: Record<string, string>;
  reply?: (session: Session) => string;
  showFails?: string;
  status?: string;
}

function fake(over: Fake = {}) {
  const sessions: Session[] = [];
  const out: string[] = [];
  const git: string[][] = [];
  const gitDirs: (string | undefined)[] = [];
  const ghCalls: string[][] = [];
  const deps: Deps = {
    cwd: over.cwd ?? '/repo',
    gh: async (args, stdin, cwd) => {
      ghCalls.push([...args]);
      if (over.gh === undefined) throw new Error(`unexpected gh ${args.join(' ')}`);
      return over.gh(args, stdin, cwd);
    },
    git: async (args, dir) => {
      git.push([...args]);
      gitDirs.push(dir);
      if (over.git) return over.git(args, dir);
      if (args[0] === 'rev-parse')
        return args[1] === '--show-toplevel' ? '/repo\n' : args[2] === 'HEAD^{commit}' ? HEAD : BASE;
      if (args[0] === 'merge-base') return `${BASE}\n`;
      if (args.includes('diff')) return typeof over.diff === 'function' ? over.diff() : (over.diff ?? DIFF);
      if (args[0] === 'status') return over.status ?? '';
      if (args[0] === 'cat-file' && args[1] === 'blob') {
        if (over.showFails) throw new Error(`Command failed: git cat-file\n${over.showFails}`);
        const path = (args[2] ?? '').slice(BASE.length + 1);
        const file = over.files?.[path];
        if (file === undefined)
          throw new Error(`Command failed: git cat-file\nfatal: path '${path}' does not exist in '${BASE}'`);
        return file;
      }
      throw new Error(`unexpected git ${args.join(' ')}`);
    },
    session: async (session) => {
      sessions.push(session);
      return { text: (over.reply ?? clean)(session), usage: { tokens: 10, usd: 0.01 } };
    },
    write: (text) => out.push(text),
  };
  return { deps, sessions, out, git, gitDirs, ghCalls };
}

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('publication identity and selection', () => {
  async function setup() {
    dir = await mkdtemp(join(tmpdir(), 'sl-post-identity-'));
    const store = fileStateStore(dir);
    const current = { number: 7, repo: 'one/jobs', baseRefOid: BASE, baseRefName: 'release', title: 'First version' };
    const posts: { api: string; body: string }[] = [];
    const run = fake({
      gh: (args, stdin) => {
        if (args[0] === 'pr')
          return JSON.stringify({
            ...current,
            url: `https://github.com/${current.repo}/pull/${current.number}`,
            headRefOid: HEAD,
          });
        if (args[1] === 'user') return 'me';
        if (args[1] === 'graphql')
          return JSON.stringify({
            data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } },
          });
        if (args.includes('-X')) posts.push({ api: args[3]!, body: stdin! });
        return '[]';
      },
      reply: (s) =>
        s.prompt.includes('SYNTHETIC NOTE')
          ? JSON.stringify({
              findings: [{ path: 'src/jobs.ts', line: 11, priority: 'P2', title: 'Personal comment', why: 'Private' }],
            })
          : blocker(s),
    });
    const baseGit = run.deps.git;
    const deps: Deps = {
      ...run.deps,
      configPath: join(dir, 'config.json'),
      stateStore: async () => store,
      git: async (args) => {
        if (args[0] === 'worktree') return '';
        if (args[0] === 'remote')
          return 'origin\tgit@github.com:one/jobs.git (fetch)\nother\tgit@github.com:two/jobs.git (fetch)\n';
        if (args[0] === 'rev-parse' && args[1] === '--verify' && args[2] !== 'HEAD^{commit}')
          return args[2] === 'release^{commit}' ? BASE : args[2]!.split('^')[0]!;
        return baseGit(args);
      },
    };
    return { deps, store, current, posts, run };
  }

  it('uses the explicit local comparison for fixes but requires the PR base for posting', async () => {
    const { deps, posts } = await setup();
    const git = deps.git;
    let tip = 'c'.repeat(40);
    deps.git = async (args) => (args[2] === 'main^{commit}' ? tip : git(args));
    await main(['--base', 'main', '--plain'], deps);
    let check!: () => Promise<void>;
    await main(['fix', '1', '--base', 'main'], {
      ...deps,
      onFixPrompt: (_, validate) => {
        check = validate;
      },
    });
    await check();
    await expect(main(['post', 'inline', '--base', 'main'], deps)).rejects.toThrow('PR base changed');
    expect(posts).toEqual([]);
    tip = 'd'.repeat(40);
    await expect(check()).rejects.toThrow(/base or branch changed/);
  });

  it.each(['summary', 'inline'])(
    'pins the viewer before Pi %s approval and checks it again before writing',
    async (mode) => {
      const { deps, posts } = await setup();
      const gh = deps.gh;
      let login = 'me';
      let message = '';
      deps.gh = async (...args) => (args[0][1] === 'user' ? login : gh(...args));
      deps.approvePost = async (prompt) => {
        message = prompt;
        login = 'someone-else';
        return true;
      };
      await expect(main(['--post', mode], deps)).rejects.toThrow('account changed');
      expect(message).toContain('@me');
      expect(posts).toEqual([]);
    },
  );

  it.each(['saved', 'immediate'])(
    'rejects %s publication if another session dismisses during approval',
    async (kind) => {
      const { deps, posts, store } = await setup();
      const key = branchStateKey('HEAD', BASE);
      if (kind === 'saved') await main(['--plain'], deps);
      const approvePost = async () => {
        await main(['dismiss', '1'], deps);
        return true;
      };
      await expect(
        main(kind === 'saved' ? ['post', 'inline'] : ['--inline'], { ...deps, approvePost }),
      ).rejects.toThrow(/saved review changed/i);
      expect(posts).toEqual([]);
      expect(Object.values((await store.load(key))!.triage)).toEqual(['dismissed']);
    },
  );

  it.each(['triage', 'review'])('does not overwrite concurrent %s when recording a completed post', async (kind) => {
    const { deps, posts, store } = await setup();
    await main(['--plain'], deps);
    const key = branchStateKey('HEAD', BASE);
    const state = (await store.load(key))!;
    const gh = deps.gh;
    const latest =
      kind === 'triage'
        ? { ...state, triage: { other: 'dismissed' as const } }
        : { ...state, reviewedAt: new Date(0).toISOString() };
    deps.gh = async (...args) => {
      if (args[0].includes('-X')) await store.save(key, latest);
      return gh(...args);
    };
    await main(['post', 'inline'], deps);
    expect(posts).toHaveLength(1);
    const saved = await store.load(key);
    if (kind === 'review') expect(saved).toEqual(latest);
    else expect(saved).toMatchObject({ triage: latest.triage, lastPost: { mode: 'inline' } });
  });

  it('respects a dismissal made while an immediate review is still running', async () => {
    const { deps, posts, store } = await setup();
    await main(['--plain'], deps);
    const session = deps.session;
    let dismissed = false;
    deps.session = async (request) => {
      if (!dismissed) {
        dismissed = true;
        await main(['dismiss', '1'], deps);
      }
      return session(request);
    };
    await expect(main(['--fresh', '--inline'], deps)).rejects.toThrow(/no open findings|saved review changed/i);
    expect(posts).toEqual([]);
    expect(Object.values((await store.load(branchStateKey('HEAD', BASE)))!.triage)).toEqual(['dismissed']);
  });

  it.each(['--fresh', '--sweep'])(
    'retains a previously shared anchor ID on %s without sending prior hints',
    async (flag) => {
      const { deps, store } = await setup();
      const issue = { path: 'src/jobs.ts', line: 11, priority: 'P2', title: 'Wrong actor', why: 'Owner is wrong.' };
      let findings = [issue, { ...issue, title: 'Stale target', why: 'Wrong destination.' }];
      deps.session = async ({ prompt }) => {
        expect(prompt).not.toContain('An earlier review');
        return { text: JSON.stringify({ findings }) };
      };
      const key = branchStateKey('HEAD', BASE);
      await main(['--plain'], deps);
      const state = (await store.load(key))!;
      const actor = state.result.findings.find((f) => f.title === issue.title)!.id!;
      const triage = { [actor]: 'dismissed' as const };
      await store.save(key, { ...state, triage, posted: [actor] });
      findings = [{ ...issue, title: 'Wrong actor.' }];
      await main(['--plain', flag], deps);
      const next = (await store.load(key))!;
      expect(next.result.findings.map((f) => f.id)).toEqual([actor]);
      expect(next).toMatchObject({ triage, posted: [actor] });
    },
  );

  it.each(['--fresh', '--sweep'])('keeps the original dismissal when a second defect appears on %s', async (flag) => {
    const { deps, store, posts } = await setup();
    const old = { path: 'src/jobs.ts', line: 11, priority: 'P2', title: 'Wrong account', why: 'Wrong actor.' };
    let findings = [old];
    deps.session = async () => ({ text: JSON.stringify({ findings }) });
    await main(['--plain'], deps);
    const key = branchStateKey('HEAD', BASE);
    const saved = (await store.load(key))!;
    const id = saved.result.findings[0]!.id!;
    const triage = { [id]: 'dismissed' as const };
    await store.save(key, { ...saved, triage, posted: [id] });
    findings = [{ ...old, title: 'Stale target', why: 'Wrong destination.' }, old];
    await main(['--plain', flag], deps);
    const next = (await store.load(key))!;
    expect(next.result.findings.find((f) => f.title === old.title)?.id).toBe(id);
    expect(next).toMatchObject({ triage, posted: [id] });
    await main(['post', 'inline'], deps);
    expect(JSON.parse(posts[0]!.body).comments).toMatchObject([{ body: expect.stringContaining('Stale target') }]);
  });

  it('keeps dismissals and posting history across a base-only fast-forward without restoring the old review', async () => {
    const { deps, store, current, posts } = await setup();
    await main(['--inline'], deps);
    const old = (await store.load(branchStateKey('HEAD', BASE)))!;
    const triage = { [old.posted[0]!]: 'dismissed' as const };
    await store.save(branchStateKey('HEAD', BASE), { ...old, triage });
    current.baseRefOid = 'd'.repeat(40);
    await expect(main(['--inline'], deps)).rejects.toThrow('no open findings');
    expect(await store.load(branchStateKey('HEAD', current.baseRefOid))).toMatchObject({
      result: { scope: { baseTip: current.baseRefOid }, coverage: { reviewed: 1 } },
      triage,
      posted: old.posted,
      lastPost: old.lastPost,
    });
    expect(posts).toHaveLength(1);
  });

  it.each(['baseRefOid', 'baseRefName', 'number'] as const)(
    'does not save an automatic review if %s changes during discovery',
    async (field) => {
      const { deps, store, current, run } = await setup();
      const session = deps.session;
      deps.session = async (request) => {
        if (field === 'number') current.number = 8;
        else current[field] = field === 'baseRefOid' ? 'd'.repeat(40) : 'main';
        return session(request);
      };
      await main(['--plain'], deps);
      expect(run.out.at(-1)).toMatch(/changed.*review/i);
      expect(await store.load(branchStateKey('HEAD', BASE))).toBeUndefined();
    },
  );

  it('reports an unavailable PR check after discovery without saving or losing the local report', async () => {
    const { deps, run, store } = await setup();
    const gh = deps.gh;
    deps.gh = async (...args) => {
      if (run.sessions.length) throw Error('offline');
      return gh(...args);
    };
    await main(['--plain'], deps);
    expect(run.out[0]).toContain('Cancelled job is queued again');
    expect(run.out.at(-1)).toContain('could not confirm the checkout PR: offline');
    expect(await store.load(branchStateKey('HEAD', BASE))).toBeUndefined();
  });

  it('does not restore an explicit main tag comparison as an automatic main branch review', async () => {
    const { deps } = await setup();
    const git = deps.git;
    deps.git = async (args) => {
      if (args[0] === 'remote') return '';
      if (args[0] === 'rev-parse' && args[2]?.startsWith('refs/remotes/')) return '';
      if (args[2] === 'refs/heads/main^{commit}') return BASE;
      if (args[2] === 'main^{commit}') return 'c'.repeat(40);
      return git(args);
    };
    await main(['--plain', '--base', 'main'], deps);
    await main(['--branch'], {
      ...deps,
      tui: async (opts) => {
        expect(opts.initialState).toBeUndefined();
        const pass = await opts.onReview!(retry);
        expect(pass.state!.result.scope).toMatchObject({ baseTip: BASE, automatic: true });
        return pass;
      },
    });
  });

  it('rebuilds the paid reviewer plan, cache eligibility and fix runner on a TUI retry', async () => {
    const { deps, run } = await setup();
    const actions = { openInEditor: vi.fn(), copyToClipboard: vi.fn(), fixWithPi: vi.fn() };
    await configure(deps);
    await main([], {
      ...deps,
      actions,
      tui: async (opts) => {
        await opts.onReview!(retry);
        run.sessions.length = 0;
        await writeFile(
          deps.configPath!,
          JSON.stringify({
            backend: 'codex',
            model: 'new',
            reviewers: { verify: { backend: 'claude', model: 'check' } },
            preferences: [{ project: 'one/jobs', id: 'units', instruction: 'SYNTHETIC NOTE v2' }],
          }),
        );
        const second = await opts.onReview!(retry);
        expect(second.state!.result.coverage.reviewed).toBe(1);
        expect(second.state!.result.sessions?.map((s) => [s.backend, s.model])).toEqual([
          ['codex', 'new'],
          ['codex', 'new'],
          ['codex', 'new'],
          ['claude', 'check'],
          ['claude', 'check'],
        ]);
        expect(run.sessions.some((s) => s.prompt.includes('SYNTHETIC NOTE v2'))).toBe(false);
        await opts.onFix!(second.state!.result.findings, 'prompt');
        expect(actions.fixWithPi).toHaveBeenCalledWith('/repo', 'prompt', { backend: 'codex', model: 'new' });
        return second;
      },
    });
  });

  it('does not save a TUI dismissal on a report rejected for PR movement', async () => {
    const { deps, store, current } = await setup();
    const key = prStateKey('one/jobs', '7');
    await main(['one/jobs#7', '--plain'], deps);
    const previous = await store.load(key);
    const session = deps.session;
    deps.session = async (request) => {
      current.baseRefOid = 'd'.repeat(40);
      return session(request);
    };
    await main(['one/jobs#7', '--fresh'], {
      ...deps,
      tui: async (opts) => {
        const pass = await opts.onReview!(retry);
        expect(pass.movedMessage).toBeTruthy();
        await expect(opts.onSaveState!({ ...pass.state!, triage: { example: 'dismissed' } })).rejects.toThrow(
          /review again/i,
        );
        return pass;
      },
    });
    expect(await store.load(key)).toEqual(previous);
  });

  it('posts an immediate inline summary with no threads on a clean review', async () => {
    const { deps, posts } = await setup();
    await main(['--inline'], { ...deps, session: async () => ({ text: clean() }) });
    expect(posts).toHaveLength(1);
    expect(JSON.parse(posts[0]!.body)).toMatchObject({
      commit_id: HEAD,
      event: 'COMMENT',
      body: expect.stringContaining('5/5'),
    });
    expect(JSON.parse(posts[0]!.body)).not.toHaveProperty('comments');
  });

  it('requires a matching in-memory list before accepting numbered post selectors', async () => {
    const { deps, posts, store } = await setup();
    await main(['--plain'], deps);
    const id = (await store.load(branchStateKey('HEAD', BASE)))!.result.findings[0]!.id!;
    await expect(main(['post', 'inline', '--select', '1'], deps)).rejects.toThrow(/ID/);
    await expect(main(['post', 'inline', '--select', id + ',1'], { ...deps, selection: {} })).rejects.toThrow(/ID/);
    expect(posts).toEqual([]);
    await main(['post', 'inline', '--select', id], deps);
    expect(posts).toHaveLength(1);
  });

  it.each([[], ['one/jobs#7']])('rejects same-commit retargeting at final approval (%j)', async (...target) => {
    const { deps, posts, current } = await setup();
    await main([...target, '--plain'], deps);
    const approvePost = async () => {
      current.baseRefName = 'main';
      return true;
    };
    await expect(main(['post', 'inline', ...target], { ...deps, approvePost })).rejects.toThrow(/base changed/i);
    expect(posts).toEqual([]);
  });

  it('only checks preferences actually selected for publication', async () => {
    const { deps, posts } = await setup();
    await configure(deps);
    await main(['--plain'], deps);
    await writeFile(deps.configPath!, '{"backend":"pi"}');
    await main(['post', 'summary'], deps);
    await main(['post', 'inline'], deps);
    expect(posts).toHaveLength(2);
    expect(posts.every((post) => !post.body.includes('Personal comment'))).toBe(true);
    await expect(main(['post', 'inline', '--all'], deps)).rejects.toThrow('Preferences changed');
    expect(posts).toHaveLength(2);
  });

  it('counts only public findings in the approval for a summary post', async () => {
    const { deps, posts } = await setup();
    await configure(deps);
    const approvePost = vi.fn(async (_message: string) => true);
    await main(['--post', 'summary'], { ...deps, approvePost });
    expect(approvePost).toHaveBeenCalledWith(expect.stringContaining('1 finding)'));
    expect(posts[0]!.body).not.toContain('Personal comment');
  });

  it('refuses a renumbered selection after another session changes triage without replacing the report', async () => {
    const { deps, posts } = await setup();
    const other = { ...deps };
    deps.selection = {};
    await configure(deps);
    await main(['--plain'], deps);
    await main(['findings', '--all'], deps);
    await main(['dismiss', '1'], other);
    await expect(main(['post', 'inline', '--select', '1', '--all'], deps)).rejects.toThrow('saved review changed');
    expect(posts).toEqual([]);
    await main(['findings', '--all'], deps);
    await main(['post', 'inline', '--select', '1', '--all'], deps);
    expect(posts[0]?.body).toContain('Personal comment');
  });

  it('does not overwrite FETCH_HEAD to resolve a missing automatic base', async () => {
    const { deps } = await setup();
    const git = deps.git;
    let fetched = false;
    deps.git = async (args, cwd) => {
      if (args[0] === 'rev-parse' && args[2] === BASE + '^{commit}' && !fetched) throw Error('missing');
      if (args[0] === 'fetch') {
        expect(args).toContain('--no-write-fetch-head');
        fetched = true;
        return '';
      }
      return git(args, cwd);
    };
    await main(['--plain'], deps);
    expect(fetched).toBe(true);
  });

  it.each(['pull request', 'higher priority Git ref'])(
    'reports a stale fallback when a %s becomes available without fetching',
    async (available) => {
      const { deps, run } = await setup();
      const { git, gh } = deps;
      let changed = false;
      deps.gh = async (...args) => {
        if (!changed || available !== 'pull request') throw Error('no open PR');
        return gh(...args);
      };
      deps.git = async (args) => {
        if (args[0] === 'rev-parse' && args[1] === '--verify') {
          if (args[2] === 'refs/heads/main^{commit}') return BASE;
          if (args[2] === 'refs/remotes/origin/HEAD^{commit}' && changed && available !== 'pull request')
            return 'c'.repeat(40);
          if (args[2] !== 'HEAD^{commit}') return '';
        }
        return git(args);
      };
      const stale = async () => {
        await main(['status', '--json'], deps);
        return JSON.parse(run.out.at(-1)!).stale;
      };
      await main(['--plain'], deps);
      expect(await stale()).toBe(false);
      changed = true;
      expect(await stale()).toBe(true);
      expect(run.git.some((args) => args[0] === 'fetch')).toBe(false);
    },
  );

  it('checks automatic status against the live PR without fetching and reports unknown offline', async () => {
    const { deps, current, run } = await setup();
    await main(['--plain'], deps);
    const status = async () => {
      await main(['status', '--json'], deps);
      return JSON.parse(run.out.at(-1)!);
    };
    expect(await status()).toMatchObject({ stale: false });
    current.baseRefOid = 'd'.repeat(40);
    expect(await status()).toMatchObject({ stale: true });
    current.baseRefOid = BASE;
    current.number++;
    expect(await status()).toMatchObject({ stale: true });
    deps.gh = async () => {
      throw new Error('offline');
    };
    expect(await status()).toMatchObject({ exists: true, stale: null, stalenessError: expect.any(String) });
    expect(run.git.some((args) => args[0] === 'fetch')).toBe(false);
  });

  const configure = (deps: Deps) =>
    writeFile(
      deps.configPath!,
      JSON.stringify({
        backend: 'pi',
        model: 'test/model',
        preferences: [{ project: 'one/jobs', id: 'units', instruction: 'SYNTHETIC NOTE' }],
      }),
    );
  const retry = { fresh: false, onProgress: () => {} };

  it.each([
    ['post', 'inline', '--select', '1'],
    ['fix', '1'],
    ['dismiss', '1'],
  ])('checks matching explicit Pi pins for %s', async (...command) => {
    const { deps, store, posts } = await setup();
    deps.selection = {};
    await main(['--plain', '--base', 'release'], deps);
    const key = branchStateKey('HEAD', 'release');
    const saved = (await store.load(key))!;
    await store.save(key, { ...saved, reviewedAt: new Date(0).toISOString() });
    await expect(main([...command, '--base', 'release'], { ...deps, onFixPrompt: vi.fn() })).rejects.toThrow(
      'saved review changed',
    );
    expect(posts).toEqual([]);
    expect((await store.load(key))!.triage).toEqual({});
  });

  it.each(['revision', 'preferences', 'PR base', 'repository', 'local tip', 'merge base'])(
    'rechecks %s at delayed Pi handoff',
    async (change) => {
      const { deps, store, current } = await setup();
      deps.selection = {};
      await configure(deps);
      await main(['--plain'], deps);
      const key = branchStateKey('HEAD', BASE);
      const saved = (await store.load(key))!;
      let check!: () => Promise<void>;
      deps.onFixPrompt = (_, validate) => {
        check = validate;
      };
      await main(['fix', 'all', '--all'], deps);
      await check();
      if (change === 'revision') await store.save(key, { ...saved, reviewedAt: new Date(0).toISOString() });
      if (change === 'preferences') await writeFile(deps.configPath!, '{"backend":"pi"}');
      if (change === 'PR base') current.baseRefOid = 'd'.repeat(40);
      if (change === 'repository') current.repo = 'two/jobs';
      const git = deps.git;
      deps.git = async (args) => {
        if (change === 'local tip' && args[2] === BASE + '^{commit}') return 'd'.repeat(40);
        if (change === 'merge base' && args[0] === 'merge-base') return 'd'.repeat(40);
        return git(args);
      };
      await expect(check()).rejects.toThrow(/changed/i);
      if (change !== 'revision') expect(await main(['fix', 'all', '--all', '--print'], deps)).toBe(0);
    },
  );

  it('does not block fixes for scored findings when an unrelated preference is removed', async () => {
    const { deps } = await setup();
    await configure(deps);
    await main(['--plain'], deps);
    await writeFile(deps.configPath!, '{"backend":"pi"}');
    const actions = { openInEditor: vi.fn(), fixWithPi: vi.fn(), copyToClipboard: vi.fn() };
    await main(['fix', '1', '--editor'], { ...deps, actions });
    expect(actions.openInEditor).toHaveBeenCalledOnce();
    await expect(main(['fix', 'all', '--all', '--editor'], { ...deps, actions })).rejects.toThrow(
      'Preferences changed',
    );
    await main(['fix', 'all', '--all', '--copy'], { ...deps, actions });
    expect(actions.copyToClipboard).toHaveBeenCalledOnce();
  });

  it('checks both qualified PR tips at delayed Pi handoff', async () => {
    const { deps, current } = await setup();
    const git = deps.git;
    deps.git = async (args) => (args[0] === 'remote' ? 'origin\tgit@github.com:one/jobs.git (fetch)\n' : git(args));
    await main(['--plain', '--pr', 'one/jobs#7'], deps);
    let check!: () => Promise<void>;
    await main(['fix', '1', '--pr', 'one/jobs#7'], {
      ...deps,
      onFixPrompt: (_, validate) => {
        check = validate;
      },
    });
    await check();
    current.baseRefOid = 'd'.repeat(40);
    await expect(check()).rejects.toThrow(/base changed/i);
  });

  it('checks the live comparison before TUI edits but permits copying', async () => {
    const { deps, current } = await setup();
    const actions = { openInEditor: vi.fn(), fixWithPi: vi.fn(), copyToClipboard: vi.fn() };
    await configure(deps);
    await main([], {
      ...deps,
      actions,
      tui: async (opts) => {
        const pass = await opts.onReview!(retry);
        current.baseRefOid = 'd'.repeat(40);
        const findings = pass.state!.result.findings;
        await opts.onCopy!(findings, 'prompt');
        await expect(opts.onFix!(findings, 'prompt')).rejects.toThrow(/changed/i);
        await expect(opts.onEdit!(findings[0]!)).rejects.toThrow(/changed/i);
        return pass;
      },
    });
    expect(actions.copyToClipboard).toHaveBeenCalledOnce();
    expect(actions.fixWithPi).not.toHaveBeenCalled();
  });

  it('rejects browse --base= before opening the picker', async () => {
    const { deps, run } = await setup();
    await expect(main(['browse', '--base='], { ...deps, tui: vi.fn() })).rejects.toThrow('sl browse requires');
    expect(run.ghCalls).toEqual([]);
  });

  it('keeps a scored review if only the optional base read throws', async () => {
    const { deps, store } = await setup();
    await configure(deps);
    const git = deps.git;
    let reads = 0;
    deps.git = async (args) => {
      if (args[0] === 'cat-file' && args[2] === BASE + ':AGENTS.md' && ++reads > 1) throw new Error('read failed');
      return git(args);
    };
    await main(['--plain'], deps);
    expect((await store.load(branchStateKey('HEAD', BASE)))?.result).toMatchObject({
      score: 4,
      preferences: [{ error: expect.stringMatching(/retry/i) }],
    });
    await expect(main(['--plain', '--fresh'], deps)).rejects.toThrow('read failed');
  });

  it('does not save a review cancelled during the optional base read', async () => {
    const { deps, store } = await setup();
    await configure(deps);
    const controller = new AbortController();
    const git = deps.git;
    let reads = 0;
    deps.git = async (args) => {
      if (args[0] === 'cat-file' && args[2] === BASE + ':AGENTS.md' && ++reads > 1) {
        controller.abort();
        throw new Error('read interrupted');
      }
      return git(args);
    };
    await expect(main(['--plain'], { ...deps, signal: controller.signal })).rejects.toThrow('review cancelled');
    expect(await store.load(branchStateKey('HEAD', BASE))).toBeUndefined();
  });

  it('compares scored work without treating rewritten preference notes as fixed or new', async () => {
    const { deps, store } = await setup();
    await configure(deps);
    await main(['--plain'], deps);
    const git = deps.git;
    deps.git = async (args) => (args.includes('diff') ? DIFF.replace('push', 'enqueue') : git(args));
    await writeFile(
      deps.configPath!,
      (await readFile(deps.configPath!, 'utf8')).replace('SYNTHETIC NOTE', 'SYNTHETIC NOTE amended'),
    );
    await main(['--plain'], deps);
    const result = (await store.load(branchStateKey('HEAD', BASE)))!.result;
    expect(result.delta?.notReported).not.toContainEqual(expect.stringContaining('Personal comment'));
    expect(result.delta?.added).not.toContain(result.findings.find((f) => f.preference)!.id);
    expect(result.delta).toBeDefined();
  });

  it.each([true, false])(
    'plans explicit-base preferences for the associated remote (immediate: %s)',
    async (immediate) => {
      const { deps, store, posts } = await setup();
      await configure(deps);
      await main(['--base', 'release', immediate ? '--inline' : '--plain'], deps);
      const state = (await store.load(branchStateKey('HEAD', 'release')))!;
      expect(state.result.preferences).toMatchObject([{ id: 'units' }]);
      expect(state.result.scope?.pr).toBe('one/jobs#7');
      if (!immediate) await main(['post', 'inline'], deps);
      expect(posts).toHaveLength(1);
    },
  );

  it.each(['inline', 'summary'] as const)('rechecks the confirmed actor after %s discovery', async (mode) => {
    const { deps, posts } = await setup();
    let discovered = false;
    const gh = deps.gh;
    await main([], {
      ...deps,
      gh: async (...args) => {
        if (args[0][1] === 'graphql' || args[0].includes('--paginate')) discovered = true;
        if (discovered && args[0][1] === 'user') return 'other';
        return gh(...args);
      },
      tui: async (opts) => {
        const first = await opts.onReview!(retry);
        expect(first.postAs).toBe('me');
        await expect(opts.onPost!(mode, first.state!.result.findings, first.state!)).rejects.toThrow('account changed');
        return first;
      },
    });
    expect(posts).toEqual([]);
  });

  it.each(['automatic', 'explicit base', 'explicit PR'])(
    'reloads preferences and saved triage on %s retry',
    async (kind) => {
      const { deps, store } = await setup();
      const args = kind === 'automatic' ? [] : kind === 'explicit base' ? ['--base', 'release'] : ['one/jobs#7'];
      await main(args, {
        ...deps,
        tui: async (opts) => {
          const first = (await opts.onReview!(retry)).state!;
          const key =
            kind === 'explicit PR' ? prStateKey('one/jobs', '7') : branchStateKey('HEAD', first.target.baseRef!);
          const triage = { [first.result.findings[0]!.id!]: 'dismissed' as const };
          await store.save(key, { ...first, triage });
          await configure(deps);
          const second = await opts.onReview!(retry);
          expect(second.state?.result.preferences).toMatchObject([{ id: 'units' }]);
          expect(second.state?.triage).toEqual(triage);
          return second;
        },
      });
    },
  );

  it('never saves a switched branch under the original explicit-base key, even after retry failure', async () => {
    const { deps, store } = await setup();
    let branch = 'first';
    await main(['--base', 'release'], {
      ...deps,
      currentBranch: async () => branch,
      tui: async (opts) => {
        const first = await opts.onReview!(retry);
        branch = 'second';
        await expect(opts.onReview!(retry)).rejects.toThrow(/branch changed/i);
        await opts.onSaveState!(first.state!);
        expect(await store.load(branchStateKey('second', 'release'))).toBeUndefined();
        branch = 'first';
        const second = await opts.onReview!(retry);
        expect(second.state?.target.label).toBe('first');
        return second;
      },
    });
    expect((await store.load(branchStateKey('first', 'release')))?.target.label).toBe('first');
    expect(await store.load(branchStateKey('second', 'release'))).toBeUndefined();
  });

  it('does not resume a previous PR on the same branch and base in the TUI', async () => {
    const { deps, current } = await setup();
    await main(['--inline'], deps);
    current.number++;
    await main(['--branch'], {
      ...deps,
      tui: async (opts) => {
        expect(opts.initialState).toBeUndefined();
        const next = await opts.onReview!(retry);
        expect(next.prLabel).toBe('one/jobs#8');
        expect(next.state?.posted).toEqual([]);
        return next;
      },
    });
  });

  it('does not carry triage or publication history to a replacement PR', async () => {
    const { deps, current, store } = await setup();
    await main(['--inline'], deps);
    const key = branchStateKey('HEAD', BASE);
    const state = (await store.load(key))!;
    await store.save(key, { ...state, triage: { [state.posted[0]!]: 'dismissed' } });
    current.number++;
    await main(['--plain'], deps);
    const next = await store.load(key);
    expect(next).toMatchObject({ triage: {}, posted: [], target: { pr: { number: '8' } } });
    expect(next?.triage).toEqual({});
    expect(next?.lastPost).toBeUndefined();
  });

  it('refuses immediate inline posting when all scored findings remain dismissed', async () => {
    const { deps, store, posts } = await setup();
    await main(['--plain'], deps);
    const key = branchStateKey('HEAD', BASE);
    const state = (await store.load(key))!;
    await store.save(key, { ...state, triage: { [state.result.findings[0]!.id!]: 'dismissed' } });
    await expect(main(['--inline'], deps)).rejects.toThrow('no open findings');
    expect(posts).toEqual([]);
  });

  it('refuses a base-only advance even when the merge base is unchanged', async () => {
    const { deps, current, posts } = await setup();
    await main(['--base', 'release', '--plain'], deps);
    current.baseRefOid = 'd'.repeat(40);
    await expect(main(['post', 'inline', '--base', 'release'], deps)).rejects.toThrow('PR base changed');
    expect(posts).toEqual([]);
  });

  it('keeps the detected explicit-base PR even after a same-commit replacement', async () => {
    const { deps, current, posts, store } = await setup();
    await main(['--base', 'release'], {
      ...deps,
      tui: async (opts) => opts.onReview!({ fresh: false, onProgress: () => {} }),
    });
    const key = branchStateKey('HEAD', 'release');
    const state = (await store.load(key))!;
    expect(state.result.scope?.pr).toBe('one/jobs#7');
    current.number = 8;
    await expect(main(['post', 'inline'], deps)).rejects.toThrow('PR target changed');
    delete state.result.scope!.pr;
    await store.save(key, state);
    await expect(main(['post', 'inline'], deps)).rejects.toThrow('PR target changed');
    expect(posts).toEqual([]);
  });

  it('resolves unqualified --select against the same saved PR that findings displayed', async () => {
    const { deps, store, posts, run } = await setup();
    await main(['--base', 'release', '--plain'], deps);
    const state = (await store.load(branchStateKey('HEAD', 'release')))!;
    const pr = { repo: 'two/jobs', number: '9' };
    state.reviewedAt = new Date(Date.now() + 10000).toISOString();
    state.workspace = deps.cwd;
    state.target = { kind: 'pr', base: BASE, label: 'two/jobs#9', pr };
    state.result.scope = {
      kind: 'pr',
      base: BASE,
      baseRef: 'release',
      baseTip: BASE,
      label: state.target.label,
      pr: state.target.label,
      untracked: 0,
    };
    state.result.findings[0]!.title = 'Selected PR issue';
    await store.save(prStateKey(pr.repo, pr.number), state);
    await main(['findings'], deps);
    expect(run.out.at(-1)).toContain('Selected PR issue');
    await main(['post', 'inline', '--select', state.result.findings[0]!.id!], deps);
    expect(posts).toEqual([
      { api: 'repos/two/jobs/pulls/9/reviews', body: expect.stringContaining('Selected PR issue') },
    ]);
  });

  it('refreshes the automatic base, context, state and preferences inside the TUI', async () => {
    const { deps, store, current, run, posts } = await setup();
    await writeFile(
      deps.configPath!,
      JSON.stringify({
        backend: 'pi',
        model: 'test/model',
        preferences: [{ project: 'two/jobs', id: 'new', instruction: 'SYNTHETIC NOTE' }],
      }),
    );
    await main([], {
      ...deps,
      tui: async (opts) => {
        const first = await opts.onReview!({ fresh: false, onProgress: () => {} });
        expect(first.state?.result.scope?.baseTip).toBe(BASE);
        expect(first.state?.result.preferences).toBeUndefined();
        current.baseRefOid = 'c'.repeat(40);
        current.repo = 'two/jobs';
        current.title = 'Second version';
        const second = await opts.onReview!({ fresh: false, onProgress: () => {} });
        expect(second.state?.result.scope).toMatchObject({ baseTip: current.baseRefOid, pr: 'two/jobs#7' });
        expect(second.state?.result.preferences).toMatchObject([{ id: 'new' }]);
        expect(run.sessions.at(-2)?.prompt).toContain('Second version');
        await opts.onSaveState!({ ...second.state!, triage: { example: 'dismissed' } });
        await opts.onPost!('inline', second.state!.result.findings.slice(0, 1), second.state!);
        return second;
      },
    });
    expect((await store.load(branchStateKey('HEAD', current.baseRefOid)))?.triage).toEqual({ example: 'dismissed' });
    expect((await store.load(branchStateKey('HEAD', BASE)))?.target.pr?.repo).toBe('one/jobs');
    expect(posts[0]?.api).toBe('repos/two/jobs/pulls/7/reviews');
  });

  it('reopens a same-anchor note only when its definition changes', async () => {
    const { deps, store } = await setup();
    const key = branchStateKey('HEAD', BASE);
    const configure = (instruction: string) =>
      writeFile(
        deps.configPath!,
        JSON.stringify({ backend: 'pi', preferences: [{ id: 'units', project: 'one/jobs', instruction }] }),
      );
    await configure('SYNTHETIC NOTE one');
    await main(['--plain'], deps);
    const original = (await store.load(key))!;
    const id = original.result.findings.find((f) => f.preference)!.id!;
    await store.save(key, { ...original, triage: { [id]: 'dismissed' }, posted: [id] });
    await main(['--fresh', '--plain'], deps);
    expect(await store.load(key)).toMatchObject({ triage: { [id]: 'dismissed' }, posted: [id] });
    await configure('SYNTHETIC NOTE two');
    await main(['--plain'], deps);
    const next = (await store.load(key))!;
    expect(next.result.findings.find((f) => f.preference)!.id).not.toBe(id);
    expect(next.triage).toEqual({});
    expect(next.posted).toEqual([]);
    expect(next.result.coverage.cached).toBe(1);
  });

  it('keeps dismissed and posted preference IDs through failed retries without reporting stale notes', async () => {
    const { deps, store, posts } = await setup();
    await configure(deps);
    await main(['--plain'], deps);
    const key = branchStateKey('HEAD', BASE);
    const saved = (await store.load(key))!;
    const id = saved.result.findings.find((f) => f.preference)!.id!;
    const triage = { [id]: 'dismissed' as const };
    await store.save(key, { ...saved, triage, posted: [id] });
    const session = deps.session;
    deps.session = async (s) => (s.prompt.includes('SYNTHETIC NOTE') ? { text: 'not JSON' } : session(s));
    for (const args of [
      ['--fresh', '--plain'],
      ['again', '--plain'],
    ]) {
      await main(args, deps);
      const failed = (await store.load(key))!;
      expect(failed.result.preferences?.[0]?.error).toBeTruthy();
      expect(failed.result.findings.some((f) => f.preference)).toBe(false);
      expect(JSON.stringify(failed)).not.toContain('Personal comment');
    }
    deps.session = session;
    await main(['again', '--plain'], deps);
    const restored = (await store.load(key))!;
    expect(restored.result.findings.find((f) => f.preference)?.id).toBe(id);
    expect(restored).toMatchObject({ triage, posted: [id] });
    await main(['post', 'inline', '--all'], deps);
    expect(posts[0]?.body).not.toContain('Personal comment');
  });

  it('saves scored results when a preference fails and only retries the failed pass', async () => {
    const { deps, store, run } = await setup();
    await writeFile(
      deps.configPath!,
      JSON.stringify({
        backend: 'pi',
        preferences: [{ id: 'example', project: 'one/jobs', instruction: 'SYNTHETIC NOTE' }],
      }),
    );
    const respond = deps.session;
    deps.session = async (session) =>
      session.prompt.includes('SYNTHETIC NOTE') ? { text: 'not JSON' } : respond(session);
    await main(['--plain'], deps);
    const key = branchStateKey('HEAD', BASE);
    const first = (await store.load(key))!;
    expect(first.result).toMatchObject({
      score: 4,
      coverage: { reviewed: 1, failed: [] },
      preferences: [{ id: 'example', error: expect.stringMatching(/retry/i) }],
    });
    expect(run.out[0]).toContain('example: skipped');
    expect(first.result.usage.runs).toBe(6);
    deps.session = respond;
    await main(['--plain'], deps);
    const second = (await store.load(key))!;
    expect(second.result).toMatchObject({ score: 4, usage: { runs: 1 }, coverage: { cached: 1 } });
    expect(second.result.preferences?.[0]).not.toHaveProperty('error');
    expect(second.result.findings).toContainEqual(expect.objectContaining({ preference: 'example' }));
  });

  it('publishes and records only scored findings by default for both fresh and saved inline posts', async () => {
    const { deps, posts, store } = await setup();
    await writeFile(
      deps.configPath!,
      JSON.stringify({
        backend: 'pi',
        preferences: [{ project: 'one/jobs', id: 'personal', instruction: 'SYNTHETIC NOTE' }],
      }),
    );
    await main(['--inline'], deps);
    const state = (await store.load(branchStateKey('HEAD', BASE)))!;
    expect(state.result.findings).toHaveLength(2);
    expect(state.posted).toEqual([state.result.findings[0]!.id]);
    await main(['post', 'inline'], deps);
    expect(posts[0]).toEqual(posts[1]);
    expect(posts[0]?.body).not.toContain('Personal comment');
    await main(['post', 'inline', '--all'], deps);
    expect(posts[2]?.body).toContain('Personal comment');
  });
});

describe('main', () => {
  it('reviews what is on disk against the merge base, defaulting to logic only and medium thinking', async () => {
    const { deps, sessions, out, git } = fake();
    expect(await main([], deps)).toBe(0);
    expect(git).toContainEqual(['rev-parse', '--verify', 'refs/remotes/origin/HEAD^{commit}']);
    expect(git).toContainEqual(['merge-base', BASE, HEAD]);
    // No head in the range: the sessions read files from disk, so the diff is of the working tree.
    expect(git.find((args) => args.includes('diff'))?.at(-1)).toBe(BASE);
    expect(sessions).toHaveLength(3);
    expect(sessions[0]).toMatchObject({
      tools: ['read', 'grep', 'find'],
      cwd: '/repo',
      model: undefined,
      thinking: 'medium',
    });
    expect(sessions[0]?.prompt).toContain('queue.push(job);');
    expect(out[0]).toContain('Confidence  5/5  nothing blocking');
    expect(out[0]).toContain('$0.03');
  });

  it('uses the configured reviewer for each stage, including notes, impact and verification', async () => {
    dir = await mkdtemp(join(tmpdir(), 'sl-reviewers-'));
    const configPath = join(dir, 'config.json');
    await writeFile(
      configPath,
      JSON.stringify({
        backend: 'pi',
        model: 'gateway/general',
        reviewers: {
          'edge-cases': { model: 'gateway/opus' },
          integration: { backend: 'codex', model: 'integration' },
          notes: { backend: 'claude' },
          impact: { model: 'gateway/impact' },
          verify: { thinking: 'xhigh' },
        },
      }),
    );
    const run = fake({ reply: (s) => (s.prompt.startsWith('You are judging') ? '{}' : blocker(s)) });
    await main(['review', '--sweep', '--types', 'all', '--impact', 'model'], { ...run.deps, configPath });
    expect(run.sessions.map((s) => [s.backend, s.model, s.thinking])).toEqual([
      ['pi', 'gateway/impact', 'medium'],
      ['pi', 'gateway/general', 'medium'],
      ['pi', 'gateway/opus', 'medium'],
      ['codex', 'integration', 'medium'],
      ['claude', undefined, 'medium'],
      ['pi', 'gateway/general', 'xhigh'],
      ['pi', 'gateway/general', 'xhigh'],
    ]);
    const single = fake({ reply: blocker });
    await main(['review', '--backend', 'codex', '--model', 'one', '--thinking', 'high'], {
      ...single.deps,
      configPath,
    });
    expect(single.sessions).toHaveLength(5);
    for (const s of single.sessions) expect(s).toMatchObject({ backend: 'codex', model: 'one', thinking: 'high' });
  });

  it.each([
    [['--backend', 'claude'], 4],
    [['--backend', 'pi', '--model', 'gateway/claude-opus-5-5'], 4],
    [['--backend', 'codex'], 5],
    [['--backend', 'pi', '--model', 'gateway/gpt-5.4'], 5],
  ] as const)('reads the second look on the scale of the model that ran it: %j', async (args, score) => {
    const run = fake({
      reply: (session) =>
        session.prompt.startsWith('Several reviewers')
          ? '{"findings":[{"n":1,"block":60,"mention":60,"why":"Line 11 pushes it."}]}'
          : blocker(session),
    });
    await main(['review', '--json', ...args], run.deps);
    expect(JSON.parse(run.out.at(-1)!)).toMatchObject({ score });
  });

  it.each([
    [['--backend', 'claude'], 4],
    [['--backend', 'pi', '--model', 'gateway/claude-opus-5-5'], 4],
    [['--backend', 'codex'], 5],
    [['--backend', 'pi', '--model', 'gateway/gpt-5.4'], 5],
  ] as const)('reads the second look on the scale of the model that ran it: %j', async (args, score) => {
    const run = fake({
      reply: (session) =>
        session.prompt.startsWith('Several reviewers')
          ? '{"findings":[{"n":1,"block":60,"mention":60,"why":"Line 11 pushes it."}]}'
          : blocker(session),
    });
    await main(['review', '--json', ...args], run.deps);
    expect(JSON.parse(run.out.at(-1)!)).toMatchObject({ score });
  });

  it.each([false, true])(
    'isolates saved and explicit caches when only the verifier changes (explicit=%s)',
    async (explicit) => {
      dir = await mkdtemp(join(tmpdir(), 'sl-model-cache-'));
      const configPath = join(dir, 'config.json');
      const store = fileStateStore(dir);
      const reviewArgs = explicit ? ['review', '--state', join(dir, 'raw.json')] : ['review'];
      const run = fake({ reply: blocker });
      const deps = { ...run.deps, configPath, stateStore: async () => store };
      const configure = async (thinking: string) =>
        writeFile(
          configPath,
          JSON.stringify({
            backend: 'pi',
            model: 'gateway/general',
            reviewers: { verify: { thinking }, 'edge-cases': { model: 'gateway/opus' } },
          }),
        );
      await configure('high');
      await main(reviewArgs, deps);
      expect(run.sessions).toHaveLength(5);
      expect(run.sessions[3]?.thinking).toBe('high');
      await main(reviewArgs, deps);
      expect(run.sessions).toHaveLength(5);
      await configure('xhigh');
      await main(explicit ? reviewArgs : ['again'], deps);
      expect(run.sessions).toHaveLength(10);
      expect(run.sessions[6]?.model).toBe('gateway/opus');
      expect(run.sessions[9]?.thinking).toBe('xhigh');
    },
  );

  it('records effective and backend-reported models and usage in saved results, not a charge on cache hits', async () => {
    dir = await mkdtemp(join(tmpdir(), 'sl-usage-'));
    const store = fileStateStore(dir);
    const run = fake();
    const deps: Deps = {
      ...run.deps,
      stateStore: async () => store,
      session: async (s) => ({
        text: blocker(s),
        reportedModel: 'vendor/snapshot',
        reportedThinking: 'medium',
        usage: {
          tokens: 111,
          usd: 0.5,
          breakdown: { input: 30, output: 1, cacheRead: 70, cacheWrite: 10, turns: 2, toolCalls: 1 },
        },
      }),
    };
    await main(['review', '--quick', '--model', 'vendor/latest', '--backend', 'pi', '--json'], deps);
    const report = JSON.parse(run.out[0]!);
    expect(report.sessions.map((s: { lens: string }) => s.lens)).toEqual(['general', 'verify']);
    expect(report.sessions[0]).toMatchObject({
      backend: 'pi',
      model: 'vendor/latest',
      thinking: 'medium',
      reportedModel: 'vendor/snapshot',
      reportedThinking: 'medium',
      tokens: 111,
      usd: 0.5,
      breakdown: { input: 30, output: 1, cacheRead: 70, cacheWrite: 10, turns: 2, toolCalls: 1 },
    });
    await main(['show'], deps);
    expect(run.out.at(-1)).toContain('vendor/snapshot');
    expect(run.out.at(-1)).toContain('70 cache read');
    await main(['again', '--json'], deps);
    expect(JSON.parse(run.out.at(-1)!)).toMatchObject({ sessions: [], usage: { runs: 0, tokens: 0, usd: 0 } });
  });

  it('rejects an unconfigured interactive Pi reviewer before running any paid sessions', async () => {
    dir = await mkdtemp(join(tmpdir(), 'sl-missing-'));
    const configPath = join(dir, 'config.json');
    await writeFile(
      configPath,
      JSON.stringify({ backend: 'codex', model: 'test', reviewers: { 'edge-cases': { backend: 'pi' } } }),
    );
    const run = fake();
    const deps: Deps = {
      ...run.deps,
      configPath,
      tui: async (opts) => opts.onReview!({ fresh: false, onProgress: () => {} }),
    };
    await expect(main(['review'], deps)).rejects.toThrow('choose a Pi model');
    expect(run.sessions).toHaveLength(0);
    await main(['review', '--quick'], deps);
    expect(run.sessions).toHaveLength(1);
  });

  it('keeps usage and marks a session failed when its result is not valid review JSON', async () => {
    const run = fake({ reply: (s) => (s.prompt.includes('Walk each exit') ? 'unusable' : clean()) });
    await main(['review', '--sweep', '--json'], run.deps);
    const review = JSON.parse(run.out[0]!);
    expect(review.coverage.failed).toHaveLength(1);
    expect(review.sessions.filter((s: { failed?: boolean }) => s.failed)).toEqual([
      expect.objectContaining({ lens: 'edge-cases', tokens: 10, usd: 0.01 }),
    ]);
  });

  it.each([false, true])('does not reuse cached model aliases across API endpoints (explicit=%s)', async (explicit) => {
    dir = await mkdtemp(join(tmpdir(), 'sl-endpoint-'));
    const store = fileStateStore(dir);
    const run = fake();
    const deps = { ...run.deps, stateStore: async () => store };
    const args = [
      'review',
      '--backend',
      'openai',
      '--model',
      'alias',
      ...(explicit ? ['--state', join(dir, 'raw.json')] : []),
    ];
    try {
      vi.stubEnv('OPENAI_BASE_URL', 'https://first.example/secret-part');
      await main(args, deps);
      await main(args, deps);
      expect(run.sessions).toHaveLength(3);
      vi.stubEnv('OPENAI_BASE_URL', 'https://second.example/secret-part');
      await main(args, deps);
      expect(run.sessions).toHaveLength(6);
      expect(JSON.stringify(await store.load(branchStateKey('HEAD', 'origin/HEAD')))).not.toContain('secret-part');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('runs one fresh sweep even for a previously clean diff and never posts or edits', async () => {
    dir = await mkdtemp(join(tmpdir(), 'sl-sweep-'));
    const store = fileStateStore(dir);
    const { deps, sessions, out, ghCalls } = fake({ reply: blocker });
    deps.stateStore = async () => store;
    await main(['review'], { ...deps, session: async () => ({ text: clean() }) });
    await main(['--sweep', '--json'], deps);
    expect(sessions).toHaveLength(5);
    expect(sessions.slice(0, 3).every((s) => s.prompt.includes('every changed file and hunk'))).toBe(true);
    expect(sessions[3]?.prompt).toContain('Several reviewers');
    expect(JSON.parse(out.at(-1)!)).toMatchObject({ sweep: true, score: 4, coverage: { reviewed: 1, cached: 0 } });
    expect(ghCalls).toEqual([]);
    await expect(main(['--sweep', '--quick'], deps)).rejects.toThrow('--sweep and --quick');
    await expect(main(['--sweep', '--types', 'style'], deps)).rejects.toThrow('requires logic');
    expect(sessions).toHaveLength(5);
  });

  it('exits 1 only when the score is under --min-score', async () => {
    const low = fake({ reply: blocker });
    expect(await main(['--min-score', '5'], low.deps)).toBe(1);
    expect(low.out[0]).toContain('Confidence  4/5  1 blocking finding');
    expect(await main(['--min-score', '3'], fake({ reply: blocker }).deps)).toBe(0);
    expect(await main([], fake({ reply: blocker }).deps)).toBe(0);
  });

  it('refuses a --min-score that is not 1 to 5, and a ref that looks like an option', async () => {
    await expect(main(['--min-score', '7'], fake().deps)).rejects.toThrow(
      '--min-score takes a whole number from 1 to 5',
    );
    await expect(main(['--base=--output=/tmp/x'], fake().deps)).rejects.toThrow('is not a ref');
  });

  it('says so when there is nothing to review, without a session', async () => {
    const { deps, sessions, out } = fake({ diff: '\n' });
    expect(await main(['--base', 'main'], deps)).toBe(0);
    expect(sessions).toHaveLength(0);
    expect(out[0]).toBe('nothing to review: no changes against main');
    // A plain line would be read as the result by whatever asked for JSON or a comment.
    for (const format of ['--json', '--comment']) {
      await expect(main([format], fake({ diff: '\n' }).deps)).rejects.toThrow('nothing to review');
    }
  });

  it('marks the head when files have uncommitted changes, and says what git does not track', async () => {
    const status = ' M src/queue.ts\n?? notes.md\n?? scratch/\n';
    const dirty = fake({ status });
    await main(['--json'], dirty.deps);
    expect(JSON.parse(dirty.out[0] ?? '')).toMatchObject({ head: `${HEAD}-dirty` });
    expect(dirty.out).toHaveLength(1);

    const text = fake({ status });
    await main([], text.deps);
    expect(text.out[0]).toContain(`${HEAD.slice(0, 12)}-dirty  `);
    expect(text.out[0]).toContain('not reviewed: 2 new paths git does not track yet (git add to include)');

    const onlyNew = fake({ status: '?? notes.md\n' });
    await main(['--json'], onlyNew.deps);
    expect(JSON.parse(onlyNew.out[0] ?? '')).toMatchObject({ head: HEAD });
  });

  it('says so when files changed while the review ran, and does not keep that result', async () => {
    dir = await mkdtemp(join(tmpdir(), 'secondlook-'));
    const state = join(dir, 'state.json');
    const edited = DIFF.replace('queue.push(job);', 'queue.unshift(job);');
    const during = (): Fake => {
      let asked = 0;
      return { diff: () => (asked++ === 0 ? DIFF : edited) };
    };
    const text = fake(during());
    expect(await main(['--state', state], text.deps)).toBe(0);
    expect(text.out[0]).toContain('Confidence  5/5');
    expect(text.out[1]).toBe(
      'note: files changed while the review ran, so parts of it may be out of date. Run it again.',
    );
    // A later run would carry this result over for a diff it may not have been made from.
    await expect(readFile(state, 'utf8')).rejects.toThrow('ENOENT');

    // A format with no room for the note must not pass the result off as current.
    const json = fake(during());
    await expect(main(['--json'], json.deps)).rejects.toThrow('files changed while the review ran');
    expect(json.out).toHaveLength(0);
  });

  it('fails, and keeps the last result, when no session could run', async () => {
    dir = await mkdtemp(join(tmpdir(), 'secondlook-'));
    const state = join(dir, 'state.json');
    const down = fake({
      reply: () => {
        throw new Error('pi is not signed in');
      },
    });
    await expect(main(['--state', state, '--min-score', '3'], down.deps)).rejects.toThrow(
      'no review ran: pi is not signed in',
    );
    expect(down.out).toHaveLength(0);
    await expect(readFile(state, 'utf8')).rejects.toThrow('ENOENT');
  });

  it('passes the model and thinking level on, and can run without tools', async () => {
    const { deps, sessions } = fake();
    await main(['--model', 'some/model', '--thinking', 'high', '--no-tools'], deps);
    expect(sessions[0]).toMatchObject({ model: 'some/model', thinking: 'high', tools: [] });
    expect(sessions[0]?.prompt).toContain('You have no tools.');
  });

  it('prints a pull request comment or the result as JSON', async () => {
    const comment = fake();
    await main(['--comment'], comment.deps);
    expect(comment.out[0]).toMatch(/^## Confidence Score: 5\/5\n<sub>Last reviewed commit: a1b2c3d4/);
    const json = fake();
    await main(['--json'], json.deps);
    expect(JSON.parse(json.out[0] ?? '')).toMatchObject({ version: 1, head: HEAD, score: 5 });
  });

  it('reads rules from the merge base', async () => {
    const config = JSON.stringify({
      rules: [{ id: 'no-requeue', rule: 'A cancelled job must never be queued again.' }],
    });
    const { deps, sessions, git } = fake({ files: { '.greptile/config.json': config } });
    await main([], deps);
    expect(git).toContainEqual(['cat-file', 'blob', `${BASE}:.greptile/config.json`]);
    expect(sessions[0]?.prompt).toContain('A cancelled job must never be queued again.');
  });

  it('stops when git fails for any reason other than a missing file', async () => {
    const { deps, sessions } = fake({ showFails: 'fatal: bad object bbbb' });
    await expect(main([], deps)).rejects.toThrow('bad object');
    expect(sessions).toHaveLength(0);
  });

  it('looks only for the types named in --types (including all), and refuses a name it does not know', async () => {
    const { deps, sessions } = fake();
    await main(['--types', 'logic'], deps);
    expect(sessions).toHaveLength(3);
    expect(sessions[0]?.prompt).toContain('Find defects this change introduces');

    const quick = fake({ reply: blocker });
    await main(['review', '--quick'], quick.deps);
    expect(quick.sessions).toHaveLength(2);
    expect(quick.sessions[0]?.prompt).toContain('Find defects this change introduces');
    expect(quick.sessions[1]?.prompt).toContain('Several reviewers');

    const all = fake();
    await main(['--types', 'all'], all.deps);
    expect(all.sessions).toHaveLength(4);

    const notes = fake();
    await main(['--types', 'style, syntax'], notes.deps);
    expect(notes.sessions).toHaveLength(1);
    expect(notes.sessions[0]?.prompt).toContain('Find smaller problems');

    await expect(main(['--types', 'logic,typos'], fake().deps)).rejects.toThrow(
      '--types takes a list of logic, syntax, style',
    );
    await expect(main(['--types', ''], fake().deps)).rejects.toThrow('--types takes a list of');
  });

  it('forwards progress events and stop() to deps.progress, tty styling to plain output, and --verbose for confirmed second-look text', async () => {
    const events: { stage: string; label: string; state: string }[] = [];
    let stopped = 0;
    const compact = fake({ reply: blocker });
    await main([], {
      ...compact.deps,
      progress: {
        emit: (event) => events.push(event),
        stop: () => {
          stopped += 1;
        },
      },
      tty: { color: true, width: 80 },
    });
    expect(events).toEqual([
      { stage: 'review', label: 'reviewing 1 file (general, edge-cases, integration)', state: 'start' },
      { stage: 'review', label: 'reviewed 1 file (general, edge-cases, integration)', state: 'done' },
      { stage: 'verify', label: 'checking 1 report', state: 'start' },
      { stage: 'verify', label: 'checked 1 report: 1 blocking, 0 smaller', state: 'done' },
    ]);
    expect(stopped).toBeGreaterThanOrEqual(1);
    expect(compact.out[0]).toContain('[verified]');
    expect(compact.out[0]).toContain('\u001b[1;36m4/5\u001b[0m');
    expect(compact.out[0]).not.toContain('second look: Line 11 pushes it.');

    const verbose = fake({ reply: blocker });
    await main(['--verbose'], verbose.deps);
    expect(verbose.out[0]).toContain('second look: Line 11 pushes it.');
  });

  it('adds the impact with --impact, and refuses a way of computing it that it does not know', async () => {
    const free = fake();
    await main(['--impact', 'signals', '--types', 'logic'], free.deps);
    expect(free.sessions).toHaveLength(3);
    expect(free.out[0]).toContain('Impact      2/5  low');
    expect(free.out[0]).toContain('no-test-change: 1 source file changed, no test file');

    const calm = '{"verdict":1,"why":"contained"}';
    const asked = fake({
      reply: (session) =>
        session.prompt.startsWith('You are judging how much is at stake')
          ? `{"impact":{"verdict":3,"why":"every job goes through cancel()"},"verification":${calm},"rollback":${calm},"detection":${calm}}`
          : clean(),
    });
    await main(['--impact', 'model', '--types', 'logic'], asked.deps);
    expect(asked.sessions).toHaveLength(4);
    expect(asked.out[0]).toContain('Impact      3/5  medium');
    expect(asked.out[0]).toContain('impact        large   every job goes through cancel()');
    expect(asked.out[0]).toContain('verification  good    contained');

    const aligned = fake({
      reply: (session) =>
        session.prompt.startsWith('You are judging how much is at stake')
          ? `{"alignment":{"verdict":1,"why":"matches the PR title"},"impact":${calm},"verification":${calm},"rollback":${calm},"detection":${calm}}`
          : clean(),
    });
    await main(['--impact', 'model', '--context', 'Cancel stuck jobs', '--types', 'logic'], aligned.deps);
    const impactSession = aligned.sessions.find((session) =>
      session.prompt.startsWith('You are judging how much is at stake'),
    );
    expect(impactSession?.prompt).toContain('<description>\nCancel stuck jobs\n</description>');
    expect(aligned.out[0]).toContain('alignment     good    matches the PR title');

    await expect(main(['--impact', 'guess'], fake().deps)).rejects.toThrow('--impact takes signals or model');
  });

  it('says no review ran when the impact session fails along with every other one', async () => {
    const down = fake({
      reply: () => {
        throw new Error('pi exited with 1: not signed in');
      },
    });
    await expect(main(['--impact', 'model'], down.deps)).rejects.toThrow(
      'no review ran: pi exited with 1: not signed in',
    );
  });

  it('says which new files it left out when they are all there is', async () => {
    const { deps, out, sessions } = fake({ diff: '', status: '?? src/new.ts\n?? notes/\n' });
    expect(await main([], deps)).toBe(0);
    expect(sessions).toHaveLength(0);
    expect(out.join('\n')).toContain('nothing to review: no changes against origin/HEAD');
    expect(out.join('\n')).toContain('not reviewed: 2 new paths git does not track yet (git add to include)');
  });

  it('keeps a relative --state file in the directory it reviews, not the one the process started in', async () => {
    dir = await mkdtemp(join(tmpdir(), 'secondlook-'));
    const { deps } = fake({ cwd: dir });
    await main(['--state', 'kept.json', '--types', 'logic'], deps);
    expect(JSON.parse(await readFile(join(dir, 'kept.json'), 'utf8'))).toMatchObject({ version: 1, score: 5 });
    await rm('kept.json', { force: true });

    const again = fake({ cwd: dir });
    await main(['--state', 'kept.json', '--types', 'logic'], again.deps);
    expect(again.sessions).toHaveLength(0);
  });

  it('keeps an explicit --state from one branch away from another in the same checkout', async () => {
    dir = await mkdtemp(join(tmpdir(), 'sl-branches-'));
    const state = join(dir, 'state.json');
    const sessions = async (branch: string) => {
      const run = fake({ reply: blocker });
      await main(['--plain', '--state', state], { ...run.deps, currentBranch: async () => branch });
      return run.sessions.length;
    };
    expect(await sessions('feat/one')).toBe(5);
    expect(await sessions('feat/one')).toBe(0);
    expect(await sessions('feat/two')).toBe(5);
  });

  it("does not hand a fixed finding's dismissal to a new one with the same title", async () => {
    dir = await mkdtemp(join(tmpdir(), 'sl-ids-'));
    const store = fileStateStore(dir);
    const other = `diff --git a/src/other.ts b/src/other.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/other.ts\n@@ -0,0 +1 @@\n+export const other = 1;\n`;
    const id = async (diff: string, reply: (session: Session) => string) => {
      const run = fake({ diff, reply });
      await main(['--json'], { ...run.deps, stateStore: async () => store });
      return JSON.parse(run.out.at(-1)!).findings[0].id as string;
    };
    const first = await id(DIFF, blocker);
    const next = await id(DIFF + other, (session) =>
      session.prompt.startsWith('An earlier review')
        ? recheck(false)
        : session.prompt.startsWith('Several reviewers')
          ? blocker(session)
          : blocker(session).replace('"line":11', '"line":11,"causedBy":{"path":"src/other.ts","line":1}'),
    );
    expect(next).not.toBe(first);
  });

  it('starts over when a --context is dropped, since it may have narrowed what was reviewed', async () => {
    dir = await mkdtemp(join(tmpdir(), 'sl-context-'));
    const store = fileStateStore(dir);
    const run = fake({ reply: blocker });
    const deps = { ...run.deps, stateStore: async () => store };
    const sessions = async (...args: string[]) => {
      run.sessions.length = 0;
      await main(['--plain', ...args], deps);
      return run.sessions.length;
    };
    expect(await sessions('--context', 'Dev-only prototype')).toBe(5);
    expect(await sessions('--context', 'Dev-only prototype')).toBe(0);
    expect(await sessions()).toBe(5);
    expect(await sessions()).toBe(0);
  });

  it('keeps the result in --state and reviews only what moved the next time', async () => {
    dir = await mkdtemp(join(tmpdir(), 'secondlook-'));
    const state = join(dir, 'state.json');
    const first = fake({ reply: blocker });
    await main(['--state', state, '--types', 'logic'], first.deps);
    expect(first.sessions).toHaveLength(5);
    expect(JSON.parse(await readFile(state, 'utf8'))).toMatchObject({ version: 1, score: 4 });

    const second = fake({ reply: blocker });
    await main(['--state', state, '--json', '--types', 'logic'], second.deps);
    expect(second.sessions).toHaveLength(0);
    expect(JSON.parse(second.out[0] ?? '')).toMatchObject({ score: 4, coverage: { cached: 1, reviewed: 0 } });
  });
});

describe('piReply', () => {
  const line = (message: object): string => JSON.stringify({ type: 'message_end', message });
  const usage = (totalTokens: number, total: number) => ({ totalTokens, cost: { total } });

  it('takes the last assistant text and adds up what every turn used', () => {
    const stdout = [
      '{"type":"session","id":"x"}',
      line({ role: 'user', content: [{ type: 'text', text: 'the prompt' }] }),
      line({ role: 'assistant', content: [{ type: 'toolCall', name: 'read' }], usage: usage(100, 0.01) }),
      line({ role: 'assistant', content: [{ type: 'text', text: '{"findings":[]}' }], usage: usage(50, 0.02) }),
      'not json',
    ].join('\n');
    expect(piReply(stdout)).toEqual({ text: '{"findings":[]}', usage: { tokens: 150, usd: 0.03 } });
  });

  it('takes the reply that follows an error pi retried', () => {
    const failed = { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'overloaded' };
    const fine = { role: 'assistant', content: [{ type: 'text', text: '{"findings":[]}' }], stopReason: 'stop' };
    const stream = (...messages: object[]): string =>
      messages.map((message) => JSON.stringify({ type: 'message_end', message })).join('\n');
    expect(piReply(stream(failed, fine)).text).toBe('{"findings":[]}');
    expect(piReply(stream({ ...failed, usage: usage(100, 0.01) }, { ...fine, usage: usage(50, 0.02) })).usage).toEqual({
      tokens: 150,
      usd: 0.03,
    });
    // An error with nothing after it is still the outcome, whatever was said before it.
    expect(() => piReply(stream(fine, failed))).toThrow('overloaded');
  });

  it('fails when the model call failed or said nothing', () => {
    expect(() =>
      piReply(line({ role: 'assistant', content: [], stopReason: 'error', errorMessage: 'rate limited' })),
    ).toThrow('rate limited');
    expect(() => piReply(line({ role: 'user', content: [{ type: 'text', text: 'hi' }] }))).toThrow('pi gave no reply');
  });
});

// These two run the real git and a real child process, which the fakes above stand in for everywhere else.
describe('secondlook threads', () => {
  const answer = (conclusion: string, threads: object[]): string =>
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            headRefOid: HEAD,
            reviewThreads: { pageInfo: { hasNextPage: false }, nodes: threads },
            commits: {
              nodes: [
                {
                  commit: {
                    statusCheckRollup: {
                      contexts: {
                        nodes: [{ name: 'CodeRabbit', status: 'COMPLETED', conclusion, title: 'Review rate limited' }],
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
  const major = {
    isResolved: false,
    path: 'src/jobs.ts',
    line: 11,
    comments: {
      nodes: [
        {
          author: { login: 'coderabbitai' },
          body: '**Major** · **Correctness**\n\n**Cancelled job is queued again.**',
          url: 'https://example.com/t',
        },
      ],
    },
  };

  it('scores a pull request from its open threads without starting a model session', async () => {
    const { deps, out, sessions, ghCalls, git } = fake({ gh: () => answer('SUCCESS', [major]) });
    expect(await main(['threads', '--pr', '7', '--comment', '--min-score', '5'], deps)).toBe(1);
    expect(sessions).toEqual([]);
    expect(git).toEqual([]);
    expect(ghCalls).toHaveLength(1);
    expect(ghCalls[0]?.slice(0, 2)).toEqual(['api', 'graphql']);
    expect(ghCalls[0]).toContain('number=7');
    expect(out[0]?.startsWith(`## Confidence Score: 4/5\n<sub>Last reviewed commit: ${HEAD}</sub>`)).toBe(true);
    expect(out[0]).toContain('Scored from 1 open CodeRabbit thread (0 resolved), not from a review by secondlook.');
    expect(out[0]).toContain('Cancelled job is queued again.');
  });

  it('posts thread scores to the same qualified repository gh resolved for a fork', async () => {
    const writes: string[] = [];
    const { deps } = fake({
      git: () => 'origin\tgit@github.com:me/app.git (fetch)\nupstream\tgit@github.com:org/app.git (fetch)\n',
      gh: (args) => {
        if (args[1] === 'graphql') {
          const reply = JSON.parse(answer('SUCCESS', []));
          reply.data.repository.nameWithOwner = 'org/app';
          return JSON.stringify(reply);
        }
        if (args[0] === 'pr') return JSON.stringify({ headRefOid: HEAD, baseRefOid: BASE });
        if (args[1] === 'user') return 'me';
        if (args.includes('-X')) writes.push(args[3]!);
        return '[]';
      },
    });
    await main(['threads', '7', '--post'], deps);
    expect(writes).toEqual(['repos/org/app/issues/7/comments']);
  });

  it("takes the current branch's pull request when none is named", async () => {
    const { deps, out, ghCalls } = fake({ gh: (args) => (args[0] === 'pr' ? '42\n' : answer('SUCCESS', [])) });
    expect(await main(['threads'], deps)).toBe(0);
    expect(ghCalls[1]).toContain('number=42');
    expect(out[0]).toContain('Confidence  5/5  nothing blocking');
    expect(out[0]).toContain('from 0 open CodeRabbit threads (0 resolved), not from a review by secondlook');
    expect(out[0]).not.toContain('session');
  });

  it('gives no score, in any output form, when CodeRabbit did not review the head commit', async () => {
    for (const form of [[], ['--json'], ['--comment']]) {
      const { deps, out } = fake({ gh: () => answer('NEUTRAL', []) });
      await expect(main(['threads', '--pr', '7', ...form], deps)).rejects.toThrow(
        'its check says "Review rate limited"',
      );
      expect(out).toEqual([]);
    }
  });

  it('refuses something that is not a pull request number before it reaches gh', async () => {
    const { deps, ghCalls } = fake({ gh: () => '' });
    await expect(main(['threads', '--pr', '7 -F evil=1'], deps)).rejects.toThrow('is not a pull request number');
    expect(ghCalls).toEqual([]);
  });

  it('accepts a GitHub pull request URL or owner/repo#number and passes explicit owner and name', async () => {
    const { deps, ghCalls } = fake({ gh: () => answer('SUCCESS', []) });
    expect(await main(['threads', 'https://github.com/nicknisi/secondlook/pull/14/files'], deps)).toBe(0);
    expect(ghCalls[0]).toContain('owner=nicknisi');
    expect(ghCalls[0]).toContain('name=secondlook');
    expect(ghCalls[0]).toContain('number=14');

    const shorthand = fake({ gh: () => answer('SUCCESS', []) });
    expect(await main(['threads', '--pr', 'nicknisi/secondlook#15'], shorthand.deps)).toBe(0);
    expect(shorthand.ghCalls[0]).toContain('owner=nicknisi');
    expect(shorthand.ghCalls[0]).toContain('number=15');
  });
});

describe('parsePr', () => {
  it('parses numbers, shorthand and GitHub URLs and rejects invalid input', () => {
    expect(parsePr('42')).toEqual({ number: '42' });
    expect(parsePr('#42')).toEqual({ number: '42' });
    expect(parsePr('42', false)).toBeUndefined();
    expect(parsePr('owner/repo#42', false)).toEqual({ repo: 'owner/repo', number: '42' });
    expect(parsePr('https://github.com/owner/repo/pull/42/files?w=1#diff-1', false)).toEqual({
      repo: 'owner/repo',
      number: '42',
    });
    for (const bad of ['0', '-5', '7 -F x=1', '../repo#1', 'a/-b#1', 'https://example.com/owner/repo/pull/1']) {
      expect(parsePr(bad), bad).toBeUndefined();
    }
  });
});

describe('secondlook --pr', () => {
  const prMeta = JSON.stringify({
    number: 42,
    title: 'Fix cancel queue',
    body: 'Stops cancelled jobs from being pushed back.',
    baseRefName: 'main',
    baseRefOid: BASE,
    headRefOid: HEAD,
    url: 'https://github.com/nicknisi/secondlook/pull/42',
  });

  it('uses a detached local worktree when cwd is a clone of the PR repo, passes PR context, and cleans up', async () => {
    let fetched = false;
    const { deps, sessions, git, ghCalls, out } = fake({
      gh: () => prMeta,
      git: (args) => {
        if (args[0] === 'rev-parse') return '/repo\n';
        if (args[0] === 'remote') return 'origin\tgit@github.com:nicknisi/secondlook.git (fetch)\n';
        if (args[0] === 'merge-base') {
          if (!fetched) throw new Error('fatal: Not a valid object name');
          return `${BASE}\n`;
        }
        if (args[0] === 'fetch') {
          fetched = true;
          return '';
        }
        if (args[0] === 'worktree') return '';
        if (args.includes('diff')) return DIFF;
        if (args[0] === 'cat-file') throw new Error(`fatal: path 'x' does not exist in '${BASE}'`);
        throw new Error(`unexpected git ${args.join(' ')}`);
      },
      reply: (session) =>
        session.prompt.startsWith('You are judging how much is at stake')
          ? '{"alignment":{"verdict":1,"why":"matches PR"},"impact":{"verdict":1,"why":"small"},"verification":{"verdict":1,"why":"tested"},"rollback":{"verdict":1,"why":"easy"},"detection":{"verdict":1,"why":"loud"}}'
          : clean(),
    });

    expect(await main(['--pr', '42', '--impact', 'model', '--types', 'logic'], deps)).toBe(0);
    expect(ghCalls[0]).toEqual([
      'pr',
      'view',
      '42',
      '-R',
      'nicknisi/secondlook',
      '--json',
      'number,title,body,baseRefName,baseRefOid,headRefOid,url',
    ]);
    expect(git).toContainEqual([
      'fetch',
      '--no-tags',
      '--no-write-fetch-head',
      '--no-recurse-submodules',
      'origin',
      BASE,
      'refs/pull/42/head',
    ]);
    const wtAdd = git.find((args) => args[0] === 'worktree' && args[1] === 'add');
    const wtRemove = git.find((args) => args[0] === 'worktree' && args[1] === 'remove');
    expect(wtAdd?.[2]).toBe('--detach');
    expect(wtAdd?.[4]).toBe(HEAD);
    expect(wtRemove).toEqual(['worktree', 'remove', '--force', wtAdd?.[3]]);
    expect(sessions[0]?.cwd).toBe(wtAdd?.[3]);
    expect(git.find((args) => args.includes('diff'))?.slice(-2)).toEqual([BASE, HEAD]);
    const impactSession = sessions.find((s) => s.prompt.startsWith('You are judging how much is at stake'));
    expect(impactSession?.prompt).toContain(
      '<description>\nFix cancel queue\n\nStops cancelled jobs from being pushed back.\n</description>',
    );
    expect(out[0]).toContain('alignment     good    matches PR');
    // The temporary directory was cleaned up after the review finished.
    await expect(readFile(wtAdd?.[3] ?? '/missing', 'utf8')).rejects.toThrow('ENOENT');
  });

  it('supports --version, threads --help, --json/--comment conflict, --no-color, --quiet, and bare PR numbers', async () => {
    const ver = fake();
    expect(await main(['--version'], ver.deps)).toBe(0);
    expect(ver.out[0]).toMatch(/^\d+\.\d+\.\d+/);

    const help = fake();
    expect(await main(['threads', '--help'], help.deps)).toBe(0);
    expect(help.out[0]).toContain('Usage: secondlook threads');

    await expect(main(['--json', '--comment'], fake().deps)).rejects.toThrow(
      '--json and --comment cannot be used together',
    );
    await expect(main(['--post=bogus'], fake().deps)).rejects.toThrow('--post takes summary or inline');

    const quietLogs: unknown[] = [];
    const quiet = fake({ reply: blocker });
    await main(['--quiet', '--no-color'], {
      ...quiet.deps,
      progress: { emit: (e) => quietLogs.push(e), stop: () => {} },
      tty: { color: true, width: 80 },
    });
    expect(quietLogs).toEqual([]);
    expect(quiet.out[0]).not.toContain('\u001b');

    // Bare positional PR number `secondlook 42` works just like `--pr 42`.
    const bare = fake({
      gh: () => prMeta,
      git: (args) => {
        if (args[0] === 'rev-parse') return '/repo\n';
        if (args[0] === 'remote') return 'origin\tgit@github.com:nicknisi/secondlook.git (fetch)\n';
        if (args[0] === 'merge-base') return `${BASE}\n`;
        if (args[0] === 'worktree') return '';
        if (args.includes('diff')) return DIFF;
        if (args[0] === 'cat-file') throw new Error(`fatal: path 'x' does not exist in '${BASE}'`);
        throw new Error(`unexpected git ${args.join(' ')}`);
      },
    });
    expect(await main(['42'], bare.deps)).toBe(0);
    expect(bare.ghCalls[0]).toContain('42');
  });

  it('posts sticky summary with --post and inline PR review with --post inline / --inline, and refuses dirty or unpushed local trees', async () => {
    // Dirty working tree fails before running any model session.
    const dirty = fake({ status: ' M src/a.ts\n' });
    await expect(main(['--post'], dirty.deps)).rejects.toThrow('cannot post from a dirty working tree');
    expect(dirty.sessions).toHaveLength(0);

    // Unpushed commit (local HEAD differs from PR headRefOid) fails before running any model session.
    const unpushed = fake({
      gh: () =>
        JSON.stringify({
          number: 42,
          url: 'https://github.com/nicknisi/secondlook/pull/42',
          headRefOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        }),
    });
    await expect(main(['--post'], unpushed.deps)).rejects.toThrow('differs from PR head');
    expect(unpushed.sessions).toHaveLength(0);

    // `--pr 42 --post` posts a sticky summary comment and invokes onResult.
    const postedStdin: string[] = [];
    let gotPostedUrl = '';
    const sum = fake({
      reply: blocker,
      gh: (args, stdin) => {
        if (stdin) postedStdin.push(stdin);
        if (args[0] === 'pr') return prMeta;
        if (args[1] === 'user') return 'nick\n';
        if (args.includes('--paginate')) return '[]';
        return JSON.stringify({ html_url: 'https://github.com/nicknisi/secondlook/pull/42#issuecomment-5' });
      },
      git: (args) => {
        if (args[0] === 'rev-parse') return '/repo\n';
        if (args[0] === 'remote') return 'origin\tgit@github.com:nicknisi/secondlook.git (fetch)\n';
        if (args[0] === 'merge-base') return `${BASE}\n`;
        if (args[0] === 'worktree') return '';
        if (args.includes('diff')) return DIFF;
        if (args[0] === 'cat-file') throw new Error(`fatal: path 'x' does not exist in '${BASE}'`);
        throw new Error(`unexpected git ${args.join(' ')}`);
      },
    });
    expect(
      await main(['--pr', '42', '--post'], {
        ...sum.deps,
        onResult: (_res, posted) => {
          gotPostedUrl = posted?.url ?? '';
        },
      }),
    ).toBe(0);
    expect(gotPostedUrl).toBe('https://github.com/nicknisi/secondlook/pull/42#issuecomment-5');
    expect(sum.out.at(-1)).toContain(
      'posted summary comment: https://github.com/nicknisi/secondlook/pull/42#issuecomment-5',
    );
    expect(postedStdin[0]).toContain('<!-- secondlook -->');

    // `--pr 42 --inline` posts inline review comments.
    const inlinePayloads: string[] = [];
    const inl = fake({
      reply: blocker,
      gh: (args, stdin) => {
        if (stdin) inlinePayloads.push(stdin);
        if (args[0] === 'pr') return prMeta;
        if (args[1] === 'graphql') {
          return JSON.stringify({
            data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] } } } },
          });
        }
        return JSON.stringify({ html_url: 'https://github.com/nicknisi/secondlook/pull/42#pullrequestreview-9' });
      },
      git: (args) => {
        if (args[0] === 'rev-parse') return '/repo\n';
        if (args[0] === 'remote') return 'origin\tgit@github.com:nicknisi/secondlook.git (fetch)\n';
        if (args[0] === 'merge-base') return `${BASE}\n`;
        if (args[0] === 'worktree') return '';
        if (args.includes('diff')) return DIFF;
        if (args[0] === 'cat-file') throw new Error(`fatal: path 'x' does not exist in '${BASE}'`);
        throw new Error(`unexpected git ${args.join(' ')}`);
      },
    });
    expect(await main(['--pr', '42', '--inline'], inl.deps)).toBe(0);
    expect(inl.out.at(-1)).toContain('posted 1 inline comment');
    const reviewBody = JSON.parse(inlinePayloads[0] ?? '{}') as { comments: { path: string; line: number }[] };
    expect(reviewBody.comments).toHaveLength(1);
    expect(reviewBody.comments[0]).toMatchObject({ path: 'src/jobs.ts', line: 11 });
  });

  it('only opens the dashboard for explicit browsing and defaults to local changes without gh', async () => {
    const local = fake({ reply: blocker });
    await main([], { ...local.deps, tui: async (opts) => opts.onReview!({ fresh: false, onProgress: () => {} }) });
    expect(local.out[0]).toContain('Cancelled job is queued again');
    const run = fake();
    await expect(
      main(['browse'], {
        ...run.deps,
        tui: async () => {
          throw new Error('started the report');
        },
      }),
    ).rejects.toThrow('--repo');
    expect(run.sessions).toHaveLength(0);
  });

  it('resumes or reviews the branch on --branch, and skips TUI with --plain', async () => {
    dir = await mkdtemp(join(tmpdir(), 'secondlook-tui-'));
    const store = fileStateStore(dir);
    let tuiCalls = 0;

    // Fresh launch with no saved state opens TUI right away even for a clean 5/5 review.
    const cleanRun = fake();
    await main(['--branch'], {
      ...cleanRun.deps,
      stateStore: async () => store,
      currentBranch: async () => 'feat/clean',
      tui: async (opts) => {
        tuiCalls += 1;
        expect(opts.initialState).toBeUndefined();
        const run = await opts.onReview?.({ fresh: false, onProgress: () => {} });
        return run?.state ? { state: run.state } : {};
      },
    });
    expect(tuiCalls).toBe(1);
    expect(cleanRun.sessions).toHaveLength(3);
    expect(cleanRun.out[0]).toContain('Confidence  5/5');

    // Second launch on same branch resumes saved state with zero model calls.
    const resumed = fake();
    await main(['--branch'], {
      ...resumed.deps,
      stateStore: async () => store,
      currentBranch: async () => 'feat/clean',
      tui: async (opts) => {
        tuiCalls += 1;
        expect(opts.initialState?.result.score).toBe(5);
        expect(opts.initialStaleness?.stale).toBe(false);
        return {
          ...(opts.initialState ? { state: opts.initialState } : {}),
          lastPost: { mode: 'summary', url: 'https://github.com/o/r/pull/1#issuecomment-1', updated: false },
        };
      },
    });
    expect(tuiCalls).toBe(2);
    expect(resumed.sessions).toHaveLength(0);
    expect(resumed.out[0]).toContain('Confidence  5/5');
    expect(resumed.out[1]).toContain('posted summary comment: https://github.com/o/r/pull/1#issuecomment-1');

    // `review` subcommand forces a fresh/incremental run inside TUI instead of resuming idle state.
    const rerun = fake({ reply: blocker });
    await main(['review', '--fresh'], {
      ...rerun.deps,
      stateStore: async () => store,
      currentBranch: async () => 'feat/clean',
      tui: async (opts) => {
        tuiCalls += 1;
        expect(opts.initialState).toBeUndefined();
        const run = await opts.onReview?.({ fresh: true, onProgress: () => {} });
        return run?.state ? { state: run.state } : {};
      },
    });
    expect(tuiCalls).toBe(3);
    expect(rerun.sessions).toHaveLength(5);
    expect(rerun.out[0]).toContain('Confidence  4/5');

    // --plain skips TUI even when deps.tui is present.
    const plainRun = fake({ reply: blocker });
    await main(['--plain', '--fresh'], {
      ...plainRun.deps,
      stateStore: async () => store,
      currentBranch: async () => 'feat/clean',
      tui: async () => {
        tuiCalls += 1;
        return {};
      },
    });
    expect(tuiCalls).toBe(3);
  });

  it('bypasses saved TUI state when review-changing flags or --state are passed', async () => {
    dir = await mkdtemp(join(tmpdir(), 'secondlook-flags-'));
    const store = fileStateStore(dir);
    const branch = async (): Promise<string> => 'feat/flags';

    // Seed saved state with a clean default review.
    const seed = fake();
    await main(['--plain'], { ...seed.deps, stateStore: async () => store, currentBranch: branch });
    expect(seed.sessions).toHaveLength(3);

    const stateFile = join(dir, 'explicit.json');
    const cases: { argv: string[]; expectSession?: (sessions: Session[]) => void }[] = [
      { argv: ['--quick'], expectSession: (s) => expect(s).toHaveLength(1) },
      { argv: [], expectSession: (s) => expect(s).toHaveLength(3) },
      { argv: ['--types', 'all'], expectSession: (s) => expect(s.length).toBeGreaterThan(0) },
      { argv: ['--impact', 'signals'] },
      {
        argv: ['--context', 'focus on cancellation'],
        expectSession: (s) => expect(s[0]?.prompt).toContain('focus on cancellation'),
      },
      { argv: ['--model', 'other/model'], expectSession: (s) => expect(s[0]?.model).toBe('other/model') },
      { argv: ['--thinking', 'high'], expectSession: (s) => expect(s[0]?.thinking).toBe('high') },
      { argv: ['--no-tools'], expectSession: (s) => expect(s[0]?.tools).toEqual([]) },
      { argv: ['--state', stateFile], expectSession: (s) => expect(s.length).toBeGreaterThan(0) },
    ];

    for (const { argv, expectSession } of cases) {
      const run = fake();
      let gotInitial: unknown = 'unset';
      await main(['--branch', ...argv], {
        ...run.deps,
        stateStore: async () => store,
        currentBranch: branch,
        tui: async (opts) => {
          gotInitial = opts.initialState;
          const res = await opts.onReview?.({ fresh: false, onProgress: () => {} });
          return res?.state ? { state: res.state } : {};
        },
      });
      expect(gotInitial, argv.join(' ')).toBeUndefined();
      expectSession?.(run.sessions);
    }

    const written = JSON.parse(await readFile(stateFile, 'utf8')) as { version: number; score: number };
    expect(written).toMatchObject({ version: 1, score: 5 });
  });

  it('applies --fresh only to the initial TUI review pass so subsequent r re-reviews stay incremental', async () => {
    dir = await mkdtemp(join(tmpdir(), 'secondlook-fresh-'));
    const store = fileStateStore(dir);
    const branch = async (): Promise<string> => 'feat/fresh';

    // Seed saved state so a fresh pass must bypass it.
    const seed = fake();
    await main(['--plain'], { ...seed.deps, stateStore: async () => store, currentBranch: branch });
    expect(seed.sessions).toHaveLength(3);

    const run = fake();
    let secondRunCached = -1;
    let thirdRunReviewed = -1;
    await main(['--branch', '--fresh'], {
      ...run.deps,
      stateStore: async () => store,
      currentBranch: branch,
      tui: async (opts) => {
        expect(opts.initialState).toBeUndefined();
        // Initial TUI startup pass calls onReview with fresh: false; --fresh should force a fresh run here.
        const first = await opts.onReview?.({ fresh: false, onProgress: () => {} });
        expect(first?.state?.result.coverage).toMatchObject({ reviewed: 1, cached: 0 });
        expect(run.sessions).toHaveLength(3);

        // Pressing `r` (fresh: false) should now reuse cached unchanged files incrementally.
        const second = await opts.onReview?.({ fresh: false, onProgress: () => {} });
        secondRunCached = second?.state?.result.coverage.cached ?? -1;
        expect(run.sessions).toHaveLength(3);

        // Pressing `R` (fresh: true) should still run a full uncached review.
        const third = await opts.onReview?.({ fresh: true, onProgress: () => {} });
        thirdRunReviewed = third?.state?.result.coverage.reviewed ?? -1;
        expect(run.sessions).toHaveLength(6);
        return third?.state ? { state: third.state } : {};
      },
    });
    expect(secondRunCached).toBe(1);
    expect(thirdRunReviewed).toBe(1);
  });

  it('shows and selects saved findings, dismisses locally, and replays the target and options without posting', async () => {
    dir = await mkdtemp(join(tmpdir(), 'sl-saved-'));
    const store = fileStateStore(dir);
    const branch = 'feat/jobs';
    const run = fake({
      reply: (session) =>
        session.prompt.startsWith('Several reviewers')
          ? JSON.stringify({
              // The blocker is listed first, then its two smaller neighbours.
              findings: [99, 0, 0].map((block, i) => ({ n: i + 1, block, mention: 99, why: 'Confirmed.' })),
            })
          : JSON.stringify({
              findings: [10, 11, 12].map((line) => ({
                path: 'src/jobs.ts',
                line,
                priority: line === 11 ? 'P1' : 'P2',
                title: 'Issue ' + line,
                why: 'Evidence ' + line,
              })),
            }),
    });
    const deps = { ...run.deps, currentBranch: async () => branch, stateStore: async () => store };
    const invoke = async (...args: string[]) => {
      expect(await main(args, deps)).toBe(0);
      return run.out.at(-1)!;
    };
    await invoke('review', '--base', 'main', '--quick', '--no-tools', '--context', 'local only', '--model', 'my-model');
    const first = run.sessions.length;
    expect(await invoke('show')).toContain('Issue 11');
    expect(await invoke('history')).toContain('feat/jobs vs main');
    expect(await invoke('findings')).toContain('[P1] src/jobs.ts:11 Issue 11');
    const rows = JSON.parse(await invoke('findings', '--json'));
    expect(rows.map((row: { line: number }) => row.line)).toEqual([11, 10, 12]);
    const id = rows[2].id.slice(0, 8);
    const prompt = await invoke('fix', '1,3', '--last', '--print');
    expect(prompt).toContain('Issue 11');
    expect(prompt).toContain('Issue 12');
    expect(prompt).not.toContain('Issue 10');
    expect(await invoke('fix', 'P1', '--last', '--print')).not.toContain('Issue 12');
    await expect(main(['dismiss', '1,999', '--last'], deps)).rejects.toThrow('does not exist');
    expect(JSON.parse(await invoke('findings', '--json'))).toHaveLength(3);
    await invoke('dismiss', '2', '--last');
    expect(JSON.parse(await invoke('findings', '--json'))).toHaveLength(2);
    expect(await invoke('fix', id, '--last', '--print')).toContain('Issue 12');
    expect(await invoke('fix', 'all', '--last', '--print')).not.toContain('Issue 10');
    expect(run.sessions).toHaveLength(first);
    await invoke('again', '--fresh');
    expect(run.sessions).toHaveLength(first + 2);
    expect(run.sessions[first]).toMatchObject({ model: 'my-model', tools: [] });
    expect(run.sessions[first]?.prompt).toContain('local only');
    expect(run.git.at(-1)?.at(-1)).toBe(BASE);
    expect(run.ghCalls).toEqual([]);
    await expect(main(['again', '--post'], deps)).rejects.toThrow();
    await expect(main(['again'], { ...deps, currentBranch: async () => 'unrelated' })).rejects.toThrow(
      'no saved review',
    );
  });

  it('checks earlier findings by name on a re-review and says what fixed them', async () => {
    dir = await mkdtemp(join(tmpdir(), 'sl-delta-'));
    const store = fileStateStore(dir);
    let changed = false;
    const run = fake({
      diff: () => (changed ? DIFF.replace('queue.push(job);', 'queue.delete(job);') : DIFF),
      reply: (s) => (!changed ? blocker(s) : s.prompt.startsWith('An earlier review') ? recheck(false) : clean()),
    });
    run.deps.stateStore = async () => store;
    await main(['review'], run.deps);
    changed = true;
    await main(['again'], run.deps);
    expect(run.out.at(-1)).toContain('4/5 → 5/5 · 1 fixed · 0 remaining · 0 new\n');
    expect(run.out.at(-1)).toContain('fixed: src/jobs.ts:11 Cancelled job is queued again (Line 11 decides it.)');
    await main(['show', '--json'], run.deps);
    expect(JSON.parse(run.out.at(-1)!)).toMatchObject({ delta: { previousScore: 4, added: [], remaining: 0 } });
  });

  it('opens the GitHub diff at the highlighted finding without posting', async () => {
    const { deps } = fake({
      reply: blocker,
      gh: () =>
        JSON.stringify({
          number: 42,
          url: 'https://github.com/one/jobs/pull/42',
          headRefOid: HEAD,
        }),
    });
    const openUrl = vi.fn(async (_url: string) => {});
    await main(['review', '--base', 'main'], {
      ...deps,
      actions: { openUrl, openInEditor: vi.fn(), fixWithPi: vi.fn(), copyToClipboard: vi.fn() },
      tui: async (opts) => {
        const pass = await opts.onReview!({ fresh: false, onProgress: () => {} });
        await opts.onOpenFinding!(pass.state!.result.findings[0]!, pass.state!);
        return { state: pass.state! };
      },
    });
    expect(openUrl).toHaveBeenCalledWith(
      expect.stringMatching(/^https:\/\/github\.com\/one\/jobs\/pull\/42\/files#diff-[a-f0-9]{64}R11$/),
    );
  });

  it('checks PR head freshness and keeps follow-ups pointed at that PR', async () => {
    dir = await mkdtemp(join(tmpdir(), 'sl-pr-state-'));
    const store = fileStateStore(dir);
    const run = fake({ reply: blocker });
    const deps = { ...run.deps, stateStore: async () => store };
    await main(['review', '--quick'], deps);
    const branch = await store.load(branchStateKey('HEAD', 'origin/HEAD'));
    const pr = { repo: 'one/jobs', number: '42' };
    const target = { kind: 'pr' as const, label: 'one/jobs#42', base: BASE, pr };
    // Pre-scope reviews can still show head freshness, but can't be published.
    delete branch!.result.scope;
    await store.save(prStateKey(pr.repo, pr.number), { ...branch!, target, workspace: deps.cwd });
    const saved = fake({ gh: () => JSON.stringify({ headRefOid: BASE }) });
    const next = { ...saved.deps, stateStore: async () => store };
    await main(['status', target.label], next);
    expect(saved.out[0]).toContain('stale (PR head changed)');
    expect(saved.out[0]).toContain('sl fix --pr one/jobs#42 --copy');
    expect(saved.ghCalls[0]).toEqual(['pr', 'view', '42', '-R', 'one/jobs', '--json', 'headRefOid']);
    await main(['status', target.label, '--json'], { ...next, gh: async () => JSON.stringify({ headRefOid: HEAD }) });
    expect(JSON.parse(saved.out.at(-1)!)).toMatchObject({ stale: false, changedFiles: null });
    await main(['status', target.label, '--json'], {
      ...next,
      gh: async () => {
        throw new Error('offline');
      },
    });
    expect(JSON.parse(saved.out.at(-1)!)).toMatchObject({ stale: null, stalenessError: 'offline' });
    await main(['show', target.label], next);
    expect(saved.out.at(-1)).toContain('one/jobs#42');
    expect(saved.sessions).toHaveLength(0);
    expect(saved.ghCalls).toHaveLength(1);
    await expect(main(['post', '--pr', target.label], next)).rejects.toThrow('PR head changed');
    expect(saved.ghCalls.every((args) => args[1] === 'view')).toBe(true);
    const send = vi.fn();
    const editDeps = { ...next, onFixPrompt: send };
    await main(['fix', '1', '--pr', target.label], editDeps);
    expect(send).toHaveBeenCalledOnce();
    const validate = send.mock.calls[0]![1];
    await expect(validate()).rejects.toThrow();
  });

  it('checks freshness after waiting for the Pi turn and before launching an editing CLI', async () => {
    dir = await mkdtemp(join(tmpdir(), 'sl-check-'));
    const store = fileStateStore(dir);
    let diff = DIFF;
    const run = fake({ reply: blocker, diff: () => diff });
    const deps = { ...run.deps, stateStore: async () => store };
    await main(['review', '--quick'], deps);
    let check: (() => Promise<void>) | undefined;
    await main(['fix', '1'], {
      ...deps,
      onFixPrompt: (_prompt, validate) => {
        check = validate;
      },
    });
    await expect(check!()).resolves.toBeUndefined();
    diff = DIFF.replace('queue.push(job);', 'queue.delete(job);');
    await expect(check!()).rejects.toThrow('changed since this review');
    const actions = { openInEditor: vi.fn(), fixWithPi: vi.fn(), copyToClipboard: vi.fn() };
    await expect(main(['fix', '1'], { ...deps, actions })).rejects.toThrow('changed since this review');
    expect(actions.fixWithPi).not.toHaveBeenCalled();
  });

  it('supports stateful shell subcommands: status, post, and fix against saved .git/secondlook state', async () => {
    dir = await mkdtemp(join(tmpdir(), 'secondlook-sub-'));
    const store = fileStateStore(dir);
    const branch = async (): Promise<string> => 'feat/jobs';

    // status before any review exists
    const emptyStatus = fake();
    expect(await main(['status'], { ...emptyStatus.deps, stateStore: async () => store, currentBranch: branch })).toBe(
      0,
    );
    expect(emptyStatus.out[0]).toContain('no saved review for feat/jobs');

    // Run a non-interactive review that saves state automatically.
    const first = fake({ reply: blocker });
    expect(
      await main(['--plain', '--types', 'logic'], {
        ...first.deps,
        stateStore: async () => store,
        currentBranch: branch,
      }),
    ).toBe(0);
    expect(first.sessions).toHaveLength(5);

    // `status --json` reports saved state with zero model calls.
    const st = fake();
    expect(await main(['status', '--json'], { ...st.deps, stateStore: async () => store, currentBranch: branch })).toBe(
      0,
    );
    expect(st.sessions).toHaveLength(0);
    expect(JSON.parse(st.out[0] ?? '{}')).toMatchObject({
      exists: true,
      score: 4,
      stale: false,
      counts: { total: 1, open: 1, openBlocking: 1, dismissed: 0, addressed: 0 },
    });

    // `status` detects stale working tree when diff changes.
    const staleStatus = fake({ diff: DIFF.replace('queue.push(job);', 'queue.unshift(job);') });
    expect(await main(['status'], { ...staleStatus.deps, stateStore: async () => store, currentBranch: branch })).toBe(
      0,
    );
    expect(staleStatus.out[0]).toContain('stale (1 file changed since review)');

    // `status` reports unknown freshness instead of falsely claiming "up to date" when git fails.
    const brokenGitStatus = fake({
      git: (args) => {
        if (args[0] === 'merge-base') throw new Error('fatal: Not a valid object name origin/HEAD');
        if (args[0] === 'rev-parse') return '/repo\n';
        return '';
      },
    });
    expect(
      await main(['status'], { ...brokenGitStatus.deps, stateStore: async () => store, currentBranch: branch }),
    ).toBe(0);
    expect(brokenGitStatus.out[0]).toContain('freshness unknown');
    expect(brokenGitStatus.out[0]).not.toContain('up to date');

    const brokenGitJson = fake({
      git: (args) => {
        if (args[0] === 'merge-base') throw new Error('fatal: Not a valid object name origin/HEAD');
        if (args[0] === 'rev-parse') return '/repo\n';
        return '';
      },
    });
    expect(
      await main(['status', '--json'], { ...brokenGitJson.deps, stateStore: async () => store, currentBranch: branch }),
    ).toBe(0);
    expect(JSON.parse(brokenGitJson.out[0] ?? '{}')).toMatchObject({
      exists: true,
      stale: null,
      stalenessError: expect.stringContaining('origin/HEAD'),
    });

    // `fix --print`, `fix --copy`, `fix --editor`, and default `fix` (pi) reuse saved state without model sessions.
    let copied = '';
    let edited = '';
    let fixed = '';
    const actions: NonNullable<Deps['actions']> = {
      copyToClipboard: async (text) => {
        copied = text;
      },
      openInEditor: async (_cwd, filePath, line) => {
        edited = `${filePath}:${line}`;
      },
      fixWithPi: async (_cwd, prompt) => {
        fixed = prompt;
      },
    };

    const fixPrint = fake();
    expect(
      await main(['fix', '--print'], { ...fixPrint.deps, stateStore: async () => store, currentBranch: branch }),
    ).toBe(0);
    expect(fixPrint.out[0]).toContain('Cancelled job is queued again');
    expect(fixPrint.out[0]).toContain('src/jobs.ts:11');

    const fixCopy = fake();
    expect(
      await main(['fix', '1', '--copy'], {
        ...fixCopy.deps,
        stateStore: async () => store,
        currentBranch: branch,
        actions,
      }),
    ).toBe(0);
    expect(copied).toContain('Cancelled job is queued again');
    expect(fixCopy.out[0]).toContain('copied fix prompt for 1 finding');

    const fixEd = fake();
    expect(
      await main(['fix', '--editor'], { ...fixEd.deps, stateStore: async () => store, currentBranch: branch, actions }),
    ).toBe(0);
    expect(edited).toBe('src/jobs.ts:11');

    const fixPi = fake();
    expect(await main(['fix'], { ...fixPi.deps, stateStore: async () => store, currentBranch: branch, actions })).toBe(
      0,
    );
    expect(fixed).toContain('Cancelled job is queued again');
    expect(fixPi.sessions).toHaveLength(0);

    await expect(
      main(['fix', '9'], { ...fake().deps, stateStore: async () => store, currentBranch: branch, actions }),
    ).rejects.toThrow('finding #9 does not exist');

    // `post inline` refuses a stale diff and succeeds on a clean matching PR, updating saved state.
    const stalePost = fake({ diff: DIFF.replace('queue.push(job);', 'queue.unshift(job);') });
    await expect(
      main(['post', 'inline'], { ...stalePost.deps, stateStore: async () => store, currentBranch: branch }),
    ).rejects.toThrow('working tree changed since the saved review');

    const postedPayloads: string[] = [];
    const postRun = fake({
      gh: (args, stdin) => {
        if (args[0] === 'pr' && args[1] === 'view') {
          return JSON.stringify({
            number: 7,
            url: 'https://github.com/o/r/pull/7',
            headRefOid: HEAD,
            baseRefOid: BASE,
          });
        }
        if (args[1] === 'graphql') {
          return JSON.stringify({
            data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] } } } },
          });
        }
        if (args[1] === '-X' && args[2] === 'POST') {
          postedPayloads.push(stdin ?? '');
          return JSON.stringify({ html_url: 'https://github.com/o/r/pull/7#pullrequestreview-9' });
        }
        throw new Error(`unexpected gh ${args.join(' ')}`);
      },
    });
    expect(
      await main(['post', 'inline'], { ...postRun.deps, stateStore: async () => store, currentBranch: branch }),
    ).toBe(0);
    expect(postRun.sessions).toHaveLength(0);
    expect(postRun.out[0]).toContain('posted 1 inline comment');
    expect(postedPayloads).toHaveLength(1);

    // Saved state now reflects the recorded post.
    const afterPost = fake();
    expect(
      await main(['status', '--json'], { ...afterPost.deps, stateStore: async () => store, currentBranch: branch }),
    ).toBe(0);
    expect(JSON.parse(afterPost.out[0] ?? '{}')).toMatchObject({
      counts: { posted: 1 },
      lastPost: { mode: 'inline', posted: 1, url: 'https://github.com/o/r/pull/7#pullrequestreview-9' },
    });

    // Corrupt saved state is reported explicitly by `status` and recovered cleanly by `review`.
    await writeFile(join(dir, `${branchStateKey('feat/jobs', 'origin/HEAD')}.json`), '{broken');
    const corruptStatus = fake();
    expect(
      await main(['status', '--json'], { ...corruptStatus.deps, stateStore: async () => store, currentBranch: branch }),
    ).toBe(0);
    expect(JSON.parse(corruptStatus.out[0] ?? '{}')).toMatchObject({ exists: true, corrupt: true });

    const recovered = fake();
    expect(
      await main(['review', '--plain', '--types', 'logic'], {
        ...recovered.deps,
        stateStore: async () => store,
        currentBranch: branch,
      }),
    ).toBe(0);
    expect(recovered.out.join('\n')).toContain('note: ignored saved review state');
    expect(await store.load(branchStateKey('feat/jobs', 'origin/HEAD'))).toBeDefined();
  });

  it('partial-clones into a temp dir when reviewing a PR URL from outside that repository, and cleans up on error', async () => {
    const runWith = (reply?: (session: Session) => string) =>
      fake({
        gh: (args) => (args[0] === 'pr' ? prMeta : ''),
        git: (args) => {
          if (args[0] === 'rev-parse') throw new Error('fatal: not a git repository');
          if (args[0] === 'fetch' || args[0] === 'checkout') return '';
          if (args[0] === 'merge-base') return `${BASE}\n`;
          if (args.includes('diff')) return DIFF;
          if (args[0] === 'cat-file') throw new Error(`fatal: path 'x' does not exist in '${BASE}'`);
          throw new Error(`unexpected git ${args.join(' ')}`);
        },
        ...(reply ? { reply } : {}),
      });

    const ok = runWith();
    expect(await main(['https://github.com/nicknisi/secondlook/pull/42', '--types', 'logic'], ok.deps)).toBe(0);
    expect(ok.ghCalls[0]).toContain('-R');
    expect(ok.ghCalls[0]).toContain('nicknisi/secondlook');
    const clone = ok.ghCalls.find((args) => args[0] === 'repo' && args[1] === 'clone');
    expect(clone?.slice(0, 3)).toEqual(['repo', 'clone', 'nicknisi/secondlook']);
    expect(clone?.slice(4)).toEqual(['--', '--filter=blob:none', '--no-checkout']);
    expect(ok.sessions[0]?.cwd).toBe(clone?.[3]);
    expect(ok.git).toContainEqual(['checkout', '--detach', HEAD]);

    const failing = runWith(() => {
      throw new Error('pi down');
    });
    await expect(main(['nicknisi/secondlook#42', '--types', 'logic'], failing.deps)).rejects.toThrow(
      'no review ran: pi down',
    );
    const failedDir = failing.ghCalls.find((args) => args[1] === 'clone')?.[3] ?? '';
    await expect(readFile(failedDir, 'utf8')).rejects.toThrow('ENOENT');
  });

  it('rejects --pr combined with --base, duplicate PR args, and bad PR references', async () => {
    await expect(main(['--pr', '42', '--base', 'main'], fake().deps)).rejects.toThrow(
      '--pr and --base cannot be used together',
    );
    await expect(main(['--pr', '42', 'owner/repo#42'], fake().deps)).rejects.toThrow('pass a pull request once');
    await expect(main(['not-a-pr'], fake().deps)).rejects.toThrow('unexpected argument "not-a-pr"');
    await expect(main(['--pr', 'bad ref'], fake().deps)).rejects.toThrow('is not a pull request number or URL');
  });
});

describe('PR entry routes against the explicit URL', () => {
  const repos = [
    {
      slug: 'one/jobs',
      cwd: '/one',
      head: HEAD,
      tip: '1'.repeat(40),
      base: BASE,
      diff: DIFF,
      rule: 'Never queue cancelled jobs.',
    },
    {
      slug: 'two/jobs',
      cwd: '/two',
      head: 'c'.repeat(40),
      tip: '2'.repeat(40),
      base: 'd'.repeat(40),
      diff: DIFF.replace('queue.push(job)', 'queue.delete(job)'),
      rule: 'Always remove cancelled jobs.',
    },
  ] as const;
  const outside = '/outside';
  const url = (slug: string) => `https://github.com/${slug}/pull/42`;
  const listing = [
    { number: 5, title: 'Another change', author: null, isDraft: false, updatedAt: '2026-01-01T00:00:00Z' },
    {
      number: 42,
      title: 'Change the queue',
      author: { login: 'nick' },
      isDraft: true,
      updatedAt: '2026-01-02T00:00:00Z',
    },
  ];

  beforeEach(async () => {
    vi.stubEnv('SECONDLOOK_BACKEND', undefined);
    vi.stubEnv('SECONDLOOK_MODEL', undefined);
    dir = await mkdtemp(join(tmpdir(), 'secondlook-routes-'));
    await main(['config', '--backend', 'codex', '--model', 'test-v1'], {
      ...fake().deps,
      configPath: join(dir, 'config.json'),
    });
  });
  afterEach(() => vi.unstubAllEnvs());

  // Git resolves objects by checkout, never by the expected test answer. Both repos have a #42.
  async function launch(cwd: string, args: string[], states = new Map<string, ReviewState>()) {
    const trees = new Map<string, (typeof repos)[number]>(repos.map((repo) => [repo.cwd, repo]));
    const rules: string[] = [];
    let selected = '';
    let checkout = '';
    let dashboard = false;
    const run = fake({
      cwd,
      gh: (args, _stdin, directory = cwd) => {
        if (args[1] === 'user') return 'fixture';
        if (args[1] === 'clone') {
          const repo = repos.find((r) => r.slug === args[2])!;
          checkout = args[3]!;
          trees.set(checkout, repo);
          return '';
        }
        const slug = args.includes('-R') ? args[args.indexOf('-R') + 1] : trees.get(directory)?.slug;
        const repo = repos.find((r) => r.slug === slug)!;
        if (args[1] === 'list') {
          expect(args).toEqual(expect.arrayContaining(['-R', 'open', 'number,title,author,isDraft,updatedAt']));
          return JSON.stringify(listing);
        }
        expect(args[1]).toBe('view');
        if (args[2] !== '--json') expect(args.slice(2, 5)).toEqual(['42', '-R', repo.slug]);
        return JSON.stringify({
          ...listing[1],
          url: url(repo.slug),
          body: `Scope: ${repo.slug}`,
          headRefOid: repo.head,
          baseRefOid: repo.tip,
          baseRefName: 'main',
        });
      },
      git: (args, directory = cwd) => {
        const repo = trees.get(directory);
        if (!repo) throw new Error('not a git repository');
        if (args[0] === 'remote') return `origin\tgit@github.com:${repo.slug}.git (fetch)\n`;
        if (args[0] === 'rev-parse') return repo.cwd;
        if (args[0] === 'merge-base') {
          expect(args.slice(1)).toEqual([repo.tip, repo.head]);
          return repo.base;
        }
        if (args[0] === 'worktree') {
          if (args[1] === 'add') {
            expect(args.slice(2)).toEqual(['--detach', expect.any(String), repo.head]);
            checkout = args[3]!;
            trees.set(checkout, repo);
          } else {
            expect(args.slice(1)).toEqual(['remove', '--force', checkout]);
            trees.delete(checkout);
          }
          return '';
        }
        expect(directory).toBe(checkout);
        if (args[0] === 'checkout') {
          expect(args.slice(1)).toEqual(['--detach', repo.head]);
          return '';
        }
        if (args[0] === 'fetch') {
          expect(args.slice(-2)).toEqual([repo.tip, 'refs/pull/42/head']);
          return '';
        }
        if (args.includes('diff')) {
          expect(args.slice(-2)).toEqual([repo.base, repo.head]);
          return repo.diff;
        }
        if (args[0] === 'cat-file') {
          expect(args[2]?.split(':')[0]).toBe(repo.base);
          if (args[2] === `${repo.base}:AGENTS.md`) {
            rules.push(repo.rule);
            return repo.rule;
          }
          throw new Error('path does not exist in base');
        }
        throw new Error(`unexpected git ${args.join(' ')}`);
      },
      reply: (session) => {
        if (session.prompt.startsWith('You are judging how much is at stake')) {
          return JSON.stringify(
            Object.fromEntries(
              ['alignment', 'impact', 'verification', 'rollback', 'detection'].map((key) => [
                key,
                { verdict: 1, why: 'ok' },
              ]),
            ),
          );
        }
        return trees.get(session.cwd) === repos[0] ? blocker(session) : clean();
      },
    });
    const code = await main(args, {
      ...run.deps,
      configPath: join(dir!, 'config.json'),
      stateStore: async () => ({
        load: async (key) => states.get(key),
        save: async (key, state) => {
          states.set(key, state);
        },
      }),
      dashboard: async (opts) => {
        dashboard = true;
        expect(run.sessions).toHaveLength(0);
        expect(opts.prs).toEqual(listing);
        expect(opts.settings).not.toContain('Gemini');
        return opts.prs[1]!.number;
      },
      tui: async (opts) => {
        selected = opts.targetLabel;
        expect(opts.canEditLocal).toBe(false);
        expect(opts.initialState).toBeUndefined();
        return await opts.onReview!({ fresh: false, onProgress: () => {} });
      },
    });
    const state = [...states.values()].find((item) => item.target.label === selected)!;
    expect(code).toBe(0);
    expect(run.sessions.every((s) => s.cwd === checkout && s.cwd !== cwd)).toBe(true);
    expect(run.ghCalls.filter((call) => call[1] === 'list')).toHaveLength(Number(dashboard));
    const sessions = run.sessions.map(({ prompt, backend, model, thinking, tools }) => ({
      prompt,
      backend,
      model,
      thinking,
      tools,
    }));
    const result = { ...state.result, usage: { ...state.result.usage, ms: 0 } };
    return {
      dashboard,
      report: { selected, target: state.target, diff: state.diff, rules, result, sessions, output: run.out },
    };
  }

  const routes = [];
  for (const repo of repos) {
    for (const cwd of [...repos.map((r) => r.cwd), outside]) {
      const refs = [[url(repo.slug)], [`${repo.slug}#42`]];
      const scopes = [
        ['--repo', repo.slug],
        ['--cwd', repo.cwd],
      ];
      if (cwd === repo.cwd) scopes.push([]);
      const choices: { args: string[]; dashboard: boolean }[] = [];
      for (const scope of scopes) {
        choices.push({ args: ['browse', ...scope], dashboard: true });
        for (const number of ['42', '#42']) refs.push([...scope, number]);
        if (scope[0] !== '--repo') choices.push({ args: [...scope, '--pr'], dashboard: false });
      }
      for (const ref of refs) {
        const prefix = ref.slice(0, -1);
        for (const flag of [[], ['--pr']]) {
          for (const cmd of [[], ['review']]) {
            choices.push({ args: [...cmd, ...prefix, ...flag, ref.at(-1)!], dashboard: false });
          }
        }
      }
      for (const warm of [false, true]) {
        for (const choice of choices)
          routes.push({ repo, cwd, warm, ...choice, name: choice.args.join(' ') || 'bare' });
      }
    }
  }

  it.each(routes)('$repo.slug from $cwd, saved=$warm: sl $name', async ({ repo, cwd, warm, args, dashboard }) => {
    const states = new Map<string, ReviewState>();
    if (warm) {
      for (const other of repos) await launch(outside, [url(other.slug)], states);
      expect(states.size).toBe(2);
    }
    const reference = await launch(outside, [url(repo.slug)], new Map(states));
    const actual = await launch(cwd, args, states);
    expect(actual.dashboard).toBe(dashboard);
    expect(actual.report).toEqual(reference.report);
    const { selected, target, diff, rules, result, sessions } = actual.report;
    expect(selected).toBe(`${repo.slug}#42`);
    expect(target).toMatchObject({ base: repo.base, pr: { repo: repo.slug, number: '42' } });
    expect(diff).toBe(repo.diff);
    expect(rules).toEqual([repo.rule]);
    expect(result).toMatchObject({ head: repo.head, score: repo === repos[0] ? 4 : 5, sources: ['AGENTS.md'] });
    expect(sessions).toHaveLength(warm ? 0 : repo === repos[0] ? 5 : 3);
    if (!warm) {
      expect(sessions[0]?.prompt).toContain(repo.rule);
      expect(sessions[0]?.prompt).toContain(`Scope: ${repo.slug}`);
      for (const s of sessions) expect(s).toMatchObject({ backend: 'codex', model: 'test-v1' });
    }
  });

  it('starts over for new runner settings, but not for a new head or base with the same changed lines', async () => {
    const configPath = join(dir!, 'config.json');
    const states = new Map<string, ReviewState>();
    const key = prStateKey('one/jobs', '42');
    const run = (...extra: string[]) => launch('/two', ['-R', 'one/jobs', '--impact', 'model', ...extra], states);
    const first = await run();
    expect(first.report.sessions).toHaveLength(6);
    for (const session of first.report.sessions) expect(session).toMatchObject({ backend: 'codex', model: 'test-v1' });
    states.get(key)!.result.head = repos[1].head;
    states.get(key)!.target.base = repos[1].base;
    const moved = await run();
    expect(moved.report.sessions).toEqual([]);
    expect(moved.report.result).toMatchObject({ head: first.report.result.head, score: first.report.result.score });
    const config = fake();
    const deps = { ...config.deps, configPath };
    await main(['config', '--model', 'test-v2'], deps);
    await main(['config'], deps);
    expect(config.out.at(-1)).toContain('Default: codex / test-v2');
    const changed = await run();
    const override = await run('--backend', 'claude', '--model', 'sonnet');
    const restored = await run('42');
    for (const [review, backend, model] of [
      [changed, 'codex', 'test-v2'],
      [override, 'claude', 'sonnet'],
      [restored, 'codex', 'test-v2'],
    ] as const) {
      expect(review.report.sessions).toHaveLength(6);
      for (const s of review.report.sessions) expect(s).toMatchObject({ backend, model });
    }
    await main(['config', '--backend', 'claude', '--model', 'sonnet'], deps);
    expect((await run()).report).toEqual(override.report);
    expect(config.sessions).toHaveLength(0);
    expect(config.git).toHaveLength(0);
    expect(config.ghCalls).toHaveLength(0);
  });

  it('also scopes explicit --state reuse to the PR and runner, without changing report JSON', async () => {
    const state = join(dir!, 'raw.json');
    const args = ['--state', state];
    const first = await launch('/one', [...args, '42']);
    expect(first.report.sessions).toHaveLength(5);
    const hit = await launch(outside, [...args, url('one/jobs')]);
    expect(hit.report.sessions).toHaveLength(0);
    expect(hit.report.result).not.toHaveProperty('secondlookCacheKey');
    const changed = await launch('/two', [...args, 'one/jobs#42', '--model', 'test-v2']);
    expect(changed.report.sessions).toHaveLength(5);
    for (const s of changed.report.sessions) expect(s).toMatchObject({ backend: 'codex', model: 'test-v2' });
    const other = await launch('/two', [...args, '42', '--model', 'test-v2']);
    expect(other.report.sessions).toHaveLength(3);
    expect(other.report.result.dropped).toEqual([]);
  });

  it('rejects a corrupt configuration or unpinned interactive Pi without starting the default model', async () => {
    const configPath = join(dir!, 'config.json');
    const run = fake();
    const deps: Deps = {
      ...run.deps,
      configPath,
      tui: async (opts) => opts.onReview!({ fresh: false, onProgress: () => {} }),
    };
    await expect(main(['--branch', '--backend', 'pi'], deps)).rejects.toThrow('choose a Pi model');
    await writeFile(configPath, '{"backend":"invalid","model":"test"}');
    await expect(main(['--branch'], deps)).rejects.toThrow('invalid settings');
    expect(run.sessions).toHaveLength(0);
  });

  it('keeps the selected checkout and state directory independent of the launch directory', async () => {
    const { cwd, slug } = repos[0];
    const run = fake({
      cwd: outside,
      git: (args, directory) => {
        expect(directory).toBe(cwd);
        if (args[0] === 'remote') return `origin\tgit@github.com:${slug}.git (fetch)`;
        throw new Error('no review expected');
      },
      gh: (args, _, directory) => {
        expect(directory).toBe(cwd);
        expect(args.slice(0, 4)).toEqual(['pr', 'list', '-R', slug]);
        return '[]';
      },
    });
    expect(
      await main(['browse', '-C', cwd], {
        ...run.deps,
        ghRepo: 'two/jobs',
        dashboard: async () => undefined,
        tui: async () => {
          throw new Error('unexpected review');
        },
      }),
    ).toBe(0);
    expect(run.sessions).toHaveLength(0);
    vi.stubEnv('XDG_STATE_HOME', dir!);
    const states = new Map<string, ReviewState>();
    await launch(outside, [url(slug)], states);
    const key = prStateKey(slug, '42');
    const pr = { repo: slug, number: '42' };
    const saved = states.get(key)!;
    const store = await realDeps(dir).stateStore!(pr);
    await store!.save(key, saved);
    expect(await (await realDeps(process.cwd()).stateStore!(pr))!.load(key)).toEqual(saved);
    expect(
      await (await realDeps(dir).stateStore!({ repo: 'two/jobs', number: '42' }))!.load(prStateKey('two/jobs', '42')),
    ).toBeUndefined();
  });

  it('does not trust mismatching PR metadata or run a model on cancellation during selection', async () => {
    const run = fake({
      gh: () =>
        JSON.stringify({ number: 42, url: url('two/jobs'), baseRefOid: BASE, headRefOid: HEAD, baseRefName: 'main' }),
    });
    await expect(main([url('one/jobs')], run.deps)).rejects.toThrow(/different pull request/);
    const abort = new AbortController();
    expect(
      await main(['--repo', 'one/jobs'], {
        ...run.deps,
        signal: abort.signal,
        gh: async () => JSON.stringify(listing),
        dashboard: async () => {
          abort.abort();
          return 42;
        },
        tui: async () => {
          throw new Error('unexpected review');
        },
      }),
    ).toBe(0);
    expect(run.sessions).toHaveLength(0);
  });

  it('refuses mismatched saved targets, even under the right key, and never carries their triage', async () => {
    const states = new Map<string, ReviewState>();
    await launch('/one', ['two/jobs#42'], states);
    const foreign = states.get(prStateKey('two/jobs', '42'))!;
    foreign.lastPost = { mode: 'summary', url: url('two/jobs'), at: foreign.reviewedAt };
    const key = prStateKey('one/jobs', '42');
    states.set(key, foreign);
    expect((await launch('/one', ['42'], states)).report).toEqual((await launch(outside, [url('one/jobs')])).report);
    expect(states.get(key)?.lastPost).toBeUndefined();
    expect(states.get(prStateKey('two/jobs', '42'))).toBe(foreign);
  });

  it('cancels before loading state and handles an empty list, missing gh, and ambiguous or absent context without sessions', async () => {
    const run = fake({
      git: () => 'origin\tgit@github.com:one/jobs.git (fetch)\nupstream\thttps://github.com/two/jobs.git (fetch)',
      gh: () => JSON.stringify(listing),
    });
    const deps: Deps = {
      ...run.deps,
      tui: async () => {
        throw new Error('unexpected report');
      },
      dashboard: async () => undefined,
      stateStore: async () => {
        throw new Error('unexpected state lookup');
      },
    };
    expect(await main(['-R', 'one/jobs'], deps)).toBe(0);
    expect(
      await main(['-R', 'one/jobs'], {
        ...deps,
        gh: async () => '[]',
        dashboard: async (opts) => {
          expect(opts.prs).toEqual([]);
          return undefined;
        },
      }),
    ).toBe(0);
    await expect(
      main(['-R', 'one/jobs'], {
        ...deps,
        gh: async () => {
          throw new Error('spawn gh ENOENT');
        },
      }),
    ).rejects.toThrow(/gh ENOENT.*gh auth/);
    await expect(main(['-R', 'one/jobs', 'two/jobs#42'], deps)).rejects.toThrow(/conflicts/);
    await expect(main(['42'], deps)).rejects.toThrow(/multiple GitHub repositories.*--repo/);
    for (const args of [['42'], ['#42'], ['--pr', '42'], ['review', '#42']]) {
      await expect(
        main(args, {
          ...deps,
          git: async () => {
            throw new Error('not in git');
          },
        }),
      ).rejects.toThrow(/--repo/);
    }
    expect(run.ghCalls).toHaveLength(1);
    expect(run.sessions).toHaveLength(0);
  });
});

describe.skipIf(process.platform === 'win32')('realDeps', () => {
  it('uses the branch, not a colliding tag, for automatic review and saved followups', async () => {
    dir = await mkdtemp(join(tmpdir(), 'sl-tags-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    const commit = () => {
      git('add', '.');
      git(
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.com',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-qm',
        'change',
      );
    };
    await writeFile(join(dir, 'a.ts'), 'old\n');
    commit();
    const base = git('rev-parse', 'HEAD');
    git('checkout', '-qb', 'feature');
    await writeFile(join(dir, 'a.ts'), 'new\n');
    commit();
    git('tag', 'main');
    git('tag', 'origin/main');
    const real = realDeps(dir);
    const run = fake({ cwd: dir });
    const deps = { ...run.deps, git: real.git, currentBranch: real.currentBranch!, stateStore: real.stateStore! };
    await main(['--plain'], deps);
    await main(['status', '--json'], deps);
    expect(JSON.parse(run.out.at(-1)!)).toMatchObject({
      exists: true,
      stale: false,
      target: { baseRef: 'main', base },
    });
    await main(['--plain'], deps);
    expect(run.sessions).toHaveLength(3);
  });

  it('gets the whole change with a/ b/ paths, whatever the git config says about diffs', async () => {
    dir = await mkdtemp(join(tmpdir(), 'secondlook-'));
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
    git('init', '-q');
    await mkdir(join(dir, 'sub'));
    await writeFile(join(dir, 'root.txt'), 'one\n');
    await writeFile(join(dir, 'sub', 'inner.txt'), 'one\n');
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base');
    // Each of these changes what `git diff` prints: only the current directory, no prefixes, c/ and w/ prefixes.
    for (const key of ['diff.relative', 'diff.noprefix', 'diff.mnemonicPrefix']) git('config', key, 'true');
    await writeFile(join(dir, 'root.txt'), 'two\n');
    await writeFile(join(dir, 'sub', 'inner.txt'), 'two\n');

    const prompts: string[] = [];
    const out: string[] = [];
    await main(['--base', 'HEAD', '--json'], {
      ...realDeps(join(dir, 'sub')),
      session: async ({ prompt }) => {
        prompts.push(prompt);
        return { text: '{"findings":[]}' };
      },
      write: (text) => out.push(text),
    });
    expect(prompts[0]).toContain('diff --git a/root.txt b/root.txt');
    expect(prompts[0]).toContain('diff --git a/sub/inner.txt b/sub/inner.txt');
    const result = JSON.parse(out[0] ?? '') as { head: string; files: { path: string }[] };
    expect(result.files.map((file) => file.path).sort()).toEqual(['root.txt', 'sub/inner.txt']);
    expect(result.head).toMatch(/^[0-9a-f]{40}-dirty$/);
  });

  it('sees a change that a textconv filter in the git config would hide', async () => {
    dir = await mkdtemp(join(tmpdir(), 'secondlook-'));
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
    git('init', '-q');
    await writeFile(join(dir, '.gitattributes'), '*.dat diff=same\n');
    await writeFile(join(dir, 'data.dat'), 'one\n');
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base');
    // Every version of the file reads the same through this filter, so a plain `git diff` shows nothing.
    git('config', 'diff.same.textconv', 'echo same #');
    await writeFile(join(dir, 'data.dat'), 'two\n');
    expect(git('diff', 'HEAD')).toBe('');

    const prompts: string[] = [];
    await main(['--base', 'HEAD', '--json', '--types', 'logic'], {
      ...realDeps(dir),
      session: async ({ prompt }) => {
        prompts.push(prompt);
        return { text: '{"findings":[]}' };
      },
      write: () => {},
    });
    expect(prompts[0]).toContain('+two');
  });

  it('handles missing rule files under paths containing brackets such as Next.js dynamic routes', async () => {
    dir = await mkdtemp(join(tmpdir(), 'secondlook-'));
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
    git('init', '-q');
    await mkdir(join(dir, 'app', '(private)', '[environmentId]'), { recursive: true });
    await writeFile(join(dir, 'app', '(private)', '[environmentId]', 'page.ts'), 'export const x = 1;\n');
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base');
    await writeFile(join(dir, 'app', '(private)', '[environmentId]', 'page.ts'), 'export const x = 2;\n');

    const out: string[] = [];
    expect(
      await main(['--base', 'HEAD', '--json', '--types', 'logic'], {
        ...realDeps(dir),
        session: async () => ({ text: '{"findings":[]}' }),
        write: (text) => out.push(text),
      }),
    ).toBe(0);
    expect(JSON.parse(out[0] ?? '')).toMatchObject({ score: 5 });
  });

  it('starts pi with read-only tools and nothing loaded, and reads a reply split in the middle of a character', async () => {
    dir = await mkdtemp(join(tmpdir(), 'secondlook-'));
    // A stand-in for pi: it answers with its own arguments and the prompt, in two writes that split the é.
    const stub = `#!/usr/bin/env node
let prompt = '';
process.stdin.on('data', (chunk) => (prompt += chunk));
process.stdin.on('end', () => {
  const text = 'h\\u00e9llo|' + JSON.stringify(process.argv.slice(2)) + '|' + prompt;
  const message = { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' };
  const line = Buffer.from(JSON.stringify({ type: 'message_end', message }) + '\\n');
  const at = line.indexOf(0xc3) + 1;
  process.stdout.write(line.subarray(0, at));
  setTimeout(() => process.stdout.write(line.subarray(at)), 60);
});
`;
    await writeFile(join(dir, 'pi'), stub);
    await chmod(join(dir, 'pi'), 0o755);
    const path = process.env['PATH'];
    process.env['PATH'] = `${dir}:${path}`;
    try {
      const reply = await realDeps(dir).session({
        prompt: 'the prompt',
        tools: ['read', 'grep'],
        cwd: dir,
        model: 'some/model',
        thinking: undefined,
      });
      const [greeting, args, prompt] = reply.text.split('|');
      expect(greeting).toBe('h\u00e9llo');
      expect(prompt).toBe('the prompt');
      expect(JSON.parse(args ?? '')).toEqual([
        '-p',
        '--mode',
        'json',
        '--no-session',
        '--no-extensions',
        '--no-skills',
        '--no-prompt-templates',
        '--no-context-files',
        // Empty on purpose: without them pi appends the user's and the project's SYSTEM.md and APPEND_SYSTEM.md.
        '--system-prompt',
        '',
        '--append-system-prompt',
        '',
        '--no-mcp',
        '--no-approve',
        '--tools',
        'read,grep',
        '--model',
        'some/model',
      ]);
    } finally {
      process.env['PATH'] = path;
    }
  });

  it('kills an in-flight pi session immediately when its AbortSignal aborts', async () => {
    dir = await mkdtemp(join(tmpdir(), 'secondlook-abort-'));
    const stub = `#!/usr/bin/env node
setTimeout(() => {}, 30000);
`;
    await writeFile(join(dir, 'pi'), stub);
    await chmod(join(dir, 'pi'), 0o755);
    const path = process.env['PATH'];
    process.env['PATH'] = `${dir}:${path}`;
    try {
      const controller = new AbortController();
      const pending = realDeps(dir).session({
        prompt: 'hang',
        tools: ['read'],
        cwd: dir,
        model: undefined,
        thinking: undefined,
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(), 40);
      await expect(pending).rejects.toThrow('review cancelled');
    } finally {
      process.env['PATH'] = path;
    }
  });

  it('persists review state automatically under .git/secondlook without dirtying git status', async () => {
    dir = await mkdtemp(join(tmpdir(), 'secondlook-'));
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
    git('init', '-q');
    await writeFile(join(dir, 'app.ts'), 'export const a = 1;\n');
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base');
    await writeFile(join(dir, 'app.ts'), 'export const a = 2;\n');

    const out: string[] = [];
    const { tui: _dropTui, ...baseDeps } = realDeps(dir);
    expect(
      await main(['--base', 'HEAD', '--plain', '--types', 'logic'], {
        ...baseDeps,
        session: async () => ({ text: '{"findings":[]}' }),
        write: (text) => out.push(text),
      }),
    ).toBe(0);

    // State lives inside .git/secondlook and never appears as untracked in git status.
    expect(git('status', '--porcelain').trim()).toBe('M app.ts');

    const statusOut: string[] = [];
    expect(
      await main(['status', '--base', 'HEAD', '--json'], {
        ...baseDeps,
        write: (text) => statusOut.push(text),
      }),
    ).toBe(0);
    expect(JSON.parse(statusOut[0] ?? '{}')).toMatchObject({
      exists: true,
      score: 5,
      stale: false,
    });
  });

  it('forwards --backend and SECONDLOOK_BACKEND to review sessions and rejects invalid values', async () => {
    const first = fake();
    expect(await main(['--backend', 'anthropic'], first.deps)).toBe(0);
    expect(first.sessions[0]?.backend).toBe('anthropic');

    const prev = process.env['SECONDLOOK_BACKEND'];
    process.env['SECONDLOOK_BACKEND'] = 'openai';
    try {
      const fromEnv = fake();
      expect(await main([], fromEnv.deps)).toBe(0);
      expect(fromEnv.sessions[0]?.backend).toBe('openai');
    } finally {
      if (prev === undefined) delete process.env['SECONDLOOK_BACKEND'];
      else process.env['SECONDLOOK_BACKEND'] = prev;
    }

    await expect(main(['--backend', 'bogus'], fake().deps)).rejects.toThrow('--backend takes auto or one of');
  });

  it('posts inline and clean reviews from a raw --state Result file with zero model calls', async () => {
    dir = await mkdtemp(join(tmpdir(), 'secondlook-post-state-'));
    const stateFile = join(dir, 'pr-7.json');
    const reviewRun = fake({ cwd: dir, reply: blocker });
    expect(await main(['--state', stateFile, '--comment'], reviewRun.deps)).toBe(0);

    const postedPayloads: string[] = [];
    const postRun = fake({
      cwd: dir,
      gh: (args, stdin) => {
        if (args[0] === 'api' && args[1] === 'graphql') {
          return JSON.stringify({
            data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] } } } },
          });
        }
        if (args[0] === 'pr') return JSON.stringify({ headRefOid: HEAD, baseRefOid: BASE });
        if (args.includes('repos/someone/repo/pulls/7/reviews') && stdin) {
          postedPayloads.push(stdin);
          return JSON.stringify({ html_url: 'https://github.com/someone/repo/pull/7#pullrequestreview-1' });
        }
        throw new Error(`unexpected gh ${args.join(' ')}`);
      },
    });
    expect(
      await main(['post', 'inline', '--state', stateFile, '--base', BASE, '--pr', 'someone/repo#7'], postRun.deps),
    ).toBe(0);
    expect(postRun.sessions).toHaveLength(0);
    expect(postedPayloads).toHaveLength(1);
    const payload = JSON.parse(postedPayloads[0] ?? '{}') as {
      commit_id: string;
      comments?: { path: string; line: number; body: string }[];
    };
    expect(payload.commit_id).toBe(HEAD);
    expect(payload.comments?.[0]).toMatchObject({ path: 'src/jobs.ts', line: 11 });
    expect(postRun.out[0]).toContain('posted 1 inline comment');

    const git = postRun.deps.git;
    const conflicting = {
      ...postRun.deps,
      git: async (args: readonly string[]) =>
        args[0] === 'rev-parse' && args[2] === 'stale^{commit}' ? 'd'.repeat(40) : git(args),
    };
    await expect(
      main(['post', 'inline', '--state', stateFile, '--base', 'stale', '--pr', 'someone/repo#7'], conflicting),
    ).rejects.toThrow(/base changed/i);
    expect(postedPayloads).toHaveLength(1);

    // Clean 5/5 state file still posts a review summary without throwing.
    const cleanFile = join(dir, 'pr-8.json');
    expect(await main(['--state', cleanFile, '--comment'], fake({ cwd: dir }).deps)).toBe(0);
    const cleanPayloads: string[] = [];
    const cleanPost = fake({
      cwd: dir,
      gh: (args, stdin) => {
        if (args[0] === 'pr') return JSON.stringify({ headRefOid: HEAD, baseRefOid: BASE });
        if (args.includes('repos/someone/repo/pulls/8/reviews') && stdin) {
          cleanPayloads.push(stdin);
          return JSON.stringify({ html_url: 'https://github.com/someone/repo/pull/8#pullrequestreview-2' });
        }
        throw new Error(`unexpected gh ${args.join(' ')}`);
      },
    });
    expect(
      await main(['post', 'inline', '--state', cleanFile, '--base', BASE, '--pr', 'someone/repo#8'], cleanPost.deps),
    ).toBe(0);
    expect(JSON.parse(cleanPayloads[0] ?? '{}')).not.toHaveProperty('comments');

    for (const [headRefOid, baseRefOid] of [
      [BASE, BASE],
      [HEAD, 'c'.repeat(40)],
    ]) {
      const stale = fake({
        cwd: dir,
        git: (args) => (args[0] === 'merge-base' ? args[1]! : ''),
        gh: (args) => (args[0] === 'pr' ? JSON.stringify({ headRefOid, baseRefOid }) : '[]'),
      });
      await expect(
        main(['post', 'summary', '--state', stateFile, '--pr', 'someone/repo#7'], stale.deps),
      ).rejects.toThrow(/changed/);
      expect(stale.ghCalls.some((args) => args.includes('-X'))).toBe(false);
    }

    // Refuses when checked-out commit differs from the state file.
    const mismatch = fake({ cwd: dir, status: ' M src/jobs.ts\n' });
    await expect(
      main(['post', 'inline', '--state', stateFile, '--base', BASE, '--pr', 'someone/repo#7'], mismatch.deps),
    ).rejects.toThrow('dirty working tree');
  });

  it('forwards deps.signal to model sessions and throws "review cancelled" when aborted', async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    const f = fake();
    const deps: Deps = {
      ...f.deps,
      signal: controller.signal,
      session: async (session) => {
        seenSignal = session.signal;
        controller.abort();
        throw new Error('review cancelled');
      },
    };
    await expect(main([], deps)).rejects.toThrow(/^review cancelled$/);
    expect(seenSignal).toBe(controller.signal);

    // Already-aborted signal stops before invoking any model session.
    const preAborted = new AbortController();
    preAborted.abort();
    const skipped = fake();
    await expect(main([], { ...skipped.deps, signal: preAborted.signal })).rejects.toThrow(/^review cancelled$/);
    expect(skipped.sessions).toHaveLength(0);
  });
});
