import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ExtensionAPI, Theme } from '@earendil-works/pi-coding-agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as cli from './cli.js';
import type { Deps } from './cli.js';
import { nodeTestArgs } from './high-five.js';
import { findingFingerprint } from './format.js';
import { argvOf, completeReviewArgs, register, tokenize, toolArgv, whimsicalStage } from './pi.js';
import type { Result } from './types.js';
import type { ReviewState } from './state.js';

type CommandHandler = (args: string, ctx: unknown) => Promise<void>;
type CommandDef = {
  description?: string;
  getArgumentCompletions?: (prefix: string) => { value: string; label: string; description?: string }[] | null;
  handler: CommandHandler;
};
type WidgetComponent = { render(width: number): string[]; invalidate(): void; dispose?(): void };
type WidgetFactory = (tui: { requestRender: () => void }, theme: Theme) => WidgetComponent;
type MessageRenderer = (
  message: { role: 'custom'; customType: string; content: string; display: boolean; details?: unknown },
  options: {
    expanded: boolean;
    outputPad: number;
    keyHint: (k: string, d: string) => string;
    keyText: (k: string) => string;
  },
  theme: Theme,
) => WidgetComponent | undefined;
type ToolDef = {
  name: string;
  description?: string;
  exposure?: string;
  promptGuidelines?: string[];
  parameters: unknown;
  execute: (
    toolCallId: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: ((partial: { content: { type: string; text: string }[]; details: unknown }) => void) | undefined,
    ctx: unknown,
  ) => Promise<{ content: { type: string; text: string }[]; details: unknown }>;
  renderCall?: (args: unknown, theme: Theme, context: unknown) => WidgetComponent;
  renderResult?: (
    result: { content: { type: string; text: string }[]; details: unknown },
    options: { expanded: boolean; isPartial: boolean },
    theme: Theme,
    context: unknown,
  ) => WidgetComponent;
};

