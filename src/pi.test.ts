import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';
import type { Deps } from './cli.js';
import { argvOf, register, tokenize, toolArgv } from './pi.js';

type CommandHandler = (args: string, ctx: unknown) => Promise<void>;
type ToolExecute = (
  toolCallId: string,
  params: unknown,
  signal: AbortSignal | undefined,
  onUpdate: ((partial: { content: { type: string; text: string }[]; details: unknown }) => void) | undefined,
  ctx: unknown,
) => Promise<{ content: { type: string; text: string }[]; details: unknown }>;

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
  const sent: { customType: string; content: string; display: boolean }[] = [];
  const options: unknown[] = [];
  const waited: number[] = [];
  const notices: string[] = [];
  const status: (string | undefined)[] = [];
  const seen: { cwd?: string; argv: string[][] } = { argv: [] };
  let spinnerUsed = 0;
  let tuiUsed = 0;
  let handler: CommandHandler | undefined;
  let registeredTool: { name: string; execute: ToolExecute } | undefined;

  const pi = {
    registerCommand: (_name: string, opts: { handler: CommandHandler }) => (handler = opts.handler),
    registerTool: (def: { name: string; execute: ToolExecute }) => (registeredTool = def),
    sendMessage: (message: (typeof sent)[number], how?: unknown) => {
      sent.push(message);
      options.push(how);
    },
  };
  // SAFETY: register() touches only registerCommand, registerTool, and sendMessage, and the test supplies all three.
  register(pi as unknown as ExtensionAPI, (cwd) => {
    seen.cwd = cwd;
    return {
      cwd,
      gh: async () => '',
      git: async (args) => {
        seen.argv.push([...args]);
        return git(args);
      },
      session: async () => ({ text: '{"findings":[]}' }),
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
  const ctx = (hasUI: boolean) => ({
    cwd: '/work',
    hasUI,
    waitForIdle: async () => void waited.push(seen.argv.length),
    ui: { setStatus: (_key: string, text?: string) => status.push(text), notify: (text: string) => notices.push(text) },
  });
  const run = (args: string, hasUI = true): Promise<void> => {
    if (!handler) throw new Error('no command was registered');
    return handler(args, ctx(hasUI));
  };
  const runTool = async (params: unknown) => {
    if (!registeredTool) throw new Error('no tool was registered');
    const updates: string[] = [];
    const reply = await registeredTool.execute(
      'call-1',
      params,
      undefined,
      (u) => updates.push(u.content[0]?.text ?? ''),
      ctx(true),
    );
    return { reply, updates, name: registeredTool.name };
  };
  return {
    run,
    runTool,
    sent,
    options,
    waited,
    notices,
    status,
    seen,
    spinnerUsed: () => spinnerUsed,
    tuiUsed: () => tuiUsed,
  };
}

const repo: Deps['git'] = async (args) => {
  if (args[0] === 'rev-parse') return args[1] === '--show-toplevel' ? '/work\n' : `${'a'.repeat(40)}\n`;
  if (args[0] === 'merge-base') return `${'b'.repeat(40)}\n`;
  if (args.includes('diff')) return DIFF;
  if (args[0] === 'status') return '';
  throw new Error("Command failed: git cat-file\nfatal: path 'x' does not exist in 'b'");
};

describe('tokenize and argvOf', () => {
  it('handles quoted arguments, threads subcommand, bare PR numbers, PR URLs, and base refs', () => {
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
    expect(argvOf('--pr 12')).toEqual(['--pr', '12']);
    expect(argvOf('--base main')).toEqual(['--base', 'main']);
    expect(argvOf('')).toEqual([]);
  });

  it('builds CLI argv from typed tool parameters', () => {
    expect(toolArgv({ pr: '42', post: 'inline', impact: 'model', context: 'fix bug', verbose: true })).toEqual([
      '--pr',
      '42',
      '--post=inline',
      '--impact',
      'model',
      '--context=fix bug',
      '--verbose',
    ]);
    expect(toolArgv({ threads: true, pr: '42', post: 'summary' })).toEqual(['threads', '--pr', '42', '--post=summary']);
  });
});

describe('/review', () => {
  it('reviews in the session directory with live status updates, strips ANSI/spinner/TUI, and sends plain text', async () => {
    const { run, sent, options, waited, status, seen, spinnerUsed, tuiUsed } = setup(repo, {
      session: async ({ prompt }) => ({
        text: prompt.startsWith('Another reviewer')
          ? '{"verdicts":[{"n":1,"keep":true,"why":"Line 2 adds it."}]}'
          : '{"findings":[{"priority":"P1","path":"a.ts","line":2,"title":"Bug","why":"Breaks."}]}',
      }),
    });
    await run('main');
    expect(seen.cwd).toBe('/work');
    expect(seen.argv).toContainEqual(['merge-base', 'main', 'a'.repeat(40)]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ customType: 'review', display: true });
    expect(sent[0]?.content).toContain('Confidence  3/5  1 blocking finding');
    // Never leaks raw ANSI color escapes, stderr spinner bytes, or alt-screen TUI into Pi.
    expect(sent[0]?.content).not.toContain('\u001b');
    expect(spinnerUsed()).toBe(0);
    expect(tuiUsed()).toBe(0);
    // Without this a review that ends while the agent is busy is steered into that run.
    expect(options).toEqual([{ triggerTurn: false }]);
    // It waited for the turn to end before it looked at any file.
    expect(waited).toEqual([0]);
    expect(status[0]).toBe('secondlook: starting…');
    expect(status).toContain('secondlook: reviewing 1 file (general)…');
    expect(status).toContain('secondlook: verifying 1 blocking finding…');
    expect(status.at(-1)).toBeUndefined();
  });

  it('shows a failure as a notice, and sends nothing', async () => {
    const { run, sent, notices, status } = setup(async () => {
      throw new Error('fatal: not a git repository');
    });
    await run('');
    expect(notices).toEqual(['Review failed: fatal: not a git repository']);
    expect(sent).toHaveLength(0);
    expect(status.at(-1)).toBeUndefined();
  });

  it('lets the failure through when there is no UI to show it in', async () => {
    const { run, notices } = setup(async () => {
      throw new Error('fatal: not a git repository');
    });
    await expect(run('', false)).rejects.toThrow('not a git repository');
    expect(notices).toHaveLength(0);
  });
});

describe('secondlook Pi tool', () => {
  it('runs a review, streams progress updates, and returns plain text plus structured details', async () => {
    const { runTool, spinnerUsed, tuiUsed } = setup(repo);
    const { name, reply, updates } = await runTool({ base: 'main' });
    expect(name).toBe('secondlook');
    expect(spinnerUsed()).toBe(0);
    expect(tuiUsed()).toBe(0);
    expect(updates).toEqual(['reviewing 1 file (general)…']);
    expect(reply.content[0]?.text).toContain('Confidence  5/5  nothing blocking');
    expect(reply.content[0]?.text).not.toContain('\u001b');
    expect(reply.details).toMatchObject({ result: { score: 5 } });
  });
});
