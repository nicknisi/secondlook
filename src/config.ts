import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { modelSettings, reviewSettings, type ModelSettings } from './backends.js';

export async function readDefaults(path?: string): Promise<ModelSettings> {
  if (!path) return { backend: 'auto' };
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { backend: 'auto' };
    throw error;
  }
  try {
    const value = JSON.parse(raw);
    if (typeof value?.backend !== 'string' || (value.model !== undefined && typeof value.model !== 'string')) {
      throw new Error('expected a backend and optional model name');
    }
    return modelSettings({ backend: 'auto' }, value, {});
  } catch (error) {
    throw new Error(`invalid settings in ${path}: ${error instanceof Error ? error.message : error}`);
  }
}

export function describeSettings({ backend, model }: ModelSettings): string {
  return `${backend} / ${model ?? (backend === 'pi' ? 'set --model for interactive reviews' : 'backend default')}`;
}

export async function configCmd(argv: readonly string[], path?: string): Promise<string> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      backend: { type: 'string' },
      model: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return 'Usage: sl config [--backend auto|pi|claude|codex|anthropic|openai] [--model <id>]';
  let defaults = await readDefaults(path);
  if (values.backend !== undefined || values.model !== undefined) {
    if (!path) throw new Error('no configuration path available');
    defaults = modelSettings(defaults, values, {});
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, `${JSON.stringify(defaults, null, 2)}\n`, { mode: 0o600 });
      await rename(tmp, path);
    } finally {
      await rm(tmp, { force: true });
    }
  }
  const effective = reviewSettings(modelSettings(defaults, {}));
  return `Default: ${describeSettings(defaults)}\nEffective: ${describeSettings(effective)}`;
}