describe('/high-five', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function repo(count = 1, repeat = false, script?: string | Record<string, string>, filename = 'math.cjs') {
    const cwd = mkdtempSync(join(tmpdir(), 'high-five-test-'));
    roots.push(cwd);
    const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    const source = join(cwd, filename);
    mkdirSync(dirname(source), { recursive: true });
    const write = (text: string) => writeFileSync(source, text);
    const read = () => readFileSync(source, 'utf8');
    write('// math\n');
    writeFileSync(
      join(cwd, 'math.test.cjs'),
      `const test = require('node:test');\nconst assert = require('node:assert/strict');\ntest('addition', () => assert.equal(require('./${filename}').add1(2, 3), 5));\n`,
    );
    if (typeof script === 'object') writeFileSync(join(cwd, 'package.json'), JSON.stringify({ scripts: script }));
    if (typeof script === 'string') {
      writeFileSync(join(cwd, 'package.json'), JSON.stringify({ scripts: { test: script } }));
      writeFileSync(
        join(cwd, 'math.test.cjs'),
        `import {test,expect} from 'vitest';import math from './math.cjs';test('addition',()=>expect(math.add1(2,3)).toBe(5));`,
      );
    }
    git('add', '.');
    if (typeof script === 'string') symlinkSync(join(process.cwd(), 'node_modules'), join(cwd, 'node_modules'), 'dir');
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.org',
      '-c',
      'commit.gpgSign=false',
      '-c',
      'core.hooksPath=/dev/null',
      'commit',
      '-qm',
      'fixture',
    );
    write('// staged work\n');
    git('add', filename);
    write(
      read() +
        Array.from({ length: count }, (_, i) => `exports.add${i + 1} = (a, b) => a - b;\n`).join('') +
        '// unrelated edit\n',
    );
    writeFileSync(join(cwd, 'private.txt'), 'untouched');
    const initial = git('rev-parse', 'HEAD');
    const initialSource = read();
    const session = vi.fn<Deps['session']>(async ({ prompt }) => {
      const lines = (repeat ? initialSource : read()).split('\n');
      const findings = lines.flatMap((line, i) =>
        line.includes('a - b')
          ? [
              {
                path: filename,
                line: i + 1,
                title: `Subtracts in add${i}`,
                why: 'Returns a difference instead of a sum.',
                priority: 'P1',
              },
            ]
          : [],
      );
      // Answers for the findings it is asked about, new or earlier, from the file as it is now.
      const verdicts = Array.from(prompt.matchAll(/^(\d+)\. .* Subtracts in add(\d+)$/gm), ([, n, i]) => ({
        n: Number(n),
        keep: lines[Number(i)]?.includes('a - b') ?? false,
        why: 'Read the line.',
      }));
      const ratings = verdicts.map(({ n, keep, why }) => ({ n, block: keep ? 99 : 0, mention: keep ? 99 : 0, why }));
      if (prompt.startsWith('Several reviewers')) return { text: JSON.stringify({ findings: ratings }) };
      return { text: JSON.stringify(prompt.includes('"verdicts"') ? { verdicts } : { findings }) };
    });
    const runGit = vi.fn(cli.realDeps(cwd).git);
    const gh = vi.fn<Deps['gh']>(async () => '');
    const confirm = vi.fn(async (_message: string) => true);
    const configPath = join(cwd, 'absent.json');
    const pi = setup(runGit, { session, gh, configPath });
    const complete = vi.fn(async () => {
      const line = read()
        .split('\n')
        .find((l) => l.includes('a - b'))
        ?.replace('a - b', 'a + b');
      return { stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({ line }) }] };
    });
    const ctx = pi.makeCtx();
    const run = async (args = 'main') => {
      const index = git('ls-files', '--stage');
      if (!pi.highFive) throw new Error('Missing /high-five');
      await pi.highFive.handler(args, {
        ...ctx,
        cwd,
        isProjectTrusted: () => true,
        ui: { ...ctx.ui, confirm: (_title: string, message: string) => confirm(message) },
        model: {},
        modelRegistry: { complete },
      });
      expect(pi.sendUserMessage).not.toHaveBeenCalled();
      expect(pi.options).toEqual([{ triggerTurn: false }]);
      expect(git('rev-parse', 'HEAD')).toBe(initial);
      expect(git('ls-files', '--stage')).toBe(index);
      expect(readFileSync(join(cwd, 'private.txt'), 'utf8')).toBe('untouched');
      return pi.sent[0]?.content ?? '';
    };
    return { cwd, run, read, write, session, complete, git, runGit, gh, confirm, configPath };
  }

  it('reproduces the bug, checks a fix, then asks whether it worked', async () => {
    const { cwd, run, read, session, complete } = repo();
    const test = () => execFileSync(process.execPath, ['--test'], { cwd, stdio: 'pipe' });
    expect(test).toThrow();
    const report = await run();
    expect(report).toContain('Review 1: 4/5');
    expect(report).toContain('Skipped untracked: private.txt');
    expect(report).toContain('node --test: 0 passed, 1 failed');
    expect(report).toContain('node --test: 1 passed');
    expect(report).toContain('Review 2: 5/5');
    expect(report).toContain('Clean 5/5');
    expect(session).toHaveBeenCalledTimes(9);
    expect(complete).toHaveBeenCalledOnce();
    for (const [request] of session.mock.calls.slice(-4)) expect(request.prompt).toContain('a + b');
    expect(read()).toBe('// staged work\nexports.add1 = (a, b) => a + b;\n// unrelated edit\n');
    expect(test).not.toThrow();
  });

  it.each(['false', 'true'])('preserves CRLF and parser offsets with core.autocrlf=%s', async (setting) => {
    const { run, git, read, write, complete } = repo();
    git('config', 'core.autocrlf', setting);
    const source = '// staged work\r\nexports.add1 = (a, b) => a - b;\r\n// unrelated edit\n';
    write(source);
    complete.mockResolvedValue({
      stopReason: 'stop',
      content: [{ type: 'text', text: JSON.stringify({ line: 'exports.add1 = (a, b) => a + b;' }) }],
    });
    expect(await run()).toContain('Clean 5/5');
    expect(read()).toBe(source.replace('a - b', 'a + b'));
  });

  it('runs the full installed Vitest suite before applying and reviewing a fix', async () => {
    const { run } = repo(1, false, 'vitest run');
    const report = await run();
    expect(report).toContain('vitest run: 0 passed, 1 failed');
    expect(report).toContain('vitest run: 1 passed, 0 failed');
    expect(report).toContain('Clean 5/5');
  }, 15000);

  it('does not execute arbitrary scripts or edit without project checks', async () => {
    const { run, complete, read } = repo(1, false, 'echo not-a-suite');
    const before = read();
    expect(await run()).toContain('Unsupported test scripts');
    expect(complete).not.toHaveBeenCalled();
    expect(read()).toBe(before);
  });

  it.each(['added', 'deleted'])('rejects a staged %s package.json', async (change) => {
    const { cwd, git, run, complete } = repo(1, false, change === 'deleted' ? { test: 'vitest run' } : undefined);
    if (change === 'deleted') git('rm', '-q', 'package.json');
    else {
      writeFileSync(join(cwd, 'package.json'), '{}');
      git('add', 'package.json');
    }
    expect(await run()).toContain('package.json presence changed');
    expect(complete).not.toHaveBeenCalled();
  });

  it.each([
    ['block comment', '/*', 'exports.add1 = (a, b) => a - b;', '*/'],
    ['template', 'const text = `', 'exports.add1 = (a, b) => a - b;', '`;'],
    ['continued call', 'function f(a, b) {', '  return a - b', '(1); }'],
    ['continued arrow call', '', 'const other = (a, b) => a - b', '(1);'],
    ['nested call', '', 'consume((a, b) => a - b', ');'],
  ])('rejects a return or arrow lookalike in a %s', async (_, start, line, end) => {
    const { run, write, read } = repo();
    const source = ['exports.add1 = (a, b) => a + b;', 'function consume() {}', start, line, end, ''].join('\n');
    write(source);
    expect(await run()).toContain('Unsafe');
    expect(read()).toBe(source);
  });

  it('accepts an actual expression even with unrelated templates and comments elsewhere', async () => {
    const { run, write, read } = repo();
    write('/* math */\nconst label = `hello`;\nexports.add1 = (a, b) => a - b;\n');
    expect(await run()).toContain('Clean 5/5');
    expect(read()).toContain('const label = `hello`;');
  });

  it('allows a complete return inside a function', async () => {
    const { run, write } = repo();
    write('exports.add1 = function (a, b) {\n  return a - b;\n};\n');
    expect(await run()).toContain('Clean 5/5');
  });

  it('preserves permissions in both copies and on apply despite umask', async () => {
    const { cwd, run } = repo();
    const source = join(cwd, 'math.cjs');
    chmodSync(source, 0o775);
    appendFileSync(
      join(cwd, 'math.test.cjs'),
      `test('mode', () => assert.equal(require('node:fs').statSync('math.cjs').mode & 0o777, 0o775));`,
    );
    expect(await run()).toContain('Clean 5/5');
    expect(statSync(source).mode & 0o777).toBe(0o775);
  });

  it('detects an index change after listing the first tracked inputs', async () => {
    const { run, runGit } = repo();
    const git = runGit.getMockImplementation()!;
    let first = true;
    runGit.mockImplementation(async (args, dir) => {
      const result = await git(args, dir);
      if (first && args[0] === 'ls-files') {
        first = false;
        return result
          .split('\0')
          .filter((entry) => !entry.endsWith('math.test.cjs'))
          .join('\0');
      }
      return result;
    });
    expect(await run()).toContain('index or settings changed');
  });

  it.each(['untracked', 'ignored', 'during proposal'])('rejects a root package.json: %s', async (when) => {
    const { cwd, run, complete, read } = repo();
    const before = read();
    const create = () => writeFileSync(join(cwd, 'package.json'), '{}');
    if (when === 'ignored') appendFileSync(join(cwd, '.git/info/exclude'), '\npackage.json\n');
    if (when === 'during proposal') {
      const propose = complete.getMockImplementation()!;
      complete.mockImplementation(async () => {
        create();
        return propose();
      });
    } else create();
    expect(await run()).toContain('Untracked package.json');
    expect(read()).toBe(before);
  });

  it('recreates a direct tracked internal symlink without flattening it', async () => {
    const { cwd, run, git } = repo();
    writeFileSync(join(cwd, 'AGENTS.md'), 'rules');
    symlinkSync('AGENTS.md', join(cwd, 'CLAUDE.md'));
    git('add', 'AGENTS.md', 'CLAUDE.md');
    appendFileSync(
      join(cwd, 'math.test.cjs'),
      `test('link', () => assert.equal(require('node:fs').readlinkSync('CLAUDE.md'), 'AGENTS.md'));`,
    );
    expect(await run()).toContain('Clean 5/5');
  });

  it.each(['external link', 'missing file', 'submodule'])('stops on unsupported tracked input: %s', async (kind) => {
    const { cwd, run, git } = repo();
    const path = join(cwd, 'extra.txt');
    if (kind === 'submodule')
      git('update-index', '--add', '--cacheinfo', `160000,${git('rev-parse', 'HEAD').trim()},extra.txt`);
    else {
      if (kind === 'external link') symlinkSync('../outside', path);
      else writeFileSync(path, 'tracked');
      git('add', 'extra.txt');
      if (kind === 'missing file') rmSync(path);
    }
    expect(await run()).toMatch(/Stopped: .*extra\.txt/);
  });

  it.each(['branch', 'detach', 'attach', 'clean'])('stops on a same-commit checkout switch: %s', async (change) => {
    const { git, read, write, run, confirm } = repo();
    if (change === 'attach') git('switch', '-q', '--detach');
    if (change === 'clean') write(read().replace('a - b', 'a + b'));
    const before = read();
    confirm.mockImplementation(async (message) => {
      if (change === 'clean' || message.startsWith('Test and apply')) {
        if (change === 'detach') git('switch', '-q', '--detach');
        else git('switch', '-q', '-c', 'other');
      }
      return true;
    });
    const report = await run();
    expect(read()).toBe(before);
    expect(report).toContain('Stopped: HEAD');
    expect(report).not.toContain('Clean 5/5');
  });

  it.each(['patch approval', 'final input scan'])(
    'rejects a base tip advance with the same merge base during %s',
    async (when) => {
      const { git, read, run, confirm, runGit } = repo();
      git('branch', 'target');
      const before = read();
      const advance = () => {
        const tip = git(
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.org',
          'commit-tree',
          'HEAD^{tree}',
          '-p',
          'HEAD',
          '-m',
          'other branch',
        );
        git('update-ref', 'refs/heads/target', tip.trim());
        expect(git('merge-base', 'target', 'HEAD')).toBe(git('rev-parse', 'HEAD'));
      };
      if (when === 'patch approval') {
        confirm.mockImplementation(async (message) => {
          if (message.startsWith('Test and apply')) advance();
          return true;
        });
      } else {
        const realGit = runGit.getMockImplementation()!;
        let snapshots = 0;
        runGit.mockImplementation(async (args, dir) => {
          const result = await realGit(args, dir);
          // Move the ref after the last pre-scan snapshot has read it.
          if (confirm.mock.calls.length === 2 && args[0] === 'diff' && ++snapshots === 2) advance();
          return result;
        });
      }
      const report = await run('target');
      expect(read()).toBe(before);
      expect(report).toContain('Base changed');
    },
  );

  it.each(['identity', 'base name', 'base tip', 'final check', 'unchanged'])(
    'rechecks the automatic checkout PR: %s',
    async (change) => {
      const { cwd, git, read, write, run, gh, confirm, runGit } = repo();
      const realGit = runGit.getMockImplementation()!;
      runGit.mockImplementation(async (args, dir) => {
        if (args[0] === 'remote') return 'origin\thttps://github.com/example/math.git (fetch)\n';
        if (args[0] === 'fetch') throw new Error('Unexpected fetch');
        return realGit(args, dir);
      });
      if (change === 'final check') write(read().replace('a - b', 'a + b'));
      const before = read();
      const pr = { number: 1, baseRefName: 'main', baseRefOid: git('rev-parse', 'HEAD').trim(), state: 'OPEN' };
      gh.mockImplementation(async () =>
        JSON.stringify({ ...pr, url: `https://github.com/example/math/pull/${pr.number}` }),
      );
      confirm.mockImplementation(async (message) => {
        if (change === 'final check') pr.number++;
        if (message.startsWith('Test and apply')) {
          if (change === 'identity') pr.number++;
          if (change === 'base name') pr.baseRefName = 'release';
          if (change === 'base tip') pr.baseRefOid = 'a'.repeat(40);
        }
        return true;
      });
      const report = await run('');
      expect(gh.mock.calls.every(([, , dir]) => dir === cwd)).toBe(true);
      if (change === 'unchanged') expect(report).toContain('Clean 5/5');
      else {
        expect(read()).toBe(before);
        expect(report).toContain('PR changed');
        expect(report).not.toContain('Clean 5/5');
      }
    },
  );

  it('rejects an assume-unchanged test weakened during approval before running a broken candidate', async () => {
    const { cwd, run, git, read, complete, confirm } = repo();
    git('update-index', '--assume-unchanged', 'math.test.cjs');
    const before = read();
    complete.mockResolvedValue({
      stopReason: 'stop',
      content: [{ type: 'text', text: JSON.stringify({ line: 'exports.add1 = (a, b) => a * b;' }) }],
    });
    confirm.mockImplementation(async (message) => {
      if (message.startsWith('Test and apply')) {
        const test = join(cwd, 'math.test.cjs');
        writeFileSync(test, readFileSync(test, 'utf8').replace(', 5)', ', 6)'));
      }
      return true;
    });
    const report = await run();
    expect(read()).toBe(before);
    expect(report).toContain('Working tree changed');
    expect(report).not.toContain('node --test: 1 passed');
  });

  it('rejects an assume-unchanged input edited after candidate checks, before writing', async () => {
    const { cwd, run, git, read, runGit, confirm } = repo();
    git('update-index', '--assume-unchanged', 'math.test.cjs');
    const before = read();
    const realGit = runGit.getMockImplementation()!;
    let snapshots = 0;
    runGit.mockImplementation(async (args, dir) => {
      const result = await realGit(args, dir);
      if (confirm.mock.calls.length === 2 && args[0] === 'diff' && ++snapshots === 2)
        appendFileSync(join(cwd, 'math.test.cjs'), '\n// concurrent edit');
      return result;
    });
    expect(await run()).toContain('Working tree changed');
    expect(read()).toBe(before);
  });

  it.each(['checkout.ts', 'latest.js', 'src/contest.ts', 'lib/preview.ts'])('allows source named %s', async (name) => {
    const { run, confirm } = repo(1, false, undefined, name);
    confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await run()).toContain('Patch declined');
  });

  it.each([
    'test.js',
    'src/__tests__/math.ts',
    'lib/fixtures/math.js',
    'src/build/math.ts',
    'mathSpec.ts',
    'check_math.ts',
    'review-helper.js',
    'vitest.ts',
    'eslint.js',
    'src/tools/math.ts',
    'tsconfig.js',
  ])('blocks reserved source %s', async (name) => {
    const { run, complete } = repo(1, false, undefined, name);
    expect(await run()).toContain('No safe changed source line');
    expect(complete).not.toHaveBeenCalled();
  });

  it.each(['passing', 'failing', 'after a logic P2'])(
    'shows personal notes without skipping checks: %s',
    async (scenario) => {
      const { git, configPath, run, read, write, session, complete } = repo();
      if (scenario === 'passing') write(read().replace('a - b', 'a + b'));
      const project = git('rev-parse', '--show-toplevel').trim();
      writeFileSync(
        configPath,
        JSON.stringify({
          backend: 'pi',
          preferences: [{ project, id: 'naming', instruction: 'Prefer descriptive names' }],
        }),
      );
      const note = {
        path: 'math.cjs',
        line: 2,
        priority: 'P2',
        title: 'Use descriptive names',
        why: 'Clarify the operands.',
      };
      const fix = scenario === 'after a logic P2';
      session.mockImplementation(async ({ prompt }) => {
        const bug = fix && read().includes('a - b');
        const findings = prompt.includes('Prefer descriptive names')
          ? bug
            ? []
            : [note]
          : bug
            ? [{ ...note, title: 'Subtracts instead of adding' }]
            : [];
        const verdicts = [{ n: 1, keep: bug, why: 'Read the line.' }];
        const ratings = [{ n: 1, block: 0, mention: 99, why: 'Read the line.' }];
        if (prompt.startsWith('Several reviewers')) return { text: JSON.stringify({ findings: ratings }) };
        return { text: JSON.stringify(prompt.startsWith('An earlier review') ? { verdicts } : { findings }) };
      });
      const report = await run();
      expect(report).toContain(note.title);
      expect(report).toContain('node --test:');
      expect(report).toContain(scenario === 'failing' ? 'Tests failed despite the review score' : 'Clean 5/5');
      expect(complete).toHaveBeenCalledTimes(fix ? 1 : 0);
    },
  );

  it('does not adopt another tracked edit into the post-apply snapshot', async () => {
    const { cwd, run, read, runGit } = repo();
    const realGit = runGit.getMockImplementation()!;
    let injected = false;
    runGit.mockImplementation((args, dir) => {
      if (!injected && read().includes('a + b')) {
        injected = true;
        writeFileSync(join(cwd, 'math.test.cjs'), `require('node:test')('fail', () => { throw Error() });`);
      }
      return realGit(args, dir);
    });
    const report = await run();
    expect(injected).toBe(true);
    expect(report).not.toContain('Clean 5/5');
    expect(report).toContain('Working tree changed');
  });

  it('defaults to restricted Node tests with unrelated scripts', async () => {
    const { run } = repo(1, false, { build: 'echo build' });
    const report = await run();
    expect(report).toContain('node --test: 1 passed');
    expect(report).toContain('Clean 5/5');
  });

  it.each(['pretest', 'posttest'])('rejects %s even without a test script', async (hook) => {
    expect(await repo(1, false, { [hook]: 'echo hook' }).run()).toContain('Unsupported test scripts');
  });

  it('keeps permissions and in-process test discovery on older Node 22', () => {
    const flags = new Set(['--experimental-permission']);
    expect(nodeTestArgs('22.11.0', flags)).toEqual([
      '--experimental-permission',
      '--allow-fs-read=.',
      '--test',
      '--experimental-test-isolation=none',
      '--test-reporter=tap',
    ]);
    expect(() => nodeTestArgs('22.7.0', flags)).toThrow('Node 22.8');
    expect(() => nodeTestArgs('22.11.0', new Set())).toThrow('permission');
  });

  it('stops at five reviews including the first, with no fifth edit', async () => {
    const { run, read, complete } = repo(5);
    const report = await run();
    expect(report).toContain('Five-review limit');
    expect(complete).toHaveBeenCalledTimes(4);
    expect(read()).toContain('add5 = (a, b) => a - b');
  });

  it('checks and applies a single fenced JSON proposal after approval', async () => {
    const { run, read, complete, confirm } = repo();
    const line = 'exports.add1 = (a, b) => a + b;';
    complete.mockResolvedValueOnce({
      stopReason: 'stop',
      content: [{ type: 'text', text: '```json\n' + JSON.stringify({ line }) + '\n```' }],
    });
    expect(await run()).toContain('Clean 5/5');
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('+ ' + line));
    expect(read()).toContain(line);
  });

  it.each(['[{}]', '{} {}', '```json\n{}\n```\nmore'])(
    'rejects unsupported proposal envelopes: %s',
    async (wrapper) => {
      const { run, read, complete, confirm } = repo();
      const original = read();
      const text = wrapper.replace('{}', JSON.stringify({ line: 'exports.add1 = (a, b) => a + b;' }));
      complete.mockResolvedValueOnce({ stopReason: 'stop', content: [{ type: 'text', text }] });
      expect(await run()).toContain('Unsafe or unchanged proposal');
      expect(confirm).toHaveBeenCalledOnce();
      expect(read()).toBe(original);
    },
  );

  it.each(['baseline', 'candidate'])('stops on a missing node --test dependency in the %s', async (stage) => {
    const { cwd, run, read, complete, git } = repo();
    const original = read();
    const dependency = join(cwd, 'node_modules', 'local-helper');
    mkdirSync(dependency, { recursive: true });
    writeFileSync(join(dependency, 'index.js'), 'module.exports = 5;');
    const test = join(cwd, 'math.test.cjs');
    const load = stage === 'baseline' ? "require('local-helper')" : "import('local-helper')";
    const condition = `require('./math.cjs').add1(2, 3) === ${stage === 'baseline' ? -1 : 5}`;
    writeFileSync(test, `require('node:test')('dependency', async () => { if (${condition}) await ${load}; });`);
    git('add', 'math.test.cjs');
    const report = await run();
    expect(report).toContain('temporary tracked copy');
    expect(report).toContain('node_modules');
    expect(report).toContain('run project checks manually');
    expect(complete).toHaveBeenCalledTimes(stage === 'baseline' ? 0 : 1);
    expect(read()).toBe(original);
  });

  it('tells the proposer to avoid quoted and signed literals and unsupported operators', async () => {
    const { run, complete } = repo();
    complete.mockResolvedValue({ stopReason: 'stop', content: [{ type: 'text', text: '{}' }] });
    expect(await run()).toContain('Unsafe or unchanged proposal');
    expect(complete).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        systemPrompt: expect.stringMatching(/unsigned decimal.*===.*!==.*quoted or signed.*\{\}/s),
      }),
      expect.anything(),
    );
  });

  it.each([
    ['a * b', 'node --test failed'],
    ["a === 'ready'", 'Unsafe'],
    ['a + -1', 'Unsafe'],
    ['a == b', 'Unsafe'],
    ['a + b; process.exit(0); //', 'Unsafe'],
    ['a + import', 'Unsafe'],
  ])('leaves the checkout alone on blocked proposal %s', async (expression, reason) => {
    const { run, read, complete, session } = repo();
    const before = read();
    complete.mockResolvedValue({
      stopReason: 'stop',
      content: [{ type: 'text', text: JSON.stringify({ line: `exports.add1 = (a, b) => ${expression};` }) }],
    });
    expect(await run()).toContain(reason);
    expect(session).toHaveBeenCalledTimes(5);
    expect(read()).toBe(before);
  });

  it('does not overwrite a concurrent edit', async () => {
    const { run, read, write, complete } = repo();
    const propose = complete.getMockImplementation()!;
    complete.mockImplementation(async () => {
      write(read() + '// concurrent edit\n');
      return propose();
    });
    expect(await run()).toContain('Working tree changed');
    expect(read()).toContain('// concurrent edit');
  });

  it('does not declare success when reviewers miss a failing test', async () => {
    const { run, session, complete } = repo();
    session.mockResolvedValue({ text: '{"findings":[]}' });
    const report = await run();
    expect(report).toContain('Tests failed despite the review score');
    expect(report).not.toContain('Clean 5/5');
    expect(complete).not.toHaveBeenCalled();
  });

  it('blocks incomplete reviews before asking for a patch', async () => {
    const { run, session, complete } = repo();
    session.mockRejectedValueOnce(new Error('offline'));
    expect(await run()).toContain('Incomplete review');
    expect(complete).not.toHaveBeenCalled();
  });

  it('stops without a second proposal if the next review made no progress', async () => {
    const { run, complete } = repo(1, true);
    expect(await run()).toContain('No review progress');
    expect(complete).toHaveBeenCalledOnce();
  });

  it('rejects posting and review flags before calling models', async () => {
    const { run, session } = repo();
    expect(await run('main --post inline')).toContain('Usage:');
    expect(session).not.toHaveBeenCalled();
  });
});

