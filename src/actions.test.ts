import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { copyToClipboard, editorInvocation, fixWithPi, resolveRepoFile, splitCommand } from './actions.js';

let tempDir: string | undefined;
afterEach(async () => {
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
  tempDir = undefined;
});

describe('resolveRepoFile', () => {
  it('resolves repo-relative paths and blocks traversal outside cwd', () => {
    expect(resolveRepoFile('/repo', 'src/a.ts')).toBe('/repo/src/a.ts');
    expect(() => resolveRepoFile('/repo', '../secret.txt')).toThrow('outside repository');
    expect(() => resolveRepoFile('/repo', '/etc/passwd')).toThrow('outside repository');
    expect(() => resolveRepoFile('/repo', '.')).toThrow('outside repository');
  });
});

describe('splitCommand and editorInvocation', () => {
  it('splits quoted editor commands without a shell', () => {
    expect(splitCommand('code --wait')).toEqual(['code', '--wait']);
    expect(splitCommand('"/Applications/Visual Studio Code.app/code" -n')).toEqual([
      '/Applications/Visual Studio Code.app/code',
      '-n',
    ]);
  });

  it('builds appropriate line-jump flags for common editors', () => {
    expect(editorInvocation('nvim', '/repo/a.ts', 42)).toEqual({
      command: 'nvim',
      args: ['+42', '/repo/a.ts'],
    });
    expect(editorInvocation('code', '/repo/a.ts', 42)).toEqual({
      command: 'code',
      args: ['--wait', '--goto', '/repo/a.ts:42'],
    });
    expect(editorInvocation('code -w', '/repo/a.ts', 42)).toEqual({
      command: 'code',
      args: ['-w', '--goto', '/repo/a.ts:42'],
    });
    expect(editorInvocation('zed', '/repo/a.ts', 10)).toEqual({
      command: 'zed',
      args: ['--wait', '/repo/a.ts:10'],
    });
    expect(editorInvocation('hx', '/repo/a.ts', 7)).toEqual({
      command: 'hx',
      args: ['/repo/a.ts:7'],
    });
    expect(editorInvocation('custom-ed --flag', '/repo/a.ts', 7)).toEqual({
      command: 'custom-ed',
      args: ['--flag', '/repo/a.ts'],
    });
  });
});

describe.skipIf(process.platform === 'win32')('clipboard and pi invocation', () => {
  it('copies text through the platform clipboard command', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'secondlook-clip-'));
    const out = join(tempDir, 'copied.txt');
    const stubName = process.platform === 'darwin' ? 'pbcopy' : 'xclip';
    const stub = `#!/usr/bin/env node
const fs = require('node:fs');
let data = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (data += c));
process.stdin.on('end', () => fs.writeFileSync(${JSON.stringify(out)}, data));
`;
    await writeFile(join(tempDir, stubName), stub);
    await chmod(join(tempDir, stubName), 0o755);
    const prevPath = process.env['PATH'];
    process.env['PATH'] = `${tempDir}:${prevPath}`;
    try {
      await copyToClipboard('fix this bug', process.platform, {});
      expect(await readFile(out, 'utf8')).toBe('fix this bug');
    } finally {
      process.env['PATH'] = prevPath;
    }
  });

  it('launches pi interactively with -- before the prompt', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'secondlook-pi-'));
    const out = join(tempDir, 'args.json');
    const stub = `#!/usr/bin/env node
require('node:fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));
`;
    await writeFile(join(tempDir, 'pi'), stub);
    await chmod(join(tempDir, 'pi'), 0o755);
    const prevPath = process.env['PATH'];
    process.env['PATH'] = `${tempDir}:${prevPath}`;
    try {
      await fixWithPi(tempDir, 'Please fix item 1', { model: 'anthropic/claude-sonnet', thinking: 'high' });
      expect(JSON.parse(await readFile(out, 'utf8'))).toEqual([
        '--model',
        'anthropic/claude-sonnet',
        '--thinking',
        'high',
        '--',
        'Please fix item 1',
      ]);
    } finally {
      process.env['PATH'] = prevPath;
    }
  });

  it('falls back to claude when pi is not installed and guides the user when no CLI exists', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'secondlook-claude-fix-'));
    const out = join(tempDir, 'args.json');
    const stub = `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));\n`;
    await writeFile(join(tempDir, 'claude'), stub);
    await chmod(join(tempDir, 'claude'), 0o755);
    const prevPath = process.env['PATH'];
    process.env['PATH'] = tempDir;
    try {
      await fixWithPi(tempDir, 'Fix finding 1', { model: 'sonnet', thinking: 'high' });
      expect(JSON.parse(await readFile(out, 'utf8'))).toEqual([
        '--model',
        'sonnet',
        '--effort',
        'high',
        'Fix finding 1',
      ]);
      process.env['PATH'] = join(tempDir, 'empty');
      await expect(fixWithPi(tempDir, 'Fix finding 1')).rejects.toThrow(/secondlook fix --copy/);
    } finally {
      process.env['PATH'] = prevPath;
    }
  });
});
