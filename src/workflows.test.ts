import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Run the installed entry point with a real terminal. Wait for each frame, never sleep between keystrokes.
const terminal = `
import json, os, pty, select, struct, sys, fcntl, termios
pid, fd = pty.fork()
if not pid:
    fcntl.ioctl(1, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 160, 0, 0))
    os.execvp('sl', ['sl', *sys.argv[2:]])
output = b''
try:
    for expected, key in json.loads(sys.argv[1]):
        start = len(output)
        while expected.encode() not in output[start:]:
            if not select.select([fd], [], [], 6)[0]: raise RuntimeError('waiting for '+expected)
            data = os.read(fd, 65536)
            if not data: raise RuntimeError('exited before '+expected)
            output += data
        os.write(fd, key.encode())
    while select.select([fd], [], [], 6)[0]:
        try: data = os.read(fd, 65536)
        except OSError: break
        if not data: break
        output += data
    else: raise RuntimeError('did not exit')
    code = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
    sys.exit(128 - code if code < 0 else code)
finally:
    os.close(fd)
    if not isinstance(sys.exc_info()[1], SystemExit): sys.stderr.buffer.write(output[-2000:])
    sys.stdout.buffer.write(output)
`;

const gh = `
const [cmd, op, ...args] = process.argv.slice(2);
const repo = args.includes('-R') ? args[args.indexOf('-R')+1] : 'garen/one';
const meta = JSON.parse(fs.readFileSync(home+'/'+repo+'.json'));
if(cmd==='repo' && op==='clone') {
  require('node:child_process').execFileSync('git',['clone','-q','--no-checkout',home+'/'+args[0],args[1]]);
} else if(op==='user') console.log('fixture-reviewer');
else if (op==='view') {
  if (process.env.NO_PR) { console.error('no pull requests found for branch work'); process.exit(1); }
  if (fs.existsSync(home+'/moved')) meta.headRefOid = 'f'.repeat(40);
  console.log(JSON.stringify(meta));
} else if (op==='list') console.log(JSON.stringify([{number:42,title:'Remote queue',isDraft:false,author:{login:'garen'},updatedAt:'2026-01-01'}]));
else if (op==='graphql') {
  if (process.env.MOVE) fs.writeFileSync(home+'/moved','');
  console.log(JSON.stringify({data:{repository:{pullRequest:{reviewThreads:{nodes:[],pageInfo:{hasNextPage:false}}}}}}));
} else if(op==='-X') {
  fs.appendFileSync(home+'/posts', JSON.stringify({api:args[1],actor:'fixture-reviewer',payload:JSON.parse(fs.readFileSync(0))})+'\\n');
  console.log('{}');
} else throw Error(process.argv.join(' '));
`;
const model = `
const prompt = fs.readFileSync(0,'utf8');
const invocation = {cwd:process.cwd(), prompt, argv:process.argv.slice(2), searchPath:process.env.PATH};
fs.appendFileSync(home+'/prompts', JSON.stringify(invocation)+'\\n');
const findings = ['a','b'].filter(f=>prompt.includes('+++ b/'+f+'.js')).map(f=>({path:f+'.js',line:1,priority:'P2',title:'Finding '+f,why:'Unexpected value '+f}));
if(prompt.includes('SYNTHETIC NOTE')) {
  findings.splice(0,findings.length,...['a','b'].map(f=>({path:f+'.js',line:1,type:'logic',priority:'P0',title:'Synthetic '+f,why:'Fixture only'})));
}
// Every earlier finding is still there.
const verdicts = [...prompt.matchAll(/^(\\d+)\\. \\[P\\d\\]/gm)].map(([,n])=>({n:Number(n),keep:true,why:'Unchanged.'}));
const ratings = [...prompt.matchAll(/^(\\d+)\\. \\S+:\\d+ /gm)].map(([,n])=>({n:Number(n),block:prompt.includes('Synthetic')?99:0,mention:99,why:'Checked.'}));
const text = JSON.stringify(prompt.startsWith('An earlier review') ? {verdicts} : {findings:prompt.startsWith('Several reviewers') ? ratings : findings});
console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text}]}}));
`;

