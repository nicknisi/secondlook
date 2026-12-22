import type { Preference } from './config.js';
import type { BackendChoice } from './backends.js';
import { findingFingerprint, inScope, parseDiff, review, type Host, type Result } from './core.js';
import { findingId } from './format.js';
import { diffHashOf } from './state.js';

// Finding identity follows the definition, not every other file in its cache key.
function definitionOf(pref: Preference) {
  return diffHashOf(JSON.stringify([pref.id, pref.project, pref.paths ?? [], pref.instruction]));
}

/** Never give one project's preferences to a session reviewing another project or path. */
export function preferencePlan(preferences: Preference[], result: Result): NonNullable<Result['preferences']> {
  return preferences.flatMap((pref) => {
    const files = result.files
      .filter((file) => inScope(file.path, pref.paths))
      .sort((a, b) => a.path.localeCompare(b.path));
    if (!files.length) return [];
    const hash = diffHashOf(JSON.stringify([definitionOf(pref), files]));
    return [{ id: pref.id, hash, paths: files.map((f) => f.path) }];
  });
}

/** Independent, non-scoring notes. Reuse the engine's base rules, anchor checks and type restrictions. */
export async function addPreferenceNotes(
  preferences: Preference[],
  result: Result,
  prior: Result | undefined,
  diff: string,
  host: Host,
  backend: BackendChoice,
) {
  const plan = preferencePlan(preferences, result);
  if (!plan.length) return;
  const changed = parseDiff(diff);
  for (const entry of plan) {
    const { id, hash, paths } = entry;
    if (backend === 'codex' || backend === 'auto') {
      entry.error =
        backend === 'codex'
          ? 'Codex cannot disable tools. Choose another backend for scoped preferences.'
          : 'Select a tool-free backend for scoped preferences.';
      continue;
    }
    if (prior?.preferences?.some((item) => item.hash === hash && !item.error)) {
      result.findings.push(
        ...prior.findings.filter((f) => f.preference === id && f.type === 'style' && paths.includes(f.path)),
      );
      continue;
    }
    const pref = preferences.find((p) => p.id === id)!;
    const lens = {
      name: `preference:${id}`,
      types: ['style'] as const,
      instructions: `Report only concrete examples of this personal preference as non-blocking style notes. Do not invent other findings or repeat repository guidance.\n${pref.instruction}`,
    };
    let notes: Result;
    try {
      notes = await review(
        {
          head: result.head,
          diff: changed
            .filter((file) => paths.includes(file.path))
            .map((file) => file.text)
            .join(''),
          lenses: [lens],
        },
        { ...host, tools: [] },
      );
    } catch (error) {
      // Base reads can throw before the engine has a session failure to report.
      if (error instanceof Error && error.name === 'AbortError') throw error;
      entry.error = 'Preference session failed. Retry with sl again.';
      continue;
    }
    for (const key of ['ms', 'runs', 'tokens', 'usd'] as const) result.usage[key] += notes.usage[key];
    if (notes.coverage.failed.length) {
      entry.error = 'Preference session failed. Retry with sl again.';
      continue;
    }
    const definition = definitionOf(pref);
    result.findings.push(
      ...notes.findings.map((f) => ({
        ...f,
        preference: id,
        id: findingId(f.path, findingFingerprint(f), f.lens, definition),
      })),
    );
  }
  result.preferences = plan;
}
