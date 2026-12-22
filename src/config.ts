import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';
import { modelSettings, reviewSettings, type ModelSettings } from './backends.js';

export const REVIEWERS = ['general', 'edge-cases', 'integration', 'verify', 'notes', 'impact'] as const;
export type Reviewer = (typeof REVIEWERS)[number];
export const THINKING = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const DEFAULT_THINKING = 'medium';

export type ReviewerOverride = Partial<ModelSettings> & { thinking?: string };
export interface Preference {
  id: string;
  project: string;
  paths?: string[];
  enabled?: boolean;
  instruction: string;
}
export type ReviewConfig = ModelSettings & {
  reviewers?: Partial<Record<Reviewer, ReviewerOverride>>;
  preferences?: Preference[];
};
export type Routes = Partial<Record<Reviewer, ModelSettings & { thinking: string }>>;

export function reviewerName(name: string): Reviewer {
  const role = REVIEWERS.find((r) => r === name);
  if (!role) throw new Error(`unknown reviewer "${name}" (choose ${REVIEWERS.join(', ')})`);
  return role;
}

export function reviewerOverride(input: unknown): ReviewerOverride {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('expected reviewer settings');
  const raw = input as Record<string, unknown>;
  for (const [key, value] of Object.entries(raw)) {
    if (!['backend', 'model', 'thinking'].includes(key) || typeof value !== 'string') {
      throw new Error(`expected a backend, model or thinking string, got ${key}`);
    }
  }
  const { backend, model, thinking } = raw as { backend?: string; model?: string; thinking?: string };
  const clean = modelSettings(
    { backend: 'auto' },
    { ...(backend !== undefined ? { backend } : {}), ...(model !== undefined ? { model } : {}) },
    {},
  );
  if (thinking !== undefined && !THINKING.includes(thinking))
    throw new Error(`thinking must be one of ${THINKING.join(', ')}`);
  return {
    ...(backend ? { backend: clean.backend } : {}),
    ...(clean.model ? { model: clean.model } : {}),
    ...(thinking ? { thinking } : {}),
  };
}

/** A one-off backend/model selects a single runner for every reviewer. Thinking can be overridden independently. */
export function reviewPlan(
  defaults: ReviewConfig,
  flags: { backend?: string; model?: string; thinking?: string },
  resolve: (input: ModelSettings) => ModelSettings = reviewSettings,
  env: NodeJS.ProcessEnv = process.env,
) {
  const requested = modelSettings(defaults, flags, env);
  const base = resolve(requested);
  const forced =
    flags.backend !== undefined ||
    flags.model !== undefined ||
    !!env['SECONDLOOK_BACKEND']?.trim() ||
    !!env['SECONDLOOK_MODEL']?.trim();
  const fallback = { ...base, thinking: flags.thinking ?? DEFAULT_THINKING };
  const routes: Routes = {};
  for (const role of REVIEWERS) {
    const override = defaults.reviewers?.[role];
    if (!override) continue;
    const route = forced ? base : resolve(modelSettings(requested, override, {}));
    const thinking = flags.thinking ?? override.thinking ?? DEFAULT_THINKING;
    if (route.backend !== base.backend || route.model !== base.model || thinking !== fallback.thinking)
      routes[role] = { ...route, thinking };
  }
  return { base, fallback, routes };
}

export async function readDefaults(path?: string): Promise<ReviewConfig> {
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
    const settings: ReviewConfig = modelSettings({ backend: 'auto' }, value, {});
    if (value.preferences !== undefined) {
      if (!Array.isArray(value.preferences)) throw new Error('preferences must be an array');
      const ids = new Set<string>();
      for (const pref of value.preferences) {
        if (
          typeof pref?.id !== 'string' ||
          !/^[\w.-]+$/.test(pref.id) ||
          ids.has(pref.id) ||
          typeof pref.instruction !== 'string' ||
          !pref.instruction.trim() ||
          typeof pref.project !== 'string' ||
          (!isAbsolute(pref.project) && !/^[\w.-]+\/[\w.-]+$/.test(pref.project)) ||
          (pref.enabled !== undefined && typeof pref.enabled !== 'boolean') ||
          (pref.paths !== undefined &&
            (!Array.isArray(pref.paths) ||
              !pref.paths.length ||
              !pref.paths.every((p: unknown) => typeof p === 'string' && p.trim() && p !== '!'))) ||
          Object.keys(pref).some((key) => !['id', 'instruction', 'project', 'enabled', 'paths'].includes(key))
        )
          throw new Error(
            'each preference needs a unique id, project (owner/repo or absolute root), instruction and optional paths or enabled',
          );
        ids.add(pref.id);
      }
      settings.preferences = value.preferences;
    }
    if (value.reviewers !== undefined) {
      if (!value.reviewers || typeof value.reviewers !== 'object' || Array.isArray(value.reviewers))
        throw new Error('expected reviewers to be an object');
      settings.reviewers = {};
      for (const [role, override] of Object.entries(value.reviewers)) {
        settings.reviewers[reviewerName(role)] = reviewerOverride(override);
      }
    }
    return settings;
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
    const base = modelSettings(defaults, values, {});
    if (base.backend !== defaults.backend) {
      for (const override of Object.values(defaults.reviewers ?? {})) {
        if (override.model && !override.backend) override.backend = reviewSettings(defaults).backend;
      }
    }
    const { backend: _backend, model: _model, ...rest } = defaults;
    defaults = { ...rest, ...base };
    await writeDefaults(path, defaults);
  }
  const effective = reviewSettings(modelSettings(defaults, {}));
  const hint = Object.keys(defaults.reviewers ?? {}).length ? '\nReviewer overrides: sl models --list' : '';
  const preferences =
    defaults.preferences
      ?.map(
        (p) =>
          `\n${p.enabled === false ? 'Off' : 'On'}: ${p.id} · ${p.project} · ${p.paths?.join(', ') ?? 'all paths'}`,
      )
      .join('') ?? '';
  return `Default: ${describeSettings(defaults)}\nEffective: ${describeSettings(effective)}${hint}${preferences}`;
}

export async function writeDefaults(path: string, defaults: ReviewConfig): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(defaults, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}