describe.skipIf(process.platform === 'win32')('installed sl workflows', () => {
  let home: string;
  let dirty: string;
  let local: string;
  const url = 'https://github.com/garen/one/pull/42';
  const file = (name: string) => join(home, name);
  const read = (name: string) => readFileSync(file(name), 'utf8');
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      env: { PATH: home, HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      encoding: 'utf8',
    }).trim();
  const run = (cwd: string, args: string[], keys?: string[][], extra: Record<string, string> = {}) => {
    const env = {
      HOME: home,
      XDG_CONFIG_HOME: home,
      XDG_STATE_HOME: file('state'),
      PATH: home,
      TERM: 'xterm',
      NO_COLOR: '1',
      SECONDLOOK_BACKEND: 'pi',
      SECONDLOOK_MODEL: 'test/reviewer',
      ...extra,
    };
    return execFileSync(keys ? 'python3' : 'sl', keys ? ['-c', terminal, JSON.stringify(keys), ...args] : args, {
      cwd,
      env,
      stdio: 'pipe',
      timeout: 15000,
      encoding: 'utf8',
      maxBuffer: 8 << 20,
    });
  };
  function makeRepo(name: string) {
    const cwd = file('garen/' + name);
    mkdirSync(cwd, { recursive: true });
    const g = (...args: string[]) => git(cwd, ...args);
    g('init', '-q', '-b', 'main');
    g('config', 'user.email', 'test@example.com');
    g('config', 'user.name', 'fixture');
    for (const f of ['a', 'b', 'c', 'd']) writeFileSync(join(cwd, f + '.js'), 'old\n');
    g('add', '.');
    g('commit', '-qm', 'main');
    g('checkout', '-qb', 'release');
    writeFileSync(join(cwd, 'AGENTS.md'), 'BASE GUIDE ' + name + '\n');
    writeFileSync(join(cwd, 'release.txt'), 'release only\n');
    g('add', '.');
    g('commit', '-qm', 'release');
    const baseRefOid = g('rev-parse', 'HEAD');
    g('checkout', '-qb', 'work');
    for (const f of ['a', 'b']) writeFileSync(join(cwd, f + '.js'), name + ' pushed ' + f + '\n');
    writeFileSync(join(cwd, 'AGENTS.md'), 'CHANGED GUIDE\n');
    g('commit', '-qam', 'pushed');
    const headRefOid = g('rev-parse', 'HEAD');
    g('update-ref', 'refs/pull/42/head', headRefOid);
    writeFileSync(
      cwd + '.json',
      JSON.stringify({
        number: 42,
        state: 'OPEN',
        title: 'Remote queue',
        headRefOid,
        baseRefOid,
        baseRefName: 'release',
        url: url.replace('/one/', '/' + name + '/'),
      }),
    );
    g('remote', 'add', 'origin', 'git@github.com:garen/' + name + '.git');
    g('update-ref', 'refs/remotes/origin/main', g('rev-parse', 'main'));
    g('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    writeFileSync(join(cwd, 'c.js'), name + ' unpushed\n');
    g('commit', '-qam', 'local only');
    writeFileSync(join(cwd, 'd.js'), name + ' staged\n');
    g('add', 'd.js');
    writeFileSync(join(cwd, 'b.js'), name + ' unstaged\n');
    writeFileSync(join(cwd, 'new.txt'), 'untracked\n');
    return cwd;
  }
  let build: string;
  beforeAll(() => {
    build = mkdtempSync(join(tmpdir(), 'sl-build-'));
    execFileSync(resolve('node_modules/.bin/tsgo'), ['-p', 'tsconfig.build.json', '--outDir', join(build, 'dist')]);
    symlinkSync(resolve('node_modules'), join(build, 'node_modules'), 'dir');
    writeFileSync(join(build, 'package.json'), '{"type":"module"}');
    chmodSync(join(build, 'dist/bin.js'), 0o755);
  });
  afterAll(() => {
    if (build) rmSync(build, { recursive: true, force: true });
  });
  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'sl-entry-')));
    // Never fall through to a system gh or model CLI when a fixture is absent.
    for (const tool of ['git', 'python3']) {
      symlinkSync(execFileSync('which', [tool], { encoding: 'utf8' }).trim(), file(tool));
    }
    symlinkSync(process.execPath, file('node'));
    symlinkSync(join(build, 'dist/bin.js'), file('sl'));
    for (const [name, source] of Object.entries({ gh, pi: model })) {
      writeFileSync(file(name), `#!/usr/bin/env node\nconst fs=require('node:fs'), home=process.env.HOME;\n${source}`, {
        mode: 0o755,
      });
    }
    writeFileSync(file('posts'), '');
    local = makeRepo('one');
    dirty = makeRepo('two');
  });
  afterEach(() => {
    if (home) rmSync(home, { recursive: true, force: true });
  });

  it('does not inherit a calling hook’s index in fixture Git commands', () => {
    vi.stubEnv('GIT_INDEX_FILE', file('caller-index'));
    try {
      expect(git(local, 'ls-files')).toContain('a.js');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reports a signal-killed CLI after seeing the expected frame', () => {
    const bin = file('signal-bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'sl'), '#!/bin/sh\necho ready\nread -r input\nkill -TERM $$\n', { mode: 0o755 });
    const child = spawnSync('python3', ['-c', terminal, JSON.stringify([['ready', 'q\n']])], {
      env: { PATH: bin + ':/usr/bin:/bin' },
      timeout: 10000,
      encoding: 'utf8',
    });
    expect(child.stdout).toContain('ready');
    expect(child.status).toBe(143);
  });

  it('reviews only pushed hunks from outside Git and a dirty unrelated repo, isolating two #42s', () => {
    const before = git(dirty, 'diff', 'HEAD');
    const first = run(home, [url], [['review complete', 'q']]);
    expect(first).toContain('Finding a');
    expect(first).toContain('Pushed PR garen/one#42 vs release');
    const other = JSON.parse(run(dirty, ['garen/two#42', '--json']));
    expect(other.scope.pr).toBe('garen/two#42');
    const saved = JSON.parse(run(dirty, [url, '--json']));
    expect(saved.scope.pr).toBe('garen/one#42');
    expect(saved.coverage.cached).toBe(3);
    expect(saved.head).not.toBe(other.head);
    for (const name of ['one', 'two']) {
      const state = JSON.parse(run(home, ['show', 'garen/' + name + '#42', '--json']));
      expect(state.head).toBe(git(file('garen/' + name), 'rev-parse', 'refs/pull/42/head'));
      expect(state.sources).toEqual(['AGENTS.md']);
    }
    expect(read('prompts')).toContain('one pushed a');
    expect(read('prompts')).toContain('two pushed b');
    for (const line of read('prompts').trim().split('\n')) {
      const { prompt } = JSON.parse(line);
      expect(prompt).toMatch(/From AGENTS\.md:\nBASE GUIDE (one|two)/);
      expect(prompt).not.toMatch(/unpushed|unstaged|staged|release\.txt|From AGENTS\.md:\nCHANGED GUIDE/);
    }
    expect(git(dirty, 'diff', 'HEAD')).toBe(before);
    expect(read('posts')).toBe('');
  }, 20000);

  it('uses Space and i in the real TUI, cancels, confirms one selection, and rejects a push during thread lookup', () => {
    const choose = [
      ['review complete', ' '],
      ['1 selected', 'i'],
    ];
    expect(run(dirty, [url], [...choose, ['Confirm GitHub PR Post', 'n'], ['cancelled posting', 'q']])).toContain(
      'Post 1 checked finding',
    );
    expect(read('posts')).toBe('');
    const sent = run(home, [url], [...choose, ['Confirm GitHub PR Post', 'y'], ['posted 1 inline', 'q']]);
    expect(sent).toContain('as @fixture-reviewer');
    const { api, payload, actor } = JSON.parse(read('posts'));
    expect(actor).toBe('fixture-reviewer');
    expect(api).toBe('repos/garen/one/pulls/42/reviews');
    expect(payload.commit_id).toBe(git(local, 'rev-parse', 'refs/pull/42/head'));
    expect(payload.comments).toMatchObject([{ path: 'b.js', line: 1, side: 'RIGHT' }]);
    expect(JSON.stringify(payload)).not.toContain('Finding a');
    run(home, [url], [...choose, ['Confirm GitHub PR Post', 'y'], ['PR head changed', 'q']], { MOVE: 'yes' });
    expect(read('posts').trim().split('\n')).toHaveLength(1);
    rmSync(file('moved'));
    const rows = JSON.parse(run(home, ['findings', url, '--json']));
    run(home, ['post', 'inline', url, '--select', rows[0].id]);
    const headless = JSON.parse(read('posts').trim().split('\n')[1]!);
    expect(headless.payload.comments).toMatchObject([{ path: 'a.js', line: 1 }]);
    expect(JSON.stringify(headless.payload)).not.toContain('Finding b');
  }, 30000);

  it('requires a stable ID to post when another CLI invocation renumbers the displayed findings', () => {
    run(home, [url, '--json']);
    const rows = JSON.parse(run(home, ['findings', url, '--json']));
    expect(rows).toMatchObject([
      { index: 1, path: 'a.js' },
      { index: 2, path: 'b.js' },
    ]);
    run(home, ['dismiss', rows[0].id, '--pr', url]);
    for (const selector of [rows[0].id, '1']) {
      expect(() => run(home, ['post', 'inline', url, '--select', selector])).toThrow(
        expect.objectContaining({ status: 2, stderr: expect.stringContaining('ID') }),
      );
    }
    expect(read('posts')).toBe('');
    run(home, ['post', 'inline', url, '--select', rows[1].id]);
    expect(JSON.parse(read('posts')).payload.comments).toMatchObject([{ path: 'b.js', line: 1 }]);
  }, 20000);

  it('bare sl reviews local work on the nondefault PR base, including new work after a saved review', () => {
    const out = run(local, [], [['review complete', 'q']]);
    expect(out).toContain('Local work (garen/one#42) vs release');
    expect(out).toContain('Finding b');
    expect(out).toContain('not reviewed: 1 new path');
    const status = JSON.parse(run(local, ['status', '--json']));
    expect(status).toMatchObject({
      stale: false,
      target: { kind: 'branch', base: git(local, 'rev-parse', 'release') },
    });
    const prompts = read('prompts')
      .split('\n')
      .filter(Boolean)
      .map((s) => JSON.parse(s))
      .filter((s) => s.cwd === local);
    // Three reviewers, then two readings of what they reported.
    expect(prompts.length).toBe(5);
    for (const { prompt } of prompts) {
      for (const marker of [
        'one pushed a',
        'one unpushed',
        'one staged',
        'one unstaged',
        'BASE GUIDE one',
        'Remote queue',
      ])
        expect(prompt).toContain(marker);
      expect(prompt).not.toMatch(/release\.txt|new\.txt/);
    }
    writeFileSync(join(local, 'b.js'), 'another tracked edit\n');
    run(local, [], [['review complete', 'q']]);
    expect(read('prompts')).toContain('another tracked edit');
  }, 20000);

  it('isolates project and path notes from scored reviews, including saved, replayed and raw results', () => {
    mkdirSync(file('secondlook'), { recursive: true });
    const path = file('secondlook/config.json');
    const configure = (project: string, pattern: string, enabled = true) =>
      writeFileSync(
        path,
        JSON.stringify({
          backend: 'pi',
          preferences: [{ id: 'example', project, paths: [pattern], enabled, instruction: 'SYNTHETIC NOTE' }],
        }),
      );
    const raw = file('explicit.json');
    const readReview = (...args: string[]) => JSON.parse(run(home, [url, '--json', ...args]));
    configure('garen/one', 'a.js');
    const off = readReview('--no-preferences');
    const on = readReview();
    expect(on.score).toBe(off.score);
    expect(on.findings).toEqual([
      ...off.findings,
      expect.objectContaining({ type: 'style', priority: 'P2', title: 'Synthetic a', preference: 'example' }),
    ]);
    expect(on.preferences).toMatchObject([{ id: 'example', paths: ['a.js'] }]);
    expect(on.coverage.cached).toBe(off.files.length);
    expect(JSON.stringify(on)).not.toContain('SYNTHETIC NOTE');
    expect(run(home, ['show', url])).toContain('example: a.js');
    expect(readReview().usage.runs).toBe(0);
    expect(readReview('--state', raw).findings).toEqual(on.findings);
    expect(readReview('--state', raw, '--no-preferences').findings).toEqual(off.findings);
    expect(JSON.parse(run(home, ['again', url, '--json'])).findings).toEqual(off.findings);
    expect(readReview().findings).toEqual(on.findings);
    configure('garen/one', 'a.js', false);
    expect(JSON.parse(run(home, ['status', url, '--json'])).stale).toBe(true);
    expect(readReview().findings).toEqual(off.findings);
    configure('garen/elsewhere', 'a.js');
    expect(readReview().findings).toEqual(off.findings);
    configure('garen/one', 'other/**');
    expect(readReview().findings).toEqual(off.findings);
    configure(local, 'a.js');
    const here = JSON.parse(run(local, ['--json']));
    expect(here.findings).toContainEqual(expect.objectContaining({ title: 'Synthetic a' }));
    expect(readReview().findings).toEqual(off.findings);
    const notes = read('prompts')
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s))
      .filter((s) => s.prompt.includes('SYNTHETIC NOTE'));
    expect(notes.length).toBeGreaterThan(0);
    for (const { prompt, argv } of notes) {
      expect(argv).toContain('--no-tools');
      expect(argv).not.toContain('--tools');
      expect(prompt).toContain('+++ b/a.js');
      expect(prompt).not.toContain('+++ b/b.js');
      expect(prompt).toContain('BASE GUIDE one');
      expect(prompt).toContain('no tools');
    }
    rmSync(path);
  }, 30000);

  it('does not send scoped preferences to explicit or auto-selected Codex', () => {
    mkdirSync(file('secondlook'), { recursive: true });
    const config = file('secondlook/config.json');
    writeFileSync(
      config,
      JSON.stringify({
        backend: 'auto',
        preferences: [{ project: 'garen/one', paths: ['a.js'], id: 'scoped', instruction: 'PRIVATE PREFERENCE' }],
      }),
    );
    const bin = file('codex-only');
    mkdirSync(bin);
    for (const name of ['git', 'node', 'sl']) symlinkSync(file(name), join(bin, name));
    writeFileSync(
      join(bin, 'codex'),
      `#!/usr/bin/env node
const fs=require('node:fs');
fs.appendFileSync(process.env.HOME+'/codex.log',fs.readFileSync(0,'utf8'));
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'{"findings":[]}'}}));`,
      { mode: 0o755 },
    );
    try {
      for (const backend of ['auto', 'codex']) {
        const out = JSON.parse(
          run(local, ['--base', 'main', '--quick', '--fresh', '--json'], undefined, {
            PATH: bin,
            SECONDLOOK_BACKEND: backend,
          }),
        );
        expect(read('codex.log')).not.toContain('PRIVATE PREFERENCE');
        expect(out.sessions).toEqual([expect.objectContaining({ backend: 'codex', lens: 'general' })]);
        expect(out.preferences).toMatchObject([{ id: 'scoped', error: expect.stringContaining('Codex') }]);
      }
    } finally {
      rmSync(config);
    }
  }, 20000);

  it.each([false, true])(
    'checks earlier findings and edits after a push, and nothing after a force-push or a base advance (raw=%s)',
    (raw) => {
      const name = raw ? 'raw-history' : 'saved-history';
      const cwd = makeRepo(name);
      const g = (...args: string[]) => git(cwd, ...args);
      const target = 'garen/' + name + '#42';
      const publish = (head: string, base = g('rev-parse', 'release')) => {
        g('update-ref', 'refs/pull/42/head', head);
        writeFileSync(
          cwd + '.json',
          JSON.stringify({ ...JSON.parse(read('garen/' + name + '.json')), headRefOid: head, baseRefOid: base }),
        );
      };
      const review = (...flags: string[]) =>
        JSON.parse(run(home, [target, '--json', ...(raw ? ['--state', file('history.json')] : []), ...flags]));
      writeFileSync(join(cwd, 'dep.ts'), 'export const value = 1;\n');
      writeFileSync(join(cwd, 'caller.ts'), "export {value} from './dep.js';\n");
      writeFileSync(join(cwd, 'unrelated.ts'), 'export const x = 4;\n');
      g('add', 'dep.ts', 'caller.ts', 'unrelated.ts');
      g('commit', '-qam', 'initial change');
      publish(g('rev-parse', 'HEAD'));
      expect(review().coverage.cached).toBe(0);
      writeFileSync(join(cwd, 'dep.ts'), 'export const value = 2;\n');
      g('commit', '-qam', 'update dependency');
      const next = g('rev-parse', 'HEAD');
      publish(next);
      const start = read('prompts').length;
      const updated = review();
      const prompts = read('prompts').slice(start);
      expect(updated.head).toBe(next);
      expect(prompts).toContain('+++ b/dep.ts');
      expect(prompts).toContain('An earlier review');
      expect(prompts).toContain('Finding a');
      expect(prompts).not.toContain('+++ b/unrelated.ts');
      expect(updated.coverage).toMatchObject({ reviewed: 1, cached: 7, failed: [] });
      expect(review().usage.runs).toBe(0);
      expect(review('--fresh').coverage.cached).toBe(0);
      const rewritten = g('commit-tree', 'HEAD^{tree}', '-p', 'release', '-m', 'force push');
      publish(rewritten);
      expect(review()).toMatchObject({ head: rewritten, usage: { runs: 0 }, coverage: { cached: 8 } });
      const tip = g('commit-tree', 'release^{tree}', '-p', 'release', '-m', 'advance base');
      publish(rewritten, tip);
      expect(review()).toMatchObject({ scope: { baseTip: tip }, usage: { runs: 0 }, coverage: { cached: 8 } });
    },
    40000,
  );

  it('retains explicit browsing and a Git-only path with neither gh nor origin/HEAD', () => {
    run(local, ['browse'], [['Remote queue', 'q']]);
    const noPr = run(local, [], [['review complete', 'q']], { NO_PR: '1' });
    expect(noPr).toContain('Local work vs origin/HEAD');
    expect(noPr).toContain('no matching open PR');
    expect(noPr).toContain('Finding a');
    expect(JSON.parse(read('prompts').split('\n')[0]!).searchPath).toBe(home);
    rmSync(file('gh'));
    const offline = JSON.parse(run(local, ['--json']));
    expect(offline.scope.baseRef).toBe('origin/HEAD');
    expect(offline.scope.fallback).toContain('GitHub unavailable');
    expect(offline.files.map((f: { path: string }) => f.path)).toContain('release.txt');
    git(dirty, 'remote', 'remove', 'origin');
    const report = run(dirty, [], [['review complete', 'q']]);
    expect(report).toContain('Local work vs main');
    expect(report).toContain('Finding a');
    const plain = JSON.parse(run(dirty, ['--json']));
    expect(plain.scope).toMatchObject({ kind: 'local', baseRef: 'main', untracked: 1 });
    expect(plain.files.map((f: { path: string }) => f.path)).toEqual(
      expect.arrayContaining(['a.js', 'b.js', 'c.js', 'd.js', 'release.txt']),
    );
  }, 20000);
});
