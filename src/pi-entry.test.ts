import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { expect, it } from 'vitest';

// Real Pi extension loader, command dispatch, dialogs, and model registry. Both model routes terminate on loopback.
it(
  'runs /high-five in Pi RPC, fixes a falsey default and independently verifies the new diff',
  { timeout: 30000 },
  async () => {
    const home = mkdtempSync(join(tmpdir(), 'sl-pi-'));
    const cwd = join(home, 'repo');
    const source = join(cwd, 'default.cjs');
    const replacement = 'exports.port = config => config.port ?? 80;';
    const prompts: string[] = [];
    const server = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const request = JSON.parse(raw);
      const prompt = request.messages.at(-1).content;
      if (request.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const delta = { role: 'assistant', content: JSON.stringify({ line: replacement }) };
        res.end(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
        );
        return;
      }
      prompts.push(prompt);
      const finding = {
        path: 'default.cjs',
        line: 1,
        priority: 'P1',
        title: 'Zero port discarded',
        why: 'Port zero selects an ephemeral port.',
      };
      const reply = prompt.startsWith('Several reviewers')
        ? { findings: [{ n: 1, block: 99, mention: 99, why: 'Zero is falsey.' }] }
        : prompt.startsWith('An earlier review')
          ? { verdicts: [{ n: 1, keep: !prompt.includes(replacement), why: 'Read the operator.' }] }
          : { findings: prompt.includes('config.port || 80') ? [finding] : [] };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify(reply) } }] }));
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing fixture port');
      const baseUrl = `http://127.0.0.1:${address.port}/v1`;
      writeFileSync(
        join(home, 'models.json'),
        JSON.stringify({
          providers: { fixture: { baseUrl, api: 'openai-completions', apiKey: 'fake', models: [{ id: 'fix' }] } },
        }),
      );
      const env = {
        HOME: home,
        PATH: process.env['PATH'],
        PI_CODING_AGENT_DIR: home,
        SECONDLOOK_BACKEND: 'openai',
        OPENAI_BASE_URL: baseUrl,
        OPENAI_API_KEY: 'fake',
        GIT_CONFIG_GLOBAL: '/dev/null',
      };
      execFileSync('git', ['init', '-q', '-b', 'main', cwd], { env });
      writeFileSync(source, '// base\n');
      writeFileSync(
        join(cwd, 'default.test.cjs'),
        `require('node:test')('preserve zero',()=>require('node:assert').strictEqual(require('./default.cjs').port({port:0}),0));`,
      );
      execFileSync('git', ['add', '.'], { cwd, env });
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base'], {
        cwd,
        env,
      });
      writeFileSync(source, replacement.replace('??', '||') + '\n');
      const pi = spawn(
        process.execPath,
        [
          resolve('node_modules/@earendil-works/pi-coding-agent/dist/cli.js'),
          '--offline',
          '--no-session',
          '--mode',
          'rpc',
          '--approve',
          '-ne',
          '-e',
          resolve('src/pi.ts'),
          '--model',
          'fixture/fix',
        ],
        { cwd, env, timeout: 20000 },
      );
      const send = (cmd: object) => pi.stdin.write(JSON.stringify(cmd) + '\n');
      let report = '';
      let err = '';
      pi.stderr.on('data', (chunk) => (err += chunk));
      try {
        send({ type: 'get_commands' });
        for await (const line of createInterface({ input: pi.stdout })) {
          const event = JSON.parse(line);
          if (event.method === 'confirm') send({ type: 'extension_ui_response', id: event.id, confirmed: true });
          if (event.type !== 'response') continue;
          expect(event.success, JSON.stringify(event)).toBe(true);
          if (event.command === 'get_commands') {
            expect(event.data.commands, err).toContainEqual(
              expect.objectContaining({ name: 'high-five', source: 'extension' }),
            );
            send({ type: 'prompt', message: '/high-five' });
          } else if (event.command === 'prompt') send({ type: 'get_messages' });
          else if (event.command === 'get_messages') {
            report = event.data.messages.at(-1)?.content;
            break;
          }
        }
      } finally {
        pi.kill();
      }
      expect(report, err).toContain('Review 1: 4/5');
      expect(report).toContain('0 passed, 1 failed');
      expect(report).toContain('1 passed, 0 failed');
      expect(report).toContain('Review 2: 5/5');
      expect(readFileSync(source, 'utf8')).toBe(replacement + '\n');
      expect(prompts.filter((s) => s.includes(replacement))).toHaveLength(4);
      execFileSync(process.execPath, ['--test'], { cwd, env });
    } finally {
      server.close();
      rmSync(home, { recursive: true, force: true });
    }
  },
);
