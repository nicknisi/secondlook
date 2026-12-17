import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { BACKENDS, commandExists } from './backends.js';
import {
  REVIEWERS,
  THINKING,
  readDefaults,
  reviewPlan,
  reviewerName,
  reviewerOverride,
  writeDefaults,
  type ReviewConfig,
  type Reviewer,
} from './config.js';

const usage = `Usage: sl models [--list | --json]
       sl models <reviewer> [--backend <name>] [--model <id>] [--thinking <level>]
       sl models <reviewer> --reset

Reviewers: ${REVIEWERS.join(', ')}
On a terminal, sl models edits one assignment. --list only displays the current lineup.
Use - for any field to inherit its default again.`;

function lineup(config: ReviewConfig) {
  const { fallback, routes } = reviewPlan(config, {});
  return REVIEWERS.map((role) => ({ role, ...(routes[role] ?? fallback) }));
}

function rows(config: ReviewConfig): string {
  const lines = lineup(config).map(
    ({ role, backend, model, thinking }, i) =>
      `${i + 1}. ${role.padEnd(12)} ${backend.padEnd(10)} ${model ?? '(backend default)'} · ${thinking}`,
  );
  if (process.env['SECONDLOOK_BACKEND']?.trim() || process.env['SECONDLOOK_MODEL']?.trim())
    lines.unshift('Environment overrides are active. Saved model assignments may not be in use.');
  return lines.join('\n');
}

/** Check presence, never read credential values into a report or start a model session. */
export async function doctorCmd(argv: readonly string[], path?: string) {
  const { values } = parseArgs({
    args: [...argv],
    options: { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
  });
  if (values.help) return { text: 'Usage: sl doctor [--json]', ok: true };
  const config = await readDefaults(path);
  const env = process.env;
  const installed = {
    pi: commandExists('pi'),
    claude: commandExists('claude'),
    codex: commandExists('codex'),
    gh: commandExists('gh'),
  };
  const credentials = {
    anthropic: !!env['ANTHROPIC_API_KEY']?.trim(),
    openai: !!env['OPENAI_API_KEY']?.trim(),
    openaiEndpoint: !!env['OPENAI_BASE_URL']?.trim(),
  };
  const available = {
    ...installed,
    auto: false,
    anthropic: credentials.anthropic,
    openai: credentials.openai || credentials.openaiEndpoint,
  };
  const reviewers = lineup(config);
  const issues = new Set<string>();
  for (const { backend, model } of reviewers) {
    if (!available[backend])
      issues.add(backend === 'auto' ? 'No review backend found.' : `${backend} is not available.`);
    if (backend === 'pi' && !model)
      issues.add('Interactive Pi reviews require a model. Use sl config --backend pi --model provider/id.');
  }
  const ok = issues.size === 0;
  const text = values.json
    ? JSON.stringify({ ok, path, installed, credentials, reviewers, issues: [...issues] }, null, 2)
    : [
        `Config: ${path ?? 'defaults only'}`,
        `CLIs: ${Object.entries(installed)
          .map(([name, found]) => `${name} ${found ? 'installed' : 'not found'}`)
          .join(' · ')}`,
        `API keys: Anthropic ${credentials.anthropic ? 'set' : 'not set'} · OpenAI ${credentials.openai ? 'set' : 'not set'}${credentials.openaiEndpoint ? ' · OpenAI endpoint set' : ''}`,
        'Local checks only. CLI logins, model access and billing are not tested.',
        '',
        rows(config),
        ...issues,
      ].join('\n');
  return { text, ok };
}

function update(
  config: ReviewConfig,
  role: Reviewer,
  fields: Record<string, string | undefined>,
  reset = false,
): ReviewConfig {
  const reviewers = { ...config.reviewers };
  const next = { ...reviewers[role] };
  const previousBackend = next.backend ?? config.backend;
  for (const field of ['backend', 'model', 'thinking'] as const) {
    const value = fields[field];
    if (value === '-') delete next[field];
    else if (value !== undefined) Object.assign(next, { [field]: value });
  }
  if (previousBackend !== (next.backend ?? config.backend) && fields['model'] === undefined) delete next.model;
  if (reset || !Object.keys(next).length) delete reviewers[role];
  else reviewers[role] = reviewerOverride(next);
  const { reviewers: _old, ...base } = config;
  return Object.keys(reviewers).length ? { ...base, reviewers } : base;
}

type Ask = (prompt: string) => Promise<string>;

async function edit(config: ReviewConfig, ask: Ask): Promise<ReviewConfig | undefined> {
  const choice = (await ask(`${rows(config)}\nReviewer (number or name, Enter cancels): `)).trim();
  if (!choice) return;
  const role = reviewerName(REVIEWERS[Number(choice) - 1] ?? choice);
  const prior = config.reviewers?.[role] ?? {};
  const fields: Record<string, string> = {};
  const prompts = {
    backend: `Backend (auto, ${BACKENDS.join(', ')})`,
    model: 'Model ID',
    thinking: `Thinking (${THINKING.join(', ')})`,
  };
  for (const field of ['backend', 'model', 'thinking'] as const) {
    const value = (await ask(`${prompts[field]} [${prior[field] ?? 'inherit'}] (Enter keeps, - inherits): `)).trim();
    if (value) fields[field] = value;
  }
  const next = update(config, role, fields);
  const change = next.reviewers?.[role];
  const confirm = await ask(`Save ${role}: ${change ? JSON.stringify(change) : 'inherit defaults'}? [y/N] `);
  return /^y(es)?$/i.test(confirm.trim()) ? next : undefined;
}

export async function modelsCmd(
  argv: readonly string[],
  path?: string,
  interactive = false,
  ask?: Ask,
): Promise<string> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      list: { type: 'boolean' },
      json: { type: 'boolean' },
      reset: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      backend: { type: 'string' },
      model: { type: 'string' },
      thinking: { type: 'string' },
    },
  });
  if (values.help) return usage;
  const { backend, model, thinking } = values;
  const editing = [backend, model, thinking].some((v) => v !== undefined);
  if (
    positionals.length > 1 ||
    (values.reset && editing) ||
    (values.list && (editing || values.reset || positionals.length))
  )
    throw new Error(usage);
  const config = await readDefaults(path);
  if (!editing && !values.reset && !positionals.length && (values.json || values.list || !interactive))
    return values.json ? JSON.stringify(lineup(config), null, 2) : rows(config);
  if (!path) throw new Error('no configuration path available');
  let next: ReviewConfig | undefined;
  if (positionals.length || editing || values.reset) {
    if (!positionals[0] || (!editing && !values.reset)) throw new Error(usage);
    next = update(config, reviewerName(positionals[0]), { backend, model, thinking }, values.reset);
  } else if (ask) next = await edit(config, ask);
  else {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const stop = new AbortController();
    rl.on('SIGINT', () => stop.abort());
    try {
      next = await edit(config, (question) => rl.question(question, { signal: stop.signal }));
    } catch (error) {
      if (!stop.signal.aborted) throw error;
    } finally {
      rl.close();
    }
  }
  if (!next) return 'No changes saved.';
  await writeDefaults(path, next);
  return values.json ? JSON.stringify(lineup(next), null, 2) : `Saved ${path}\n${rows(next)}`;
}
