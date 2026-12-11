import { spawn } from 'node:child_process';
import { basename, isAbsolute, relative, resolve as resolvePath } from 'node:path';
import { resolveInteractiveAgent, type BackendChoice } from './backends.js';

/** Resolve a repository-relative finding path while blocking path traversal outside `cwd`. */
export function resolveRepoFile(cwd: string, filePath: string): string {
  const root = resolvePath(cwd);
  const full = resolvePath(root, filePath);
  const rel = relative(root, full);
  if (!rel || rel === '..' || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(rel)) {
    throw new Error(`refusing to open path outside repository: "${filePath}"`);
  }
  return full;
}

/** Split an editor command string (e.g. `code --wait` or `"/path/with spaces/zed"`) without a shell. */
export function splitCommand(input: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  let hasToken = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i] ?? '';
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        current += input[++i] ?? '';
      } else if (ch === quote) {
        quote = undefined;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < input.length) {
      hasToken = true;
      current += input[++i] ?? '';
    } else if (ch === '"' || ch === "'") {
      hasToken = true;
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        out.push(current);
        current = '';
        hasToken = false;
      }
    } else {
      hasToken = true;
      current += ch;
    }
  }
  if (hasToken) out.push(current);
  return out;
}

const GOTO_EDITORS = new Set(['code', 'code-insiders', 'cursor', 'windsurf', 'codium']);
const WAIT_COLON_EDITORS = new Set(['zed', 'subl']);
const COLON_EDITORS = new Set(['hx', 'helix', 'micro']);
const PLUS_LINE_EDITORS = new Set(['vim', 'nvim', 'vi', 'nano', 'emacs', 'emacsclient', 'kak', 'joe', 'mcedit']);

/** Build argv for opening `absPath` at `line` in the configured `$VISUAL` / `$EDITOR`. */
export function editorInvocation(
  editorCmd: string,
  absPath: string,
  line: number,
): { command: string; args: string[] } {
  const tokens = splitCommand(editorCmd.trim());
  const command = tokens[0];
  if (!command) throw new Error('no editor configured (set $VISUAL or $EDITOR)');
  const baseArgs = tokens.slice(1);
  const safeLine = Math.max(1, Math.floor(line));
  const bin = basename(command)
    .toLowerCase()
    .replace(/\.(exe|cmd|bat)$/i, '');
  const hasWait = baseArgs.includes('--wait') || baseArgs.includes('-w');

  if (GOTO_EDITORS.has(bin)) {
    return {
      command,
      args: [...baseArgs, ...(hasWait ? [] : ['--wait']), '--goto', `${absPath}:${safeLine}`],
    };
  }
  if (WAIT_COLON_EDITORS.has(bin)) {
    return {
      command,
      args: [...baseArgs, ...(hasWait ? [] : ['--wait']), `${absPath}:${safeLine}`],
    };
  }
  if (COLON_EDITORS.has(bin)) {
    return { command, args: [...baseArgs, `${absPath}:${safeLine}`] };
  }
  if (PLUS_LINE_EDITORS.has(bin)) {
    return { command, args: [...baseArgs, `+${safeLine}`, absPath] };
  }
  return { command, args: [...baseArgs, absPath] };
}

function runInteractive(command: string, args: readonly string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], { cwd, stdio: 'inherit' });
    child.on('error', (error) => reject(new Error(`could not start ${command}: ${error.message}`)));
    child.on('close', (code, signal) => {
      if (code === 0 || code === null) resolve();
      else reject(new Error(`${command} ${signal ? `stopped by ${signal}` : `exited with ${code}`}`));
    });
  });
}

/** Open a repository file at `line` in `$VISUAL` or `$EDITOR` (falling back to `vi`). */
export async function openInEditor(
  cwd: string,
  filePath: string,
  line: number,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const absPath = resolveRepoFile(cwd, filePath);
  const configured = env['VISUAL']?.trim() || env['EDITOR']?.trim() || 'vi';
  const { command, args } = editorInvocation(configured, absPath, line);
  await runInteractive(command, args, cwd);
}

/** Launch an interactive coding CLI (`pi`, `claude`, or `codex`) in `cwd` seeded with a fix prompt for selected findings. */
export async function fixWithPi(
  cwd: string,
  prompt: string,
  options: { model?: string; thinking?: string; backend?: BackendChoice } = {},
): Promise<void> {
  const agent = resolveInteractiveAgent(options.backend);
  if (!agent) {
    throw new Error(
      'no interactive coding CLI found (`pi`, `claude`, or `codex`). Use `secondlook fix --copy`, `--print`, or `--editor` instead.',
    );
  }
  if (agent === 'claude') {
    const effort =
      options.thinking && ['low', 'medium', 'high', 'xhigh', 'max'].includes(options.thinking.toLowerCase())
        ? options.thinking.toLowerCase()
        : undefined;
    const args = [
      ...(options.model ? ['--model', options.model] : []),
      ...(effort ? ['--effort', effort] : []),
      prompt,
    ];
    await runInteractive('claude', args, cwd);
    return;
  }
  if (agent === 'codex') {
    const args = [...(options.model ? ['-m', options.model] : []), prompt];
    await runInteractive('codex', args, cwd);
    return;
  }
  const args = [
    ...(options.model ? ['--model', options.model] : []),
    ...(options.thinking ? ['--thinking', options.thinking] : []),
    '--',
    prompt,
  ];
  await runInteractive('pi', args, cwd);
}

function clipboardCommands(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): readonly { command: string; args: readonly string[] }[] {
  if (platform === 'darwin') return [{ command: 'pbcopy', args: [] }];
  if (platform === 'win32') return [{ command: 'clip', args: [] }];
  return [
    ...(env['WAYLAND_DISPLAY'] ? [{ command: 'wl-copy', args: [] }] : []),
    { command: 'xclip', args: ['-selection', 'clipboard'] },
    { command: 'xsel', args: ['--clipboard', '--input'] },
  ];
}

function writeStdin(command: string, args: readonly string[], text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], { stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.on('error', (error) => reject(error));
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `${command} exited with ${code}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(text, 'utf8');
  });
}

/** Copy text to the system clipboard using platform-native tools (`pbcopy`, `wl-copy`, `xclip`, `xsel`, `clip`). */
export async function copyToClipboard(
  text: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const candidates = clipboardCommands(platform, env);
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      await writeStdin(candidate.command, candidate.args, text);
      return;
    } catch (error) {
      lastError = error;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
  }
  const names = candidates.map((c) => c.command).join(', ');
  const detail = lastError instanceof Error ? lastError.message : 'not found';
  throw new Error(`no clipboard command available (tried ${names}: ${detail})`);
}
