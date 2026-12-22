import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  anthropicSession,
  claudeArgs,
  claudeReply,
  codexArgs,
  codexReply,
  commandExists,
  DEFAULT_ANTHROPIC_MODEL,
  DEFAULT_OPENAI_MODEL,
  executeRepoTool,
  modelSettings,
  openaiSession,
  parseBackend,
  piArgs,
  piReply,
  resolveBackend,
  resolveInteractiveAgent,
  reviewSettings,
  runBackendSession,
} from './backends.js';

const temps: string[] = [];

async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  while (temps.length > 0) {
    const dir = temps.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('parseBackend & resolveBackend', () => {
  it('parses valid backend names and rejects unknown values', () => {
    expect(parseBackend(undefined)).toBeUndefined();
    expect(parseBackend('  ')).toBeUndefined();
    expect(parseBackend('auto')).toBe('auto');
    expect(parseBackend('CLAUDE')).toBe('claude');
    expect(parseBackend('openai')).toBe('openai');
    expect(() => parseBackend('unknown')).toThrow(
      '--backend takes auto or one of pi, claude, codex, anthropic, openai',
    );
  });

  it('auto-detects in priority order: pi > claude > codex > anthropic > openai', () => {
    const none = () => false;
    const only = (cmd: string) => (each: string) => each === cmd;

    expect(resolveBackend('auto', { env: { ANTHROPIC_API_KEY: 'k' }, hasCommand: () => true })).toBe('pi');
    expect(resolveBackend('auto', { env: { ANTHROPIC_API_KEY: 'k' }, hasCommand: only('claude') })).toBe('claude');
    expect(resolveBackend('auto', { env: { OPENAI_API_KEY: 'k' }, hasCommand: only('codex') })).toBe('codex');
    expect(
      resolveBackend('auto', { env: { ANTHROPIC_API_KEY: 'sk-ant', OPENAI_API_KEY: 'sk-oai' }, hasCommand: none }),
    ).toBe('anthropic');
    expect(resolveBackend('auto', { env: { OPENAI_API_KEY: 'sk-oai' }, hasCommand: none })).toBe('openai');
    expect(resolveBackend('auto', { env: { OPENAI_BASE_URL: 'http://localhost:11434/v1' }, hasCommand: none })).toBe(
      'openai',
    );
  });

  it('gives clear setup instructions when no backend is available', () => {
    expect(() => resolveBackend('auto', { env: {}, hasCommand: () => false })).toThrow(/ANTHROPIC_API_KEY/);
    expect(() => resolveBackend('pi', { env: {}, hasCommand: () => false })).toThrow(
      /@earendil-works\/pi-coding-agent/,
    );
    expect(() => resolveBackend('anthropic', { env: {}, hasCommand: () => false })).toThrow(/ANTHROPIC_API_KEY/);
    expect(() => resolveBackend('openai', { env: {}, hasCommand: () => false })).toThrow(/OPENAI_API_KEY/);
  });

  it('checks executables on PATH via commandExists and picks interactive agents', async () => {
    if (process.platform === 'win32') return;
    const binDir = await makeTemp('secondlook-path-');
    await writeFile(join(binDir, 'claude'), '#!/usr/bin/env bash\nexit 0\n');
    await chmod(join(binDir, 'claude'), 0o755);
    expect(commandExists('claude', { PATH: binDir })).toBe(true);
    expect(commandExists('pi', { PATH: binDir })).toBe(false);
    expect(resolveInteractiveAgent(undefined, { env: { PATH: binDir } })).toBe('claude');
    expect(resolveInteractiveAgent('pi', { env: { PATH: binDir } })).toBeUndefined();
  });
});

describe('saved review settings', () => {
  const saved = { backend: 'codex', model: 'test-v1' } as const;
  const env = { SECONDLOOK_BACKEND: 'claude', SECONDLOOK_MODEL: 'sonnet' };
  it('prefers flags over environment over disk, without mixing models across backends', () => {
    expect(modelSettings(saved, {}, {})).toEqual(saved);
    expect(modelSettings(saved, {}, env)).toEqual({ backend: 'claude', model: 'sonnet' });
    expect(modelSettings(saved, { model: 'opus' }, env)).toEqual({ backend: 'claude', model: 'opus' });
    expect(modelSettings(saved, { backend: 'openai' }, env)).toEqual({ backend: 'openai' });
    expect(modelSettings(saved, { backend: 'codex' }, env)).toEqual(saved);
    expect(modelSettings(saved, { backend: 'claude', model: 'haiku' }, env)).toEqual({
      backend: 'claude',
      model: 'haiku',
    });
    expect(modelSettings(saved, {}, { SECONDLOOK_MODEL: 'test-v2' })).toEqual({ ...saved, model: 'test-v2' });
    expect(() => modelSettings(saved, { backend: '' }, {})).toThrow(/backend/);
    expect(() => modelSettings(saved, { model: '  ' }, {})).toThrow(/model/);
  });

  it('pins auto and direct API defaults even if the environment changes between sessions', () => {
    const runtime = { hasCommand: () => false, env: { OPENAI_API_KEY: 'fake', OPENAI_MODEL: 'custom' } };
    const pinned = reviewSettings({ backend: 'auto' }, runtime);
    runtime.env.OPENAI_MODEL = 'another';
    expect(pinned).toEqual({ backend: 'openai', model: 'custom' });
    expect(reviewSettings({ backend: 'anthropic' }, runtime)).toEqual({
      backend: 'anthropic',
      model: DEFAULT_ANTHROPIC_MODEL,
    });
    expect(reviewSettings(saved, { hasCommand: () => true })).toEqual(saved);
  });

  it('never switches to pi when a named backend is missing or the API fails', async () => {
    const requested: string[] = [];
    const session = { cwd: '/', prompt: 'review', tools: [], thinking: undefined, ...saved };
    const runtime = {
      hasCommand: (cmd: string) => {
        requested.push(cmd);
        return cmd === 'pi';
      },
      env: {},
    };
    await expect(runBackendSession(session, runtime)).rejects.toThrow(/codex/);
    await expect(runBackendSession({ ...session, backend: 'openai' }, runtime)).rejects.toThrow(/OPENAI_API_KEY/);
    expect(requested).toEqual(['codex']);
  });
});

describe('CLI argument builders', () => {
  it('builds isolated pi arguments', () => {
    expect(piArgs({ tools: ['read', 'grep', 'find'], model: 'anthropic/sonnet', thinking: 'high' })).toEqual([
      '-p',
      '--mode',
      'json',
      '--no-session',
      '--no-extensions',
      '--no-skills',
      '--no-prompt-templates',
      '--no-context-files',
      '--system-prompt',
      '',
      '--append-system-prompt',
      '',
      '--no-mcp',
      '--no-approve',
      '--tools',
      'read,grep,find',
      '--model',
      'anthropic/sonnet',
      '--thinking',
      'high',
    ]);
    expect(piArgs({ tools: [], model: undefined, thinking: undefined })).toContain('--no-tools');
  });

  it('builds isolated read-only claude arguments', () => {
    const withTools = claudeArgs({ tools: ['read', 'grep', 'find'], model: 'sonnet', thinking: 'medium' });
    expect(withTools).toContain('-p');
    expect(withTools).toContain('--output-format');
    expect(withTools).toContain('json');
    expect(withTools).toContain('--no-session-persistence');
    expect(withTools).toContain('--setting-sources');
    expect(withTools[withTools.indexOf('--setting-sources') + 1]).toBe('');
    expect(withTools).toContain('--strict-mcp-config');
    expect(withTools).toContain('--disable-slash-commands');
    expect(withTools).toContain('--permission-mode');
    expect(withTools[withTools.indexOf('--permission-mode') + 1]).toBe('dontAsk');
    expect(withTools[withTools.indexOf('--tools') + 1]).toBe('Read,Grep,Glob');
    expect(withTools[withTools.indexOf('--allowedTools') + 1]).toBe('Read,Grep,Glob');
    expect(withTools[withTools.indexOf('--model') + 1]).toBe('sonnet');
    expect(withTools[withTools.indexOf('--effort') + 1]).toBe('medium');

    const noTools = claudeArgs({ tools: [], model: undefined, thinking: 'off' });
    expect(noTools[noTools.indexOf('--tools') + 1]).toBe('');
    expect(noTools).not.toContain('--allowedTools');
    expect(noTools).not.toContain('--effort');
  });

  it('builds isolated read-only codex arguments', () => {
    const args = codexArgs({ cwd: '/repo', model: 'gpt-5.4', thinking: 'high' });
    expect(args).toEqual([
      'exec',
      '--sandbox',
      'read-only',
      '--ephemeral',
      '--ignore-user-config',
      '--ignore-rules',
      '-c',
      'project_doc_max_bytes=0',
      '--json',
      '--color',
      'never',
      '--skip-git-repo-check',
      '-C',
      '/repo',
      '-m',
      'gpt-5.4',
      '-c',
      'model_reasoning_effort=high',
      '-',
    ]);
  });
});

describe('CLI replies', () => {
  it('attributes Pi tokens and tool calls once per completed assistant message', () => {
    const call = { type: 'toolCall', name: 'read', arguments: { path: 'private.ts' } };
    const message = {
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'private' }, call, call],
      usage: { input: 10, output: 3, cacheRead: 0, cacheWrite: 20, totalTokens: 33, cost: { total: 0.01 } },
    };
    const stdout = [
      { type: 'message_end', message },
      { type: 'turn_end', message },
      { type: 'message_end', message: { role: 'toolResult', content: [] } },
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'ok' }],
          usage: { input: 4, output: 2, cacheRead: 30, cacheWrite: 0, totalTokens: 36, cost: { total: 0.02 } },
        },
      },
    ];
    expect(piReply(stdout.map((event) => JSON.stringify(event)).join('\n'))).toStrictEqual({
      text: 'ok',
      usage: {
        tokens: 69,
        usd: 0.03,
        breakdown: { input: 14, output: 5, cacheRead: 30, cacheWrite: 20, turns: 2, toolCalls: 2 },
      },
    });
  });

  it('keeps Pi totals without partial or inconsistent attribution', () => {
    const usage = { input: 4, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 5 };
    const line = (fields: object, content: unknown) =>
      JSON.stringify({ type: 'message_end', message: { role: 'assistant', usage: fields, content } });
    const final = line(usage, [{ type: 'text', text: 'ok' }]);
    for (const first of [
      line({ ...usage, cacheRead: undefined }, []),
      line({ ...usage, input: 6, output: -1 }, []),
      line({ ...usage, input: 3 }, []),
      line(usage, undefined),
      line(usage, [null]),
    ]) {
      expect(piReply(`${first}\n${final}`).usage).toStrictEqual({ tokens: 10 });
    }
  });

  it('reports Pi provider/model and only complete usage totals', () => {
    const line = (usage: unknown) =>
      JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          provider: 'openai-codex',
          model: 'gpt-5.4',
          thinkingLevel: 'high',
          content: [{ type: 'text', text: 'ok' }],
          usage,
        },
      });
    const reply = line({ totalTokens: 12, cost: { total: 0.03 } });
    expect(piReply(reply)).toStrictEqual({
      text: 'ok',
      reportedModel: 'openai-codex/gpt-5.4',
      reportedThinking: 'high',
      usage: { tokens: 12, usd: 0.03 },
    });
    expect(piReply(`${line({ totalTokens: 5 })}\n${reply}`).usage).toStrictEqual({ tokens: 17 });
    expect(piReply(`${line(undefined)}\n${reply}`)).not.toHaveProperty('usage');
  });

  it('keeps explicit zeros, omits ambiguous Claude models and rejects unsafe metadata', () => {
    const parse = (fields: object) => claudeReply(JSON.stringify({ result: 'ok', ...fields }));
    expect(
      parse({ model: 'claude-opus-4-6', total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 } }),
    ).toStrictEqual({
      text: 'ok',
      reportedModel: 'claude-opus-4-6',
      usage: { tokens: 0, usd: 0 },
    });
    expect(parse({ modelUsage: { opus: {}, haiku: {} }, total_cost_usd: 0.01 })).toStrictEqual({
      text: 'ok',
      usage: { usd: 0.01 },
    });
    expect(
      parse({ model: 'opus\x1b[2J', effort: 'low\n', total_cost_usd: -1, usage: { input_tokens: 0 } }),
    ).toStrictEqual({ text: 'ok' });
  });

  it('parses claude JSON output, token totals, cost, warnings, and errors', () => {
    const ok = JSON.stringify({
      subtype: 'success',
      is_error: false,
      result: '{"findings":[]}',
      modelUsage: { 'claude-sonnet-4-5-20250929': { costUSD: 0.042 } },
      total_cost_usd: 0.042,
      usage: { input_tokens: 100, output_tokens: 25, cache_creation_input_tokens: 10, cache_read_input_tokens: 5 },
    });
    const expected = {
      text: '{"findings":[]}',
      reportedModel: 'claude-sonnet-4-5-20250929',
      usage: { tokens: 140, usd: 0.042 },
    };
    expect(claudeReply(ok)).toStrictEqual(expected);
    expect(claudeReply(`warning line\n${ok}`)).toStrictEqual(expected);
    expect(claudeReply(JSON.stringify({ subtype: 'success', structured_output: { findings: [] } })).text).toBe(
      '{"findings":[]}',
    );
    expect(() => claudeReply(JSON.stringify({ is_error: true, result: 'rate limited' }))).toThrow('rate limited');
    expect(() => claudeReply(JSON.stringify({ subtype: 'error_max_turns' }))).toThrow('error_max_turns');
    expect(() => claudeReply(JSON.stringify({ subtype: 'success', result: '' }))).toThrow('claude gave no reply');
  });

  it('parses codex JSONL stream keeping the final agent message and cumulative usage', () => {
    const stream = [
      JSON.stringify({ type: 'thread.started', thread_id: 't1', model: 'gpt-5.3-codex', reasoning_effort: 'medium' }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Checking callers...' } }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 20 } }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '{"findings":[]}' } }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 250, output_tokens: 50 } }),
    ].join('\n');
    expect(codexReply(stream)).toStrictEqual({
      text: '{"findings":[]}',
      reportedModel: 'gpt-5.3-codex',
      reportedThinking: 'medium',
      usage: { tokens: 300 },
    });

    const legacy = JSON.stringify({
      type: 'item.completed',
      item: { item_type: 'assistant_message', text: '{"verdicts":[]}' },
    });
    expect(codexReply(legacy)).toStrictEqual({ text: '{"verdicts":[]}' });

    const failed = JSON.stringify({ type: 'turn.failed', error: { message: 'quota exceeded' } });
    expect(() => codexReply(failed)).toThrow('quota exceeded');
    expect(() => codexReply(JSON.stringify({ type: 'thread.started' }))).toThrow('codex gave no reply');
  });
});

