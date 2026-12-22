import { describe, expect, it } from 'vitest';
import { review } from './review.js';
import type { Host } from './types.js';

const added = (path: string, code: string) => `diff --git a/${path} b/${path}
new file mode 100644
--- /dev/null
+++ b/${path}
@@ -0,0 +1 @@
+${code}
`;

// A follow-up removes the dependency but leaves both the clean caller and an unrelated change alone.
async function expectRechecked(caller: string, dependency: string, base: Record<string, string> = {}) {
  const prompts: string[] = [];
  const host: Host = {
    tools: [],
    readBase: async (path) => base[path],
    run: async ({ prompt }) => {
      prompts.push(prompt);
      return { text: '{"findings":[]}' };
    },
  };
  const diff = caller + added('other.ts', 'export const other = 1;');
  const prior = await review({ diff: diff + added(dependency, 'export const x = 1;'), head: 'one', quick: true }, host);
  prompts.length = 0;
  const result = await review({ diff, head: 'two', quick: true, prior }, host);
  expect(result.coverage).toEqual({ files: 2, reviewed: 1, cached: 1, failed: [] });
  expect(prompts[0]).toContain(caller.split('\n')[0]);
  expect(prompts[0]).not.toContain('+++ b/other.ts');
}

describe('incremental caller review', () => {
  it('reads a pure rename at its base path but resolves imports relative to its destination', async () => {
    const caller = `diff --git a/old/use.ts b/src/use.ts
similarity index 100%
rename from old/use.ts
rename to src/use.ts
`;
    await expectRechecked(caller, 'src/new.ts', { 'old/use.ts': "export { x } from './new.js';" });
  });

  it('follows a multiline import whose module literal replaced a deleted line', async () => {
    const caller = `diff --git a/src/use.ts b/src/use.ts
--- a/src/use.ts
+++ b/src/use.ts
@@ -1,2 +1,2 @@
 import { x } from
-  './old';
+  './new';
`;
    await expectRechecked(caller, 'src/new.ts', { 'src/use.ts': "import { x } from\n  './old';" });
  });

  it.each([
    ['use.ts', "const { x } = require('.');", 'index.ts'],
    ['child/use.ts', "import { x } from '..';", 'index.ts'],
    ['child/use.ts', "const x = require('../');", 'index.ts'],
    ['src/child/use.ts', "import { x } from '../';", 'src/index.ts'],
    ['src/use.ts', "import { x } from '.';", 'src/index.ts'],
    ['src/child/use.ts', "const { x } = require('..');", 'src/index.ts'],
  ])('rechecks %s importing a directory via %s', async (path, code, dependency) => {
    await expectRechecked(added(path, code), dependency);
  });
});