const ANSI_STRIP = /\u001b(?:\[[0-9;?]*[A-Za-z]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g;
const stripAnsi = (text: string): string => text.replace(ANSI_STRIP, '');

/** Plain pass-through theme that preserves visible text and lets tests inspect semantic styling hooks. */
function fakeTheme(): Theme {
  return {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
    italic: (text: string) => text,
  } as unknown as Theme;
}

function ansiTheme(): Theme {
  return {
    fg: (color: string, text: string) => `\u001b[36m${text}\u001b[39m${color ? '' : ''}`,
    bg: (_color: string, text: string) => `\u001b[48;5;236m${text}\u001b[49m`,
    bold: (text: string) => `\u001b[1m${text}\u001b[22m`,
    italic: (text: string) => `\u001b[3m${text}\u001b[23m`,
  } as unknown as Theme;
}

const DIFF = [
  'diff --git a/a.ts b/a.ts',
  'index 1111111..2222222 100644',
  '--- a/a.ts',
  '+++ a/a.ts',
  '@@ -1,1 +1,2 @@',
  ' one',
  '+two',
  '',
].join('\n');

function setup(git: Deps['git'], extra: Partial<Deps> = {}) {
  const sent: { customType: string; content: string; display: boolean; details?: unknown }[] = [];
  const options: unknown[] = [];
  const waited: number[] = [];
  const notices: string[] = [];
  const confirm = vi.fn(async (_title: string, _body: string) => false);
  const status: (string | undefined)[] = [];
  const widgets: { key: string; content: WidgetFactory | string[] | undefined; options?: unknown }[] = [];
  const mountedWidgets: WidgetComponent[] = [];
  let renderRequests = 0;
  let workingIndicatorCalls = 0;
  const seen: { cwd?: string; argv: string[][]; signals: (AbortSignal | undefined)[] } = { argv: [], signals: [] };
  let spinnerUsed = 0;
  let tuiUsed = 0;
  let command: CommandDef | undefined;
  let highFive: CommandDef | undefined;
  let registeredTool: ToolDef | undefined;
  const messageRenderers = new Map<string, MessageRenderer>();
  const eventHandlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
  const theme = fakeTheme();

  const pi = {
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      const list = eventHandlers.get(event) ?? [];
      list.push(handler);
      eventHandlers.set(event, list);
      return () => {};
    },
    registerCommand: (name: string, opts: CommandDef) => {
      if (name === 'review') command = opts;
      if (name === 'high-five') highFive = opts;
    },
    registerTool: (def: ToolDef) => (registeredTool = def),
    registerMessageRenderer: (customType: string, renderer: MessageRenderer) => {
      messageRenderers.set(customType, renderer);
    },
    sendUserMessage: vi.fn(),
    sendMessage: (message: (typeof sent)[number], how?: unknown) => {
      sent.push(message);
      options.push(how);
    },
  };

  register(pi as unknown as ExtensionAPI, (cwd) => {
    seen.cwd = cwd;
    return {
      cwd,
      gh: async () => '',
      git: async (args) => {
        seen.argv.push([...args]);
        return git(args);
      },
      session: async (session) => {
        seen.signals.push(session.signal);
        return { text: '{"findings":[]}' };
      },
      write: () => {},
      // Simulate realDeps() on an interactive TTY to verify Pi strips color, stderr spinner, and alt-screen TUI.
      tty: { color: true, width: 120 },
      progress: {
        emit: () => {
          spinnerUsed += 1;
        },
        stop: () => {},
      },
      tui: async () => {
        tuiUsed += 1;
        return {};
      },
      ...extra,
    };
  });

  const makeCtx = (opts: { hasUI?: boolean; mode?: 'tui' | 'rpc' | 'print'; idle?: boolean } = {}) => {
    const hasUI = opts.hasUI ?? true;
    const mode = opts.mode ?? 'tui';
    const idle = opts.idle ?? true;
    return {
      cwd: '/work',
      hasUI,
      mode,
      isIdle: () => idle,
      waitForIdle: async () => void waited.push(seen.argv.length),
      ui: {
        confirm,
        setStatus: (_key: string, text?: string) => status.push(text),
        setWidget: (key: string, content: WidgetFactory | string[] | undefined, widgetOpts?: unknown) => {
          const prev = mountedWidgets.at(-1);
          if (prev?.dispose) prev.dispose();
          widgets.push({ key, content, options: widgetOpts });
          if (typeof content === 'function') {
            const comp = content({ requestRender: () => (renderRequests += 1) }, theme);
            mountedWidgets.push(comp);
          }
        },
        setWorkingIndicator: () => {
          workingIndicatorCalls += 1;
        },
        notify: (text: string) => notices.push(text),
      },
    };
  };

  const run = (
    args: string,
    opts: { hasUI?: boolean; mode?: 'tui' | 'rpc' | 'print'; idle?: boolean } = {},
  ): Promise<void> => {
    if (!command) throw new Error('no command was registered');
    return command.handler(args, makeCtx(opts));
  };

  const runTool = async (
    params: unknown,
    opts: { signal?: AbortSignal; hasUI?: boolean; mode?: 'tui' | 'rpc' } = {},
  ) => {
    if (!registeredTool) throw new Error('no tool was registered');
    const updates: { text: string; details: unknown }[] = [];
    const reply = await registeredTool.execute(
      'call-1',
      params,
      opts.signal,
      (u) => updates.push({ text: u.content[0]?.text ?? '', details: u.details }),
      makeCtx(opts),
    );
    return { reply, updates, name: registeredTool.name };
  };

  const emit = (event: string, payload: unknown, ctx = makeCtx()) => {
    for (const fn of eventHandlers.get(event) ?? []) fn(payload, ctx);
  };

  return {
    highFive,
    run,
    runTool,
    confirm,
    emit,
    makeCtx,
    sent,
    sendUserMessage: pi.sendUserMessage,
    options,
    waited,
    notices,
    status,
    widgets,
    mountedWidgets,
    renderRequests: () => renderRequests,
    workingIndicatorCalls: () => workingIndicatorCalls,
    seen,
    spinnerUsed: () => spinnerUsed,
    tuiUsed: () => tuiUsed,
    getTool: () => registeredTool,
    getMessageRenderer: (type: string) => messageRenderers.get(type),
  };
}

const repo: Deps['git'] = async (args) => {
  if (args[0] === 'rev-parse')
    return args[1] === '--show-toplevel' ? '/work\n' : (args[2] === 'HEAD^{commit}' ? 'a' : 'b').repeat(40);
  if (args[0] === 'merge-base') return `${'b'.repeat(40)}\n`;
  if (args.includes('diff')) return DIFF;
  if (args[0] === 'status') return '';
  throw new Error("Command failed: git cat-file\nfatal: path 'x' does not exist in 'b'");
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('requires approval outside the model before a tool post, including in headless Pi', async () => {
  const writes: string[] = [];
  const { confirm, runTool } = setup(repo, {
    gh: async (args) => {
      if (args[0] === 'pr')
        return JSON.stringify({
          number: 7,
          url: 'https://github.com/org/repo/pull/7',
          headRefOid: 'a'.repeat(40),
          baseRefOid: 'b'.repeat(40),
        });
      if (args.includes('-X')) {
        writes.push(args.join(' '));
        return '{}';
      }
      return args[1] === 'user' ? 'me' : '[]';
    },
  });
  const params = { base: 'main', post: 'summary' };
  await expect(runTool(params, { hasUI: false })).rejects.toThrow('not approved');
  expect(confirm).not.toHaveBeenCalled();
  await expect(runTool(params)).rejects.toThrow('not approved');
  expect(confirm).toHaveBeenCalledWith('Post to GitHub?', expect.stringContaining('org/repo#7'));
  expect(writes).toEqual([]);
  confirm.mockResolvedValue(true);
  await runTool(params);
  expect(writes).toEqual(['api -X POST repos/org/repo/issues/7/comments --input -']);
});

describe('tokenize, argvOf, toolArgv, and autocomplete', () => {
  it('handles quoted arguments, subcommands, bare PR refs, and base refs', () => {
    expect(tokenize('--context "dev prototype" --post \'inline\'')).toEqual([
      '--context',
      'dev prototype',
      '--post',
      'inline',
    ]);
    expect(argvOf('  main --no-tools ')).toEqual(['--base', 'main', '--no-tools']);
    expect(argvOf('42 --post inline')).toEqual(['--pr', '42', '--post', 'inline']);
    expect(argvOf('https://github.com/nicknisi/secondlook/pull/1 --impact model')).toEqual([
      '--pr',
      'https://github.com/nicknisi/secondlook/pull/1',
      '--impact',
      'model',
    ]);
    expect(argvOf('nicknisi/secondlook#1')).toEqual(['--pr', 'nicknisi/secondlook#1']);
    expect(argvOf('threads --pr 12 --post')).toEqual(['threads', '--pr', '12', '--post']);
    expect(argvOf('status --json')).toEqual(['status', '--json']);
    expect(argvOf('post inline --pr 42')).toEqual(['post', 'inline', '--pr', '42']);
    expect(argvOf('review --fresh')).toEqual(['review', '--fresh']);
    expect(argvOf('--pr 12')).toEqual(['--pr', '12']);
    expect(argvOf('--base main')).toEqual(['--base', 'main']);
    expect(argvOf('')).toEqual([]);
  });

  it('defaults only untargeted fix and dismiss to the last review', () => {
    for (const selector of ['1', '1,3', 'P1', 'all']) {
      expect(argvOf(`fix ${selector}`)).toEqual(['fix', selector, '--last']);
    }
    expect(argvOf('dismiss 2')).toEqual(['dismiss', '2', '--last']);
    expect(argvOf('dismiss abcd1234 --last')).toEqual(['dismiss', 'abcd1234', '--last']);
    for (const args of ['fix 1 --base main', 'fix 1 --pr=42', 'dismiss 2 --pr 42', 'dismiss 2 --base=main']) {
      expect(argvOf(args)).toEqual(args.split(' '));
    }
  });

  it('builds CLI argv from typed tool parameters including fresh', () => {
    expect(
      toolArgv({ pr: '42', post: 'inline', impact: 'model', context: 'fix bug', fresh: true, verbose: true }),
    ).toEqual(['--pr', '42', '--post=inline', '--impact', 'model', '--context=fix bug', '--fresh', '--verbose']);
    expect(toolArgv({ quick: true })).toEqual(['--quick']);
    expect(toolArgv({ threads: true, pr: '42', post: 'summary', quick: true })).toEqual([
      'threads',
      '--pr',
      '42',
      '--post=summary',
    ]);
  });

  it('provides context-aware completions that preserve earlier arguments', () => {
    const root = completeReviewArgs('');
    expect(root?.map((i) => i.label)).toEqual(
      expect.arrayContaining(['status', 'show', 'findings', 'history', 'again', 'fix', 'dismiss', '--sweep']),
    );
    expect(root?.map((i) => i.label)).toContain('--post');
    expect(root?.map((i) => i.label)).toContain('--quick');

    expect(completeReviewArgs('fix 1 --')?.map((i) => i.label)).toEqual(['--pr', '--base']);
    const flag = completeReviewArgs('42 --po');
    expect(flag).toEqual([{ value: '42 --post ', label: '--post', description: 'Post to PR: summary or inline' }]);

    const postModes = completeReviewArgs('42 --post ');
    expect(postModes?.map((i) => i.value)).toEqual(['42 --post summary', '42 --post inline']);

    const inlineEq = completeReviewArgs('42 --impact=mo');
    expect(inlineEq).toEqual([
      {
        value: '42 --impact=model',
        label: '--impact=model',
        description: 'Signals plus one rubric model session',
      },
    ]);

    const postSub = completeReviewArgs('post in');
    expect(postSub?.map((i) => i.value)).toEqual(['post inline']);

    // Already-used flags are omitted on later tokens.
    const nextFlags = completeReviewArgs('--fresh --');
    expect(nextFlags?.map((i) => i.label)).not.toContain('--fresh');
    expect(completeReviewArgs('--nope')).toBeNull();
  });

  it('rotates brand-appropriate whimsical phrases by stage and tick', () => {
    expect(whimsicalStage('verify', 0)).toBe('Taking a second look');
    expect(whimsicalStage('verify-2', 0)).toBe('Taking a second look');
    expect(whimsicalStage('verify', 50)).toBe('Fact-checking the blockers');
    expect(whimsicalStage('review', 0)).toBe('Side-eyeing the diff');
    expect(whimsicalStage('impact', 0)).toBe('Weighing the blast radius');
    expect(whimsicalStage('unknown-stage', 0)).toBe('Taking a closer look');
  });
});

describe('/review', () => {
  it('hands off only selected findings from the displayed review, not a newer review in another terminal', async () => {
    const states = new Map<string, ReviewState>();
    const { run, sendUserMessage, sent, notices } = setup(repo, {
      currentBranch: async () => 'topic',
      stateStore: async () => ({
        load: async (key) => states.get(key),
        save: async (key, state) => {
          states.set(key, state);
        },
      }),
      session: async ({ prompt }) => ({
        text: JSON.stringify({
          findings: [1, 2].map((line) => ({
            priority: 'P2',
            path: 'a.ts',
            line,
            title: (prompt.includes('original') ? 'First' : 'Other') + ' issue ' + line,
            why: 'evidence',
          })),
        }),
      }),
    });
    await run('main --context original');
    await run('develop');
    await run('findings --base main');
    expect(sent.at(-1)?.content).toContain('First issue 1');
    await run('fix 1');
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(sendUserMessage.mock.calls[0]?.[0]).toContain('First issue 1');
    expect(sendUserMessage.mock.calls[0]?.[0]).not.toContain('First issue 2');
    await run('fix --pr 1');
    expect(notices.at(-1)).toContain('Choose findings');
    await run('fix ""');
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    await run('dismiss 1');
    await run('findings');
    expect(sent.at(-1)?.content).not.toContain('First issue 1');
    expect(sent.at(-1)?.content).toContain('First issue 2');
    await run('again');
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it('hands the exact fix prompt to this agent only after CLI success and a second idle check', async () => {
    const { run, waited, sendUserMessage, sent } = setup(repo);
    const prompt = 'Fix selected issues:\n  preserve  spaces';
    sendUserMessage.mockImplementation(() => expect(waited).toHaveLength(2));
    const main = vi.spyOn(cli, 'main').mockImplementation(async (argv, deps) => {
      expect(argv).toEqual(['fix', '1,3', '--last']);
      expect(deps?.actions).toBeUndefined();
      deps!.onFixPrompt!(prompt, async () => {
        expect(waited).toHaveLength(2);
      });
      expect(sendUserMessage).not.toHaveBeenCalled();
      expect(waited).toHaveLength(1);
      return 0;
    });
    await run('fix 1,3', { idle: false });
    expect(main).toHaveBeenCalledOnce();
    expect(waited).toHaveLength(2);
    expect(sendUserMessage.mock.calls).toEqual([[prompt]]);
    expect(sent).toEqual([]);
  });

  it('does not start a turn for no matches, a nonzero exit, or an exception after selection', async () => {
    const { run, sent, notices, sendUserMessage } = setup(repo);
    vi.spyOn(cli, 'main')
      .mockImplementationOnce(async (_, deps) => {
        deps!.write('no open findings');
        return 0;
      })
      .mockImplementationOnce(async (_, deps) => {
        deps!.onFixPrompt!('not approved', async () => {});
        return 1;
      })
      .mockImplementationOnce(async (_, deps) => {
        deps!.onFixPrompt!('not approved', async () => {});
        throw new Error('stale target');
      });
    await run('fix all');
    await run('fix P1');
    await run('fix 1');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.content).toBe('no open findings');
    expect(notices).toContain('Review failed: stale target');
    expect(sendUserMessage).not.toHaveBeenCalled();
  });

  it.each(['--editor', '--copy', '--print', '--backend=pi', '--model x', '--thinking high'])(
    'rejects fix override %s before dispatch',
    async (flag) => {
      const main = vi.spyOn(cli, 'main').mockResolvedValue(0);
      const { run, notices, sendUserMessage } = setup(repo);
      await run(`fix 1 ${flag}`);
      expect(main).not.toHaveBeenCalled();
      expect(notices[0]).toContain('/review fix');
      expect(sendUserMessage).not.toHaveBeenCalled();
    },
  );

  it.each(['show', 'findings', 'history', 'again', 'dismiss abcd1234', '--sweep'])(
    'dispatches %s once without posting or starting a turn',
    async (args) => {
      const { run, sent, options, sendUserMessage } = setup(repo);
      const main = vi.spyOn(cli, 'main').mockImplementation(async (_, deps) => {
        expect(deps?.onFixPrompt).toBeUndefined();
        deps!.write('result');
        return 0;
      });
      await run(args);
      expect(main.mock.calls.map(([argv]) => argv)).toEqual([
        args.startsWith('dismiss') ? ['dismiss', 'abcd1234', '--last'] : [args],
      ]);
      expect(sent[0]?.content).toBe('result');
      expect(options).toEqual([{ triggerTurn: false }]);
      expect(sendUserMessage).not.toHaveBeenCalled();
    },
  );

  it('mounts an animated tracking-eyes widget in TUI mode, streams branded status, and sends structured details', async () => {
    vi.useFakeTimers();
    let resolveReview: ((value: { text: string }) => void) | undefined;
    let callCount = 0;

    const {
      run,
      sent,
      options,
      waited,
      status,
      widgets,
      mountedWidgets,
      renderRequests,
      workingIndicatorCalls,
      seen,
      spinnerUsed,
      tuiUsed,
    } = setup(repo, {
      session: async ({ prompt }) => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise((resolve) => {
            resolveReview = resolve;
          });
        }
        return {
          text: prompt.startsWith('Several reviewers')
            ? '{"findings":[{"n":1,"block":99,"mention":99,"why":"Line 2 adds it."}]}'
            : '{"findings":[]}',
        };
      },
    });

    const pending = run('main');
    await vi.advanceTimersByTimeAsync(150);

    // Widget mounted above the editor and animating without touching Pi's global working indicator.
    expect(workingIndicatorCalls()).toBe(0);
    expect(widgets[0]).toMatchObject({ key: 'secondlook', options: { placement: 'aboveEditor' } });
    expect(renderRequests()).toBeGreaterThan(0);

    const frameA = mountedWidgets[0]!.render(80).join('\n');
    expect(frameA).toContain('secondlook');
    expect(frameA).toContain('Side-eyeing the diff');
    expect(frameA).toContain('reviewing 1 file (general, edge-cases, integration)');

    // Advance into a blink/movement frame and ensure lines stay bounded.
    await vi.advanceTimersByTimeAsync(65 * 46);
    const frameB = mountedWidgets[0]!.render(80);
    expect(frameB.join('\n')).not.toBe(frameA);
    for (const line of frameB) expect(stripAnsi(line).length).toBeLessThanOrEqual(80);

    resolveReview?.({
      text: '{"findings":[{"priority":"P1","path":"a.ts","line":2,"title":"Bug","why":"Breaks."}]}',
    });
    await pending;

    expect(seen.cwd).toBe('/work');
    expect(seen.argv).toContainEqual(['rev-parse', '--verify', 'main^{commit}']);
    expect(seen.argv).toContainEqual(['merge-base', 'b'.repeat(40), 'a'.repeat(40)]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      customType: 'review',
      display: true,
      details: { result: { score: 4 } },
    });
    expect(sent[0]?.content).toContain('Confidence  4/5  1 blocking finding');
    expect(sent[0]?.content).not.toContain('\u001b');
    expect(spinnerUsed()).toBe(0);
    expect(tuiUsed()).toBe(0);
    expect(options).toEqual([{ triggerTurn: false }]);
    expect(waited).toEqual([0]);
    expect(status[0]).toContain('(◑_◑) secondlook:');
    expect(status.some((s) => s?.includes('Side-eyeing the diff') && s.includes('reviewing 1 file'))).toBe(true);
    expect(status.some((s) => s?.includes('Taking a second look') && s.includes('checking 1 report'))).toBe(true);
    expect(status.at(-1)).toBeUndefined();
    expect(widgets.at(-1)).toEqual({ key: 'secondlook', content: undefined, options: undefined });
  });

  it('skips component widget factory in RPC mode and uses footer status only', async () => {
    const { run, widgets, status } = setup(repo);
    await run('', { mode: 'rpc' });
    expect(widgets).toHaveLength(0);
    expect(status[0]).toContain('(◑_◑) secondlook:');
    expect(status.at(-1)).toBeUndefined();
  });

  it('shows waiting-for-turn label when invoked while the agent is busy', async () => {
    const { run, status } = setup(repo);
    await run('', { idle: false });
    expect(status[0]).toContain('waiting for turn to finish');
    expect(status.some((s) => s?.includes('reading diff'))).toBe(true);
  });

  it('routes /review status directly without turning it into --base status', async () => {
    const { run, sent, seen } = setup(repo, {
      currentBranch: async () => 'feat/demo',
      stateStore: async () => ({
        load: async () => undefined,
        save: async () => {},
        clear: async () => {},
      }),
    });
    await run('status');
    expect(seen.argv).toEqual([]);
    expect(sent[0]?.content).toContain('no saved review for feat/demo');
  });

  it('shows a failure as a notice, clears widget and status, and sends nothing', async () => {
    const { run, sent, notices, status, widgets } = setup(async () => {
      throw new Error('fatal: not a git repository');
    });
    await run('');
    expect(notices).toEqual(['Review failed: fatal: not a git repository']);
    expect(sent).toHaveLength(0);
    expect(status.at(-1)).toBeUndefined();
    expect(widgets.at(-1)).toEqual({ key: 'secondlook', content: undefined, options: undefined });
  });

  it('lets the failure through when there is no UI to show it in', async () => {
    const { run, notices } = setup(async () => {
      throw new Error('fatal: not a git repository');
    });
    await expect(run('', { hasUI: false })).rejects.toThrow('not a git repository');
    expect(notices).toHaveLength(0);
  });
});