describe('executeRepoTool (repo-confined read-only tools)', () => {
  it('reads, greps, and finds inside a git repo while blocking path traversal, symlinks, and flag injection', async () => {
    const outside = await makeTemp('secondlook-outside-');
    const secretFile = join(outside, 'secret.txt');
    await writeFile(secretFile, 'TOP_SECRET_VALUE\n');

    const repo = await makeTemp('secondlook-repo-');
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    await mkdir(join(repo, 'src'), { recursive: true });
    await writeFile(join(repo, 'src/auth.ts'), 'export function check() {\n  return -1;\n}\n');
    await writeFile(join(repo, 'src/notes.md'), 'hello world\n');
    await symlink(secretFile, join(repo, 'src/escape.txt'));
    execFileSync('git', ['add', 'src/auth.ts', 'src/notes.md'], { cwd: repo, stdio: 'ignore' });

    const readOut = await executeRepoTool(repo, 'read', { path: 'src/auth.ts', offset: 2, limit: 1 });
    expect(readOut).toContain('2:   return -1;');
    expect(readOut).toContain('more lines');

    expect(await executeRepoTool(repo, 'read', { path: '../secret.txt' })).toContain('escapes repository root');
    expect(await executeRepoTool(repo, 'read', { path: secretFile })).toContain('must be relative');
    expect(await executeRepoTool(repo, 'read', { path: 'src/escape.txt' })).toContain(
      'symlink escapes repository root',
    );
    expect(await executeRepoTool(repo, 'read', { path: 'src' })).toContain('is a directory');

    // Pattern starting with `-` must not be interpreted as a git grep option.
    const grepDash = await executeRepoTool(repo, 'grep', { pattern: '-1', literal: true });
    expect(grepDash).toContain('src/auth.ts:2:  return -1;');

    const grepMiss = await executeRepoTool(repo, 'grep', { pattern: 'NON_EXISTENT_SYMBOL' });
    expect(grepMiss).toBe('No matches found.');
    expect(await executeRepoTool(repo, 'grep', { pattern: 'x', path: '..' })).toContain('escapes repository root');

    expect(await executeRepoTool(repo, 'find', { pattern: '*.ts' })).toBe('src/auth.ts');
    expect(await executeRepoTool(repo, 'find', { pattern: 'notes' })).toBe('src/notes.md');
    expect(await executeRepoTool(repo, 'find', { path: '..' })).toContain('escapes repository root');
  });
});

