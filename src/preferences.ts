import type { Preference } from './config.js';
import { inScope, parseDiff, review, type Host, type Result } from './core.js';
import { diffHashOf } from './state.js';

/** Never give one project's preferences to a session reviewing another project or path. */
export function preferencePlan(preferences: Preference[], result: Result) {
  return preferences.flatMap((pref) => {
    const files = result.files
      .filter((file) => inScope(file.path, pref.paths))
      .sort((a, b) => a.path.localeCompare(b.path));
    if (!files.length) return [];
    const hash = diffHashOf(JSON.stringify([pref, files]));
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
) {
  const plan = preferencePlan(preferences, result);
  if (!plan.length) return;
  const changed = parseDiff(diff);
  for (const { id, hash, paths } of plan) {
    if (prior?.preferences?.some((item) => item.hash === hash)) {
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
    const notes = await review(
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
    if (notes.coverage.failed.length)
      throw new Error(`Preference ${id} could not be reviewed. Retry or pass --no-preferences.`);
    result.findings.push(...notes.findings.map((f) => ({ ...f, preference: id })));
    for (const key of ['ms', 'runs', 'tokens', 'usd'] as const) result.usage[key] += notes.usage[key];
  }
  result.preferences = plan;
}