describe('secondlook Pi tool and lifecycle', () => {
  it('registers deferred behind tool_search with concise promptGuidelines and falls back when tool_search is off', () => {
    const { getTool } = setup(repo);
    const tool = getTool();
    expect(tool?.exposure).toBe('deferred');
    expect(tool?.promptGuidelines).toHaveLength(1);
    expect(tool?.description).toContain('sweep: true');

    const runStart = (initialActive: string[], allNames: string[]) => {
      let active = [...initialActive];
      const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
      const fakePi = {
        on: (event: string, fn: (event: unknown, ctx: unknown) => unknown) => {
          handlers.set(event, [...(handlers.get(event) ?? []), fn]);
        },
        getActiveTools: () => [...active],
        getAllTools: () => allNames.map((name) => ({ name })),
        setActiveTools: (next: string[]) => {
          active = [...next];
        },
        registerCommand: () => {},
        registerTool: () => {},
        registerMessageRenderer: () => {},
        sendUserMessage: () => {},
        sendMessage: () => {},
      };
      register(fakePi as unknown as ExtensionAPI);
      for (const fn of handlers.get('session_start') ?? []) fn({}, {});
      return active;
    };

    expect(runStart(['read', 'bash'], ['read', 'bash', 'secondlook'])).toEqual(['read', 'bash', 'secondlook']);
    expect(runStart(['read', 'tool_search'], ['read', 'tool_search', 'secondlook'])).toEqual(['read', 'tool_search']);
    expect(runStart(['read', 'bash'], ['read', 'bash'])).toEqual(['read', 'bash']);
  });

  it('exposes a boolean sweep and runs one thorough review', async () => {
    const { runTool, getTool } = setup(repo);
    const main = vi.spyOn(cli, 'main').mockResolvedValue(0);
    expect(getTool()?.parameters).toMatchObject({ properties: { sweep: { type: 'boolean' } } });
    await runTool({ sweep: true });
    expect(main.mock.calls.map(([argv]) => argv)).toEqual([['--sweep']]);
    expect(getTool()!.renderCall!({ sweep: true }, fakeTheme(), {}).render(80)[0]).toContain('--sweep');
    expect(toolArgv({ threads: true, sweep: true })).toEqual(['threads']);
  });

  it('runs a review with animated widget, streams progress snapshots, and returns plain text plus details', async () => {
    const { runTool, spinnerUsed, tuiUsed, widgets, workingIndicatorCalls } = setup(repo);
    const { name, reply, updates } = await runTool({ base: 'main' });
    expect(name).toBe('secondlook');
    expect(spinnerUsed()).toBe(0);
    expect(tuiUsed()).toBe(0);
    expect(workingIndicatorCalls()).toBe(0);
    expect(widgets[0]).toMatchObject({ key: 'secondlook', options: { placement: 'aboveEditor' } });
    expect(widgets.at(-1)).toEqual({ key: 'secondlook', content: undefined, options: undefined });
    expect(updates.map((u) => u.text)).toEqual([
      'reviewing 1 file (general, edge-cases, integration)…',
      'reviewed 1 file (general, edge-cases, integration)',
    ]);
    expect(updates[0]?.details).toMatchObject({
      progress: { active: [{ stage: 'review', label: 'reviewing 1 file (general, edge-cases, integration)' }] },
    });
    expect(reply.content[0]?.text).toContain('Confidence  5/5  nothing blocking');
    expect(reply.content[0]?.text).not.toContain('\u001b');
    expect(reply.details).toMatchObject({ result: { score: 5 } });
  });

  it('cancels in-flight review sessions when AbortSignal aborts and cleans up widget and status', async () => {
    const controller = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    const { runTool, widgets, status } = setup(repo, {
      session: async (session) => {
        receivedSignal = session.signal;
        controller.abort();
        throw new Error('review cancelled');
      },
    });
    await expect(runTool({ base: 'main' }, { signal: controller.signal })).rejects.toThrow('review cancelled');
    expect(receivedSignal).toBe(controller.signal);
    expect(widgets.at(-1)).toEqual({ key: 'secondlook', content: undefined, options: undefined });
    expect(status.at(-1)).toBeUndefined();
  });

  it('keeps the remaining review widget mounted when overlapping runs finish out of order', async () => {
    const resolvers: ((value: { text: string }) => void)[] = [];
    const { runTool, widgets, status } = setup(repo, {
      session: () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    });

    const first = runTool({ base: 'main', quick: true });
    const second = runTool({ base: 'main', quick: true });
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));

    // Finish the second (top) run while the first is still running: widget should re-mount for run 1, not clear.
    resolvers[1]!({ text: '{"findings":[]}' });
    await second;
    expect(widgets.at(-1)?.content).toBeTypeOf('function');
    expect(status.at(-1)).toBeDefined();

    // Finish the first run: now widget and status clear completely.
    resolvers[0]!({ text: '{"findings":[]}' });
    await first;
    expect(widgets.at(-1)).toEqual({ key: 'secondlook', content: undefined, options: undefined });
    expect(status.at(-1)).toBeUndefined();
  });

  it('cleans up active timers and widgets on session_shutdown and is a no-op when idle', async () => {
    vi.useFakeTimers();
    let release: ((value: { text: string }) => void) | undefined;
    const { runTool, emit, widgets, status, renderRequests } = setup(repo, {
      session: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });

    // No-op when idle.
    emit('session_shutdown', { reason: 'quit' });
    expect(widgets).toHaveLength(0);
    expect(status).toHaveLength(0);

    const pending = runTool({ base: 'main', quick: true });
    await vi.advanceTimersByTimeAsync(150);
    const beforeShutdown = renderRequests();
    expect(beforeShutdown).toBeGreaterThan(0);

    emit('session_shutdown', { reason: 'reload' });
    expect(widgets.at(-1)).toEqual({ key: 'secondlook', content: undefined, options: undefined });
    expect(status.at(-1)).toBeUndefined();

    // Timer is stopped after shutdown.
    await vi.advanceTimersByTimeAsync(500);
    expect(renderRequests()).toBe(beforeShutdown);

    release?.({ text: '{"findings":[]}' });
    await pending;
  });
});