describe('direct API sessions (anthropic & openai)', () => {
  describe.each(['anthropic', 'openai'] as const)('%s tool permissions', (backend) => {
    it.each([{ tools: [] }, { tools: ['find'] }] as const)('denies read with tools=$tools', async ({ tools }) => {
      const cwd = await makeTemp('secondlook-tools-');
      await writeFile(join(cwd, 'app.ts'), 'fixture marker');
      const requests: string[] = [];
      const reply = await runBackendSession(
        { backend, cwd, tools, prompt: 'review', model: undefined, thinking: undefined },
        {
          env: { ANTHROPIC_API_KEY: 'test', OPENAI_API_KEY: 'test' },
          fetch: async (_url, init) => {
            requests.push(String(init?.body));
            if (requests.length === 1) {
              const input = { path: 'app.ts' };
              if (backend === 'anthropic') {
                return Response.json({
                  stop_reason: 'tool_use',
                  content: [{ type: 'tool_use', id: 'c1', name: 'read', input }],
                });
              }
              const fn = { name: 'read', arguments: JSON.stringify(input) };
              const call = { id: 'c1', type: 'function', function: fn };
              return Response.json({ choices: [{ message: { tool_calls: [call] } }] });
            }
            return backend === 'anthropic'
              ? Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] })
              : Response.json({ choices: [{ message: { content: 'done' } }] });
          },
        },
      );
      expect(reply.text).toBe('done');
      expect(requests.some((body) => body.includes('fixture marker'))).toBe(false);
      expect(requests[1]).toContain('Error: tool not enabled');
    });
  });

  it('runs Anthropic Messages API with tool loop, thinking config, retry, and summed token usage', async () => {
    const repo = await makeTemp('secondlook-ant-');
    await writeFile(join(repo, 'app.ts'), 'export const answer = 42;\n');

    const calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
    let attempt = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      attempt += 1;
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string>, body });
      if (attempt === 1) {
        return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
          status: 429,
          headers: { 'retry-after': '0.01' },
        });
      }
      if (attempt === 2) {
        return new Response(
          JSON.stringify({
            stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 'tu_1', name: 'read', input: { path: 'app.ts' } }],
            usage: { input_tokens: 100, output_tokens: 20 },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          model: 'claude-opus-4-6',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '{"findings":[]}' }],
          usage: { input_tokens: 150, output_tokens: 30, cache_read_input_tokens: 10 },
        }),
        { status: 200 },
      );
    };

    const reply = await anthropicSession(
      {
        prompt: 'review this diff',
        tools: ['read', 'grep', 'find'],
        cwd: repo,
        model: undefined,
        thinking: 'medium',
      },
      {
        env: { ANTHROPIC_API_KEY: 'sk-ant-test', ANTHROPIC_BASE_URL: 'https://proxy.example/' },
        fetch: mockFetch,
      },
    );

    expect(reply).toStrictEqual({ text: '{"findings":[]}', reportedModel: 'claude-opus-4-6', usage: { tokens: 310 } });
    expect(calls).toHaveLength(3);
    expect(calls[0]?.url).toBe('https://proxy.example/v1/messages');
    expect(calls[0]?.headers['x-api-key']).toBe('sk-ant-test');
    expect(calls[0]?.body['model']).toBe(DEFAULT_ANTHROPIC_MODEL);
    expect(calls[0]?.body['thinking']).toEqual({ type: 'adaptive' });
    expect(calls[0]?.body['output_config']).toEqual({ effort: 'medium' });
    const thirdMessages = calls[2]?.body['messages'] as { role: string; content: unknown }[];
    expect(JSON.stringify(thirdMessages.at(-1))).toContain('1: export const answer = 42;');

    // Legacy Claude 4.5 uses manual budget_tokens instead of adaptive thinking.
    const legacyBodies: Record<string, unknown>[] = [];
    const legacy = await anthropicSession(
      { prompt: 'review', tools: [], cwd: repo, model: 'claude-sonnet-4-5', thinking: 'low' },
      {
        env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
        fetch: async (_input, init) => {
          legacyBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
          return new Response(
            JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: '{"findings":[]}' }] }),
            { status: 200 },
          );
        },
      },
    );
    expect(legacy).toStrictEqual({ text: '{"findings":[]}' });
    expect(legacyBodies[0]?.['thinking']).toEqual({ type: 'enabled', budget_tokens: 2048 });
    expect(legacyBodies[0]?.['output_config']).toBeUndefined();
  });

  it('runs OpenAI Chat Completions API with tool loop, malformed-arg recovery, and keyless local base URL', async () => {
    const repo = await makeTemp('secondlook-oai-');
    await writeFile(join(repo, 'index.ts'), 'export const ok = true;\n');

    const calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
    let turn = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      turn += 1;
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string>, body });
      if (turn === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    { id: 'c1', type: 'function', function: { name: 'read', arguments: '{"path":"index.ts"}' } },
                    { id: 'c2', type: 'function', function: { name: 'read', arguments: '{not-json' } },
                  ],
                },
              },
            ],
            usage: { total_tokens: 120 },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '{"findings":[]}' } }],
          model: 'gpt-5.4-2026-03-05',
          reasoning_effort: 'low',
          usage: { prompt_tokens: 160, completion_tokens: 20 },
        }),
        { status: 200 },
      );
    };

    const reply = await openaiSession(
      {
        prompt: 'review this diff',
        tools: ['read'],
        cwd: repo,
        model: undefined,
        thinking: 'high',
      },
      {
        env: { OPENAI_BASE_URL: 'http://localhost:11434/v1/' },
        fetch: mockFetch,
      },
    );

    expect(reply).toStrictEqual({
      text: '{"findings":[]}',
      reportedModel: 'gpt-5.4-2026-03-05',
      reportedThinking: 'low',
      usage: { tokens: 300 },
    });
    expect(calls[0]?.url).toBe('http://localhost:11434/v1/chat/completions');
    expect(calls[0]?.headers['authorization']).toBeUndefined();
    expect(calls[0]?.body['model']).toBe(DEFAULT_OPENAI_MODEL);
    // Custom base URLs omit reasoning_effort to avoid breaking OpenAI-compatible servers.
    expect(calls[0]?.body['reasoning_effort']).toBeUndefined();
    const secondMessages = calls[1]?.body['messages'] as { role: string; tool_call_id?: string; content?: string }[];
    expect(secondMessages.find((m) => m.tool_call_id === 'c1')?.content).toContain('1: export const ok = true;');
    expect(secondMessages.find((m) => m.tool_call_id === 'c2')?.content).toContain('not valid JSON');
  });
});

