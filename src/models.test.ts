import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configCmd, readDefaults, reviewPlan } from './config.js';
import { doctorCmd, modelsCmd } from './models.js';

let dir: string;
let path: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sl-models-'));
  path = join(dir, 'config.json');
  vi.stubEnv('SECONDLOOK_BACKEND', undefined);
  vi.stubEnv('SECONDLOOK_MODEL', undefined);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

describe('reviewer configuration', () => {
  it('preserves project preferences on model edits and rejects misspelled scopes', async () => {
    const pref = { id: 'fixture', project: 'one/repo', instruction: 'Example', paths: ['lib/**', '!lib/generated/**'] };
    await writeFile(path, JSON.stringify({ backend: 'pi', preferences: [pref] }));
    await configCmd(['--model', 'fixture/model'], path);
    expect((await readDefaults(path)).preferences).toEqual([pref]);
    await writeFile(path, JSON.stringify({ backend: 'pi', preferences: [{ ...pref, path: 'other/**' }] }));
    await expect(readDefaults(path)).rejects.toThrow('each preference');
  });
  it('keeps auto by default, preserves assignments on config edits, and supports reset', async () => {
    expect(await readDefaults(path)).toEqual({ backend: 'auto' });
    await configCmd(['--backend', 'pi', '--model', 'gateway/general'], path);
    await modelsCmd(['edge-cases', '--model', 'gateway/opus'], path);
    await modelsCmd(['verify', '--thinking', 'xhigh'], path);
    await configCmd(['--model', 'gateway/new'], path);
    expect(await readDefaults(path)).toEqual({
      backend: 'pi',
      model: 'gateway/new',
      reviewers: { 'edge-cases': { model: 'gateway/opus' }, verify: { thinking: 'xhigh' } },
    });
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600);
    const rows = JSON.parse(await modelsCmd(['--json'], path));
    expect(rows).toContainEqual({ role: 'verify', backend: 'pi', model: 'gateway/new', thinking: 'xhigh' });
    await modelsCmd(['edge-cases', '--backend', 'codex'], path);
    expect((await readDefaults(path)).reviewers?.['edge-cases']).toEqual({ backend: 'codex' });
    await modelsCmd(['verify', '--reset'], path);
    await modelsCmd(['edge-cases', '--reset'], path);
    expect(await readDefaults(path)).toEqual({ backend: 'pi', model: 'gateway/new' });
  });

  it('keeps model-only assignments on their provider when the default backend changes', async () => {
    await configCmd(['--backend', 'pi', '--model', 'gateway/general'], path);
    await modelsCmd(['edge-cases', '--model', 'gateway/opus'], path);
    await modelsCmd(['verify', '--thinking', 'xhigh'], path);
    await configCmd(['--backend', 'codex', '--model', 'new'], path);
    const { routes } = reviewPlan(await readDefaults(path), {});
    expect(routes['edge-cases']).toMatchObject({ backend: 'pi', model: 'gateway/opus' });
    expect(routes.verify).toMatchObject({ backend: 'codex', model: 'new', thinking: 'xhigh' });
  });

  it('respects single-run environment overrides and independent thinking overrides', () => {
    const config = {
      backend: 'pi' as const,
      model: 'gateway/general',
      reviewers: { verify: { thinking: 'xhigh' }, integration: { backend: 'codex' as const, model: 'other' } },
    };
    const forced = reviewPlan(config, {}, (s) => s, { SECONDLOOK_BACKEND: 'claude', SECONDLOOK_MODEL: 'override' });
    expect(forced.fallback).toEqual({ backend: 'claude', model: 'override', thinking: 'medium' });
    expect(forced.routes).toEqual({ verify: { backend: 'claude', model: 'override', thinking: 'xhigh' } });
    const high = reviewPlan(config, { thinking: 'high' });
    expect(high.routes).toEqual({ integration: { backend: 'codex', model: 'other', thinking: 'high' } });
  });

  it('prompts for one reviewer on a TTY and saves only with confirmation', async () => {
    const answers = ['2', 'pi', 'gateway/opus', 'high', 'n', 'edge-cases', 'pi', 'gateway/opus', 'medium', 'y'];
    const ask = async () => answers.shift()!;
    expect(await modelsCmd([], path, true, ask)).toContain('No changes');
    await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await modelsCmd([], path, true, ask)).toContain('Saved');
    expect((await readDefaults(path)).reviewers).toEqual({
      'edge-cases': { backend: 'pi', model: 'gateway/opus', thinking: 'medium' },
    });
    expect(await modelsCmd([], path, false)).toContain('gateway/opus');
    expect(
      await modelsCmd(['--list'], path, true, async () => {
        throw new Error('should not prompt');
      }),
    ).toContain('gateway/opus');
  });

  it.each([
    { typo: {} },
    { general: null },
    { general: { model: false } },
    { verify: { thinking: 'typo' } },
    { notes: { backend: 'bad' } },
    { integration: { model: '--help' } },
    { impact: { key: 'not-a-key' } },
  ])('rejects invalid assignments without replacing the config: %j', async (reviewers) => {
    const raw = JSON.stringify({ backend: 'pi', reviewers });
    await writeFile(path, raw);
    await expect(modelsCmd(['verify', '--thinking', 'medium'], path)).rejects.toThrow('invalid settings');
    expect(await readFile(path, 'utf8')).toBe(raw);
  });

  it('diagnoses missing runners and direct keys without printing secret values or calling providers', async () => {
    await configCmd(['--backend', 'pi', '--model', 'gateway/one'], path);
    vi.stubEnv('PATH', dir);
    vi.stubEnv('ANTHROPIC_API_KEY', 'sensitive-key');
    vi.stubEnv('OPENAI_API_KEY', undefined);
    vi.stubEnv('OPENAI_BASE_URL', 'https://not-a-real-endpoint.example/private');
    const result = await doctorCmd(['--json'], path);
    expect(result.ok).toBe(false);
    expect(JSON.parse(result.text)).toMatchObject({
      installed: { pi: false },
      credentials: { anthropic: true, openai: false, openaiEndpoint: true },
      issues: ['pi is not available.'],
    });
    expect(result.text).not.toMatch(/sensitive-key|not-a-real-endpoint/);
    await configCmd(['--backend', 'anthropic'], path);
    const direct = await doctorCmd([], path);
    expect(direct.ok).toBe(true);
    expect(direct.text).not.toContain('sensitive-key');
  });
});
