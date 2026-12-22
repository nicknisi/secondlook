import { posix } from 'node:path';
import type { ChangedFile } from './diff.js';
import type { Host } from './types.js';

// Match TypeScript sources to their emitted JS names and directory imports to index files.
const moduleName = (path: string) => path.replace(/\.[cm]?[jt]sx?$/, '').replace(/\/index$/, '');

/** Walk static relative imports backwards, only within the files eligible for this review. */
export async function affectedCallers(files: readonly ChangedFile[], changed: Set<string>, host: Host) {
  const affected = new Set(changed);
  if (!changed.size) return affected;
  const callers = new Map<string, Set<string>>();
  for (const file of files) {
    if (changed.has(file.path) || !/\.[cm]?[jt]sx?$/.test(file.path)) continue;
    // Imports outside the hunks are in the base. Including removed references can only cause extra checks.
    const source = ((await host.readBase(file.path)) ?? '') + '\n' + file.text.replace(/^[ +]/gm, '');
    for (const match of source.matchAll(
      /\b(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)['"](\.\.?\/[^'"\r\n]+)['"]/g,
    )) {
      const dependency = moduleName(posix.join(posix.dirname(file.path), match[1]!));
      const paths = callers.get(dependency) ?? new Set<string>();
      paths.add(file.path);
      callers.set(dependency, paths);
    }
  }
  // Set iteration visits newly added callers, and stops at cycles.
  for (const path of affected) for (const caller of callers.get(moduleName(path)) ?? []) affected.add(caller);
  return affected;
}