describe.skipIf(process.platform === 'win32')('CLI subprocess backends strip GitHub tokens', () => {
  it('strips GH_TOKEN and GITHUB_TOKEN when spawning claude and codex', async () => {
    const binDir = await makeTemp('secondlook-cli-bins-');
    const repo = await makeTemp('secondlook-cli-repo-');

    const fakeClaude = `#!/usr/bin/env bash
cat >/dev/null
cat <<'EOF'
{"subtype":"success","is_error":false,"result":"{\\"findings\\":[]}","total_cost_usd":0.02,"usage":{"input_tokens":50,"output_tokens":10}}
EOF
echo "seen:\${GH_TOKEN:-none}:\${GITHUB_TOKEN:-none}" > "${binDir}/claude.env"
`;
    const fakeCodex = `#!/usr/bin/env bash
cat >/dev/null
cat <<'EOF'
{"type":"item.completed","item":{"type":"agent_message","text":"{\\"findings\\":[]}"}}
{"type":"turn.completed","usage":{"input_tokens":40,"output_tokens":15}}
EOF
echo "seen:\${GH_TOKEN:-none}:\${GITHUB_TOKEN:-none}" > "${binDir}/codex.env"
`;
    await writeFile(join(binDir, 'claude'), fakeClaude);
    await writeFile(join(binDir, 'codex'), fakeCodex);
    await chmod(join(binDir, 'claude'), 0o755);
    await chmod(join(binDir, 'codex'), 0o755);

    const env = {
      PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
      GH_TOKEN: 'ghs_secret',
      GITHUB_TOKEN: 'ghs_secret',
    };

    const claudeRes = await runBackendSession(
      { prompt: 'review', tools: ['read'], cwd: repo, model: undefined, thinking: 'medium', backend: 'claude' },
      { env },
    );
    expect(claudeRes).toEqual({ text: '{"findings":[]}', usage: { tokens: 60, usd: 0.02 } });

    const codexRes = await runBackendSession(
      { prompt: 'review', tools: ['read'], cwd: repo, model: undefined, thinking: 'medium', backend: 'codex' },
      { env },
    );
    expect(codexRes).toStrictEqual({ text: '{"findings":[]}', usage: { tokens: 55 } });

    const { readFile } = await import('node:fs/promises');
    expect((await readFile(join(binDir, 'claude.env'), 'utf8')).trim()).toBe('seen:none:none');
    expect((await readFile(join(binDir, 'codex.env'), 'utf8')).trim()).toBe('seen:none:none');
  });
});