describe('branded tool and message renderers', () => {
  const sampleResult: Result = {
    version: 1,
    head: 'a7c550d2b4e19999999999999999999999999999',
    score: 3,
    findings: [
      {
        priority: 'P1',
        type: 'logic',
        path: 'src/auth/session.ts',
        line: 84,
        title: 'Expired token\u001b[31m accepted\u001b[0m',
        why: 'expiresAt is optional on legacy rows.\u001b]8;;https://evil.example\u0007',
        lens: 'general',
        check: 'Line 84 skips null expiry.',
      },
      {
        priority: 'P2',
        was: 'P1',
        type: 'logic',
        path: 'src/retry.ts',
        line: 12,
        title: 'Unbounded backoff',
        why: 'No cap on retry delay.',
        lens: 'general',
        check: 'Caller caps attempts at 3.',
      },
    ],
    dropped: [],
    coverage: { files: 4, reviewed: 4, cached: 0, failed: [] },
    files: [],
    tools: ['read', 'grep', 'find'],
    impact: {
      level: 4,
      band: 'high',
      by: 'model',
      reasons: [{ signal: 'sensitive-area', detail: 'src/auth/session.ts', from: 'signals' }],
      rubric: [{ category: 'impact', verdict: 3, label: 'high', why: 'Touches session auth.' }],
    },
    sources: ['AGENTS.md', '.greptile/config.json'],
    usage: { ms: 18200, runs: 3, tokens: 1200, usd: 0.02 },
  };

  const keyHint = (_id: string, desc: string) => `ctrl+o ${desc}`;
  const keyText = () => 'ctrl+o';

  it('shows one delta and preserves spaces in wrapped evidence, fixes and checks without terminal controls', () => {
    const { getMessageRenderer } = setup(repo);
    const finding = {
      ...sampleResult.findings[0]!,
      id: 'abcdef123456',
      why: 'This example should wrap before `a  b`\u001b[31m.\u001b]8;;bad\u0007',
      fix: 'Use `c  d`.',
      check: 'Found `e  f`.',
    };
    const result: Result = {
      ...sampleResult,
      findings: [finding],
      delta: { previousScore: 2, added: [finding.id], remaining: 0, notReported: ['previous finding'] },
    };
    const rows = getMessageRenderer('review')!(
      { role: 'custom', customType: 'review', content: '', display: true, details: { result } },
      { expanded: true, outputPad: 1, keyHint, keyText },
      fakeTheme(),
    )!.render(40);
    expect(rows.filter((row) => row.includes('0 fixed · 0 remaining'))).toHaveLength(1);
    const text = rows.join('\n');
    expect(text).toContain('abcdef12');
    expect(text).not.toContain('abcdef123456');
    expect(text).toContain('`a  b`.');
    expect(text).toContain('Fix: Use `c  d`.');
    expect(text).toContain('second look: Found `e  f`.');
    expect(rows.join('')).not.toMatch(/\p{Cc}|bad/u);
  });

  it('renders call summary, live partial progress, errors, and compact/expanded review cards safely', () => {
    const { getTool, getMessageRenderer } = setup(repo);
    const tool = getTool()!;
    const msgRenderer = getMessageRenderer('review')!;
    const theme = ansiTheme();

    // renderCall
    const callText = stripAnsi(
      tool.renderCall!({ pr: '42', post: 'inline', impact: 'model', fresh: true }, theme, {}).render(100).join('\n'),
    );
    expect(callText).toBe('(◑_◑) secondlook PR #42 --post=inline --impact=model --fresh');

    // renderResult (partial)
    const partialText = stripAnsi(
      tool.renderResult!(
        {
          content: [{ type: 'text', text: 'verifying 1 blocking finding…' }],
          details: {
            progress: {
              startedAt: Date.now() - 4200,
              initialLabel: 'starting',
              completed: [{ stage: 'review', label: 'reviewed 4 files (general)', state: 'done', ms: 3100 }],
              active: [{ stage: 'verify', label: 'verifying 1 blocking finding', startedAt: Date.now() - 1000 }],
            },
          },
        },
        { expanded: false, isPartial: true },
        theme,
        { isError: false, keyHint, keyText },
      )
        .render(100)
        .join('\n'),
    );
    expect(partialText).toContain('✓ reviewed 4 files (general)');
    expect(partialText).toContain('Taking a second look (verifying 1 blocking finding)');

    // renderResult (error)
    const errText = stripAnsi(
      tool.renderResult!(
        { content: [{ type: 'text', text: 'review cancelled' }], details: {} },
        { expanded: false, isPartial: false },
        theme,
        { isError: true, keyHint, keyText },
      )
        .render(100)
        .join('\n'),
    );
    expect(errText).toContain('(×_×) secondlook  review cancelled');

    // renderResult (compact blockers card + ANSI sanitization)
    const compactRaw = tool.renderResult!(
      { content: [{ type: 'text', text: 'plain' }], details: { result: sampleResult } },
      { expanded: false, isPartial: false },
      theme,
      { isError: false, keyHint, keyText },
    ).render(100);
    const compact = stripAnsi(compactRaw.join('\n'));
    expect(compact).toContain('(ಠ_ಠ)  3/5 hold up  1 blocking finding');
    expect(compact).toContain('a7c550d2b4e1 · 4/4 files · impact 4/5 high · 3 sessions · 18.2s');
    expect(compact).toContain(findingFingerprint(sampleResult.findings[0]!).slice(0, 8));
    expect(compact).toContain('P1  src/auth/session.ts:84  Expired token accepted [verified]');
    expect(compact).toContain('P2  src/retry.ts:12  Unbounded backoff (was P1)');
    expect(compact).toContain('ctrl+o to expand');
    // Untrusted ANSI/OSC escapes injected by model text were stripped.
    expect(compactRaw.join('\n')).not.toContain('\u001b[31m');
    expect(compactRaw.join('\n')).not.toContain('evil.example');

    // renderResult (expanded shows why, second look, rubric, rules)
    const expanded = stripAnsi(
      tool.renderResult!(
        { content: [{ type: 'text', text: 'plain' }], details: { result: sampleResult } },
        { expanded: true, isPartial: false },
        theme,
        { isError: false, keyHint, keyText },
      )
        .render(100)
        .join('\n'),
    );
    expect(expanded).toContain('expiresAt is optional on legacy rows.');
    expect(expanded).toContain('second look: Line 84 skips null expiry.');
    expect(expanded).toContain('Touches session auth.');
    expect(expanded).toContain('rules from: AGENTS.md, .greptile/config.json');

    // Clean 5/5 gets shades mascot + "ship it"
    const clean5 = stripAnsi(
      msgRenderer(
        {
          role: 'custom',
          customType: 'review',
          content: 'Confidence  5/5  nothing blocking',
          display: true,
          details: { result: { ...sampleResult, score: 5, findings: [], impact: undefined } },
        },
        { expanded: false, outputPad: 1, keyHint, keyText },
        theme,
      )!
        .render(80)
        .join('\n'),
    );
    expect(clean5).toContain('(⌐■_■)  5/5 ship it  nothing blocking');

    // Narrow width fits every line without overflowing visible columns and preserves background resets.
    const narrow = msgRenderer(
      {
        role: 'custom',
        customType: 'review',
        content: 'plain',
        display: true,
        details: { result: sampleResult },
      },
      { expanded: false, outputPad: 1, keyHint, keyText },
      theme,
    )!.render(40);
    for (const row of narrow) {
      expect(stripAnsi(row).length).toBeLessThanOrEqual(40);
      expect(row).not.toContain('\u001b[0m');
    }

    // Plain fallback (e.g. /review status) renders cleanly without details.result.
    const fallback = stripAnsi(
      msgRenderer(
        {
          role: 'custom',
          customType: 'review',
          content: 'no saved review for main',
          display: true,
        },
        { expanded: false, outputPad: 1, keyHint, keyText },
        theme,
      )!
        .render(80)
        .join('\n'),
    );
    expect(fallback).toContain('(◑_◑) secondlook  no saved review for main');
  });
});
